import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { LINUX_NAME_PATTERN, ROLES, validateLinuxName } from "@sunset-linux/shared";
import {
  LoginRateLimiter,
  createSession,
  destroySession,
  publicUser,
  requireAuth,
  requirePerm,
} from "./auth.js";
import { auditLog, parseBody, type AppContext } from "./context.js";
import type { AccountRow } from "./db.js";
import { ApiError, badRequest, conflict, notFound, unauthorized } from "./errors.js";

const loginSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(256),
});

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(8, "새 비밀번호는 8자 이상이어야 합니다.").max(256),
});

const accountCreateSchema = z.object({
  username: z.string().regex(LINUX_NAME_PATTERN, "계정 이름 형식이 올바르지 않습니다."),
  displayName: z.string().min(1).max(64),
  password: z.string().min(8, "비밀번호는 8자 이상이어야 합니다.").max(256),
  role: z.enum(ROLES),
  linuxUsername: z
    .string()
    .regex(LINUX_NAME_PATTERN, "리눅스 사용자 이름 형식이 올바르지 않습니다.")
    .nullable()
    .optional(),
});

const accountPatchSchema = z.object({
  displayName: z.string().min(1).max(64).optional(),
  role: z.enum(ROLES).optional(),
  linuxUsername: z
    .string()
    .regex(LINUX_NAME_PATTERN, "리눅스 사용자 이름 형식이 올바르지 않습니다.")
    .nullable()
    .optional(),
  password: z.string().min(8, "비밀번호는 8자 이상이어야 합니다.").max(256).optional(),
});

function settingsView(ctx: AppContext): {
  terminalEnabled: boolean;
  siteName: string;
  sessionHours: number;
} {
  return {
    terminalEnabled: ctx.db.getSetting("terminalEnabled") !== "0",
    siteName: ctx.db.getSetting("siteName") ?? "SUNSET Linux Manager",
    sessionHours: Number(ctx.db.getSetting("sessionHours") ?? ctx.config.sessionHours),
  };
}

