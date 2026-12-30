import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isAllowedShell } from "@sunset-linux/shared";
import type { TerminalUserInfo } from "./backend.js";
import { AgentError, badRequest, notFound } from "./errors.js";

const MAX_BUFFER_BYTES = 256 * 1024;
const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_INPUT_BYTES = 64 * 1024;

interface Session {
  id: string;
  username: string;
  child: ChildProcess;
  /** 절대 오프셋 기준 버퍼. 앞부분을 잘라내면 baseOffset이 그만큼 늘어난다. */
  buffer: Buffer;
  baseOffset: number;
  totalWritten: number;
  alive: boolean;
  lastActivityAt: number;
  idleTimer: NodeJS.Timeout;
}

export interface TerminalOptions {
  mode: "mock" | "host";
  /** mock 모드 작업 디렉터리. 없으면 사용자별 임시 홈 대체 디렉터리를 만든다. */
  mockCwd?: string;
  maxSessions?: number;
  idleTimeoutMs?: number;
}

/**
 * 웹 터미널 세션. PTY 없이 파이프 기반 대화형 셸을 spawn한다.
 * - argv 배열 + shell:false, 환경변수 화이트리스트(TERM/PATH/HOME/USER/LANG)
 * - host 모드에서 에이전트가 root면 해당 사용자의 uid/gid로 강등 실행한다.
 * - 출력 버퍼 상한 256KB, 유휴 10분 종료, 동시 세션 상한.
 */
export class TerminalManager {
  private readonly sessions = new Map<string, Session>();
  private readonly options: Required<Omit<TerminalOptions, "mockCwd">> & { mockCwd?: string };

  constructor(options: TerminalOptions) {
    this.options = {
      mode: options.mode,
      mockCwd: options.mockCwd,
      maxSessions: options.maxSessions ?? 10,
      idleTimeoutMs: options.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
    };
  }

  get activeCount(): number {
    return [...this.sessions.values()].filter((s) => s.alive).length;
  }

  create(user: TerminalUserInfo): { id: string; username: string } {
    if (this.activeCount >= this.options.maxSessions) {
      throw new AgentError(429, "TOO_MANY_SESSIONS", "동시 터미널 세션 상한에 도달했습니다.");
    }
    if (!isAllowedShell(user.shell) || user.shell === "/usr/sbin/nologin" || user.shell === "/bin/false") {
      throw badRequest("이 계정은 로그인 셸이 없어 터미널을 사용할 수 없습니다.");
    }
    // mock에서는 실제 셸 바이너리로 가상 세션을 연다. /bin/bash가 없으면 /bin/sh.
    const shellPath =
      this.options.mode === "mock" && user.shell === "/bin/bash" && !existsSync("/bin/bash")
        ? "/bin/sh"
        : user.shell;

    let cwd: string;
    let home: string;
    if (this.options.mode === "mock") {
      cwd = this.options.mockCwd ?? join(tmpdir(), `slm-home-${user.username}`);
      mkdirSync(cwd, { recursive: true });
      home = cwd;
    } else {
      cwd = existsSync(user.home) ? user.home : tmpdir();
      home = user.home;
    }

    const env: NodeJS.ProcessEnv = {
      TERM: "xterm-256color",
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: home,
      USER: user.username,
      LANG: "C.UTF-8",
    };

    const spawnOptions: Parameters<typeof spawn>[2] = {
      shell: false,
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    };
    // host + root 에이전트: 대상 사용자로 강등해서 실행한다.
    if (
      this.options.mode === "host" &&
      typeof process.getuid === "function" &&
      process.getuid() === 0 &&
      user.uid !== undefined &&
      user.gid !== undefined
    ) {
      spawnOptions.uid = user.uid;
      spawnOptions.gid = user.gid;
    }

    const child = spawn(shellPath, ["-i"], spawnOptions);
    const id = randomUUID();
    const session: Session = {
      id,
      username: user.username,
      child,
      buffer: Buffer.alloc(0),
      baseOffset: 0,
      totalWritten: 0,
      alive: true,
      lastActivityAt: Date.now(),
      idleTimer: setTimeout(() => this.close(id), this.options.idleTimeoutMs),
    };
    session.idleTimer.unref?.();

    const append = (chunk: Buffer): void => {
      session.totalWritten += chunk.length;
      session.buffer = Buffer.concat([session.buffer, chunk]);
      if (session.buffer.length > MAX_BUFFER_BYTES) {
        const drop = session.buffer.length - MAX_BUFFER_BYTES;
        session.buffer = session.buffer.subarray(drop);
        session.baseOffset += drop;
      }
      this.touch(session);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (err) => {
      append(Buffer.from(`\r\n[터미널 시작 실패: ${err.message}]\r\n`, "utf8"));
      session.alive = false;
    });
    child.on("close", () => {
      session.alive = false;
      clearTimeout(session.idleTimer);
      // 종료된 세션은 출력 조회 기회를 준 뒤 정리한다.
      setTimeout(() => this.sessions.delete(id), 60_000).unref?.();
    });

    this.sessions.set(id, session);
    return { id, username: user.username };
  }

  private touch(session: Session): void {
    session.lastActivityAt = Date.now();
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => this.close(session.id), this.options.idleTimeoutMs);
    session.idleTimer.unref?.();
  }

  private get(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw notFound("터미널 세션을 찾을 수 없습니다.");
    return session;
  }

  input(id: string, data: string): void {
    const session = this.get(id);
    if (!session.alive) throw badRequest("이미 종료된 터미널 세션입니다.");
    if (Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
      throw badRequest("입력 크기가 상한을 초과했습니다.");
    }
    this.touch(session);
    session.child.stdin?.write(data);
  }

  output(id: string, since: number): { data: string; next: number; alive: boolean } {
    const session = this.get(id);
    const start = Math.max(since, session.baseOffset);
    const from = start - session.baseOffset;
    const data = session.buffer.subarray(from).toString("utf8");
    return { data, next: session.totalWritten, alive: session.alive };
  }

  close(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    clearTimeout(session.idleTimer);
    if (session.alive) {
      session.alive = false;
      session.child.kill("SIGTERM");
      setTimeout(() => {
        if (!session.child.killed) session.child.kill("SIGKILL");
      }, 2000).unref?.();
    }
    this.sessions.delete(id);
  }

  closeAll(): void {
    while (this.sessions.size > 0) {
      const id = this.sessions.keys().next().value as string;
      this.close(id);
    }
  }
}
