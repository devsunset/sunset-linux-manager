import type { FastifyInstance, FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { z } from "zod";
import {
  clampTerminalSize,
  isReservedName,
  type TerminalServerMessage,
  type TerminalSessionInfo,
} from "@sunset-linux/shared";
import { requirePerm } from "./auth.js";
import { auditLog, parseBody, scopeRootFor, type AppContext } from "./context.js";
import type { AccountRow } from "./db.js";
import { ApiError, badRequest, forbidden, notFound } from "./errors.js";
import { normalizeRelPath, resolveInScope } from "./files.js";

const terminalCreateSchema = z.object({
  cwd: z.string().max(1024).optional(),
  cols: z.number().int().optional(),
  rows: z.number().int().optional(),
});
const terminalInputSchema = z.object({ data: z.string().max(64 * 1024) });

const WS_POLL_INTERVAL_MS = 50;
const WS_MAX_BUFFERED_BYTES = 1024 * 1024;

interface AgentTerminalOutput {
  data: string;
  next: number;
  alive: boolean;
  exitCode: number | null;
  droppedBytes?: number;
}

const WS_MAX_QUEUED_MESSAGES = 100;
const WS_MAX_QUEUED_BYTES = 256 * 1024;

/**
 * 웹 터미널 라우트.
 * - POST /api/terminal/sessions {cwd?, cols?, rows?} -> {id, username, cwd}
 *   cwd는 파일 범위 기준 상대경로("" = 루트). 서버가 jail 검증 후 에이전트에 전달하고,
 *   에이전트가 본인 Linux 계정 홈(mock은 AGENT_TERMINAL_CWD) 하위로 매핑한다.
 * - WS /api/terminal/sessions/:id/ws : 쿠키 인증 + terminal.use + 세션 소유자만.
 *   브라우저-서버 구간은 WebSocket, 서버-에이전트 구간은 짧은 간격 폴링 브리지다.
 *   WS 연결 종료 시 세션은 유지되어 재연결할 수 있고, DELETE 시에만 종료된다.
 * - 기존 폴링 input/output 엔드포인트는 호환용으로 유지한다.
 */
export function registerTerminalRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** 세션별 열린 WS 소켓 (DELETE 시 exit 통지용) */
  const socketsBySession = new Map<string, Set<WebSocket>>();

  const closeSession = async (id: string): Promise<void> => {
    ctx.terminalSessions.delete(id);
    const sockets = socketsBySession.get(id);
    if (sockets) {
      for (const socket of sockets) {
        if (socket.readyState === socket.OPEN) {
          socket.send(
            JSON.stringify({ type: "exit", code: null } satisfies TerminalServerMessage),
          );
          socket.close(1000, "terminal closed");
        }
      }
      socketsBySession.delete(id);
    }
    await ctx.agent
      .call("DELETE", `/terminal/sessions/${encodeURIComponent(id)}`)
      .catch(() => undefined);
  };

  // 비밀번호 변경/계정 삭제/터미널 비활성화 시 세션 무효화 훅
  ctx.closeTerminalsForAccount = async (accountId: number): Promise<void> => {
    const ids = [...ctx.terminalSessions.entries()]
      .filter(([, owner]) => owner.accountId === accountId)
      .map(([id]) => id);
    await Promise.all(ids.map((id) => closeSession(id)));
  };
  ctx.closeAllTerminals = async (): Promise<void> => {
    await Promise.all([...ctx.terminalSessions.keys()].map((id) => closeSession(id)));
  };

  const assertSessionOwner = (req: FastifyRequest): { id: string; username: string; cwd: string } => {
    const { id } = req.params as { id: string };
    const session = ctx.terminalSessions.get(id);
    if (!session || session.accountId !== req.account?.id) {
      throw notFound("터미널 세션을 찾을 수 없습니다.");
    }
    return { id, username: session.username, cwd: session.cwd };
  };

  app.post(
    "/api/terminal/sessions",
    { preHandler: requirePerm(ctx, "terminal.use") },
    async (req, reply) => {
      const account = req.account as AccountRow;
      if (ctx.db.getSetting("terminalEnabled") === "0") {
        throw forbidden("웹 터미널이 설정에서 비활성화되어 있습니다.");
      }
      if (!account.linux_username) {
        throw badRequest("연결된 리눅스 계정이 없어 터미널을 열 수 없습니다. 관리자에게 문의하세요.");
      }
      if (isReservedName(account.linux_username)) {
        throw forbidden("시스템 계정으로는 터미널을 열 수 없습니다.");
      }
      const body = parseBody(terminalCreateSchema, req.body);
      // 파일 범위 jail 검증 (심볼릭 링크 탈출 포함). 존재하지 않는 하위 경로는
      // 에이전트가 기준 디렉터리 아래에 생성한다.
      const cwd = normalizeRelPath(body.cwd ?? "");
      resolveInScope(scopeRootFor(ctx, account), cwd);
      const { cols, rows } = clampTerminalSize(body.cols, body.rows);
      const result = await ctx.agent.call<TerminalSessionInfo>("POST", "/terminal/sessions", {
        username: account.linux_username,
        cwd,
        cols,
        rows,
      });
      const session: TerminalSessionInfo = {
        id: result.id,
        username: result.username,
        cwd: result.cwd ?? cwd,
      };
      ctx.terminalSessions.set(session.id, {
        accountId: account.id,
        username: session.username,
        cwd: session.cwd,
      });
      auditLog(ctx, req, "terminal.open", account.linux_username, `cwd=${session.cwd || "."}`);
      reply.status(201);
      return session;
    },
  );

  // 쿠키 인증 WS의 교차 출처(CSWSH) 차단: Origin이 있으면 Host와 같아야 한다.
  const requireSameOrigin = async (req: FastifyRequest): Promise<void> => {
    const origin = req.headers.origin;
    if (!origin) return;
    let originHost: string;
    try {
      originHost = new URL(origin).host;
    } catch {
      throw forbidden("터미널 연결 출처가 올바르지 않습니다.");
    }
    if (originHost !== req.headers.host) {
      throw forbidden("터미널 연결 출처가 올바르지 않습니다.");
    }
  };

  app.get(
    "/api/terminal/sessions/:id/ws",
    { websocket: true, preHandler: [requirePerm(ctx, "terminal.use"), requireSameOrigin] },
    (socket: WebSocket, req: FastifyRequest) => {
      const { id } = req.params as { id: string };
      const send = (message: TerminalServerMessage): void => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
      };
      // 차단 통지도 다음 틱에 보낸다(클라이언트 리스너 부착 전 유실 방지).
      const reject = (message: string, code: number, reason: string): void => {
        setImmediate(() => {
          send({ type: "error", message });
          socket.close(code, reason);
        }).unref?.();
      };
      const session = ctx.terminalSessions.get(id);
      if (!session || session.accountId !== req.account?.id) {
        reject("터미널 세션을 찾을 수 없습니다.", 4404, "terminal session not found");
        return;
      }
      if (ctx.db.getSetting("terminalEnabled") === "0") {
        reject("웹 터미널이 설정에서 비활성화되어 있습니다.", 4403, "terminal disabled");
        return;
      }

      let sockets = socketsBySession.get(id);
      if (!sockets) {
        sockets = new Set();
        socketsBySession.set(id, sockets);
      }
      sockets.add(socket);

      let closed = false;
      let readySent = false;
      let offset = 0;
      let polling = false;
      const stop = (): void => {
        if (closed) return;
        closed = true;
        clearInterval(pollTimer);
        clearImmediate(readyTimer);
        sockets.delete(socket);
        if (sockets.size === 0) socketsBySession.delete(id);
      };

      const poll = async (): Promise<void> => {
        if (closed || polling || !readySent) return;
        if (socket.bufferedAmount > WS_MAX_BUFFERED_BYTES) return;
        polling = true;
        try {
          const result = await ctx.agent.call<AgentTerminalOutput>(
            "GET",
            `/terminal/sessions/${encodeURIComponent(id)}/output?since=${offset}`,
          );
          if (closed) return;
          offset = result.next;
          if (result.data || (result.droppedBytes ?? 0) > 0) {
            send({
              type: "output",
              data: result.data,
              ...((result.droppedBytes ?? 0) > 0
                ? { droppedBytes: result.droppedBytes }
                : {}),
            });
          }
          if (!result.alive) {
            send({ type: "exit", code: result.exitCode ?? null });
            stop();
            socket.close(1000, "terminal exited");
          }
        } catch (err) {
          if (closed) return;
          if (err instanceof ApiError && err.code === "NOT_FOUND") {
            // 유휴 타임아웃/명시적 종료 등으로 에이전트 세션이 사라진 경우
            send({ type: "exit", code: null });
            stop();
            socket.close(1000, "terminal closed");
          } else {
            send({
              type: "error",
              message:
                err instanceof ApiError
                  ? err.message
                  : "터미널 연결에 문제가 발생했습니다. 재연결해 주세요.",
            });
            stop();
            socket.close(1011, "terminal bridge error");
          }
        } finally {
          polling = false;
        }
      };
      const pollTimer = setInterval(() => void poll(), WS_POLL_INTERVAL_MS);
      pollTimer.unref?.();
      // ready를 다음 틱에 보내 클라이언트가 message 리스너를 붙인 뒤 받게 하고,
      // output이 ready보다 먼저 도착하지 않게 한다.
      const readyTimer = setImmediate(() => {
        if (closed) return;
        readySent = true;
        send({ type: "ready", username: session.username, cwd: session.cwd });
        void poll();
      });
      readyTimer.unref?.();

      // 입력 순서 보장: 메시지를 큐에 넣어 순차 처리한다. 큐 폭주는 상한으로 막는다.
      let queue: Promise<void> = Promise.resolve();
      let queuedMessages = 0;
      let queuedBytes = 0;
      socket.on("message", (raw: Buffer | ArrayBuffer | Buffer[]) => {
        const rawBytes = Buffer.byteLength(raw.toString(), "utf8");
        if (
          queuedMessages >= WS_MAX_QUEUED_MESSAGES ||
          queuedBytes + rawBytes > WS_MAX_QUEUED_BYTES
        ) {
          send({ type: "error", message: "터미널 입력이 너무 빠릅니다. 잠시 후 다시 시도해 주세요." });
          return;
        }
        queuedMessages += 1;
        queuedBytes += rawBytes;
        queue = queue.then(async () => {
          queuedMessages -= 1;
          queuedBytes -= rawBytes;
          if (closed) return;
          let message: { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
          try {
            message = JSON.parse(raw.toString()) as typeof message;
          } catch {
            send({ type: "error", message: "터미널 메시지를 해석할 수 없습니다." });
            return;
          }
          try {
            if (message.type === "ping") {
              send({ type: "pong" });
            } else if (message.type === "input") {
              if (typeof message.data !== "string") {
                send({ type: "error", message: "터미널 입력이 올바르지 않습니다." });
                return;
              }
              if (Buffer.byteLength(message.data, "utf8") > 64 * 1024) {
                send({ type: "error", message: "터미널 입력 크기가 상한을 초과했습니다." });
                return;
              }
              await ctx.agent.call("POST", `/terminal/sessions/${encodeURIComponent(id)}/input`, {
                data: message.data,
              });
              void poll();
            } else if (message.type === "resize") {
              const { cols, rows } = clampTerminalSize(message.cols, message.rows);
              await ctx.agent.call("POST", `/terminal/sessions/${encodeURIComponent(id)}/resize`, {
                cols,
                rows,
              });
            } else {
              send({ type: "error", message: "알 수 없는 터미널 메시지입니다." });
            }
          } catch (err) {
            send({
              type: "error",
              message:
                err instanceof ApiError ? err.message : "터미널 요청을 처리할 수 없습니다.",
            });
          }
        });
      });

      socket.on("close", stop);
      socket.on("error", stop);
    },
  );

  app.post(
    "/api/terminal/sessions/:id/input",
    { preHandler: requirePerm(ctx, "terminal.use") },
    async (req) => {
      const { id } = assertSessionOwner(req);
      const body = parseBody(terminalInputSchema, req.body);
      return ctx.agent.call("POST", `/terminal/sessions/${encodeURIComponent(id)}/input`, body);
    },
  );

  app.get(
    "/api/terminal/sessions/:id/output",
    { preHandler: requirePerm(ctx, "terminal.use") },
    async (req) => {
      const { id } = assertSessionOwner(req);
      const since = String((req.query as Record<string, unknown>).since ?? "0");
      return ctx.agent.call(
        "GET",
        `/terminal/sessions/${encodeURIComponent(id)}/output?since=${encodeURIComponent(since)}`,
      );
    },
  );

  app.delete(
    "/api/terminal/sessions/:id",
    { preHandler: requirePerm(ctx, "terminal.use") },
    async (req) => {
      const { id, cwd } = assertSessionOwner(req);
      await closeSession(id);
      auditLog(
        ctx,
        req,
        "terminal.close",
        req.account?.linux_username ?? "",
        `cwd=${cwd || "."}`,
      );
      return { ok: true };
    },
  );
}
