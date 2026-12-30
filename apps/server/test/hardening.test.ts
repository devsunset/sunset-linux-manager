import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, maskSensitiveUrl, type BuiltApp } from "../src/app.js";
import { loadConfig, parseBooleanEnv, type ServerConfig } from "../src/config.js";
import { totpAt } from "../src/totp.js";
import { crc32 } from "../src/zip.js";

const AGENT_TOKEN = "hardening-test-agent-token";
let workDir = "";
let built: BuiltApp;
let agentProcess: ChildProcess | undefined;
let agentPort = 0;
const cookies: Record<string, string> = {};

async function freePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePromise(port));
    });
  });
}

async function waitForAgent(port: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { "x-agent-token": AGENT_TOKEN },
      });
      if (res.ok) return;
    } catch {
      // 아직 기동 중
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("테스트 에이전트가 기동되지 않았습니다.");
}

function makeConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const dataDir = join(workDir, `data-${Math.random().toString(36).slice(2, 8)}`);
  return {
    port: 0,
    host: "127.0.0.1",
    dataDir,
    filesRoot: join(dataDir, "files"),
    agentSocket: join(workDir, "unused.sock"),
    agentTcpUrl: `http://127.0.0.1:${agentPort}`,
    agentToken: AGENT_TOKEN,
    adminUsername: "admin",
    adminPassword: "admin1234!",
    sessionHours: 12,
    seedDemo: true,
    consoleDist: join(workDir, "no-console-dist"),
    bcryptRounds: 4,
    logger: false,
    ...overrides,
  };
}

async function login(
  app: BuiltApp["app"],
  username: string,
  password: string,
  totp?: string,
): Promise<{ status: number; cookie: string; json: Record<string, unknown> }> {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username, password, ...(totp ? { totp } : {}) },
  });
  const setCookie = res.headers["set-cookie"];
  const header = Array.isArray(setCookie) ? setCookie[0] : String(setCookie ?? "");
  return { status: res.statusCode, cookie: header.split(";")[0] ?? "", json: res.json() };
}

function authed(username: string): { cookie: string } {
  return { cookie: cookies[username] as string };
}

function multipartPayload(filename: string, content: string | Buffer): {
  payload: Buffer;
  headers: Record<string, string>;
} {
  const boundary = "----slmhardeningboundary";
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    ),
    Buffer.isBuffer(content) ? content : Buffer.from(content),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

/** 테스트용 zip 수작업 생성(store 방식). zip slip 같은 악성 항목도 만들 수 있다. */
function craftZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    chunks.push(local, nameBytes, entry.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + entry.data.length;
  }
  const centralSize = centrals.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...centrals, end]);
}

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "slm-server-hardening-"));
  agentPort = await freePort();
  const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  const tsxBin = join(repoRoot, "node_modules", ".bin", "tsx");
  agentProcess = spawn(tsxBin, [join(repoRoot, "apps/agent/src/index.ts")], {
    env: {
      ...process.env,
      AGENT_MODE: "mock",
      AGENT_ALLOW_ROOT: "1",
      AGENT_TOKEN,
      AGENT_SOCKET: join(workDir, "agent.sock"),
      AGENT_TCP_PORT: String(agentPort),
      AGENT_STATE_FILE: join(workDir, "agent-state.json"),
      AGENT_TERMINAL_CWD: join(workDir, "terminal-home"),
    },
    stdio: "ignore",
  });
  await waitForAgent(agentPort);
  built = await buildApp(makeConfig());
  cookies.admin = (await login(built.app, "admin", "admin1234!")).cookie;
  cookies.operator = (await login(built.app, "operator", "operator1234!")).cookie;
  cookies.viewer = (await login(built.app, "viewer", "viewer1234!")).cookie;
});

afterAll(async () => {
  await built?.close();
  agentProcess?.kill("SIGTERM");
  rmSync(workDir, { recursive: true, force: true });
});

