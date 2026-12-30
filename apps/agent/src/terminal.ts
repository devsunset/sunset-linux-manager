import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, chownSync, existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { clampTerminalSize, isAllowedShell, type TerminalSessionInfo } from "@sunset-linux/shared";
import type { TerminalUserInfo } from "./backend.js";
import { AgentError, badRequest, forbidden, notFound } from "./errors.js";

const MAX_BUFFER_BYTES = 256 * 1024;
const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_INPUT_BYTES = 64 * 1024;
/** 멀티 탭 허용: 계정당 동시 세션 상한 (최소 5탭 보장). */
const DEFAULT_MAX_SESSIONS_PER_USER = 8;
const DEFAULT_MAX_SESSIONS = 50;

/** node-pty 최소 인터페이스. 정적 import 없이 동적 로드해 폴백을 가능하게 한다. */
interface PtyProcess {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): void;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void;
}
interface PtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name: string;
      cols: number;
      rows: number;
      cwd: string;
      env: Record<string, string>;
      uid?: number;
      gid?: number;
    },
  ): PtyProcess;
}

let cachedPty: PtyModule | null | undefined;

/**
 * node-pty(MIT, optionalDependency)를 로드한다.
 * 네이티브 모듈은 빌드 도구(python3/make/g++)가 있는 환경에서만 설치되므로,
 * 로드 실패 시 null을 돌려주고 파이프 셸로 폴백한다(기능은 유지, PTY 특성만 상실).
 */
export function loadPty(): PtyModule | null {
  if (cachedPty !== undefined) return cachedPty;
  try {
    const require = createRequire(import.meta.url);
    cachedPty = require("node-pty") as PtyModule;
  } catch {
    cachedPty = null;
  }
  return cachedPty;
}

export function ptyAvailable(): boolean {
  return loadPty() !== null;
}

interface Session {
  id: string;
  username: string;
  /** 범위 기준 상대경로 ("" = 루트) */
  cwd: string;
  cols: number;
  rows: number;
  pty: PtyProcess | null;
  child: ChildProcess | null;
  /**
   * 절대 오프셋 기준 청크 배열 버퍼. append마다 전체를 복사하지 않는다.
   * 앞부분을 잘라내면 baseOffset이 그만큼 늘어난다.
   */
  chunks: Buffer[];
  bufferBytes: number;
  baseOffset: number;
  totalWritten: number;
  alive: boolean;
  exitCode: number | null;
  lastActivityAt: number;
  idleTimer: NodeJS.Timeout;
}

export interface TerminalOptions {
  mode: "mock" | "host";
  /** mock 모드 기준 디렉터리. 없으면 사용자별 임시 홈 대체 디렉터리를 만든다. */
  mockCwd?: string;
  /** 전체 동시 세션 상한 */
  maxSessions?: number;
  /** 계정당 동시 세션 상한 (멀티 탭) */
  maxSessionsPerUser?: number;
  idleTimeoutMs?: number;
  /** 테스트용: PTY 사용 강제 끄기 (파이프 폴백 검증) */
  disablePty?: boolean;
}

export interface TerminalCreateOptions {
  /** 범위 기준 상대경로 ("" = 루트) */
  cwd?: string;
  cols?: number;
  rows?: number;
}

export interface TerminalOutput {
  data: string;
  next: number;
  alive: boolean;
  exitCode: number | null;
  /** 버퍼 상한으로 이미 버려져 읽을 수 없는 바이트 수(손실 표시). */
  droppedBytes: number;
}

export interface TerminalSessionDetail extends TerminalSessionInfo {
  cols: number;
  rows: number;
  alive: boolean;
  exitCode: number | null;
  /** true면 실제 PTY, false면 파이프 폴백 */
  pty: boolean;
}

/** 상대경로 정규화 + 탈출 거부. 절대경로/`..`/NUL은 거부한다. */
export function normalizeTerminalCwd(cwd: string | undefined): string {
  if (cwd === undefined || cwd === "") return "";
  if (typeof cwd !== "string" || cwd.includes("\0") || isAbsolute(cwd)) {
    throw badRequest("터미널 시작 경로가 올바르지 않습니다.");
  }
  const segments: string[] = [];
  for (const segment of cwd.replace(/\\/g, "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") throw badRequest("터미널 시작 경로가 허용 범위를 벗어났습니다.");
    segments.push(segment);
  }
  return segments.join("/");
}

function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep);
}

/**
 * 기준 디렉터리(base) 아래 상대경로를 실제 작업 디렉터리로 매핑한다.
 * - 없으면 생성한다 (host+root면 대상 사용자 소유로 chown).
 * - realpath 기준으로 심볼릭 링크 탈출을 차단한다.
 */
