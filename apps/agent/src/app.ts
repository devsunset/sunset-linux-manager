import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { hostname, loadavg, totalmem, freemem, uptime } from "node:os";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  ALLOWED_SHELLS,
  LINUX_NAME_PATTERN,
  isAllowedShell,
  validateLinuxName,
} from "@sunset-linux/shared";
import type { AgentBackend } from "./backend.js";
import { AgentError, badRequest, notFound } from "./errors.js";
import { TerminalManager } from "./terminal.js";

export const AGENT_VERSION = "1.0.0";
const MAX_BODY_BYTES = 1024 * 1024;

export interface AgentOptions {
  backend: AgentBackend;
  token: string;
  terminalCwd?: string;
  maxTerminals?: number;
  /** 테스트에서 로그를 캡처하기 위한 주입 지점. 기본은 console.log. */
  log?: (line: string) => void;
}

const nameRefSchema = z
  .string()
  .regex(LINUX_NAME_PATTERN, "이름 형식이 올바르지 않습니다.");

const createUserSchema = z.object({
  username: z.string(),
  password: z.string().min(8, "비밀번호는 8자 이상이어야 합니다.").max(256).optional(),
  shell: z.enum(ALLOWED_SHELLS).default("/bin/bash"),
  groups: z.array(nameRefSchema).max(64).default([]),
});

const patchUserSchema = z.object({
  shell: z.enum(ALLOWED_SHELLS).optional(),
  groups: z.array(nameRefSchema).max(64).optional(),
  locked: z.boolean().optional(),
});

const passwordSchema = z.object({
  password: z.string().min(8, "비밀번호는 8자 이상이어야 합니다.").max(256),
});

const createGroupSchema = z.object({ name: z.string() });
const memberSchema = z.object({ username: nameRefSchema });
const terminalCreateSchema = z.object({
  username: nameRefSchema,
  cwd: z.string().max(1024).optional(),
  cols: z.number().int().optional(),
  rows: z.number().int().optional(),
});
const terminalResizeSchema = z.object({
  cols: z.number().int(),
  rows: z.number().int(),
});
const terminalInputSchema = z.object({ data: z.string().max(64 * 1024) });

function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    // 길이가 달라도 상수 시간 비교 경로를 타서 타이밍 정보를 줄인다.
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw badRequest("요청 본문이 너무 큽니다.");
    chunks.push(buf);
  }
  if (total === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw badRequest("JSON 본문을 해석할 수 없습니다.");
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw badRequest(issue ? issue.message : "입력값이 올바르지 않습니다.");
  }
  return result.data;
}

/** 생성 대상 이름은 예약어까지, 기존 대상 참조는 형식만 검증한다(sudo 그룹 멤버 관리 등). */
function assertCreatableName(name: string): void {
  const problem = validateLinuxName(name);
  if (problem) throw badRequest(problem);
}

function assertNameRef(name: string): void {
  if (!LINUX_NAME_PATTERN.test(name)) throw badRequest("이름 형식이 올바르지 않습니다.");
}

export interface AgentHandle {
  server: Server;
  terminals: TerminalManager;
  close: () => Promise<void>;
}