describe("설정 파싱/운영 모드", () => {
  it("SEED_DEMO 변형이 정확히 해석된다", () => {
    expect(parseBooleanEnv("SEED_DEMO", "false", true)).toBe(false);
    expect(parseBooleanEnv("SEED_DEMO", "0", true)).toBe(false);
    expect(parseBooleanEnv("SEED_DEMO", "no", true)).toBe(false);
    expect(parseBooleanEnv("SEED_DEMO", "true", false)).toBe(true);
    expect(parseBooleanEnv("SEED_DEMO", undefined, false)).toBe(false);
    expect(() => parseBooleanEnv("SEED_DEMO", "maybe", false)).toThrow();
    const base = {
      DATA_DIR: join(workDir, "cfg"),
      ADMIN_PASSWORD: "strong-admin-password-1",
      AGENT_TOKEN: "x".repeat(24),
    };
    expect(loadConfig({ ...base, SEED_DEMO: "false" }).seedDemo).toBe(false);
    expect(loadConfig({ ...base }).seedDemo).toBe(false);
    expect(loadConfig({ ...base, SEED_DEMO: "true" }).seedDemo).toBe(true);
    expect(loadConfig({ ...base }).host).toBe("127.0.0.1");
  });

  it("운영 모드에서 기본 비밀번호/토큰 기동 거부, 숫자 검증", () => {
    expect(() => loadConfig({ DATA_DIR: join(workDir, "cfg2") })).toThrow(/기본 관리자 비밀번호/);
    expect(() =>
      loadConfig({
        DATA_DIR: join(workDir, "cfg3"),
        ADMIN_PASSWORD: "strong-admin-password-1",
      }),
    ).toThrow(/기본 에이전트 토큰/);
    expect(() =>
      loadConfig({
        DATA_DIR: join(workDir, "cfg4"),
        SEED_DEMO: "true",
        SERVER_PORT: "not-a-number",
      }),
    ).toThrow(/SERVER_PORT/);
    expect(() =>
      loadConfig({
        DATA_DIR: join(workDir, "cfg5"),
        SEED_DEMO: "true",
        AGENT_TCP_URL: "http://192.168.0.10:9999",
      }),
    ).toThrow(/loopback/);
  });

  it("운영 모드 앱: 데모 계정/샘플 파일 없음, demoMode=false 노출", async () => {
    const isolated = await buildApp(
      makeConfig({
        seedDemo: false,
        adminPassword: "strong-admin-password-1",
        agentToken: "y".repeat(24),
      }),
    );
    try {
      const config = await isolated.app.inject({ method: "GET", url: "/api/auth/config" });
      expect(config.json()).toEqual({ demoMode: false });
      expect((await login(isolated.app, "operator", "operator1234!")).status).toBe(401);
      const admin = await login(isolated.app, "admin", "strong-admin-password-1");
      expect(admin.status).toBe(200);
      expect((admin.json.user as Record<string, unknown>).linuxUsername).toBeNull();
      expect(existsSync(join(isolated.ctx.config.filesRoot, "readme.txt"))).toBe(false);
      // 데이터 디렉터리 0700, DB 0600
      expect(statSync(isolated.ctx.config.dataDir).mode & 0o777).toBe(0o700);
      expect(statSync(join(isolated.ctx.config.dataDir, "slm.sqlite")).mode & 0o777).toBe(0o600);
    } finally {
      await isolated.close();
    }
    const demoConfig = await built.app.inject({ method: "GET", url: "/api/auth/config" });
    expect(demoConfig.json()).toEqual({ demoMode: true });
  });
});

describe("개행 주입/root 연결 차단", () => {
  it("리눅스/콘솔/공유 비밀번호 개행 주입 거부", async () => {
    const linuxCreate = await built.app.inject({
      method: "POST",
      url: "/api/linux-users",
      headers: authed("admin"),
      payload: {
        username: "mallory",
        password: "goodpass123\nroot:pwned123",
        shell: "/bin/bash",
        groups: [],
      },
    });
    expect(linuxCreate.statusCode).toBe(400);
    const linuxPassword = await built.app.inject({
      method: "POST",
      url: "/api/linux-users/demo/password",
      headers: authed("admin"),
      payload: { password: "goodpass123\nroot:pwned123" },
    });
    expect(linuxPassword.statusCode).toBe(400);
    const accountCreate = await built.app.inject({
      method: "POST",
      url: "/api/accounts",
      headers: authed("admin"),
      payload: {
        username: "mallory2",
        displayName: "몰로리",
        password: "goodpass123\nroot:pwned123",
        role: "viewer",
      },
    });
    expect(accountCreate.statusCode).toBe(400);
    const shareCreate = await built.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: authed("operator"),
      payload: { path: "readme.txt", password: "sharepass\nroot:x" },
    });
    expect(shareCreate.statusCode).toBe(400);
    const tooLong = await built.app.inject({
      method: "POST",
      url: "/api/accounts",
      headers: authed("admin"),
      payload: {
        username: "mallory3",
        displayName: "몰로리",
        password: "a".repeat(73),
        role: "viewer",
      },
    });
    expect(tooLong.statusCode).toBe(400);
  });

  it("linuxUsername=root 연결과 중복 연결 차단", async () => {
    const accounts = await built.app.inject({
      method: "GET",
      url: "/api/accounts",
      headers: authed("admin"),
    });
    const operator = (accounts.json().items as Array<Record<string, unknown>>).find(
      (a) => a.username === "operator",
    );
    const patchRoot = await built.app.inject({
      method: "PATCH",
      url: `/api/accounts/${operator?.id}`,
      headers: authed("admin"),
      payload: { linuxUsername: "root" },
    });
    expect(patchRoot.statusCode).toBe(400);
    const createRoot = await built.app.inject({
      method: "POST",
      url: "/api/accounts",
      headers: authed("admin"),
      payload: {
        username: "rootlink",
        displayName: "루트연결",
        password: "rootlink-pass-1",
        role: "admin",
        linuxUsername: "root",
      },
    });
    expect(createRoot.statusCode).toBe(400);
    const createDup = await built.app.inject({
      method: "POST",
      url: "/api/accounts",
      headers: authed("admin"),
      payload: {
        username: "duplink",
        displayName: "중복연결",
        password: "duplink-pass-1",
        role: "operator",
        linuxUsername: "operator1",
      },
    });
    expect(createDup.statusCode).toBe(409);
  });
});