function resolveSessionCwd(
  base: string,
  relCwd: string,
  owner: { uid?: number; gid?: number } | null,
): string {
  mkdirSync(base, { recursive: true });
  const realBase = realpathSync(base);
  const candidate = relCwd ? join(realBase, ...relCwd.split("/")) : realBase;
  if (!isWithin(realBase, resolve(candidate))) {
    throw badRequest("터미널 시작 경로가 허용 범위를 벗어났습니다.");
  }
  let existing = candidate;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    rest.unshift(basename(existing));
    const parent = dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const realExisting = realpathSync(existing);
  if (!isWithin(realBase, realExisting)) {
    throw badRequest("터미널 시작 경로가 허용 범위를 벗어났습니다.");
  }
  const target = rest.length ? join(realExisting, ...rest) : realExisting;
  if (!isWithin(realBase, target)) {
    throw badRequest("터미널 시작 경로가 허용 범위를 벗어났습니다.");
  }
  if (existsSync(target) && !statSync(target).isDirectory()) {
    throw badRequest("터미널 시작 경로가 디렉터리가 아닙니다.");
  }
  mkdirSync(target, { recursive: true });
  if (owner && owner.uid !== undefined && owner.gid !== undefined) {
    try {
      chownSync(target, owner.uid, owner.gid);
    } catch {
      // chown 실패는 치명적이지 않다. 셸은 uid 강등 상태로 뜨고 접근 불가면 셸이 알린다.
    }
  }
  const realTarget = realpathSync(target);
  if (!isWithin(realBase, realTarget)) {
    throw badRequest("터미널 시작 경로가 허용 범위를 벗어났습니다.");
  }
  return realTarget;
}

/** 버퍼 끝의 불완전한 UTF-8 시퀀스 바이트 수 (다음 청크와 합쳐 디코딩하기 위해 보류). */
function incompleteUtf8Tail(buf: Buffer): number {
  const maxBack = Math.min(buf.length, 3);
  for (let back = 1; back <= maxBack; back++) {
    const byte = buf[buf.length - back];
    if (byte === undefined) break;
    if ((byte & 0x80) === 0) return 0;
    if ((byte & 0xc0) === 0xc0) {
      const needed = (byte & 0xe0) === 0xc0 ? 2 : (byte & 0xf0) === 0xe0 ? 3 : 4;
      return back < needed ? back : 0;
    }
  }
  return 0;
}

/**
 * 웹 터미널 세션. node-pty가 있으면 실제 PTY로, 없으면 파이프 셸로 연다.
 * - argv 배열 + shell:false, 환경변수 화이트리스트
 * - host 모드에서 에이전트가 root면 해당 사용자의 uid/gid로 강등 실행한다.
 * - 본인 Linux 계정 셸만 사용한다(서버가 linux_username으로만 세션을 만든다).
 * - 출력 버퍼 상한 256KB, 유휴 타임아웃, 전체/계정당 동시 세션 상한.
 */
export class TerminalManager {
  private readonly sessions = new Map<string, Session>();
  private readonly options: {
    mode: "mock" | "host";
    mockCwd?: string;
    maxSessions: number;
    maxSessionsPerUser: number;
    idleTimeoutMs: number;
    disablePty: boolean;
  };

  constructor(options: TerminalOptions) {
    this.options = {
      mode: options.mode,
      mockCwd: options.mockCwd,
      maxSessions: options.maxSessions ?? DEFAULT_MAX_SESSIONS,
      maxSessionsPerUser: options.maxSessionsPerUser ?? DEFAULT_MAX_SESSIONS_PER_USER,
      idleTimeoutMs: options.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
      disablePty: options.disablePty ?? false,
    };
  }

  get activeCount(): number {
    return [...this.sessions.values()].filter((s) => s.alive).length;
  }

  activeCountFor(username: string): number {
    return [...this.sessions.values()].filter((s) => s.alive && s.username === username).length;
  }

  get usesPty(): boolean {
    return !this.options.disablePty && ptyAvailable();
  }

