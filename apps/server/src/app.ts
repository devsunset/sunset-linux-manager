import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createGzip } from "node:zlib";
import Fastify, { LogController, type FastifyInstance } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyMultipart from "@fastify/multipart";
import fastifyWebsocket from "@fastify/websocket";
import { AgentClient } from "./agent-client.js";
import { assertProductionSecrets, type ServerConfig } from "./config.js";
import type { AppContext } from "./context.js";
import { Db } from "./db.js";
import { ApiError } from "./errors.js";
import { mimeTypeFor, resolveInScope } from "./files.js";
import { registerAdminRoutes } from "./routes-admin.js";
import { registerAuthRoutes } from "./routes-auth.js";
import { registerFileRoutes } from "./routes-files.js";
import { registerLinuxRoutes } from "./routes-linux.js";
import { registerSystemRoutes } from "./routes-system.js";
import { registerTerminalRoutes } from "./routes-terminal.js";
import { seedFiles } from "./seed-files.js";

export interface BuiltApp {
  app: FastifyInstance;
  ctx: AppContext;
  close: () => Promise<void>;
}

/** 공유 토큰이 로그에 남지 않게 URL을 마스킹한다. */
export function maskSensitiveUrl(url: string): string {
  return url.replace(/\/s\/[^/?#]+/g, "/s/***");
}

const COMPRESSIBLE = /^(text\/|application\/(json|javascript|xml)|image\/svg)/;

export async function buildApp(config: ServerConfig): Promise<BuiltApp> {
  // 운영 모드 기본 비밀값 기동 거부(loadConfig를 거치지 않은 경우도 방어).
  assertProductionSecrets(config);
  const db = new Db(config);
  await db.seed(config);
  mkdirSync(config.filesRoot, { recursive: true, mode: 0o700 });
  // 샘플 파일은 데모 모드에서만 만든다.
  if (config.seedDemo) seedFiles(config.filesRoot);
  db.cleanupExpired(config.auditRetentionDays ?? 365);
  db.tightenFilePermissions();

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
          serializers: {
            req: (req: { method?: string; url?: string; hostname?: string; ip?: string }) => ({
              method: req.method,
              url: maskSensitiveUrl(req.url ?? ""),
              hostname: req.hostname,
              remoteAddress: req.ip,
            }),
          },
        }
      : false,
    // 터미널 폴링 로그 제외를 위해 기본 요청 로깅을 끄고 onResponse에서 선별 기록한다.
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 2 * 1024 * 1024,
    trustProxy: config.trustProxy ?? false,
  });

  await app.register(fastifyCookie);
  await app.register(fastifyMultipart, {
    limits: { fileSize: config.maxUploadBytes ?? 100 * 1024 * 1024, files: 1 },
  });
  // 콘솔 내장 터미널용 WebSocket (같은 포트/제품 안에서만 동작한다).
  await app.register(fastifyWebsocket, {
    options: { maxPayload: 128 * 1024 },
  });

  // 전 응답 보안 헤더 + 변경 요청 Origin 검사(CSRF)
  app.addHook("onRequest", async (req, reply) => {
    const urlPath = req.url.split("?")[0] ?? "";
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    reply.header("x-frame-options", "SAMEORIGIN");
    reply.header(
      "permissions-policy",
      "camera=(), microphone=(), geolocation=(), payment=()",
    );
    if (config.cookieSecure || req.protocol === "https") {
      reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    }
    if (urlPath.startsWith("/api/")) {
      reply.header(
        "content-security-policy",
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      );
    } else if (urlPath.startsWith("/s/")) {
      reply.header(
        "content-security-policy",
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      );
    } else {
      reply.header(
        "content-security-policy",
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
          "img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; " +
          "connect-src 'self' ws: wss:; frame-ancestors 'self'; base-uri 'self'; form-action 'self'",
      );
    }

    const mutating = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
    if (mutating && (urlPath.startsWith("/api/") || urlPath.startsWith("/s/"))) {
      const origin = req.headers.origin;
      if (origin) {
        let originHost: string;
        try {
          originHost = new URL(origin).host;
        } catch {
          throw new ApiError(403, "FORBIDDEN", "요청 출처가 올바르지 않습니다.");
        }
        const forwardedHost = config.trustProxy
          ? (Array.isArray(req.headers["x-forwarded-host"])
              ? req.headers["x-forwarded-host"][0]
              : req.headers["x-forwarded-host"])
          : undefined;
        const host = forwardedHost?.split(",")[0]?.trim() || req.headers.host;
        if (originHost !== host) {
          throw new ApiError(403, "FORBIDDEN", "교차 출처 요청은 허용하지 않습니다.");
        }
      }
      const fetchSite = req.headers["sec-fetch-site"];
      if (fetchSite === "cross-site") {
        throw new ApiError(403, "FORBIDDEN", "교차 출처 요청은 허용하지 않습니다.");
      }
    }
  });

  // 선별 요청 로그: 터미널 폴링/헬스 체크는 제외한다.
  app.addHook("onResponse", async (req, reply) => {
    if (!config.logger) return;
    const urlPath = req.url.split("?")[0] ?? "";
    if (urlPath === "/api/health") return;
    if (/^\/api\/terminal\/sessions\/[^/]+\/output$/.test(urlPath)) return;
    req.log.info(
      {
        method: req.method,
        url: maskSensitiveUrl(req.url),
        statusCode: reply.statusCode,
        responseTimeMs: Math.round(reply.elapsedTime),
      },
      "request completed",
    );
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      reply.status(err.status).send({ error: err.message, code: err.code });
      return;
    }
    // 동시성 등으로 인한 DB UNIQUE 위반은 409로 매핑한다.
    if (err instanceof Error && err.message.includes("UNIQUE constraint")) {
      reply
        .status(409)
        .send({ error: "이미 존재하는 항목과 충돌했습니다.", code: "CONFLICT" });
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
  registerSystemRoutes(app, ctx);

  // 만료 세션/감사 로그 주기 정리
  const cleanupTimer = setInterval(
    () => {
      try {
        db.cleanupExpired(config.auditRetentionDays ?? 365);
      } catch {
        // 정리 실패는 다음 주기에 다시 시도한다.
      }
    },
    60 * 60 * 1000,
  );
  cleanupTimer.unref?.();

  // 정적 콘솔 서빙: apps/console/dist가 있으면 SPA fallback, 없으면 안내 JSON.
  const indexHtml = join(config.consoleDist, "index.html");
  app.setNotFoundHandler(async (req, reply) => {
    const urlPath = req.url.split("?")[0] ?? "";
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
    if ((req.method === "GET" || req.method === "HEAD") && urlPath !== "/") {
      try {
        const candidate = resolveInScope(config.consoleDist, decodeURIComponent(urlPath));
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          const info = statSync(candidate);
          const contentType = mimeTypeFor(candidate);
          const etag = `W/"${info.size}-${Math.floor(info.mtimeMs)}"`;
          reply.header("content-type", contentType);
          reply.header("etag", etag);
          // 해시가 붙은 번들 자산은 영구 캐시, 그 외는 짧게 캐시한다.
          if (urlPath.startsWith("/assets/")) {
            reply.header("cache-control", "public, max-age=31536000, immutable");
          } else {
            reply.header("cache-control", "public, max-age=3600");
          }
          const ifNoneMatch = req.headers["if-none-match"];
          if (ifNoneMatch && ifNoneMatch.split(",").map((v) => v.trim()).includes(etag)) {
            reply.status(304);
            return reply.send();
          }
          if (req.method === "HEAD") {
            reply.header("content-length", info.size);
            return reply.send();
          }
          const acceptEncoding = String(req.headers["accept-encoding"] ?? "");
          if (acceptEncoding.includes("gzip") && COMPRESSIBLE.test(contentType) && info.size > 1024) {
            reply.header("content-encoding", "gzip");
            reply.header("vary", "accept-encoding");
            return reply.send(createReadStream(candidate).pipe(createGzip({ level: 6 })));
          }
          reply.header("content-length", info.size);
          return reply.send(createReadStream(candidate));
        }
      } catch {
        // jail 탈출 시도는 SPA fallback으로 흡수한다.
      }
    }
    reply.header("content-type", "text/html; charset=utf-8");
    reply.header("cache-control", "no-cache");
    if (req.method === "HEAD") {
      reply.header("content-length", statSync(indexHtml).size);
      return reply.send();
    }
    return reply.send(createReadStream(indexHtml));
  });

  return {
    app,
    ctx,
    close: async () => {
      clearInterval(cleanupTimer);
      await ctx.closeAllTerminals?.().catch(() => undefined);
      await app.close();
      ctx.agent.close();
      db.close();
    },
  };
}