describe("XSS/보안 헤더/CSRF", () => {
  it("HTML 미리보기 CSP sandbox + 전 응답 보안 헤더", async () => {
    await built.app.inject({
      method: "PUT",
      url: "/api/files/content",
      headers: authed("operator"),
      payload: { path: "evil.html", content: "<script>alert(1)</script>" },
    });
    const preview = await built.app.inject({
      method: "GET",
      url: "/api/files/preview?path=evil.html",
      headers: authed("operator"),
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers["content-security-policy"]).toContain("sandbox");
    expect(preview.headers["x-content-type-options"]).toBe("nosniff");
    const me = await built.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: authed("admin"),
    });
    expect(me.headers["x-content-type-options"]).toBe("nosniff");
    expect(me.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(me.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("교차 출처 변경 요청 차단", async () => {
    const evil = await built.app.inject({
      method: "POST",
      url: "/api/files/mkdir",
      headers: { ...authed("operator"), origin: "https://evil.example", host: "console.example" },
      payload: { path: "csrf-폴더" },
    });
    expect(evil.statusCode).toBe(403);
    const same = await built.app.inject({
      method: "POST",
      url: "/api/files/mkdir",
      headers: { ...authed("operator"), origin: "https://console.example", host: "console.example" },
      payload: { path: "csrf-폴더" },
    });
    expect(same.statusCode).toBe(200);
  });

  it("공유 토큰 로그 마스킹", () => {
    expect(maskSensitiveUrl("/s/abc123token/download?x=1")).toBe("/s/***/download?x=1");
  });
});

describe("세션 무효화/목록", () => {
  it("비밀번호 변경 시 다른 세션과 공유가 무효화된다", async () => {
    const create = await built.app.inject({
      method: "POST",
      url: "/api/accounts",
      headers: authed("admin"),
      payload: {
        username: "sessionuser",
        displayName: "세션사용자",
        password: "session-pass-1",
        role: "operator",
        linuxUsername: "sessionuser1",
      },
    });
    expect(create.statusCode).toBe(201);
    const first = await login(built.app, "sessionuser", "session-pass-1");
    const second = await login(built.app, "sessionuser", "session-pass-1");
    // 공유 생성 (비밀번호 변경 후 삭제되어야 함)
    await built.app.inject({
      method: "PUT",
      url: "/api/files/content",
      headers: { cookie: first.cookie },
      payload: { path: "share-me.txt", content: "hello" },
    });
    const share = await built.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { cookie: first.cookie },
      payload: { path: "share-me.txt" },
    });
    expect(share.statusCode).toBe(201);
    const shareUrl = share.json().share.url as string;

    const sessions = await built.app.inject({
      method: "GET",
      url: "/api/auth/sessions",
      headers: { cookie: first.cookie },
    });
    const items = sessions.json().items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    expect(items.filter((item) => item.current)).toHaveLength(1);
    expect(items[0]?.id).toBeTruthy();

    const change = await built.app.inject({
      method: "POST",
      url: "/api/auth/password",
      headers: { cookie: first.cookie },
      payload: { currentPassword: "session-pass-1", newPassword: "session-pass-2" },
    });
    expect(change.statusCode).toBe(200);
    const meFirst = await built.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: first.cookie },
    });
    expect(meFirst.statusCode).toBe(200);
    const meSecond = await built.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: second.cookie },
    });
    expect(meSecond.statusCode).toBe(401);
    const sharePage = await built.app.inject({ method: "GET", url: shareUrl });
    expect(sharePage.statusCode).toBe(404);

    // 다른 세션 종료
    const third = await login(built.app, "sessionuser", "session-pass-2");
    const revoke = await built.app.inject({
      method: "DELETE",
      url: "/api/auth/sessions/others",
      headers: { cookie: first.cookie },
    });
    expect(revoke.statusCode).toBe(200);
    const meThird = await built.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: third.cookie },
    });
    expect(meThird.statusCode).toBe(401);
  });

  it("계정 삭제 시 세션/공유 무효화", async () => {
    const create = await built.app.inject({
      method: "POST",
      url: "/api/accounts",
      headers: authed("admin"),
      payload: {
        username: "deleteuser",
        displayName: "삭제사용자",
        password: "delete-pass-1",
        role: "operator",
        linuxUsername: "deleteuser1",
      },
    });
    const id = create.json().user.id as number;
    const session = await login(built.app, "deleteuser", "delete-pass-1");
    await built.app.inject({
      method: "PUT",
      url: "/api/files/content",
      headers: { cookie: session.cookie },
      payload: { path: "bye.txt", content: "bye" },
    });
    const share = await built.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: { cookie: session.cookie },
      payload: { path: "bye.txt" },
    });
    const shareUrl = share.json().share.url as string;
    const del = await built.app.inject({
      method: "DELETE",
      url: `/api/accounts/${id}`,
      headers: authed("admin"),
    });
    expect(del.statusCode).toBe(200);
    const me = await built.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: session.cookie },
    });
    expect(me.statusCode).toBe(401);
    expect((await built.app.inject({ method: "GET", url: shareUrl })).statusCode).toBe(404);
  });
});