export { settingsView };

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  const limiter = new LoginRateLimiter();

  app.post("/api/auth/login", async (req, reply) => {
    const body = parseBody(loginSchema, req.body);
    if (limiter.isBlocked(body.username, req.ip)) {
      throw new ApiError(429, "TOO_MANY_ATTEMPTS", "로그인 시도가 너무 많습니다. 10분 후 다시 시도해 주세요.");
    }
    const account = ctx.db.raw
      .prepare("SELECT * FROM accounts WHERE username = ?")
      .get(body.username) as AccountRow | undefined;
    const ok = account ? await bcrypt.compare(body.password, account.password_hash) : false;
    if (!account || !ok) {
      limiter.recordFailure(body.username, req.ip);
      ctx.db.audit(body.username, "auth.login_failed", body.username, "", req.ip);
      throw unauthorized("계정 이름 또는 비밀번호가 올바르지 않습니다.");
    }
    limiter.clear(body.username, req.ip);
    createSession(ctx, reply, account);
    req.account = account;
    auditLog(ctx, req, "auth.login", account.username);
    return { user: publicUser(account) };
  });

  app.post("/api/auth/logout", { preHandler: requireAuth(ctx) }, async (req, reply) => {
    auditLog(ctx, req, "auth.logout", req.account?.username ?? "");
    destroySession(ctx, req, reply);
    return { ok: true };
  });

  app.get("/api/auth/me", { preHandler: requireAuth(ctx) }, async (req) => {
    const health = await ctx.agent.health();
    return {
      user: publicUser(req.account as AccountRow),
      agent: { mode: health?.mode ?? "unknown", ok: health?.ok ?? false },
      settings: settingsView(ctx),
    };
  });

  app.post("/api/auth/password", { preHandler: requireAuth(ctx) }, async (req) => {
    const body = parseBody(passwordChangeSchema, req.body);
    const account = req.account as AccountRow;
    const ok = await bcrypt.compare(body.currentPassword, account.password_hash);
    if (!ok) throw badRequest("현재 비밀번호가 올바르지 않습니다.");
    const hash = await bcrypt.hash(body.newPassword, ctx.config.bcryptRounds);
    ctx.db.raw.prepare("UPDATE accounts SET password_hash = ? WHERE id = ?").run(hash, account.id);
    auditLog(ctx, req, "auth.password_change", account.username);
    return { ok: true };
  });

  // ---- 콘솔 계정 관리 (accounts.write) ----
  app.get("/api/accounts", { preHandler: requirePerm(ctx, "accounts.write") }, async () => {
    const rows = ctx.db.raw
      .prepare("SELECT * FROM accounts ORDER BY id")
      .all() as unknown as AccountRow[];
    return { items: rows.map((row) => ({ ...publicUser(row), createdAt: row.created_at })) };
  });

  app.post("/api/accounts", { preHandler: requirePerm(ctx, "accounts.write") }, async (req, reply) => {
    const body = parseBody(accountCreateSchema, req.body);
    if (body.linuxUsername) {
      const problem = validateLinuxName(body.linuxUsername);
      if (problem && body.linuxUsername !== "demo") throw badRequest(problem);
    }
    const exists = ctx.db.raw
      .prepare("SELECT id FROM accounts WHERE username = ?")
      .get(body.username);
    if (exists) throw conflict(`이미 존재하는 계정입니다: ${body.username}`);
    const hash = await bcrypt.hash(body.password, ctx.config.bcryptRounds);
    const result = ctx.db.raw
      .prepare(
        `INSERT INTO accounts (username, display_name, password_hash, role, linux_username, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        body.username,
        body.displayName,
        hash,
        body.role,
        body.linuxUsername ?? null,
        new Date().toISOString(),
      );
    auditLog(ctx, req, "accounts.create", body.username, `role=${body.role}`);
    const created = ctx.db.raw
      .prepare("SELECT * FROM accounts WHERE id = ?")
      .get(Number(result.lastInsertRowid)) as unknown as AccountRow;
    reply.status(201);
    return { user: publicUser(created) };
  });

  app.patch("/api/accounts/:id", { preHandler: requirePerm(ctx, "accounts.write") }, async (req) => {
    const id = Number((req.params as { id: string }).id);
    const body = parseBody(accountPatchSchema, req.body);
    const target = ctx.db.raw.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as
      | AccountRow
      | undefined;
    if (!target) throw notFound("계정을 찾을 수 없습니다.");
    if (body.role && body.role !== target.role) {
      if (target.id === req.account?.id) throw badRequest("본인 계정의 역할은 변경할 수 없습니다.");
      if (target.role === "admin") {
        const admins = ctx.db.raw
          .prepare("SELECT COUNT(*) AS c FROM accounts WHERE role = 'admin'")
          .get() as { c: number };
        if (admins.c <= 1) throw badRequest("마지막 관리자 계정의 역할은 변경할 수 없습니다.");
      }
    }
    if (body.displayName !== undefined) {
      ctx.db.raw.prepare("UPDATE accounts SET display_name = ? WHERE id = ?").run(body.displayName, id);
    }
    if (body.role !== undefined) {
      ctx.db.raw.prepare("UPDATE accounts SET role = ? WHERE id = ?").run(body.role, id);
    }
    if (body.linuxUsername !== undefined) {
      ctx.db.raw
        .prepare("UPDATE accounts SET linux_username = ? WHERE id = ?")
        .run(body.linuxUsername, id);
    }
    if (body.password !== undefined) {
      const hash = await bcrypt.hash(body.password, ctx.config.bcryptRounds);
      ctx.db.raw.prepare("UPDATE accounts SET password_hash = ? WHERE id = ?").run(hash, id);
    }
    auditLog(ctx, req, "accounts.update", target.username, body.role ? `role=${body.role}` : "");
    const updated = ctx.db.raw.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as unknown as AccountRow;
    return { user: publicUser(updated) };
  });

  app.delete("/api/accounts/:id", { preHandler: requirePerm(ctx, "accounts.write") }, async (req) => {
    const id = Number((req.params as { id: string }).id);
    const target = ctx.db.raw.prepare("SELECT * FROM accounts WHERE id = ?").get(id) as
      | AccountRow
      | undefined;
    if (!target) throw notFound("계정을 찾을 수 없습니다.");
    if (target.id === req.account?.id) throw badRequest("본인 계정은 삭제할 수 없습니다.");
    if (target.role === "admin") {
      const admins = ctx.db.raw
        .prepare("SELECT COUNT(*) AS c FROM accounts WHERE role = 'admin'")
        .get() as { c: number };
      if (admins.c <= 1) throw badRequest("마지막 관리자 계정은 삭제할 수 없습니다.");
    }
    ctx.db.raw.prepare("DELETE FROM sessions WHERE account_id = ?").run(id);
    ctx.db.raw.prepare("DELETE FROM accounts WHERE id = ?").run(id);
    auditLog(ctx, req, "accounts.delete", target.username);
    return { ok: true };
  });
}
