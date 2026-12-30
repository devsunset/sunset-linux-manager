import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgent, listenAgent } from "../src/app.js";
import { parseGroup, parsePasswd } from "../src/host.js";
import { MockBackend } from "../src/mock-store.js";

const TOKEN = "test-agent-token";
let base = "";
let closeAgent: () => Promise<void>;
let stateFile = "";
let workDir = "";
const logs: string[] = [];

async function call(
  method: string,
  path: string,
  body?: unknown,
  token: string | null = TOKEN,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { "x-agent-token": token } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "slm-agent-test-"));
  stateFile = join(workDir, "agent-state.json");
  const backend = new MockBackend(stateFile, 4);
  const handle = createAgent({
    backend,
    token: TOKEN,
    terminalCwd: join(workDir, "terminal-home"),
    log: (line) => logs.push(line),
  });
  const listening = await listenAgent(handle, { tcpPort: 0 });
  base = `http://127.0.0.1:${listening.tcpPort}`;
  closeAgent = listening.close;
});

afterAll(async () => {
  await closeAgent();
  rmSync(workDir, { recursive: true, force: true });
});

describe("에이전트 인증/헬스", () => {
  it("토큰 없거나 틀리면 401", async () => {
    expect((await call("GET", "/health", undefined, null)).status).toBe(401);
    expect((await call("GET", "/health", undefined, "wrong-token")).status).toBe(401);
  });

  it("health/system 응답", async () => {
    const health = await call("GET", "/health");
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({ ok: true, mode: "mock" });
    const system = await call("GET", "/system");
    expect(system.status).toBe(200);
    expect(system.json.hostname).toBeTruthy();
    expect(system.json.memory).toBeTruthy();
  });
});

describe("mock 사용자/그룹 CRUD", () => {
  it("시드 사용자/그룹이 있다", async () => {
    const users = await call("GET", "/users");
    const items = users.json.items as Array<Record<string, unknown>>;
    const demo = items.find((u) => u.username === "demo");
    expect(demo).toMatchObject({ uid: 1000, home: "/home/demo", shell: "/bin/bash" });
    expect(demo?.groups).toContain("sudo");
    expect(items.map((u) => u.username)).toEqual(
      expect.arrayContaining(["demo", "operator1", "viewer1"]),
    );
    const groups = await call("GET", "/groups");
    const names = (groups.json.items as Array<Record<string, unknown>>).map((g) => g.name);
    expect(names).toEqual(expect.arrayContaining(["demo", "sudo", "developers"]));
  });

  it("사용자 생성/수정/비밀번호/삭제 왕복, 비밀번호는 응답·로그·평문 저장 없음", async () => {
    const secret = "Sup3rSecret!pw";
    const created = await call("POST", "/users", {
      username: "alice",
      password: secret,
      shell: "/bin/bash",
      groups: ["developers"],
    });
    expect(created.status).toBe(201);
    expect(JSON.stringify(created.json)).not.toContain(secret);
    expect(JSON.stringify(created.json)).not.toContain("passwordHash");
    const user = created.json.user as Record<string, unknown>;
    expect(user.home).toBe("/home/alice");
    expect(user.groups).toEqual(expect.arrayContaining(["alice", "developers"]));

    const patched = await call("PATCH", "/users/alice", { locked: true, shell: "/bin/sh" });
    expect(patched.status).toBe(200);
    expect((patched.json.user as Record<string, unknown>).locked).toBe(true);

    const newSecret = "An0therSecret!pw";
    const pw = await call("POST", "/users/alice/password", { password: newSecret });
    expect(pw.status).toBe(200);

    // 상태 파일에는 해시만 있고 평문이 없다.
    const stateText = readFileSync(stateFile, "utf8");
    expect(stateText).not.toContain(secret);
    expect(stateText).not.toContain(newSecret);
    expect(stateText).toContain("$2");
    // 캡처한 로그에 비밀번호가 없다.
    expect(logs.join("\n")).not.toContain(secret);
    expect(logs.join("\n")).not.toContain(newSecret);

    const removed = await call("DELETE", "/users/alice?removeHome=true");
    expect(removed.status).toBe(200);
    const users = await call("GET", "/users");
    expect(
      (users.json.items as Array<Record<string, unknown>>).some((u) => u.username === "alice"),
    ).toBe(false);
  });

  it("예약어/주입 이름/허용 외 셸 거부", async () => {
    for (const username of ["root", "daemon", "a;rm -rf /", "$(id)", "../etc", "Bad Name"]) {
      const res = await call("POST", "/users", { username, shell: "/bin/bash", groups: [] });
      expect(res.status, username).toBe(400);
    }
    const badShell = await call("POST", "/users", {
      username: "bob",
      shell: "/bin/zsh",
      groups: [],
    });
    expect(badShell.status).toBe(400);
    const dup = await call("POST", "/users", { username: "demo", shell: "/bin/bash", groups: [] });
    expect(dup.status).toBe(409);
  });

  it("그룹 생성/멤버 추가·제거/삭제, sudo 멤버 관리 가능", async () => {
    const created = await call("POST", "/groups", { name: "projectx" });
    expect(created.status).toBe(201);
    const added = await call("POST", "/groups/projectx/members", { username: "viewer1" });
    expect((added.json.group as Record<string, unknown>).members).toContain("viewer1");
    const users = await call("GET", "/users");
    const viewer = (users.json.items as Array<Record<string, unknown>>).find(
      (u) => u.username === "viewer1",
    );
    expect(viewer?.groups).toContain("projectx");

    const removed = await call("DELETE", "/groups/projectx/members/viewer1");
    expect((removed.json.group as Record<string, unknown>).members).not.toContain("viewer1");
    expect((await call("DELETE", "/groups/projectx")).status).toBe(200);

    // 예약 이름 그룹(sudo)도 멤버 관리는 가능해야 한다.
    const sudoAdd = await call("POST", "/groups/sudo/members", { username: "operator1" });
    expect(sudoAdd.status).toBe(200);
    const sudoRemove = await call("DELETE", "/groups/sudo/members/operator1");
    expect(sudoRemove.status).toBe(200);
    // 하지만 sudo 그룹 생성/삭제는 거부된다.
    expect((await call("POST", "/groups", { name: "root" })).status).toBe(400);
  });
});

