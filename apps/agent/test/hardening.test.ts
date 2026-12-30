import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgent, listenAgent } from "../src/app.js";
import { resolveCommandPath } from "../src/host.js";
import { checkAgentStartup } from "../src/index.js";
import { MockBackend } from "../src/mock-store.js";
import { TerminalManager } from "../src/terminal.js";

const TOKEN = "hardening-agent-token";
let base = "";
let closeAgent: () => Promise<void>;
let workDir = "";

async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      "x-agent-token": TOKEN,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

async function waitOutput(id: string, needle: string): Promise<string> {
  let output = "";
  let next = 0;
  for (let attempt = 0; attempt < 80 && !output.includes(needle); attempt++) {
    const res = await call("GET", `/terminal/sessions/${id}/output?since=${next}`);
    output += String(res.json.data ?? "");
    next = Number(res.json.next ?? next);
    if (!output.includes(needle)) await new Promise((r) => setTimeout(r, 100));
  }
  return output;
}

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "slm-agent-hardening-"));
  const backend = new MockBackend(join(workDir, "agent-state.json"), 4);
  const handle = createAgent({
    backend,
    token: TOKEN,
    terminalCwd: join(workDir, "terminal-home"),
    log: () => undefined,
  });
  const listening = await listenAgent(handle, { tcpPort: 0 });
  base = `http://127.0.0.1:${listening.tcpPort}`;
  closeAgent = listening.close;
});

afterAll(async () => {
  await closeAgent();
  rmSync(workDir, { recursive: true, force: true });
});

describe("기동 정책", () => {
  it("host는 root 필수, mock은 root 거부, 토큰 필수", () => {
    expect(
      checkAgentStartup({ mode: "host", uid: 1000, allowRoot: undefined, token: "x".repeat(20) }).ok,
    ).toBe(false);
    expect(
      checkAgentStartup({ mode: "host", uid: 0, allowRoot: undefined, token: "x".repeat(20) }).ok,
    ).toBe(true);
    expect(
      checkAgentStartup({ mode: "host", uid: 0, allowRoot: undefined, token: "dev-token" }).ok,
    ).toBe(false);
    expect(
      checkAgentStartup({ mode: "mock", uid: 0, allowRoot: undefined, token: TOKEN }).ok,
    ).toBe(false);
    expect(checkAgentStartup({ mode: "mock", uid: 0, allowRoot: "1", token: TOKEN }).ok).toBe(true);
    expect(checkAgentStartup({ mode: "mock", uid: 1000, allowRoot: undefined, token: TOKEN }).ok).toBe(
      true,
    );
    expect(
      checkAgentStartup({ mode: "mock", uid: 1000, allowRoot: undefined, token: undefined }).ok,
    ).toBe(false);
  });

  it("명령 허용목록은 절대경로만, 임의 명령 거부", () => {
    expect(resolveCommandPath("systemctl")).toMatch(/^\/(usr\/)?bin\/systemctl$/);
    expect(resolveCommandPath("chpasswd")).toMatch(/^\/(usr\/)?sbin\/chpasswd$/);
    expect(() => resolveCommandPath("rm")).toThrow();
    expect(() => resolveCommandPath("/bin/sh")).toThrow();
  });
});

describe("개행 주입/시스템 계정 차단", () => {
  it("비밀번호 개행 주입으로 두 줄 입력 불가", async () => {
    const create = await call("POST", "/users", {
      username: "mallory",
      password: "goodpass123\nroot:pwned123",
      shell: "/bin/bash",
      groups: [],
    });
    expect(create.status).toBe(400);
    const set = await call("POST", "/users/demo/password", {
      password: "goodpass123\nroot:pwned123",
    });
    expect(set.status).toBe(400);
    const cr = await call("POST", "/users/demo/password", { password: "goodpass123\rroot:x" });
    expect(cr.status).toBe(400);
    const tooLong = await call("POST", "/users/demo/password", { password: "a".repeat(73) });
    expect(tooLong.status).toBe(400);
  });

  it("root 등 시스템 계정 패치/삭제/비밀번호/터미널 차단", async () => {
    expect((await call("PATCH", "/users/root", { locked: true })).status).toBe(400);
    expect((await call("DELETE", "/users/root")).status).toBe(400);
    expect((await call("POST", "/users/root/password", { password: "whatever123" })).status).toBe(400);
    expect((await call("POST", "/terminal/sessions", { username: "root" })).status).toBe(400);
  });

  it("잠긴 계정은 터미널을 열 수 없다", async () => {
    expect((await call("PATCH", "/users/viewer1", { locked: true })).status).toBe(200);
    try {
      const res = await call("POST", "/terminal/sessions", { username: "viewer1" });
      expect(res.status).toBe(403);
    } finally {
      await call("PATCH", "/users/viewer1", { locked: false });
    }
  });

  it("부분 적용 방지: 없는 그룹이면 셸도 바뀌지 않는다", async () => {
    const before = await call("GET", "/users");
    const demoBefore = (before.json.items as Array<Record<string, unknown>>).find(
      (u) => u.username === "demo",
    );
    const res = await call("PATCH", "/users/demo", {
      shell: "/bin/sh",
      groups: ["no-such-group"],
    });
    expect(res.status).toBe(400);
    const after = await call("GET", "/users");
    const demoAfter = (after.json.items as Array<Record<string, unknown>>).find(
      (u) => u.username === "demo",
    );
    expect(demoAfter?.shell).toBe(demoBefore?.shell);
  });
});

