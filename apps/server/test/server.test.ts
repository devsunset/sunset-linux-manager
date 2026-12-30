import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { buildApp, type BuiltApp } from "../src/app.js";
import { checkRootPolicy, type ServerConfig } from "../src/config.js";
import { resolveInScope } from "../src/files.js";

const AGENT_TOKEN = "server-test-token";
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

function makeConfig(overrides: Partial<ServerConfig>): ServerConfig {
  const dataDir = join(workDir, `data-${Math.random().toString(36).slice(2, 8)}`);
  return {
    port: 0,
    host: "127.0.0.1",
    dataDir,
    filesRoot: join(dataDir, "files"),
    agentSocket: join(workDir, "unused.sock"),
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

async function login(username: string, password: string): Promise<string> {
  const res = await built.app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username, password },
  });
  expect(res.statusCode, `login ${username}`).toBe(200);
  const setCookie = res.headers["set-cookie"];
  const header = Array.isArray(setCookie) ? setCookie[0] : String(setCookie);
  const cookie = header.split(";")[0];
  cookies[username] = cookie;
  return cookie;
}

function authed(username: string): { cookie: string } {
  return { cookie: cookies[username] };
}

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "slm-server-test-"));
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
  built = await buildApp(makeConfig({ agentTcpUrl: `http://127.0.0.1:${agentPort}` }));
  await login("admin", "admin1234!");
  await login("operator", "operator1234!");
  await login("viewer", "viewer1234!");
});

afterAll(async () => {
  await built?.close();
  agentProcess?.kill("SIGTERM");
  rmSync(workDir, { recursive: true, force: true });
});

describe("root 실행 거부 정책", () => {
  it("uid 0 + ALLOW_ROOT 없음 -> 거부, ALLOW_ROOT=1 -> 경고와 함께 허용", () => {
    const denied = checkRootPolicy({ uid: 0, allowRoot: undefined });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.message).toContain("root로 실행할 수 없습니다");
    const allowed = checkRootPolicy({ uid: 0, allowRoot: "1" });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) expect(allowed.warning).toContain("경고");
    expect(checkRootPolicy({ uid: 1000, allowRoot: undefined }).ok).toBe(true);
    expect(checkRootPolicy({ uid: undefined, allowRoot: undefined }).ok).toBe(true);
  });
});

describe("파일 jail", () => {
  it("../ 탈출과 심볼릭 링크 탈출 차단", () => {
    const scope = join(workDir, "jail-scope");
    const outside = join(workDir, "jail-outside");
    mkdirSync(join(scope, "문서"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(outside, join(scope, "탈출링크"));
    symlinkSync(join(scope, "문서"), join(scope, "내부링크"));

    expect(resolveInScope(scope, "문서")).toContain("문서");
    expect(resolveInScope(scope, "")).toBeTruthy();
    expect(() => resolveInScope(scope, "../jail-outside/secret.txt")).toThrow();
    expect(() => resolveInScope(scope, "문서/../../jail-outside")).toThrow();
    expect(() => resolveInScope(scope, "탈출링크/secret.txt")).toThrow();
    expect(() => resolveInScope(scope, "탈출링크/new-file.txt")).toThrow();
    expect(resolveInScope(scope, "내부링크/새파일.txt")).toContain("새파일.txt");
  });
});

describe("인증/권한", () => {
  it("미인증 401, 잘못된 비밀번호 401", async () => {
    const me = await built.app.inject({ method: "GET", url: "/api/auth/me" });
    expect(me.statusCode).toBe(401);
    const bad = await built.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "wrong-password" },
    });
    expect(bad.statusCode).toBe(401);
  });

  it("me: 역할별 권한과 에이전트 상태", async () => {
    const adminMe = await built.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: authed("admin"),
    });
    const adminJson = adminMe.json();
    expect(adminJson.user.role).toBe("admin");
    expect(adminJson.user.linuxUsername).toBe("demo");
    expect(adminJson.user.permissions).toContain("accounts.write");
    expect(adminJson.agent).toMatchObject({ mode: "mock", ok: true });

    const viewerMe = await built.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: authed("viewer"),
    });
    expect(viewerMe.json().user.permissions).not.toContain("files.write");
  });

  it("권한 없는 API 403 (viewer/operator)", async () => {
    const cases: Array<[string, string, string, unknown?]> = [
      ["viewer", "POST", "/api/files/mkdir", { path: "새폴더" }],
      ["viewer", "POST", "/api/shares", { path: "readme.txt" }],
      ["viewer", "POST", "/api/terminal/sessions", {}],
      ["viewer", "GET", "/api/audit"],
      ["viewer", "PUT", "/api/settings", { siteName: "x" }],
      ["operator", "POST", "/api/linux-users", { username: "mallory", shell: "/bin/bash", groups: [] }],
      ["operator", "POST", "/api/linux-groups", { name: "mallory" }],
      ["operator", "GET", "/api/accounts"],
      ["operator", "GET", "/api/audit"],
    ];
    for (const [user, method, url, payload] of cases) {
      const res = await built.app.inject({
        method: method as "GET",
        url,
        headers: authed(user),
        payload: payload as Record<string, unknown> | undefined,
      });
      expect(res.statusCode, `${user} ${method} ${url}`).toBe(403);
      expect(res.json().code).toBe("FORBIDDEN");
    }
  });

  it("로그인 실패 횟수 제한", async () => {
    let lastStatus = 0;
    for (let i = 0; i < 11; i++) {
      const res = await built.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "nosuchuser", password: "whatever123" },
      });
      lastStatus = res.statusCode;
    }
    expect(lastStatus).toBe(429);
  });
});