  create(user: TerminalUserInfo, createOptions: TerminalCreateOptions = {}): TerminalSessionInfo {
    if (this.activeCount >= this.options.maxSessions) {
      throw new AgentError(429, "TOO_MANY_SESSIONS", "동시 터미널 세션 상한에 도달했습니다.");
    }
    if (this.activeCountFor(user.username) >= this.options.maxSessionsPerUser) {
      throw new AgentError(
        429,
        "TOO_MANY_SESSIONS",
        `계정당 동시 터미널 세션 상한(${this.options.maxSessionsPerUser}개)에 도달했습니다. 사용하지 않는 탭을 종료해 주세요.`,
      );
    }
    if (!isAllowedShell(user.shell) || user.shell === "/usr/sbin/nologin" || user.shell === "/bin/false") {
      throw badRequest("이 계정은 로그인 셸이 없어 터미널을 사용할 수 없습니다.");
    }
    const shellPath =
      this.options.mode === "mock" && user.shell === "/bin/bash" && !existsSync("/bin/bash")
        ? "/bin/sh"
        : user.shell;

    const relCwd = normalizeTerminalCwd(createOptions.cwd);
    const { cols, rows } = clampTerminalSize(createOptions.cols, createOptions.rows);
    const isRootAgent =
      this.options.mode === "host" &&
      typeof process.getuid === "function" &&
      process.getuid() === 0 &&
      user.uid !== undefined &&
      user.gid !== undefined;

    if (
      this.options.mode === "host" &&
      typeof process.getuid === "function" &&
      process.getuid() !== 0
    ) {
      // host 모드 에이전트는 root여야 사용자 uid로 강등할 수 있다.
      throw forbidden("host 모드 에이전트는 root로 실행되어야 합니다.");
    }

    let cwd: string;
    let home: string;
    if (this.options.mode === "mock") {
      // mock 격리: 사용자별 전용 디렉터리(0700)를 홈으로 쓴다.
      // 공용 cwd를 공유하면 다른 사용자의 파일과 서버 데이터에 닿을 수 있다.
      const base = this.options.mockCwd
        ? join(this.options.mockCwd, user.username)
        : join(tmpdir(), `slm-home-${user.username}`);
      mkdirSync(base, { recursive: true, mode: 0o700 });
      try {
        chmodSync(base, 0o700);
      } catch {
        // 권한 설정 실패는 치명적이지 않다.
      }
      cwd = resolveSessionCwd(base, relCwd, null);
      home = realpathSync(base);
    } else {
      const base = existsSync(user.home) ? user.home : join(tmpdir(), `slm-home-${user.username}`);
      cwd = resolveSessionCwd(base, relCwd, isRootAgent ? { uid: user.uid, gid: user.gid } : null);
      home = user.home;
    }

    // 환경변수 화이트리스트: 에이전트 프로세스의 비밀값(토큰 등)은 상속하지 않는다.
    const env: Record<string, string> = {
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: home,
      USER: user.username,
      LOGNAME: user.username,
      SHELL: shellPath,
      LANG: "C.UTF-8",
    };
    if (this.options.mode === "mock") {
      const userTmp = join(home, ".tmp");
      mkdirSync(userTmp, { recursive: true, mode: 0o700 });
      env.TMPDIR = userTmp;
    }

    // host+root: setpriv으로 uid/gid/보조 그룹을 정확히 대상 사용자로 맞춘다.
    // Node spawn의 uid/gid 옵션만으로는 에이전트(root)의 보조 그룹이
    // 자식에 남을 수 있어 --clear-groups/--groups로 명시 제거한다.
    let command: string = shellPath;
    let commandArgs: string[] = ["-i"];
    if (isRootAgent) {
      const setprivPath = ["/usr/bin/setpriv", "/bin/setpriv"].find((candidate) =>
        existsSync(candidate),
      );
      if (!setprivPath) {
        throw new AgentError(
          500,
          "TERMINAL_START_FAILED",
          "setpriv를 찾을 수 없어 안전하게 터미널을 시작할 수 없습니다.",
        );
      }
      const groupArgs =
        user.groupIds && user.groupIds.length > 0
          ? [`--groups=${[...new Set(user.groupIds)].join(",")}`]
          : ["--clear-groups"];
      command = setprivPath;
      commandArgs = [
        `--reuid=${user.uid}`,
        `--regid=${user.gid}`,
        ...groupArgs,
        "--no-new-privs",
        "--",
        shellPath,
        "-i",
      ];
    }

    const id = randomUUID();
    const session: Session = {
      id,
      username: user.username,
      cwd: relCwd,
      cols,
      rows,
      pty: null,
      child: null,
      chunks: [],
      bufferBytes: 0,
      baseOffset: 0,
      totalWritten: 0,
      alive: true,
      exitCode: null,
      lastActivityAt: Date.now(),
      idleTimer: setTimeout(() => this.close(id), this.options.idleTimeoutMs),
    };
    session.idleTimer.unref?.();

    const append = (chunk: Buffer): void => {
      session.totalWritten += chunk.length;
      session.chunks.push(chunk);
      session.bufferBytes += chunk.length;
      while (session.bufferBytes > MAX_BUFFER_BYTES && session.chunks.length > 0) {
        const drop = session.bufferBytes - MAX_BUFFER_BYTES;
        const first = session.chunks[0] as Buffer;
        if (first.length <= drop) {
          session.chunks.shift();
          session.bufferBytes -= first.length;
          session.baseOffset += first.length;
        } else {
          session.chunks[0] = first.subarray(drop);
          session.bufferBytes -= drop;
          session.baseOffset += drop;
        }
      }
      this.touch(session);
    };
    const onExit = (code: number | null): void => {
      if (!session.alive) return;
      session.alive = false;
      session.exitCode = code;
      clearTimeout(session.idleTimer);
      setTimeout(() => this.sessions.delete(id), 60_000).unref?.();
    };

    const pty = this.options.disablePty ? null : loadPty();
    if (pty) {
      try {
        const proc = pty.spawn(command, commandArgs, {
          name: "xterm-256color",
          cols,
          rows,
          cwd,
          env,
        });
        session.pty = proc;
        proc.onData((data) => append(Buffer.from(data, "utf8")));
        proc.onExit(({ exitCode }) => onExit(exitCode));
      } catch (err) {
        clearTimeout(session.idleTimer);
        throw new AgentError(
          500,
          "TERMINAL_START_FAILED",
          `터미널을 시작할 수 없습니다: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      // 파이프 폴백: PTY가 없어 stty size/작업 제어/전화면 앱은 동작하지 않는다.
      // resize는 크기 기록 + SIGWINCH 통지까지만 가능하다(한계).
      const spawnOptions: Parameters<typeof spawn>[2] = {
        shell: false,
        cwd,
        env: { ...env, COLUMNS: String(cols), LINES: String(rows) },
        stdio: ["pipe", "pipe", "pipe"],
      };
      const child = spawn(command, commandArgs, spawnOptions);
      session.child = child;
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      child.on("error", (err) => {
        append(Buffer.from(`\r\n[터미널 시작 실패: ${err.message}]\r\n`, "utf8"));
        onExit(null);
      });
      child.on("close", (code) => onExit(code));
    }

    this.sessions.set(id, session);
    return { id, username: user.username, cwd: relCwd };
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

  info(id: string): TerminalSessionDetail {
    const session = this.get(id);
    return {
      id: session.id,
      username: session.username,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      alive: session.alive,
      exitCode: session.exitCode,
      pty: session.pty !== null,
    };
  }

  input(id: string, data: string): void {
    const session = this.get(id);
    if (!session.alive) throw badRequest("이미 종료된 터미널 세션입니다.");
    if (Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) {
      throw badRequest("입력 크기가 상한을 초과했습니다.");
    }
    if (
      session.child?.stdin &&
      session.child.stdin.writableLength > MAX_INPUT_BYTES * 4
    ) {
      throw new AgentError(429, "TOO_MANY_SESSIONS", "터미널 입력이 너무 빠릅니다. 잠시 후 다시 시도해 주세요.");
    }
    this.touch(session);
    if (session.pty) session.pty.write(data);
    else session.child?.stdin?.write(data);
  }

  resize(id: string, colsInput: unknown, rowsInput: unknown): { cols: number; rows: number } {
    const session = this.get(id);
    const { cols, rows } = clampTerminalSize(colsInput, rowsInput);
    session.cols = cols;
    session.rows = rows;
    this.touch(session);
    if (session.alive) {
      if (session.pty) {
        try {
          session.pty.resize(cols, rows);
        } catch {
          // 종료 직후 경합이면 무시한다.
        }
      } else {
        session.child?.kill("SIGWINCH");
      }
    }
    return { cols, rows };
  }

  output(id: string, since: number): TerminalOutput {
    const session = this.get(id);
    const start = Math.max(since, session.baseOffset);
    const droppedBytes = Math.max(0, session.baseOffset - since);
    const parts: Buffer[] = [];
    let chunkStart = session.baseOffset;
    for (const chunk of session.chunks) {
      const chunkEnd = chunkStart + chunk.length;
      if (chunkEnd > start) {
        parts.push(chunk.subarray(Math.max(0, start - chunkStart)));
      }
      chunkStart = chunkEnd;
    }
    let slice = Buffer.concat(parts);
    let holdBack = 0;
    if (session.alive) {
      holdBack = incompleteUtf8Tail(slice);
      if (holdBack > 0) slice = slice.subarray(0, slice.length - holdBack);
    }
    return {
      data: slice.toString("utf8"),
      next: session.totalWritten - holdBack,
      alive: session.alive,
      exitCode: session.exitCode,
      droppedBytes,
    };
  }

  close(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    clearTimeout(session.idleTimer);
    if (session.alive) {
      session.alive = false;
      if (session.pty) {
        try {
          session.pty.kill("SIGTERM");
        } catch {
          // 이미 종료된 경우 무시
        }
        const proc = session.pty;
        setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // 이미 종료된 경우 무시
          }
        }, 2000).unref?.();
      } else if (session.child) {
        const child = session.child;
        child.kill("SIGTERM");
        setTimeout(() => {
          if (!child.killed) child.kill("SIGKILL");
        }, 2000).unref?.();
      }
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
