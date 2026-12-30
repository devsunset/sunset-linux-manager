import { rmSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import {
  hasControlChars,
  isReservedName,
  LINUX_NAME_PATTERN,
  ROLES,
  validateLinuxName,
  validatePassword,
} from "@sunset-linux/shared";
import {
  currentTokenHash,
  DUMMY_PASSWORD_HASH,
  invalidateSessions,
  LoginRateLimiter,
  createSession,
  destroySession,
  publicUser,
  requireAuth,
  requirePerm,
} from "./auth.js";
import { auditLog, parseBody, type AppContext } from "./context.js";
import type { AccountRow, SessionRow } from "./db.js";
import { ApiError, badRequest, conflict, notFound, unauthorized } from "./errors.js";
import {
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  otpauthUrl,
  verifyTotp,
} from "./totp.js";

const loginSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(256),
  totp: z.string().max(32).optional(),
});

const passwordField = (minLength = 8) =>
  z
    .string()
    .max(256)
    .refine((value) => validatePassword(value, { minLength }) === null, {
      message: "비밀번호 정책에 맞지 않습니다(8자 이상, 제어문자 불가, UTF-8 72바이트 이하).",
    });

const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: passwordField(),
});

const linuxUsernameField = z
  .string()
  .regex(LINUX_NAME_PATTERN, "리눅스 사용자 이름 형식이 올바르지 않습니다.")
  .nullable()
  .optional();

const accountCreateSchema = z.object({
  username: z.string().regex(LINUX_NAME_PATTERN, "계정 이름 형식이 올바르지 않습니다."),
  displayName: z.string().min(1).max(64),
  password: passwordField(),
  role: z.enum(ROLES),
  linuxUsername: linuxUsernameField,
});

const accountPatchSchema = z.object({
  displayName: z.string().min(1).max(64).optional(),
  role: z.enum(ROLES).optional(),
  linuxUsername: linuxUsernameField,
  password: passwordField().optional(),
});

const totpEnableSchema = z.object({ code: z.string().min(1).max(32) });
const totpDisableSchema = z.object({
  password: z.string().min(1).max(256),
  code: z.string().min(1).max(32),
});

function settingsView(ctx: AppContext): {
  terminalEnabled: boolean;
  siteName: string;
  sessionHours: number;
  uploadQuotaMb: number;
} {
  const quotaSetting = ctx.db.getSetting("uploadQuotaMb");
  const quotaMb =
    quotaSetting !== null && Number.isFinite(Number(quotaSetting))
      ? Number(quotaSetting)
      : Math.round((ctx.config.uploadQuotaBytes ?? 0) / (1024 * 1024));
  return {
    terminalEnabled: ctx.db.getSetting("terminalEnabled") !== "0",
    siteName: ctx.db.getSetting("siteName") ?? "SUNSET Linux Manager",
    sessionHours: Number(ctx.db.getSetting("sessionHours") ?? ctx.config.sessionHours),
    uploadQuotaMb: quotaMb,
  };
}

export { settingsView };

/** 계정 파일 쿼터 바이트. 설정 화면 값이 있으면 우선, 0이면 무제한. */
export function uploadQuotaBytes(ctx: AppContext): number {
  const quotaSetting = ctx.db.getSetting("uploadQuotaMb");
  if (quotaSetting !== null && Number.isFinite(Number(quotaSetting))) {
    return Math.max(0, Number(quotaSetting)) * 1024 * 1024;
  }
  return ctx.config.uploadQuotaBytes ?? 0;
}

/**
 * linux_username 연결 검증: 예약 이름(root 등) 금지, 중복 금지.
 * 한 리눅스 계정을 두 콘솔 계정이 공유하면 터미널 소유권이 섞인다.
 */
function assertLinuxUsernameLink(
  ctx: AppContext,
  linuxUsername: string | null | undefined,
  excludeAccountId?: number,
): void {
  if (!linuxUsername) return;
  const problem = validateLinuxName(linuxUsername);
  if (problem) throw badRequest(problem);
  const existing = ctx.db.raw
    .prepare("SELECT id, username FROM accounts WHERE linux_username = ?")
    .get(linuxUsername) as { id: number; username: string } | undefined;
  if (existing && existing.id !== excludeAccountId) {
    throw conflict(
      `리눅스 계정 '${linuxUsername}'은(는) 이미 콘솔 계정 '${existing.username}'에 연결되어 있습니다.`,
    );
  }
}

function assertDisplayName(displayName: string): void {
  if (hasControlChars(displayName)) {
    throw badRequest("표시 이름에 제어문자를 사용할 수 없습니다.");
  }
}