describe("파일 CRUD/검색/정렬/페이지", () => {
  it("operator 범위 안에서 CRUD 왕복", async () => {
    const op = authed("operator");
    const mkdirRes = await built.app.inject({
      method: "POST",
      url: "/api/files/mkdir",
      headers: op,
      payload: { path: "작업폴더" },
    });
    expect(mkdirRes.statusCode).toBe(200);

    const put = await built.app.inject({
      method: "PUT",
      url: "/api/files/content",
      headers: op,
      payload: { path: "작업폴더/메모.txt", content: "안녕하세요 SUNSET" },
    });
    expect(put.statusCode).toBe(200);
    await built.app.inject({
      method: "PUT",
      url: "/api/files/content",
      headers: op,
      payload: { path: "작업폴더/긴파일.txt", content: "x".repeat(500) },
    });

    const list = await built.app.inject({
      method: "GET",
      url: `/api/files?path=${encodeURIComponent("작업폴더")}&sort=size&order=desc`,
      headers: op,
    });
    const listJson = list.json();
    expect(listJson.total).toBe(2);
    expect(listJson.items[0].name).toBe("긴파일.txt");
    expect(listJson.parent).toBe("");

    const search = await built.app.inject({
      method: "GET",
      url: `/api/files?path=${encodeURIComponent("작업폴더")}&q=${encodeURIComponent("메모")}`,
      headers: op,
    });
    expect(search.json().total).toBe(1);

    const page = await built.app.inject({
      method: "GET",
      url: `/api/files?path=${encodeURIComponent("작업폴더")}&page=2&pageSize=1&sort=name`,
      headers: op,
    });
    expect(page.json().items).toHaveLength(1);
    expect(page.json().total).toBe(2);

    const content = await built.app.inject({
      method: "GET",
      url: `/api/files/content?path=${encodeURIComponent("작업폴더/메모.txt")}`,
      headers: op,
    });
    expect(content.json().content).toBe("안녕하세요 SUNSET");

    const copy = await built.app.inject({
      method: "POST",
      url: "/api/files/copy",
      headers: op,
      payload: { from: "작업폴더/메모.txt", to: "작업폴더/메모-복사.txt" },
    });
    expect(copy.statusCode).toBe(200);
    const rename = await built.app.inject({
      method: "POST",
      url: "/api/files/rename",
      headers: op,
      payload: { from: "작업폴더/메모-복사.txt", to: "작업폴더/메모2.txt" },
    });
    expect(rename.statusCode).toBe(200);
    const move = await built.app.inject({
      method: "POST",
      url: "/api/files/move",
      headers: op,
      payload: { from: "작업폴더/메모2.txt", to: "메모-이동.txt" },
    });
    expect(move.statusCode).toBe(200);

    const download = await built.app.inject({
      method: "GET",
      url: `/api/files/download?path=${encodeURIComponent("메모-이동.txt")}`,
      headers: op,
    });
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe("안녕하세요 SUNSET");

    const folderDownload = await built.app.inject({
      method: "GET",
      url: `/api/files/download?path=${encodeURIComponent("작업폴더")}`,
      headers: op,
    });
    // 폴더 다운로드는 zip 스트림으로 내려온다.
    expect(folderDownload.statusCode).toBe(200);
    expect(folderDownload.headers["content-type"]).toContain("application/zip");
    expect(folderDownload.rawPayload.subarray(0, 2).toString()).toBe("PK");

    const del = await built.app.inject({
      method: "DELETE",
      url: `/api/files?path=${encodeURIComponent("메모-이동.txt")}`,
      headers: op,
    });
    expect(del.statusCode).toBe(200);
  });

  it("업로드 (multipart) + 파일명 sanitize", async () => {
    const boundary = "----slmtestboundary";
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="../../evil.txt"\r\nContent-Type: text/plain\r\n\r\n`,
      ),
      Buffer.from("uploaded-content"),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await built.app.inject({
      method: "POST",
      url: "/api/files/upload?path=",
      headers: { ...authed("operator"), "content-type": `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().name).toBe("evil.txt");
    const content = await built.app.inject({
      method: "GET",
      url: "/api/files/content?path=evil.txt",
      headers: authed("operator"),
    });
    expect(content.json().content).toBe("uploaded-content");
    // 범위 밖(파일 루트)에 evil.txt가 생기지 않았다.
    expect(existsSync(join(built.ctx.config.filesRoot, "evil.txt"))).toBe(false);
  });

  it("범위 탈출 시도 차단 (viewer가 다른 범위 접근)", async () => {
    const escape = await built.app.inject({
      method: "GET",
      url: `/api/files?path=${encodeURIComponent("../operator")}`,
      headers: authed("viewer"),
    });
    expect(escape.statusCode).toBe(400);
    const otherScope = await built.app.inject({
      method: "GET",
      url: "/api/files/content?path=operator/readme.txt",
      headers: authed("viewer"),
    });
    expect(otherScope.statusCode).toBe(404);
    // admin은 전체를 본다.
    const adminList = await built.app.inject({
      method: "GET",
      url: "/api/files?path=",
      headers: authed("admin"),
    });
    const names = adminList.json().items.map((i: { name: string }) => i.name);
    expect(names).toEqual(expect.arrayContaining(["admin", "operator", "viewer", "readme.txt"]));
  });
});