describe("mock 서비스/프로세스", () => {
  it("서비스 상태 전이와 로그", async () => {
    const list = await call("GET", "/services?q=nginx");
    expect(list.status).toBe(200);
    const items = list.json.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ unit: "nginx.service", activeState: "active" });

    const stop = await call("POST", "/services/nginx.service/stop", {});
    expect(stop.status).toBe(200);
    expect((stop.json.service as Record<string, unknown>).activeState).toBe("inactive");

    const start = await call("POST", "/services/nginx/start", {});
    expect((start.json.service as Record<string, unknown>).activeState).toBe("active");

    const logs = await call("GET", "/services/nginx.service/logs?lines=10");
    expect(logs.status).toBe(200);
    expect((logs.json.lines as string[]).join("\n")).toContain("nginx.service");

    expect((await call("POST", "/services/..%2Fetc/stop", {})).status).toBe(400);
    expect((await call("GET", "/services/nope.service/logs")).status).toBe(404);
  });

  it("가상 프로세스 종료와 시스템 pid 보호", async () => {
    const list = await call("GET", "/processes?sort=memory");
    expect(list.status).toBe(200);
    expect((list.json.total as number) > 0).toBe(true);
    expect((await call("DELETE", "/processes/1")).status).toBe(400);
    expect((await call("DELETE", "/processes/2048")).status).toBe(200);
    const after = await call("GET", "/processes?q=nginx");
    expect(after.json.total).toBe(0);
  });
});

describe("mock 터미널 격리", () => {
  it("사용자별 cwd와 환경변수 정리(토큰 미상속)", async () => {
    const demo = await call("POST", "/terminal/sessions", { username: "demo" });
    const operator = await call("POST", "/terminal/sessions", { username: "operator1" });
    const demoId = demo.json.id as string;
    const operatorId = operator.json.id as string;
    try {
      await call("POST", `/terminal/sessions/${demoId}/input`, {
        data: "pwd; echo TOKEN=[$AGENT_TOKEN]; echo HOME=$HOME\n",
      });
      const demoOut = await waitOutput(demoId, "TOKEN=[]");
      expect(demoOut).toContain("terminal-home/demo");
      expect(demoOut).toContain("TOKEN=[]");
      await call("POST", `/terminal/sessions/${operatorId}/input`, { data: "pwd; echo OP-DONE-$((6*7))\n" });
      const operatorOut = await waitOutput(operatorId, "OP-DONE-42");
      expect(operatorOut).toContain("terminal-home/operator1");
      expect(operatorOut).not.toContain("terminal-home/demo");
    } finally {
      await call("DELETE", `/terminal/sessions/${demoId}`);
      await call("DELETE", `/terminal/sessions/${operatorId}`);
    }
  });

  it("출력 버퍼 상한 초과 시 손실 바이트를 표시한다", async () => {
    const created = await call("POST", "/terminal/sessions", { username: "demo" });
    const id = created.json.id as string;
    try {
      await call("POST", `/terminal/sessions/${id}/input`, {
        data: "head -c 400000 /dev/zero | tr '\\0' 'a'; echo DONE-$((40+2))\n",
      });
      await waitOutput(id, "DONE-42");
      const res = await call("GET", `/terminal/sessions/${id}/output?since=0`);
      expect((res.json.droppedBytes as number) > 0).toBe(true);
      expect(String(res.json.data).length).toBeLessThanOrEqual(256 * 1024 + 1024);
    } finally {
      await call("DELETE", `/terminal/sessions/${id}`);
    }
  });
});

describe("소켓 선점 거부", () => {
  it("살아 있는 소켓/일반 파일이 있으면 기동 거부", async () => {
    const socketPath = join(workDir, "agent.sock");
    const backend = new MockBackend(join(workDir, "state2.json"), 4);
    const first = createAgent({ backend, token: TOKEN, log: () => undefined });
    const listening = await listenAgent(first, { socketPath });
    try {
      const second = createAgent({
        backend: new MockBackend(join(workDir, "state3.json"), 4),
        token: TOKEN,
        log: () => undefined,
      });
      await expect(listenAgent(second, { socketPath })).rejects.toThrow(/이미 사용 중/);
      await second.close();
    } finally {
      await listening.close();
    }
    const regularPath = join(workDir, "regular.sock");
    writeFileSync(regularPath, "not a socket");
    const third = createAgent({
      backend: new MockBackend(join(workDir, "state4.json"), 4),
      token: TOKEN,
      log: () => undefined,
    });
    await expect(listenAgent(third, { socketPath: regularPath })).rejects.toThrow(/소켓이 아닌/);
    await third.close();
  });
});

describe("host 터미널 그룹 정리 (setpriv)", () => {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  it.skipIf(!isRoot)("보조 그룹이 대상 사용자 그룹만 남는다", async () => {
    const manager = new TerminalManager({ mode: "host" });
    const session = manager.create(
      {
        username: "nobody",
        shell: "/bin/sh",
        home: "/tmp",
        uid: 65534,
        gid: 65534,
        groupIds: [65534],
      },
      {},
    );
    try {
      manager.input(session.id, "id\n");
      let output = "";
      let next = 0;
      for (let attempt = 0; attempt < 60 && !output.includes("uid="); attempt++) {
        const result = manager.output(session.id, next);
        output += result.data;
        next = result.next;
        if (!output.includes("uid=")) await new Promise((r) => setTimeout(r, 100));
      }
      expect(output).toContain("uid=65534");
      expect(output).not.toContain("groups=0");
      expect(output).not.toContain("(root)");
    } finally {
      manager.closeAll();
    }
  });
});