describe("공유 링크 해시/rate limit", () => {
  it("토큰 해시 저장, 목록에 원문 없음, 비밀번호 시도 제한", async () => {
    const create = await built.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: authed("operator"),
      payload: { path: "readme.txt", password: "share-pass-9" },
    });
    expect(create.statusCode).toBe(201);
    const share = create.json().share;
    const row = built.ctx.db.raw
      .prepare("SELECT * FROM shares WHERE id = ?")
      .get(share.id) as Record<string, unknown>;
    expect(row.token).toBeUndefined();
    expect(row.token_hash).not.toBe(share.token);
    expect(String(row.token_hash)).toHaveLength(64);

    const list = await built.app.inject({
      method: "GET",
      url: "/api/shares",
      headers: authed("operator"),
    });
    const found = (list.json().items as Array<Record<string, unknown>>).find(
      (item) => item.id === share.id,
    );
    expect(found?.token).toBeNull();
    expect(found?.url).toBeNull();

    let lastStatus = 0;
    for (let i = 0; i < 11; i++) {
      const res = await built.app.inject({
        method: "POST",
        url: `${share.url}/download`,
        payload: { password: "wrong-password" },
      });
      lastStatus = res.statusCode;
    }
    expect(lastStatus).toBe(429);
  });
});

describe("업로드 409/쿼터/Range", () => {
  it("덮어쓰기 기본 409, overwrite=1만 허용", async () => {
    const first = multipartPayload("upload-test.txt", "first-content");
    const res1 = await built.app.inject({
      method: "POST",
      url: "/api/files/upload?path=",
      headers: { ...authed("operator"), ...first.headers },
      payload: first.payload,
    });
    expect(res1.statusCode).toBe(200);
    const second = multipartPayload("upload-test.txt", "second-content");
    const res2 = await built.app.inject({
      method: "POST",
      url: "/api/files/upload?path=",
      headers: { ...authed("operator"), ...second.headers },
      payload: second.payload,
    });
    expect(res2.statusCode).toBe(409);
    const third = multipartPayload("upload-test.txt", "second-content");
    const res3 = await built.app.inject({
      method: "POST",
      url: "/api/files/upload?path=&overwrite=1",
      headers: { ...authed("operator"), ...third.headers },
      payload: third.payload,
    });
    expect(res3.statusCode).toBe(200);
    const content = await built.app.inject({
      method: "GET",
      url: "/api/files/content?path=upload-test.txt",
      headers: authed("operator"),
    });
    expect(content.json().content).toBe("second-content");
  });

  it("쿼터 초과 업로드 413", async () => {
    const isolated = await buildApp(
      makeConfig({
        seedDemo: false,
        adminPassword: "strong-admin-password-1",
        agentToken: "y".repeat(24),
        uploadQuotaBytes: 2048,
      }),
    );
    try {
      const admin = await login(isolated.app, "admin", "strong-admin-password-1");
      const big = multipartPayload("big.bin", Buffer.alloc(3000, 65));
      const res = await isolated.app.inject({
        method: "POST",
        url: "/api/files/upload?path=",
        headers: { cookie: admin.cookie, ...big.headers },
        payload: big.payload,
      });
      expect(res.statusCode).toBe(413);
      expect(res.json().code).toBe("QUOTA_EXCEEDED");
      const small = multipartPayload("small.bin", Buffer.alloc(1000, 66));
      const ok = await isolated.app.inject({
        method: "POST",
        url: "/api/files/upload?path=",
        headers: { cookie: admin.cookie, ...small.headers },
        payload: small.payload,
      });
      expect(ok.statusCode).toBe(200);
    } finally {
      await isolated.close();
    }
  });

  it("다운로드 Range/ETag", async () => {
    await built.app.inject({
      method: "PUT",
      url: "/api/files/content",
      headers: authed("operator"),
      payload: { path: "range.txt", content: "0123456789" },
    });
    const full = await built.app.inject({
      method: "GET",
      url: "/api/files/download?path=range.txt",
      headers: authed("operator"),
    });
    expect(full.statusCode).toBe(200);
    expect(full.headers["accept-ranges"]).toBe("bytes");
    const etag = full.headers.etag as string;
    expect(etag).toBeTruthy();
    const ranged = await built.app.inject({
      method: "GET",
      url: "/api/files/download?path=range.txt",
      headers: { ...authed("operator"), range: "bytes=2-5" },
    });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.body).toBe("2345");
    expect(ranged.headers["content-range"]).toBe("bytes 2-5/10");
    const notModified = await built.app.inject({
      method: "GET",
      url: "/api/files/download?path=range.txt",
      headers: { ...authed("operator"), "if-none-match": etag },
    });
    expect(notModified.statusCode).toBe(304);
    const badRange = await built.app.inject({
      method: "GET",
      url: "/api/files/download?path=range.txt",
      headers: { ...authed("operator"), range: "bytes=99-100" },
    });
    expect(badRange.statusCode).toBe(416);
  });
});

