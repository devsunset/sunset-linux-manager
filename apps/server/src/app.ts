import { createReadStream, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyMultipart from "@fastify/multipart";
import fastifyWebsocket from "@fastify/websocket";
import { AgentClient } from "./agent-client.js";
import type { ServerConfig } from "./config.js";
import type { AppContext } from "./context.js";
import { Db } from "./db.js";
import { ApiError } from "./errors.js";
import { mimeTypeFor, resolveInScope } from "./files.js";
import { registerAdminRoutes } from "./routes-admin.js";
import { registerAuthRoutes } from "./routes-auth.js";
import { registerFileRoutes } from "./routes-files.js";
import { registerLinuxRoutes } from "./routes-linux.js";
import { registerTerminalRoutes } from "./routes-terminal.js";
import { seedFiles } from "./seed-files.js";

export interface BuiltApp {
  app: FastifyInstance;
  ctx: AppContext;
  close: () => Promise<void>;
}

export async function buildApp(config: ServerConfig): Promise<BuiltApp> {
  const db = new Db(config);
  await db.seed(config);
  seedFiles(config.filesRoot);

  const ctx: AppContext = {
    config,
    db,
    agent: new AgentClient({
      socketPath: config.agentSocket,
      tcpUrl: config.agentTcpUrl,
      token: config.agentToken,
    }),
    terminalSessions: new Map(),
  };

  const app = Fastify({
    logger: config.logger
      ? {
          // 요청 본문(비밀번호 등)은 로그에 남기지 않는다.
          redact: ["req.headers.cookie", "req.headers.authorization"],
        }
      : false,
    bodyLimit: 2 * 1024 * 1024,
  });

  await app.register(fastifyCookie);
  await app.register(fastifyMultipart, {
    limits: { fileSize: 100 * 1024 * 1024, files: 1 },
  });
  // 콘솔 내장 터미널용 WebSocket (같은 포트/제품 안에서만 동작한다).
  await app.register(fastifyWebsocket, {
    options: { maxPayload: 128 * 1024 },
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      reply.status(err.status).send({ error: err.message, code: err.code });
      return;
    }
    const statusCode = (err as { statusCode?: number }).statusCode;
    if (statusCode === 413) {
      reply.status(413).send({ error: "요청 크기가 상한을 초과했습니다.", code: "TOO_LARGE" });
      return;
    }
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      reply.status(statusCode).send({ error: "요청을 처리할 수 없습니다.", code: "BAD_REQUEST" });
      return;
    }
    req.log.error(err);
    reply.status(500).send({ error: "서버 내부 오류가 발생했습니다.", code: "INTERNAL" });
  });

  app.get("/api/health", async () => {
    const health = await ctx.agent.health();
    return {
      ok: true,
      agent: { mode: health?.mode ?? "unknown", ok: health?.ok ?? false, pty: health?.pty ?? false },
    };
  });

  registerAuthRoutes(app, ctx);
  registerFileRoutes(app, ctx);
  registerLinuxRoutes(app, ctx);
  registerTerminalRoutes(app, ctx);
  registerAdminRoutes(app, ctx);

  // 정적 콘솔 서빙: apps/console/dist가 있으면 SPA fallback, 없으면 안내 JSON.
  const indexHtml = join(config.consoleDist, "index.html");
  app.setNotFoundHandler(async (req, reply) => {
    const urlPath = req.url.split("?")[0];
    if (urlPath.startsWith("/api/") || urlPath.startsWith("/s/")) {
      reply.status(404).send({ error: "요청한 경로를 찾을 수 없습니다.", code: "NOT_FOUND" });
      return;
    }
    if (!existsSync(indexHtml)) {
      reply.status(200).send({
        name: "SUNSET Linux Manager",
        message:
          "콘솔 빌드(apps/console/dist)가 아직 없습니다. API는 /api 아래에서 동작합니다. 콘솔을 빌드한 뒤 다시 접속해 주세요.",
        api: "/api/health",
      });
      return;
    }
    if (req.method === "GET" && urlPath !== "/") {
      try {
        const candidate = resolveInScope(config.consoleDist, decodeURIComponent(urlPath));
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          reply.header("content-type", mimeTypeFor(candidate));
          return reply.send(createReadStream(candidate));
        }
      } catch {
        // jail 탈출 시도는 SPA fallback으로 흡수한다.
      }
    }
    reply.header("content-type", "text/html; charset=utf-8");
    return reply.send(createReadStream(indexHtml));
  });

  return {
    app,
    ctx,
    close: async () => {
      await app.close();
      db.close();
    },
  };
}