export function createAgent(options: AgentOptions): AgentHandle {
  const { backend, token } = options;
  const log = options.log ?? ((line: string) => console.log(line));
  const terminals = new TerminalManager({
    mode: backend.mode,
    mockCwd: options.terminalCwd,
    maxSessions: options.maxTerminals,
  });

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://agent.local");
    const path = url.pathname;
    const segments = path.split("/").filter(Boolean).map(decodeURIComponent);

    // 인증: 모든 경로에 공유 토큰 상수시간 비교
    const provided = req.headers["x-agent-token"];
    if (!tokenMatches(typeof provided === "string" ? provided : undefined, token)) {
      throw new AgentError(401, "UNAUTHORIZED", "에이전트 토큰이 올바르지 않습니다.");
    }

    if (method === "GET" && path === "/health") {
      sendJson(res, 200, { ok: true, mode: backend.mode, version: AGENT_VERSION, pty: terminals.usesPty });
      return;
    }
    if (method === "GET" && path === "/system") {
      sendJson(res, 200, {
        hostname: hostname(),
        uptimeSec: Math.floor(uptime()),
        loadavg: loadavg(),
        memory: { total: totalmem(), free: freemem(), used: totalmem() - freemem() },
      });
      return;
    }

    if (segments[0] === "users") {
      if (method === "GET" && segments.length === 1) {
        sendJson(res, 200, { items: await backend.listUsers() });
        return;
      }
      if (method === "POST" && segments.length === 1) {
        const body = parseBody(createUserSchema, await readJsonBody(req));
        assertCreatableName(body.username);
        if (!isAllowedShell(body.shell)) throw badRequest("허용되지 않은 셸입니다.");
        const user = await backend.createUser(body);
        sendJson(res, 201, { user });
        return;
      }
      const name = segments[1];
      if (name !== undefined) {
        assertNameRef(name);
        if (method === "PATCH" && segments.length === 2) {
          const body = parseBody(patchUserSchema, await readJsonBody(req));
          sendJson(res, 200, { user: await backend.patchUser(name, body) });
          return;
        }
        if (method === "DELETE" && segments.length === 2) {
          const removeHome = url.searchParams.get("removeHome") === "true";
          await backend.deleteUser(name, removeHome);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (method === "POST" && segments.length === 3 && segments[2] === "password") {
          const body = parseBody(passwordSchema, await readJsonBody(req));
          await backend.setPassword(name, body.password);
          sendJson(res, 200, { ok: true });
          return;
        }
      }
    }

    if (segments[0] === "groups") {
      if (method === "GET" && segments.length === 1) {
        sendJson(res, 200, { items: await backend.listGroups() });
        return;
      }
      if (method === "POST" && segments.length === 1) {
        const body = parseBody(createGroupSchema, await readJsonBody(req));
        assertCreatableName(body.name);
        sendJson(res, 201, { group: await backend.createGroup(body.name) });
        return;
      }
      const name = segments[1];
      if (name !== undefined) {
        assertNameRef(name);
        if (method === "DELETE" && segments.length === 2) {
          await backend.deleteGroup(name);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (method === "POST" && segments.length === 3 && segments[2] === "members") {
          const body = parseBody(memberSchema, await readJsonBody(req));
          sendJson(res, 200, { group: await backend.addMember(name, body.username) });
          return;
        }
        if (method === "DELETE" && segments.length === 4 && segments[2] === "members") {
          assertNameRef(segments[3]);
          sendJson(res, 200, { group: await backend.removeMember(name, segments[3]) });
          return;
        }
      }
    }

    if (segments[0] === "terminal" && segments[1] === "sessions") {
      if (method === "POST" && segments.length === 2) {
        const body = parseBody(terminalCreateSchema, await readJsonBody(req));
        const user = await backend.terminalUser(body.username);
        if (!user) throw notFound(`리눅스 사용자 '${body.username}'을(를) 찾을 수 없습니다.`);
        sendJson(
          res,
          201,
          terminals.create(user, { cwd: body.cwd, cols: body.cols, rows: body.rows }),
        );
        return;
      }
      const id = segments[2];
      if (id !== undefined) {
        if (method === "POST" && segments.length === 4 && segments[3] === "input") {
          const body = parseBody(terminalInputSchema, await readJsonBody(req));
          terminals.input(id, body.data);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (method === "POST" && segments.length === 4 && segments[3] === "resize") {
          const body = parseBody(terminalResizeSchema, await readJsonBody(req));
          sendJson(res, 200, terminals.resize(id, body.cols, body.rows));
          return;
        }
        if (method === "GET" && segments.length === 3) {
          sendJson(res, 200, terminals.info(id));
          return;
        }
        if (method === "GET" && segments.length === 4 && segments[3] === "output") {
          const sinceRaw = Number(url.searchParams.get("since") ?? "0");
          const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
          sendJson(res, 200, terminals.output(id, since));
          return;
        }
        if (method === "DELETE" && segments.length === 3) {
          terminals.close(id);
          sendJson(res, 200, { ok: true });
          return;
        }
      }
    }

    throw notFound("요청한 에이전트 경로를 찾을 수 없습니다.");
  }

  const server = createServer((req, res) => {
    const startedAt = Date.now();
    route(req, res)
      .catch((err: unknown) => {
        if (err instanceof AgentError) {
          sendJson(res, err.status, { error: err.message, code: err.code });
        } else {
          log(`[agent] 내부 오류: ${err instanceof Error ? err.message : String(err)}`);
          sendJson(res, 500, { error: "에이전트 내부 오류가 발생했습니다.", code: "INTERNAL" });
        }
      })
      .finally(() => {
        // 본문(비밀번호 등)은 절대 로그에 남기지 않는다. 메서드/경로/상태만 기록한다.
        const pathname = (req.url ?? "/").split("?")[0];
        log(`[agent] ${req.method ?? "?"} ${pathname} ${res.statusCode} ${Date.now() - startedAt}ms`);
      });
  });

  return {
    server,
    terminals,
    close: () =>
      new Promise<void>((resolve) => {
        terminals.closeAll();
        server.close(() => resolve());
      }),
  };
}

export interface ListenOptions {
  socketPath?: string;
  tcpPort?: number;
}

/** Unix 소켓(기본) + 선택적 127.0.0.1 TCP(로컬 개발/테스트용)를 함께 연다. */
export async function listenAgent(
  handle: AgentHandle,
  options: ListenOptions,
): Promise<{ socketPath?: string; tcpPort?: number; close: () => Promise<void> }> {
  const servers: Server[] = [handle.server];
  let tcpServer: Server | undefined;

  if (options.socketPath) {
    if (existsSync(options.socketPath)) unlinkSync(options.socketPath);
    await new Promise<void>((resolve, reject) => {
      handle.server.once("error", reject);
      handle.server.listen(options.socketPath, () => resolve());
    });
    try {
      chmodSync(options.socketPath, 0o660);
    } catch {
      // 소켓 권한 설정 실패는 치명적이지 않다(토큰 인증이 이중 방어).
    }
  }

  let boundTcpPort: number | undefined;
  if (options.tcpPort !== undefined) {
    // 같은 요청 핸들러를 공유하는 두 번째 서버
    tcpServer = createServer();
    tcpServer.on("request", (req, res) => {
      handle.server.emit("request", req, res);
    });
    servers.push(tcpServer);
    await new Promise<void>((resolve, reject) => {
      tcpServer?.once("error", reject);
      tcpServer?.listen(options.tcpPort, "127.0.0.1", () => resolve());
    });
    const address = tcpServer.address();
    boundTcpPort = typeof address === "object" && address ? address.port : options.tcpPort;
  }

  if (!options.socketPath && options.tcpPort === undefined) {
    throw new Error("AGENT_SOCKET 또는 AGENT_TCP_PORT 중 하나는 필요합니다.");
  }

  return {
    socketPath: options.socketPath,
    tcpPort: boundTcpPort,
    close: async () => {
      handle.terminals.closeAll();
      await Promise.all(
        servers.map(
          (s) =>
            new Promise<void>((resolve) => {
              if (!s.listening) resolve();
              else s.close(() => resolve());
            }),
        ),
      );
      if (options.socketPath && existsSync(options.socketPath)) {
        try {
          unlinkSync(options.socketPath);
        } catch {
          // 이미 지워졌으면 무시
        }
      }
    },
  };
}