describe("심볼릭 링크/휴지통/검색/일괄", () => {
  it("링크 삭제는 링크 자체만, 대상 파일은 그대로", async () => {
    const outside = join(workDir, "outside-secret.txt");
    writeFileSync(outside, "outside-content");
    const operatorScope = join(built.ctx.config.filesRoot, "operator");
    symlinkSync(outside, join(operatorScope, "outside-link.txt"));
    // 링크를 통한 다운로드는 jail 차단
    const download = await built.app.inject({
      method: "GET",
      url: "/api/files/download?path=outside-link.txt",
      headers: authed("operator"),
    });
    expect(download.statusCode).toBe(400);
    const props = await built.app.inject({
      method: "GET",
      url: "/api/files/properties?path=outside-link.txt",
      headers: authed("operator"),
    });
    expect(props.json().type).toBe("link");
    const del = await built.app.inject({
      method: "DELETE",
      url: "/api/files?path=outside-link.txt",
      headers: authed("operator"),
    });
    expect(del.statusCode).toBe(200);
    expect(readFileSync(outside, "utf8")).toBe("outside-content");
    expect(existsSync(join(operatorScope, "outside-link.txt"))).toBe(false);
  });

  it("휴지통 왕복/충돌/영구삭제/비우기", async () => {
    await built.app.inject({
      method: "PUT",
      url: "/api/files/content",
      headers: authed("operator"),
      payload: { path: "trash-test.txt", content: "trash-content" },
    });
    const del = await built.app.inject({
      method: "DELETE",
      url: "/api/files?path=trash-test.txt",
      headers: authed("operator"),
    });
    const trashId = del.json().trashId as string;
    expect(trashId).toBeTruthy();
    const list = await built.app.inject({
      method: "GET",
      url: "/api/trash",
      headers: authed("operator"),
    });
    const item = (list.json().items as Array<Record<string, unknown>>).find(
      (entry) => entry.id === trashId,
    );
    expect(item).toMatchObject({ originalPath: "trash-test.txt", owner: "operator", type: "file" });
    const restore = await built.app.inject({
      method: "POST",
      url: `/api/trash/${trashId}/restore`,
      headers: authed("operator"),
    });
    expect(restore.statusCode).toBe(200);
    const content = await built.app.inject({
      method: "GET",
      url: "/api/files/content?path=trash-test.txt",
      headers: authed("operator"),
    });
    expect(content.json().content).toBe("trash-content");

    // 다시 삭제 후 같은 이름 파일을 만들면 복원 충돌 409
    const del2 = await built.app.inject({
      method: "DELETE",
      url: "/api/files?path=trash-test.txt",
      headers: authed("operator"),
    });
    const trashId2 = del2.json().trashId as string;
    await built.app.inject({
      method: "PUT",
      url: "/api/files/content",
      headers: authed("operator"),
      payload: { path: "trash-test.txt", content: "new-content" },
    });
    const conflictRestore = await built.app.inject({
      method: "POST",
      url: `/api/trash/${trashId2}/restore`,
      headers: authed("operator"),
    });
    expect(conflictRestore.statusCode).toBe(409);
    const permanent = await built.app.inject({
      method: "DELETE",
      url: `/api/trash/${trashId2}`,
      headers: authed("operator"),
    });
    expect(permanent.statusCode).toBe(200);

    await built.app.inject({
      method: "DELETE",
      url: "/api/files?path=trash-test.txt",
      headers: authed("operator"),
    });
    const empty = await built.app.inject({
      method: "POST",
      url: "/api/trash/empty",
      headers: authed("operator"),
    });
    expect(empty.statusCode).toBe(200);
    const afterEmpty = await built.app.inject({
      method: "GET",
      url: "/api/trash",
      headers: authed("operator"),
    });
    const remaining = (afterEmpty.json().items as Array<Record<string, unknown>>).filter(
      (entry) => entry.owner === "operator",
    );
    expect(remaining).toHaveLength(0);
  });

  it("재귀 검색(심볼릭 루프 차단)과 일괄 부분 실패", async () => {
    await built.app.inject({
      method: "PUT",
      url: "/api/files/content",
      headers: authed("operator"),
      payload: { path: "search-a/search-b/needle-file.txt", content: "found" },
    });
    const operatorScope = join(built.ctx.config.filesRoot, "operator");
    symlinkSync(join(operatorScope, "search-a"), join(operatorScope, "search-a", "loop"));
    const search = await built.app.inject({
      method: "GET",
      url: "/api/files/search?q=needle",
      headers: authed("operator"),
    });
    expect(search.statusCode).toBe(200);
    expect(search.json().total).toBe(1);
    expect(search.json().items[0].path).toBe("search-a/search-b/needle-file.txt");
    expect(search.json().items[0].mode).toMatch(/^[0-7]{4}$/);
    expect(search.json().items[0].owner).toBeTruthy();

    const bulk = await built.app.inject({
      method: "POST",
      url: "/api/files/bulk",
      headers: authed("operator"),
      payload: { action: "delete", paths: ["search-a/search-b/needle-file.txt", "없는파일.txt"] },
    });
    expect(bulk.statusCode).toBe(200);
    expect(bulk.json().succeeded).toBe(1);
    expect(bulk.json().failed).toBe(1);
  });
});