describe("터미널 세션", () => {
  it("echo 왕복", async () => {
    const created = await call("POST", "/terminal/sessions", { username: "demo" });
    expect(created.status).toBe(201);
    const id = created.json.id as string;
    expect(created.json.username).toBe("demo");

    await call("POST", `/terminal/sessions/${id}/input`, { data: "echo hello-slm-terminal\n" });
    let output = "";
    let next = 0;
    for (let attempt = 0; attempt < 50 && !output.includes("hello-slm-terminal"); attempt++) {
      const res = await call("GET", `/terminal/sessions/${id}/output?since=${next}`);
      output += String(res.json.data ?? "");
      next = Number(res.json.next ?? next);
      if (!output.includes("hello-slm-terminal")) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    expect(output).toContain("hello-slm-terminal");
    expect((await call("DELETE", `/terminal/sessions/${id}`)).status).toBe(200);
  });


  async function waitOutput(id: string, needle: string): Promise<string> {
    let output = "";
    let next = 0;
    for (let attempt = 0; attempt < 60 && !output.includes(needle); attempt++) {
      const res = await call("GET", `/terminal/sessions/${id}/output?since=${next}`);
      output += String(res.json.data ?? "");
      next = Number(res.json.next ?? next);
      if (!output.includes(needle)) await new Promise((r) => setTimeout(r, 100));
    }
    return output;
  }

  it("cwd/cols/rows 지정 생성 + resize 반영 + pwd 연동", async () => {
    const created = await call("POST", "/terminal/sessions", {
      username: "demo",
      cwd: "작업폴더/하위",
      cols: 100,
      rows: 30,
    });
    expect(created.status).toBe(201);
    expect(created.json.username).toBe("demo");
    expect(created.json.cwd).toBe("작업폴더/하위");
    const id = created.json.id as string;
    try {
      const info = await call("GET", `/terminal/sessions/${id}`);
      expect(info.json).toMatchObject({ cwd: "작업폴더/하위", cols: 100, rows: 30, alive: true });
      const isPty = info.json.pty === true;
      // PTY면 실제 터미널 크기, 폴백이면 크기 기록만 검증한다.
      const resized = await call("POST", `/terminal/sessions/${id}/resize`, { cols: 120, rows: 40 });
      expect(resized.status).toBe(200);
      expect(resized.json).toEqual({ cols: 120, rows: 40 });
      await call("POST", `/terminal/sessions/${id}/input`, { data: "pwd; stty size; echo PWD-DONE-$((6*7))\n" });
      const output = await waitOutput(id, "PWD-DONE-42");
      expect(output).toContain("terminal-home");
      expect(output).toContain("작업폴더/하위");
      if (isPty) {
        expect(await waitOutput(id, "40 120")).toContain("40 120");
      }
    } finally {
      await call("DELETE", `/terminal/sessions/${id}`);
    }
  });

  it("cwd 탈출/절대경로 거부", async () => {
    for (const cwd of ["../outside", "a/../../outside", "/etc", "..\\outside"]) {
      const res = await call("POST", "/terminal/sessions", { username: "demo", cwd });
      expect(res.status, cwd).toBe(400);
    }
  });

  it("멀티 세션: 계정당 5개 동시 허용", async () => {
    const ids: string[] = [];
    try {
      for (let i = 0; i < 5; i++) {
        const created = await call("POST", "/terminal/sessions", { username: "operator1" });
        expect(created.status).toBe(201);
        ids.push(created.json.id as string);
      }
      expect(new Set(ids).size).toBe(5);
    } finally {
      for (const id of ids) await call("DELETE", `/terminal/sessions/${id}`);
    }
  });

  it("exit 입력 시 종료 코드 기록", async () => {
    const created = await call("POST", "/terminal/sessions", { username: "demo" });
    const id = created.json.id as string;
    await call("POST", `/terminal/sessions/${id}/input`, { data: "exit 7\n" });
    let alive = true;
    let exitCode: unknown = null;
    for (let attempt = 0; attempt < 60 && alive; attempt++) {
      const res = await call("GET", `/terminal/sessions/${id}/output?since=0`);
      alive = res.json.alive === true;
      exitCode = res.json.exitCode;
      if (alive) await new Promise((r) => setTimeout(r, 100));
    }
    expect(alive).toBe(false);
    expect(exitCode).toBe(7);
    await call("DELETE", `/terminal/sessions/${id}`);
  });

  it("없는 사용자 터미널 거부", async () => {
    const res = await call("POST", "/terminal/sessions", { username: "ghostuser" });
    expect(res.status).toBe(404);
  });
});

describe("host 파서", () => {
  it("/etc/passwd·group 형식 파싱", () => {
    const passwd = parsePasswd(
      "root:x:0:0:root:/root:/bin/bash\ndemo:x:1000:1000:Demo:/home/demo:/bin/bash\nbadline\n",
    );
    expect(passwd).toHaveLength(2);
    expect(passwd[1]).toMatchObject({ username: "demo", uid: 1000, home: "/home/demo" });
    const groups = parseGroup("sudo:x:27:demo,operator1\ndevelopers:x:1003:\n");
    expect(groups[0].members).toEqual(["demo", "operator1"]);
    expect(groups[1].members).toEqual([]);
  });
});