describe("공유 링크", () => {
  it("비밀번호/만료/다운로드 카운트", async () => {
    const create = await built.app.inject({
      method: "POST",
      url: "/api/shares",
      headers: authed("operator"),
      payload: { path: "readme.txt", expiresInDays: 3, password: "share-pass-1" },
    });
    expect(create.statusCode).toBe(201);
    const share = create.json().share;
    expect(share.hasPassword).toBe(true);
    expect(share.url).toBe(`/s/${share.token}`);

    const page = await built.app.inject({ method: "GET", url: share.url });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("다운로드");
    expect(page.body).toContain('type="password"');

    const wrong = await built.app.inject({
      method: "POST",
      url: `${share.url}/download`,
      payload: { password: "wrong" },
    });
    expect(wrong.statusCode).toBe(401);

    const ok = await built.app.inject({
      method: "POST",
      url: `${share.url}/download`,
      payload: { password: "share-pass-1" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain("운영자 파일 공간");

    const list = await built.app.inject({
      method: "GET",
      url: "/api/shares",
      headers: authed("operator"),
    });
    const found = list.json().items.find((s: { id: number }) => s.id === share.id);
    expect(found.downloads).toBe(1);

    // 만료 처리
    built.ctx.db.raw
      .prepare("UPDATE shares SET expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), share.id);
    const expiredPage = await built.app.inject({ method: "GET", url: share.url });
    expect(expiredPage.statusCode).toBe(410);
    const expiredDownload = await built.app.inject({
      method: "POST",
      url: `${share.url}/download`,
      payload: { password: "share-pass-1" },
    });
    expect(expiredDownload.statusCode).toBe(410);

    const del = await built.app.inject({
      method: "DELETE",
      url: `/api/shares/${share.id}`,
      headers: authed("operator"),
    });
    expect(del.statusCode).toBe(200);
  });
});

describe("리눅스 사용자/그룹 (에이전트 경유)", () => {
  it("admin CRUD 왕복 + viewer 조회", async () => {
    const create = await built.app.inject({
      method: "POST",
      url: "/api/linux-users",
      headers: authed("admin"),
      payload: { username: "carol", password: "carol-pass-123", shell: "/bin/bash", groups: ["developers"] },
    });
    expect(create.statusCode).toBe(201);
    expect(create.json().user.home).toBe("/home/carol");
    expect(JSON.stringify(create.json())).not.toContain("carol-pass-123");

    const list = await built.app.inject({
      method: "GET",
      url: "/api/linux-users?q=carol",
      headers: authed("viewer"),
    });
    expect(list.json().total).toBe(1);

    const patch = await built.app.inject({
      method: "PATCH",
      url: "/api/linux-users/carol",
      headers: authed("admin"),
      payload: { locked: true },
    });
    expect(patch.json().user.locked).toBe(true);

    const group = await built.app.inject({
      method: "POST",
      url: "/api/linux-groups",
      headers: authed("admin"),
      payload: { name: "teamcarol" },
    });
    expect(group.statusCode).toBe(201);
    const member = await built.app.inject({
      method: "POST",
      url: "/api/linux-groups/teamcarol/members",
      headers: authed("admin"),
      payload: { username: "carol" },
    });
    expect(member.json().group.members).toContain("carol");
    const unmember = await built.app.inject({
      method: "DELETE",
      url: "/api/linux-groups/teamcarol/members/carol",
      headers: authed("admin"),
    });
    expect(unmember.json().group.members).not.toContain("carol");

    const reserved = await built.app.inject({
      method: "POST",
      url: "/api/linux-users",
      headers: authed("admin"),
      payload: { username: "root", shell: "/bin/bash", groups: [] },
    });
    expect(reserved.statusCode).toBe(400);

    expect(
      (await built.app.inject({ method: "DELETE", url: "/api/linux-groups/teamcarol", headers: authed("admin") }))
        .statusCode,
    ).toBe(200);
    expect(
      (await built.app.inject({ method: "DELETE", url: "/api/linux-users/carol", headers: authed("admin") }))
        .statusCode,
    ).toBe(200);
  });

  it("대시보드 카운트/시스템 정보", async () => {
    const res = await built.app.inject({
      method: "GET",
      url: "/api/dashboard",
      headers: authed("viewer"),
    });
    const json = res.json();
    expect(json.agent).toMatchObject({ mode: "mock", ok: true });
    expect(json.counts.linuxUsers).toBeGreaterThanOrEqual(3);
    expect(json.system.hostname).toBeTruthy();
    expect(json.system.disk.total).toBeGreaterThan(0);
    expect(json.system.disk.path).toBeUndefined();
    // viewer는 audit.read/files.share가 없어 감사/공유 카운트가 노출되지 않는다.
    expect(json.recentAudit).toBeUndefined();
    expect(json.counts.auditToday).toBeUndefined();
    expect(json.counts.shares).toBeUndefined();
  });
});

describe("터미널 프록시", () => {
  it("operator echo 왕복, 다른 사용자 세션 접근 차단", async () => {
    const create = await built.app.inject({
      method: "POST",
      url: "/api/terminal/sessions",
      headers: authed("operator"),
      payload: {},
    });
    expect(create.statusCode).toBe(201);
    expect(create.json().username).toBe("operator1");
    const id = create.json().id as string;

    const foreign = await built.app.inject({
      method: "GET",
      url: `/api/terminal/sessions/${id}/output?since=0`,
      headers: authed("admin"),
    });
    expect(foreign.statusCode).toBe(404);

    await built.app.inject({
      method: "POST",
      url: `/api/terminal/sessions/${id}/input`,
      headers: authed("operator"),
      payload: { data: "echo via-server-proxy\n" },
    });
    let output = "";
    let next = 0;
    for (let attempt = 0; attempt < 50 && !output.includes("via-server-proxy"); attempt++) {
      const res = await built.app.inject({
        method: "GET",
        url: `/api/terminal/sessions/${id}/output?since=${next}`,
        headers: authed("operator"),
      });
      output += String(res.json().data ?? "");
      next = Number(res.json().next ?? next);
      if (!output.includes("via-server-proxy")) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    expect(output).toContain("via-server-proxy");
    const close = await built.app.inject({
      method: "DELETE",
      url: `/api/terminal/sessions/${id}`,
      headers: authed("operator"),
    });
    expect(close.statusCode).toBe(200);
  });

  it("설정에서 터미널 끄면 403, 켜면 복구", async () => {
    const off = await built.app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: authed("admin"),
      payload: { terminalEnabled: false },
    });
    expect(off.json().settings.terminalEnabled).toBe(false);
    const blocked = await built.app.inject({
      method: "POST",
      url: "/api/terminal/sessions",
      headers: authed("operator"),
      payload: {},
    });
    expect(blocked.statusCode).toBe(403);
    await built.app.inject({
      method: "PUT",
      url: "/api/settings",
      headers: authed("admin"),
      payload: { terminalEnabled: true },
    });
  });
});

describe("터미널 WebSocket", () => {
  interface WsMessage {
    type: string;
    data?: string;
    username?: string;
    cwd?: string;
    code?: number | null;
    message?: string;
  }

  function collect(socket: WebSocket) {
    const messages: WsMessage[] = [];
    let closeCode: number | null = null;
    socket.on("message", (raw: Buffer) => {
      messages.push(JSON.parse(raw.toString()) as WsMessage);
    });
    socket.on("close", (code: number) => {
      closeCode = code;
    });
    const outputText = (): string =>
      messages
        .filter((m) => m.type === "output")
        .map((m) => m.data ?? "")
        .join("");
    async function waitFor(pred: (msgs: WsMessage[]) => boolean, label: string): Promise<void> {
      for (let attempt = 0; attempt < 80; attempt++) {
        if (pred(messages)) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`WS 대기 시간 초과: ${label}, 받은 메시지=${JSON.stringify(messages)}`);
    }
    return { messages, outputText, waitFor, closeCode: () => closeCode };
  }

  async function createSession(
    user: string,
    payload: Record<string, unknown> = {},
  ): Promise<{ id: string; username: string; cwd: string }> {
    const res = await built.app.inject({
      method: "POST",
      url: "/api/terminal/sessions",
      headers: authed(user),
      payload,
    });
    expect(res.statusCode, `create terminal ${user}`).toBe(201);
    return res.json() as { id: string; username: string; cwd: string };
  }

  it("WS echo 왕복 + ready/ping/resize/cwd 연동", async () => {
    const health = await built.app.inject({ method: "GET", url: "/api/health" });
    const isPty = health.json().agent.pty === true;
    const session = await createSession("operator", { cwd: "term-cwd/sub", cols: 100, rows: 30 });
    expect(session).toMatchObject({ username: "operator1", cwd: "term-cwd/sub" });
    const socket = await built.app.injectWS(`/api/terminal/sessions/${session.id}/ws`, {
      headers: authed("operator"),
    });
    const ws = collect(socket);
    try {
      await ws.waitFor((m) => m.some((x) => x.type === "ready"), "ready");
      expect(ws.messages.find((m) => m.type === "ready")).toMatchObject({
        username: "operator1",
        cwd: "term-cwd/sub",
      });
      socket.send(JSON.stringify({ type: "ping" }));
      await ws.waitFor((m) => m.some((x) => x.type === "pong"), "pong");
      socket.send(JSON.stringify({ type: "resize", cols: 120, rows: 40 }));
      socket.send(
        JSON.stringify({ type: "input", data: "echo ws-hello-$((6*7)); pwd; stty size\n" }),
      );
      await ws.waitFor(() => ws.outputText().includes("ws-hello-42"), "echo");
      await ws.waitFor(() => ws.outputText().includes("term-cwd/sub"), "pwd cwd");
      if (isPty) {
        await ws.waitFor(() => ws.outputText().includes("40 120"), "stty size after resize");
      }
    } finally {
      socket.close();
      await built.app.inject({
        method: "DELETE",
        url: `/api/terminal/sessions/${session.id}`,
        headers: authed("operator"),
      });
    }
    // 감사 로그에 terminal.open + cwd 기록
    const audit = await built.app.inject({
      method: "GET",
      url: "/api/audit?q=terminal.open",
      headers: authed("admin"),
    });
    const details = (audit.json().items as Array<{ detail: string }>).map((i) => i.detail);
    expect(details.some((d) => d.includes("cwd=term-cwd/sub"))).toBe(true);
  });

  it("cwd 탈출 생성 거부", async () => {
    const res = await built.app.inject({
      method: "POST",
      url: "/api/terminal/sessions",
      headers: authed("operator"),
      payload: { cwd: "../viewer" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("타인 세션 WS 차단, 권한 없는 계정/미인증 WS 차단", async () => {
    const session = await createSession("operator");
    try {
      // 타인(admin이라도 소유자가 아니면) 차단
      const foreign = await built.app.injectWS(`/api/terminal/sessions/${session.id}/ws`, {
        headers: authed("admin"),
      });
      const foreignWs = collect(foreign);
      await foreignWs.waitFor((m) => m.some((x) => x.type === "error"), "foreign error");
      expect(foreignWs.messages.some((m) => m.type === "ready")).toBe(false);
      foreign.close();

      // 권한 없는 viewer: 핸드셰이크 거부 또는 error 후 종료, ready는 없어야 한다.
      let viewerReady = false;
      try {
        const viewer = await built.app.injectWS(`/api/terminal/sessions/${session.id}/ws`, {
          headers: authed("viewer"),
        });
        const viewerWs = collect(viewer);
        await new Promise((r) => setTimeout(r, 500));
        viewerReady = viewerWs.messages.some((m) => m.type === "ready");
        viewer.close();
      } catch {
        viewerReady = false;
      }
      expect(viewerReady).toBe(false);

      // 미인증
      let anonReady = false;
      try {
        const anon = await built.app.injectWS(`/api/terminal/sessions/${session.id}/ws`);
        const anonWs = collect(anon);
        await new Promise((r) => setTimeout(r, 500));
        anonReady = anonWs.messages.some((m) => m.type === "ready");
        anon.close();
      } catch {
        anonReady = false;
      }
      expect(anonReady).toBe(false);

      // 교차 출처 Origin은 핸드셰이크에서 거부된다(CSWSH 차단).
      await expect(
        built.app.injectWS(`/api/terminal/sessions/${session.id}/ws`, {
          headers: { ...authed("operator"), origin: "https://evil.example" },
        }),
      ).rejects.toThrow(/403/);
    } finally {
      await built.app.inject({
        method: "DELETE",
        url: `/api/terminal/sessions/${session.id}`,
        headers: authed("operator"),
      });
    }
  });

  it("WS 종료 후 세션 유지 + 재연결 시 출력 재생, exit 통지", async () => {
    const session = await createSession("operator");
    const first = await built.app.injectWS(`/api/terminal/sessions/${session.id}/ws`, {
      headers: authed("operator"),
    });
    const firstWs = collect(first);
    await firstWs.waitFor((m) => m.some((x) => x.type === "ready"), "first ready");
    first.send(JSON.stringify({ type: "input", data: "echo before-disconnect-$((1+1))\n" }));
    await firstWs.waitFor(() => firstWs.outputText().includes("before-disconnect-2"), "echo1");
    first.close();
    await new Promise((r) => setTimeout(r, 300));

    // WS가 끊겨도 세션은 살아 있다.
    const poll = await built.app.inject({
      method: "GET",
      url: `/api/terminal/sessions/${session.id}/output?since=0`,
      headers: authed("operator"),
    });
    expect(poll.json().alive).toBe(true);

    const second = await built.app.injectWS(`/api/terminal/sessions/${session.id}/ws`, {
      headers: authed("operator"),
    });
    const secondWs = collect(second);
    try {
      await secondWs.waitFor((m) => m.some((x) => x.type === "ready"), "second ready");
      // 재연결 시 이전 출력이 재생된다.
      await secondWs.waitFor(
        () => secondWs.outputText().includes("before-disconnect-2"),
        "replay",
      );
      second.send(JSON.stringify({ type: "input", data: "exit 3\n" }));
      await secondWs.waitFor((m) => m.some((x) => x.type === "exit"), "exit");
      expect(secondWs.messages.find((m) => m.type === "exit")?.code).toBe(3);
    } finally {
      second.close();
      await built.app.inject({
        method: "DELETE",
        url: `/api/terminal/sessions/${session.id}`,
        headers: authed("operator"),
      });
    }
  });

  it("DELETE 시 열린 WS에 exit 통지, 멀티 세션 5개 허용", async () => {
    const sessions: Array<{ id: string }> = [];
    for (let i = 0; i < 5; i++) sessions.push(await createSession("operator"));
    expect(new Set(sessions.map((s) => s.id)).size).toBe(5);
    const socket = await built.app.injectWS(`/api/terminal/sessions/${sessions[0].id}/ws`, {
      headers: authed("operator"),
    });
    const ws = collect(socket);
    await ws.waitFor((m) => m.some((x) => x.type === "ready"), "ready");
    await built.app.inject({
      method: "DELETE",
      url: `/api/terminal/sessions/${sessions[0].id}`,
      headers: authed("operator"),
    });
    await ws.waitFor((m) => m.some((x) => x.type === "exit"), "exit on delete");
    socket.close();
    for (const s of sessions.slice(1)) {
      await built.app.inject({
        method: "DELETE",
        url: `/api/terminal/sessions/${s.id}`,
        headers: authed("operator"),
      });
    }
  });

  it("실제 TCP WebSocket 업그레이드 왕복", async () => {
    const isolated = await buildApp(makeConfig({ agentTcpUrl: `http://127.0.0.1:${agentPort}` }));
    try {
      const loginRes = await isolated.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "operator", password: "operator1234!" },
      });
      const setCookie = loginRes.headers["set-cookie"];
      const cookie = (Array.isArray(setCookie) ? setCookie[0] : String(setCookie)).split(";")[0];
      const created = await isolated.app.inject({
        method: "POST",
        url: "/api/terminal/sessions",
        headers: { cookie },
        payload: {},
      });
      expect(created.statusCode).toBe(201);
      const id = created.json().id as string;
      await isolated.app.listen({ port: 0, host: "127.0.0.1" });
      const address = isolated.app.server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const { default: WsClient } = await import("ws");
      const client = new WsClient(`ws://127.0.0.1:${port}/api/terminal/sessions/${id}/ws`, {
        headers: { cookie },
      });
      const ws = collect(client);
      await new Promise<void>((resolvePromise, reject) => {
        client.once("open", () => resolvePromise());
        client.once("error", reject);
      });
      await ws.waitFor((m) => m.some((x) => x.type === "ready"), "tcp ready");
      client.send(JSON.stringify({ type: "input", data: "echo tcp-ws-$((2+3))\n" }));
      await ws.waitFor(() => ws.outputText().includes("tcp-ws-5"), "tcp echo");
      client.close();
      await isolated.app.inject({
        method: "DELETE",
        url: `/api/terminal/sessions/${id}`,
        headers: { cookie },
      });
    } finally {
      await isolated.close();
    }
  });
});

describe("계정 관리/감사", () => {
  it("admin 계정 CRUD + 감사 로그에 비밀번호 없음", async () => {
    const create = await built.app.inject({
      method: "POST",
      url: "/api/accounts",
      headers: authed("admin"),
      payload: {
        username: "dave",
        displayName: "데이브",
        password: "dave-pass-1234",
        role: "viewer",
        linuxUsername: "dave1",
      },
    });
    expect(create.statusCode).toBe(201);
    const id = create.json().user.id as number;
    const patch = await built.app.inject({
      method: "PATCH",
      url: `/api/accounts/${id}`,
      headers: authed("admin"),
      payload: { role: "operator" },
    });
    expect(patch.json().user.role).toBe("operator");
    const del = await built.app.inject({
      method: "DELETE",
      url: `/api/accounts/${id}`,
      headers: authed("admin"),
    });
    expect(del.statusCode).toBe(200);

    const audit = await built.app.inject({
      method: "GET",
      url: "/api/audit?q=accounts",
      headers: authed("admin"),
    });
    expect(audit.json().total).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(audit.json())).not.toContain("dave-pass-1234");
    expect(JSON.stringify(audit.json())).not.toContain("carol-pass-123");
  });
});

describe("에이전트 다운 시 우아한 실패", () => {
  it("linux-users 503 AGENT_UNAVAILABLE, 대시보드는 agent.ok=false", async () => {
    const deadPort = await freePort();
    const isolated = await buildApp(
      makeConfig({ agentTcpUrl: `http://127.0.0.1:${deadPort}` }),
    );
    try {
      const loginRes = await isolated.app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { username: "admin", password: "admin1234!" },
      });
      const setCookie = loginRes.headers["set-cookie"];
      const cookie = (Array.isArray(setCookie) ? setCookie[0] : String(setCookie)).split(";")[0];
      const users = await isolated.app.inject({
        method: "GET",
        url: "/api/linux-users",
        headers: { cookie },
      });
      expect(users.statusCode).toBe(503);
      expect(users.json().code).toBe("AGENT_UNAVAILABLE");
      const dashboard = await isolated.app.inject({
        method: "GET",
        url: "/api/dashboard",
        headers: { cookie },
      });
      expect(dashboard.statusCode).toBe(200);
      expect(dashboard.json().agent.ok).toBe(false);
      expect(dashboard.json().counts.linuxUsers).toBeNull();
    } finally {
      await isolated.close();
    }
  });
});