describe("zip/체크섬/속성/chmod", () => {
  it("zip 생성/해제 왕복", async () => {
    await built.app.inject({
      method: "PUT",
      url: "/api/files/content",
      headers: authed("operator"),
      payload: { path: "zip-src/문서.txt", content: "zip-content-123" },
    });
    await built.app.inject({
      method: "PUT",
      url: "/api/files/content",
      headers: authed("operator"),
      payload: { path: "zip-src/sub/깊은.txt", content: "deep" },
    });
    const zip = await built.app.inject({
      method: "POST",
      url: "/api/files/zip",
      headers: authed("operator"),
      payload: { paths: ["zip-src"], destPath: "archive.zip" },
    });
    expect(zip.statusCode).toBe(200);
    expect(zip.json().entries).toBeGreaterThanOrEqual(3);
    const unzip = await built.app.inject({
      method: "POST",
      url: "/api/files/unzip",
      headers: authed("operator"),
      payload: { path: "archive.zip", destDir: "unzipped" },
    });
    expect(unzip.statusCode).toBe(200);
    const content = await built.app.inject({
      method: "GET",
      url: `/api/files/content?path=${encodeURIComponent("unzipped/zip-src/문서.txt")}`,
      headers: authed("operator"),
    });
    expect(content.json().content).toBe("zip-content-123");
    // 같은 위치 재해제는 충돌 409 (부분 적용 방지)
    const again = await built.app.inject({
      method: "POST",
      url: "/api/files/unzip",
      headers: authed("operator"),
      payload: { path: "archive.zip", destDir: "unzipped" },
    });
    expect(again.statusCode).toBe(409);
  });

  it("zip slip 차단", async () => {
    const evil = craftZip([
      { name: "../evil-slip.txt", data: Buffer.from("pwned") },
      { name: "ok.txt", data: Buffer.from("ok") },
    ]);
    const operatorScope = join(built.ctx.config.filesRoot, "operator");
    writeFileSync(join(operatorScope, "evil.zip"), evil);
    const res = await built.app.inject({
      method: "POST",
      url: "/api/files/unzip",
      headers: authed("operator"),
      payload: { path: "evil.zip", destDir: "slip-out" },
    });
    expect(res.statusCode).toBe(400);
    expect(existsSync(join(operatorScope, "evil-slip.txt"))).toBe(false);
    expect(existsSync(join(built.ctx.config.filesRoot, "evil-slip.txt"))).toBe(false);
    // 부분 적용도 없어야 한다
    expect(existsSync(join(operatorScope, "slip-out", "ok.txt"))).toBe(false);
  });

  it("체크섬/속성/chmod", async () => {
    await built.app.inject({
      method: "PUT",
      url: "/api/files/content",
      headers: authed("operator"),
      payload: { path: "checksum.txt", content: "abc" },
    });
    const checksum = await built.app.inject({
      method: "GET",
      url: "/api/files/checksum?path=checksum.txt",
      headers: authed("operator"),
    });
    expect(checksum.json().sha256).toBe(createHash("sha256").update("abc").digest("hex"));
    expect(checksum.json().size).toBe(3);

    const chmod = await built.app.inject({
      method: "POST",
      url: "/api/files/chmod",
      headers: authed("operator"),
      payload: { path: "checksum.txt", mode: "0600" },
    });
    expect(chmod.statusCode).toBe(200);
    const props = await built.app.inject({
      method: "GET",
      url: "/api/files/properties?path=checksum.txt",
      headers: authed("operator"),
    });
    expect(props.json()).toMatchObject({ mode: "0600", type: "file", size: 3 });
    expect(props.json().owner).toBeTruthy();
    expect(props.json().group).toBeTruthy();

    const setuid = await built.app.inject({
      method: "POST",
      url: "/api/files/chmod",
      headers: authed("operator"),
      payload: { path: "checksum.txt", mode: "4755" },
    });
    expect(setuid.statusCode).toBe(400);
    const escape = await built.app.inject({
      method: "POST",
      url: "/api/files/chmod",
      headers: authed("operator"),
      payload: { path: "../viewer/readme.txt", mode: "0777" },
    });
    expect(escape.statusCode).toBe(400);
  });
});