/** 비밀번호 변경/계정 삭제 시 공유 링크와 터미널까지 함께 무효화한다. */
async function invalidateAccountAccess(
  ctx: AppContext,
  account: AccountRow,
  options: { keepTokenHash?: string | null },
): Promise<void> {
  invalidateSessions(ctx, account.id, options.keepTokenHash ?? null);
  ctx.db.raw.prepare("DELETE FROM shares WHERE owner = ?").run(account.username);
  await ctx.closeTerminalsForAccount?.(account.id);
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  const limiter = new LoginRateLimiter();

  app.get("/api/auth/config", async () => {
    return { demoMode: ctx.config.demoMode ?? ctx.config.seedDemo };
  });

  app.post("/api/auth/login", async (req, reply) => {
    const body = parseBody(loginSchema, req.body);
    if (limiter.isBlocked(body.username, req.ip)) {
      throw new ApiError(429, "TOO_MANY_ATTEMPTS", "로그인 시도가 너무 많습니다. 10분 후 다시 시도해 주세요.");
    }
    const account = ctx.db.raw
      .prepare("SELECT * FROM accounts WHERE username = ?")
      .get(body.username) as AccountRow | undefined;
    // 계정이 없어도 더미 해시와 비교해 타이밍으로 계정 존재를 알 수 없게 한다.
    const ok = await bcrypt.compare(body.password, account?.password_hash ?? DUMMY_PASSWORD_HASH);
    if (!account || !ok) {
      limiter.recordFailure(body.username, req.ip);
      ctx.db.audit(body.username, "auth.login_failed", body.username, "", req.ip);
      throw unauthorized("계정 이름 또는 비밀번호가 올바르지 않습니다.");
    }

    if (account.totp_enabled === 1) {
      if (!body.totp) {
        // 비밀번호가 맞은 뒤에만 2FA 필요 사실을 알린다.
        throw new ApiError(401, "TOTP_REQUIRED", "인증 앱의 6자리 코드를 입력해 주세요.");
      }
      const secret = account.totp_secret
        ? decryptSecret(account.totp_secret, ctx.config.secretEncryptionKey)
        : "";
      const totpOk = secret !== "" && verifyTotp(secret, body.totp);
      let recoveryOk = false;
      if (!totpOk) {
        const codeHash = hashRecoveryCode(body.totp);
        const row = ctx.db.raw
          .prepare(
            "SELECT id FROM totp_recovery_codes WHERE account_id = ? AND code_hash = ? AND used_at IS NULL",
          )
          .get(account.id, codeHash) as { id: number } | undefined;
        if (row) {
          ctx.db.raw
            .prepare("UPDATE totp_recovery_codes SET used_at = ? WHERE id = ?")
            .run(new Date().toISOString(), row.id);
          recoveryOk = true;
        }
      }
      if (!totpOk && !recoveryOk) {
        limiter.recordFailure(body.username, req.ip);
        ctx.db.audit(body.username, "auth.login_failed", body.username, "totp", req.ip);
        throw new ApiError(401, "TOTP_INVALID", "인증 코드가 올바르지 않습니다.");
      }
    }

    limiter.clear(body.username, req.ip);
    createSession(ctx, req, reply, account);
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
      demoMode: ctx.config.demoMode ?? ctx.config.seedDemo,
    };
  });

  app.post("/api/auth/password", { preHandler: requireAuth(ctx) }, async (req) => {
    const body = parseBody(passwordChangeSchema, req.body);
    const account = req.account as AccountRow;
    const ok = await bcrypt.compare(body.currentPassword, account.password_hash);
    if (!ok) throw badRequest("현재 비밀번호가 올바르지 않습니다.");
    const hash = await bcrypt.hash(body.newPassword, ctx.config.bcryptRounds);
    ctx.db.raw.prepare("UPDATE accounts SET password_hash = ? WHERE id = ?").run(hash, account.id);
    // 현재 세션만 남기고 다른 세션·공유·터미널을 무효화한다.
    await invalidateAccountAccess(ctx, account, { keepTokenHash: currentTokenHash(req) });
    auditLog(ctx, req, "auth.password_change", account.username);
    return { ok: true };
  });

  // ---- 본인 세션 목록/종료 ----
  app.get("/api/auth/sessions", { preHandler: requireAuth(ctx) }, async (req) => {
    const account = req.account as AccountRow;
    const current = currentTokenHash(req);
    const rows = ctx.db.raw
      .prepare(
        `SELECT * FROM sessions WHERE account_id = ? AND expires_at > ?
         ORDER BY created_at DESC`,
      )
      .all(account.id, new Date().toISOString()) as unknown as SessionRow[];
    return {
      items: rows.map((row) => ({
        id: row.id,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        userAgent: row.user_agent,
        ip: row.ip,
        current: row.token_hash === current,
      })),
    };
  });

  app.delete("/api/auth/sessions/others", { preHandler: requireAuth(ctx) }, async (req) => {
    const account = req.account as AccountRow;
    invalidateSessions(ctx, account.id, currentTokenHash(req));
    auditLog(ctx, req, "auth.sessions_revoke", account.username, "others");
    return { ok: true };
  });

  // ---- 2FA TOTP ----
  app.post("/api/auth/totp/setup", { preHandler: requireAuth(ctx) }, async (req) => {
    const account = req.account as AccountRow;
    if (account.totp_enabled === 1) {
      throw conflict("이미 2단계 인증이 켜져 있습니다. 먼저 끈 뒤 다시 설정해 주세요.");
    }
    const secret = generateTotpSecret();
    ctx.db.raw
      .prepare("UPDATE accounts SET totp_pending_secret = ? WHERE id = ?")
      .run(encryptSecret(secret, ctx.config.secretEncryptionKey), account.id);
    auditLog(ctx, req, "auth.totp_setup", account.username);
    return { secret, otpauthUrl: otpauthUrl(secret, account.username) };
  });

  app.post("/api/auth/totp/enable", { preHandler: requireAuth(ctx) }, async (req) => {
    const body = parseBody(totpEnableSchema, req.body);
    const account = req.account as AccountRow;
    if (account.totp_enabled === 1) throw conflict("이미 2단계 인증이 켜져 있습니다.");
    if (!account.totp_pending_secret) {
      throw badRequest("먼저 2단계 인증 설정을 시작해 주세요.");
    }
    const secret = decryptSecret(account.totp_pending_secret, ctx.config.secretEncryptionKey);
    if (!verifyTotp(secret, body.code)) {
      throw badRequest("인증 코드가 올바르지 않습니다. 인증 앱의 현재 코드를 입력해 주세요.");
    }
    const recoveryCodes = generateRecoveryCodes(8);
    const now = new Date().toISOString();
    ctx.db.raw.exec("BEGIN");
    try {
      ctx.db.raw
        .prepare(
          "UPDATE accounts SET totp_secret = ?, totp_pending_secret = NULL, totp_enabled = 1 WHERE id = ?",
        )
        .run(encryptSecret(secret, ctx.config.secretEncryptionKey), account.id);
      ctx.db.raw.prepare("DELETE FROM totp_recovery_codes WHERE account_id = ?").run(account.id);
      const insert = ctx.db.raw.prepare(
        "INSERT INTO totp_recovery_codes (account_id, code_hash, used_at, created_at) VALUES (?, ?, NULL, ?)",
      );
      for (const code of recoveryCodes) insert.run(account.id, hashRecoveryCode(code), now);
      ctx.db.raw.exec("COMMIT");
    } catch (err) {
      ctx.db.raw.exec("ROLLBACK");
      throw err;
    }
    auditLog(ctx, req, "auth.totp_enable", account.username);
    // 복구코드는 이 응답에서 한 번만 보여준다. 해시만 저장한다.
    return { ok: true, recoveryCodes };
  });

  app.post("/api/auth/totp/disable", { preHandler: requireAuth(ctx) }, async (req) => {
    const body = parseBody(totpDisableSchema, req.body);
    const account = req.account as AccountRow;
    if (account.totp_enabled !== 1) throw badRequest("2단계 인증이 켜져 있지 않습니다.");
    const passwordOk = await bcrypt.compare(body.password, account.password_hash);
    if (!passwordOk) throw badRequest("비밀번호가 올바르지 않습니다.");
    const secret = account.totp_secret
      ? decryptSecret(account.totp_secret, ctx.config.secretEncryptionKey)
      : "";
    let codeOk = secret !== "" && verifyTotp(secret, body.code);
    if (!codeOk) {
      const row = ctx.db.raw
        .prepare(
          "SELECT id FROM totp_recovery_codes WHERE account_id = ? AND code_hash = ? AND used_at IS NULL",
        )
        .get(account.id, hashRecoveryCode(body.code)) as { id: number } | undefined;
      codeOk = row !== undefined;
    }
    if (!codeOk) throw badRequest("인증 코드가 올바르지 않습니다.");
    ctx.db.raw
      .prepare(
        "UPDATE accounts SET totp_secret = NULL, totp_pending_secret = NULL, totp_enabled = 0 WHERE id = ?",
      )
      .run(account.id);
    ctx.db.raw.prepare("DELETE FROM totp_recovery_codes WHERE account_id = ?").run(account.id);
    invalidateSessions(ctx, account.id, currentTokenHash(req));
    auditLog(ctx, req, "auth.totp_disable", account.username);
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
    assertDisplayName(body.displayName);
    if (
      isReservedName(body.username) &&
      !["admin", "operator", "viewer"].includes(body.username)
    ) {
      throw badRequest("시스템 예약 이름은 콘솔 계정으로 사용할 수 없습니다.");
    }
    assertLinuxUsernameLink(ctx, body.linuxUsername);
    const exists = ctx.db.raw
      .prepare("SELECT id FROM accounts WHERE username = ?")
      .get(body.username);
    if (exists) throw conflict(`이미 존재하는 계정입니다: ${body.username}`);
    const hash = await bcrypt.hash(body.password, ctx.config.bcryptRounds);
    let result: { lastInsertRowid: number | bigint };
    try {
      result = ctx.db.raw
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
        ) as { lastInsertRowid: number | bigint };
    } catch (err) {
      if (err instanceof Error && err.message.includes("UNIQUE constraint")) {
        throw conflict("이미 존재하는 계정이거나 이미 연결된 리눅스 계정입니다.");
      }
      throw err;
    }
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
    // 부분 적용 방지: 모든 검증을 먼저 끝낸 뒤 한 트랜잭션으로 적용한다.
    if (body.displayName !== undefined) assertDisplayName(body.displayName);
    if (body.linuxUsername !== undefined) {
      assertLinuxUsernameLink(ctx, body.linuxUsername, id);
    }
    if (body.role && body.role !== target.role) {
      if (target.id === req.account?.id) throw badRequest("본인 계정의 역할은 변경할 수 없습니다.");
      if (target.role === "admin") {
        const admins = ctx.db.raw
          .prepare("SELECT COUNT(*) AS c FROM accounts WHERE role = 'admin'")
          .get() as { c: number };
        if (admins.c <= 1) throw badRequest("마지막 관리자 계정의 역할은 변경할 수 없습니다.");
      }
    }
    const passwordHash =
      body.password !== undefined
        ? await bcrypt.hash(body.password, ctx.config.bcryptRounds)
        : undefined;
    ctx.db.raw.exec("BEGIN");
    try {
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
      if (passwordHash !== undefined) {
        ctx.db.raw.prepare("UPDATE accounts SET password_hash = ? WHERE id = ?").run(passwordHash, id);
      }
      ctx.db.raw.exec("COMMIT");
    } catch (err) {
      ctx.db.raw.exec("ROLLBACK");
      if (err instanceof Error && err.message.includes("UNIQUE constraint")) {
        throw conflict("이미 연결된 리눅스 계정입니다.");
      }
      throw err;
    }
    // 비밀번호 재설정/역할·연결 변경 시 기존 접근을 무효화한다.
    if (passwordHash !== undefined) {
      await invalidateAccountAccess(ctx, target, {
        keepTokenHash: target.id === req.account?.id ? currentTokenHash(req) : null,
      });
    } else if (
      (body.role !== undefined && body.role !== target.role) ||
      (body.linuxUsername !== undefined && body.linuxUsername !== target.linux_username)
    ) {
      await ctx.closeTerminalsForAccount?.(target.id);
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
    await ctx.closeTerminalsForAccount?.(target.id);
    // 세션/공유/휴지통/TOTP 복구코드까지 함께 정리한다.
    const trashRows = ctx.db.raw
      .prepare("SELECT id FROM trash WHERE owner = ?")
      .all(target.username) as unknown as Array<{ id: string }>;
    ctx.db.raw.exec("BEGIN");
    try {
      ctx.db.raw.prepare("DELETE FROM sessions WHERE account_id = ?").run(id);
      ctx.db.raw.prepare("DELETE FROM shares WHERE owner = ?").run(target.username);
      ctx.db.raw.prepare("DELETE FROM trash WHERE owner = ?").run(target.username);
      ctx.db.raw.prepare("DELETE FROM totp_recovery_codes WHERE account_id = ?").run(id);
      ctx.db.raw.prepare("DELETE FROM accounts WHERE id = ?").run(id);
      ctx.db.raw.exec("COMMIT");
    } catch (err) {
      ctx.db.raw.exec("ROLLBACK");
      throw err;
    }
    for (const row of trashRows) {
      rmSync(join(ctx.config.dataDir, "trash", row.id), { recursive: true, force: true });
    }
    auditLog(ctx, req, "accounts.delete", target.username);
    return { ok: true };
  });
}