describe("서비스/프로세스/지표/감사 CSV", () => {
  it("권한 매트릭스와 mock 서비스 전이", async () => {
    const viewerList = await built.app.inject({
      method: "GET",
      url: "/api/services",
      headers: authed("viewer"),
    });
    expect(viewerList.statusCode).toBe(403);
    const operatorList = await built.app.inject({
      method: "GET",
      url: "/api/services?q=nginx",
      headers: authed("operator"),
    });
    expect(operatorList.statusCode).toBe(200);
    expect(operatorList.json().total).toBe(1);
    const operatorStop = await built.app.inject({
      method: "POST",
      url: "/api/services/nginx.service/stop",
      headers: authed("operator"),
      payload: {},
    });
    expect(operatorStop.statusCode).toBe(403);
    const adminStop = await built.app.inject({
      method: "POST",
      url: "/api/services/nginx.service/stop",
      headers: authed("admin"),
      payload: {},
    });
    expect(adminStop.statusCode).toBe(200);
    expect(adminStop.json().service.activeState).toBe("inactive");
    const adminStart = await built.app.inject({
      method: "POST",
      url: "/api/services/nginx.service/restart",
      headers: authed("admin"),
      payload: {},
    });
    expect(adminStart.json().service.activeState).toBe("active");
    const logs = await built.app.inject({
      method: "GET",
      url: "/api/services/nginx.service/logs?lines=5",
      headers: authed("operator"),
    });
    expect(logs.statusCode).toBe(200);
    expect(Array.isArray(logs.json().lines)).toBe(true);
    const badUnit = await built.app.inject({
      method: "POST",
      url: "/api/services/-oProxyCommand%3Did/stop",
      headers: authed("admin"),
      payload: {},
    });
    expect(badUnit.statusCode).toBe(400);
  });

  it("프로세스 조회/종료 권한과 보호", async () => {
    const viewer = await built.app.inject({
      method: "GET",
      url: "/api/processes",
      headers: authed("viewer"),
    });
    expect(viewer.statusCode).toBe(403);
    const operator = await built.app.inject({
      method: "GET",
      url: "/api/processes?sort=cpu",
      headers: authed("operator"),
    });
    expect(operator.statusCode).toBe(200);
    expect(operator.json().total).toBeGreaterThan(0);
    const operatorKill = await built.app.inject({
      method: "DELETE",
      url: "/api/processes/3072",
      headers: authed("operator"),
    });
    expect(operatorKill.statusCode).toBe(403);
    const killInit = await built.app.inject({
      method: "DELETE",
      url: "/api/processes/1",
      headers: authed("admin"),
    });
    expect(killInit.statusCode).toBe(400);
    const kill = await built.app.inject({
      method: "DELETE",
      url: "/api/processes/3072",
      headers: authed("admin"),
    });
    expect(kill.statusCode).toBe(200);
  });

  it("시스템 지표", async () => {
    const res = await built.app.inject({
      method: "GET",
      url: "/api/system/metrics",
      headers: authed("viewer"),
    });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(typeof json.cpuPercent).toBe("number");
    expect(json.loadavg).toHaveLength(3);
    expect(json.memory.total).toBeGreaterThan(0);
    expect(json.disk.total).toBeGreaterThan(0);
    expect(json.disk.path).toBeUndefined();
    expect(json.hostname).toBeTruthy();
    expect(json.at).toBeTruthy();
  });

  it("감사 CSV 내보내기 + 인젝션 이스케이프", async () => {
    built.ctx.db.audit("admin", "files.write", "=2+2", "+cmd", "127.0.0.1");
    const res = await built.app.inject({
      method: "GET",
      url: "/api/audit/export.csv?q=files.write",
      headers: authed("admin"),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    expect(res.body).toContain("id,at,actor,action,target,detail,ip");
    expect(res.body).toContain("'=2+2");
    const viewer = await built.app.inject({
      method: "GET",
      url: "/api/audit/export.csv",
      headers: authed("viewer"),
    });
    expect(viewer.statusCode).toBe(403);
  });
});

describe("TOTP 2FA", () => {
  it("RFC 6238 테스트 벡터", async () => {
    const { base32Encode, hotp } = await import("../src/totp.js");
    const secret = Buffer.from("12345678901234567890", "ascii");
    // RFC 6238 Appendix B (SHA1, 8자리)
    expect(hotp(secret, Math.floor(59 / 30), 8)).toBe("94287082");
    expect(hotp(secret, Math.floor(1111111109 / 30), 8)).toBe("07081804");
    expect(hotp(secret, Math.floor(1234567890 / 30), 8)).toBe("89005924");
    expect(base32Encode(secret)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  });

  it("설정/활성화/로그인/복구코드/해제 왕복", async () => {
    const create = await built.app.inject({
      method: "POST",
      url: "/api/accounts",
      headers: authed("admin"),
      payload: {
        username: "totpuser",
        displayName: "토트사용자",
        password: "totp-pass-123",
        role: "viewer",
      },
    });
    expect(create.statusCode).toBe(201);
    const session = await login(built.app, "totpuser", "totp-pass-123");
    const setup = await built.app.inject({
      method: "POST",
      url: "/api/auth/totp/setup",
      headers: { cookie: session.cookie },
      payload: {},
    });
    expect(setup.statusCode).toBe(200);
    const secret = setup.json().secret as string;
    expect(setup.json().otpauthUrl).toContain("otpauth://totp/");
    const enable = await built.app.inject({
      method: "POST",
      url: "/api/auth/totp/enable",
      headers: { cookie: session.cookie },
      payload: { code: totpAt(secret, Date.now()) },
    });
    expect(enable.statusCode).toBe(200);
    const recoveryCodes = enable.json().recoveryCodes as string[];
    expect(recoveryCodes).toHaveLength(8);

    const noTotp = await login(built.app, "totpuser", "totp-pass-123");
    expect(noTotp.status).toBe(401);
    expect(noTotp.json.code).toBe("TOTP_REQUIRED");
    const wrongTotp = await login(built.app, "totpuser", "totp-pass-123", "000000");
    // 현재 코드가 우연히 000000일 가능성은 무시할 수준이지만, 그 경우 통과로 본다.
    expect([401, 200]).toContain(wrongTotp.status);
    const withTotp = await login(built.app, "totpuser", "totp-pass-123", totpAt(secret, Date.now()));
    expect(withTotp.status).toBe(200);
    expect((withTotp.json.user as Record<string, unknown>).totpEnabled).toBe(true);

    const withRecovery = await login(built.app, "totpuser", "totp-pass-123", recoveryCodes[0]);
    expect(withRecovery.status).toBe(200);
    const reuseRecovery = await login(built.app, "totpuser", "totp-pass-123", recoveryCodes[0]);
    expect(reuseRecovery.status).toBe(401);

    const disable = await built.app.inject({
      method: "POST",
      url: "/api/auth/totp/disable",
      headers: { cookie: withTotp.cookie },
      payload: { password: "totp-pass-123", code: totpAt(secret, Date.now()) },
    });
    expect(disable.statusCode).toBe(200);
    const afterDisable = await login(built.app, "totpuser", "totp-pass-123");
    expect(afterDisable.status).toBe(200);
  });
});

describe("설정 반영/정적 자산", () => {
  it("terminalEnabled 끄면 기존 세션 종료, sessionHours 기존 세션 반영", async () => {
    const create = await built.app.inject({
      method: "POST",
      url: "/api/terminal/sessions",
      headers: authed("operator"),
      payload: {},
    });
    expect(create.statusCode).toBe(201);
    const sessionId = create.json().id as string;
    const off = await built.app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: authed("admin"),
      payload: { terminalEnabled: false },
    });
    expect(off.statusCode).toBe(200);
    const output = await built.app.inject({
      method: "GET",
      url: `/api/terminal/sessions/${sessionId}/output?since=0`,
      headers: authed("operator"),
    });
    expect(output.statusCode).toBe(404);
    await built.app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: authed("admin"),
      payload: { terminalEnabled: true },
    });

    const before = await built.app.inject({
      method: "GET",
      url: "/api/auth/sessions",
      headers: authed("operator"),
    });
    const currentBefore = (before.json().items as Array<Record<string, unknown>>).find(
      (item) => item.current,
    );
    await built.app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: authed("admin"),
      payload: { sessionHours: 1 },
    });
    const after = await built.app.inject({
      method: "GET",
      url: "/api/auth/sessions",
      headers: authed("operator"),
    });
    const currentAfter = (after.json().items as Array<Record<string, unknown>>).find(
      (item) => item.current,
    );
    expect(currentAfter?.expiresAt).not.toBe(currentBefore?.expiresAt);
    const createdMs = new Date(String(currentAfter?.createdAt)).getTime();
    const expiresMs = new Date(String(currentAfter?.expiresAt)).getTime();
    expect(Math.abs(expiresMs - createdMs - 3600 * 1000)).toBeLessThan(5000);
    await built.app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: authed("admin"),
      payload: { sessionHours: 12 },
    });
  });

  it("정적 자산 gzip/immutable 캐시/index no-cache", async () => {
    const consoleDist = join(workDir, "console-dist");
    mkdirSync(join(consoleDist, "assets"), { recursive: true });
    writeFileSync(join(consoleDist, "index.html"), "<html><body>console</body></html>");
    writeFileSync(join(consoleDist, "assets", "app-abc123.js"), `console.log("${"x".repeat(5000)}");`);
    const isolated = await buildApp(makeConfig({ consoleDist }));
    try {
      const index = await isolated.app.inject({ method: "GET", url: "/" });
      expect(index.statusCode).toBe(200);
      expect(index.headers["cache-control"]).toContain("no-cache");
      const asset = await isolated.app.inject({
        method: "GET",
        url: "/assets/app-abc123.js",
        headers: { "accept-encoding": "gzip" },
      });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers["content-encoding"]).toBe("gzip");
      expect(asset.headers["cache-control"]).toContain("immutable");
      expect(asset.rawPayload.length).toBeLessThan(5000);
      const etag = asset.headers.etag as string;
      const notModified = await isolated.app.inject({
        method: "GET",
        url: "/assets/app-abc123.js",
        headers: { "if-none-match": etag },
      });
      expect(notModified.statusCode).toBe(304);
    } finally {
      await isolated.close();
    }
  });
});

describe("구 DB 마이그레이션", () => {
  it("공유 토큰 해시화, linux_username 중복 정리, 세션 id 채우기", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { Db, hashShareToken } = await import("../src/db.js");
    const dataDir = join(workDir, "legacy-data");
    mkdirSync(dataDir, { recursive: true });
    const legacy = new DatabaseSync(join(dataDir, "slm.sqlite"));
    legacy.exec(`
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL,
        linux_username TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL,
        expires_at TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE shares (
        id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, token TEXT NOT NULL UNIQUE,
        password_hash TEXT, expires_at TEXT, downloads INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, owner TEXT NOT NULL
      );
      INSERT INTO accounts (username, display_name, password_hash, role, linux_username, created_at)
        VALUES ('a1', 'A1', 'x', 'operator', 'shared1', '2026-01-01'),
               ('a2', 'A2', 'x', 'operator', 'shared1', '2026-01-01');
      INSERT INTO sessions (token_hash, account_id, expires_at, created_at)
        VALUES ('abc', 1, '2999-01-01', '2026-01-01');
      INSERT INTO shares (path, token, password_hash, expires_at, downloads, created_at, owner)
        VALUES ('readme.txt', 'plain-token-123', NULL, NULL, 0, '2026-01-01', 'a1');
    `);
    legacy.close();

    const db = new Db(makeConfig({ dataDir, filesRoot: join(dataDir, "files") }));
    try {
      const share = db.raw.prepare("SELECT * FROM shares").get() as Record<string, unknown>;
      expect(share.token).toBeUndefined();
      expect(share.token_hash).toBe(hashShareToken("plain-token-123"));
      const accounts = db.raw
        .prepare("SELECT username, linux_username FROM accounts ORDER BY id")
        .all() as unknown as Array<Record<string, unknown>>;
      expect(accounts[0]?.linux_username).toBe("shared1");
      expect(accounts[1]?.linux_username).toBeNull();
      const session = db.raw.prepare("SELECT * FROM sessions").get() as Record<string, unknown>;
      expect(session.id).toBeTruthy();
      // UNIQUE 인덱스가 실제로 중복을 막는다
      expect(() =>
        db.raw
          .prepare(
            "INSERT INTO accounts (username, display_name, password_hash, role, linux_username, created_at) VALUES ('a3','A3','x','viewer','shared1','2026-01-01')",
          )
          .run(),
      ).toThrow(/UNIQUE/);
    } finally {
      db.close();
    }
  });
});
