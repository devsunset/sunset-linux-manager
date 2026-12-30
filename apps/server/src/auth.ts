import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { hasPermission, permissionsForRole, type ConsoleUser, type Permission } from "@sunset-linux/shared";
import type { AppContext } from "./context.js";
import type { AccountRow } from "./db.js";
import { forbidden, unauthorized } from "./errors.js";

export const SESSION_COOKIE = "slm_session";

export function publicUser(account: AccountRow): ConsoleUser {
  return {
    id: account.id,
    username: account.username,
    displayName: account.display_name,
    role: account.role,
    linuxUsername: account.linux_username,
    permissions: permissionsForRole(account.role),
  };
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function sessionHours(ctx: AppContext): number {
  const stored = Number(ctx.db.getSetting("sessionHours"));
  return Number.isFinite(stored) && stored > 0 ? stored : ctx.config.sessionHours;
}

export function createSession(ctx: AppContext, reply: FastifyReply, account: AccountRow): void {
  const token = randomBytes(32).toString("base64url");
  const hours = sessionHours(ctx);
  const now = new Date();
  const expires = new Date(now.getTime() + hours * 3600 * 1000);
  ctx.db.raw
    .prepare(
      "INSERT INTO sessions (token_hash, account_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    )
    .run(hashToken(token), account.id, expires.toISOString(), now.toISOString());
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: hours * 3600,
  });
}

export function destroySession(ctx: AppContext, req: FastifyRequest, reply: FastifyReply): void {
  const token = req.cookies?.[SESSION_COOKIE];
  if (token) {
    ctx.db.raw.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
  }
  reply.clearCookie(SESSION_COOKIE, { path: "/" });
}

export function currentAccount(ctx: AppContext, req: FastifyRequest): AccountRow | null {
  const token = req.cookies?.[SESSION_COOKIE];
  if (!token) return null;
  const row = ctx.db.raw
    .prepare(
      `SELECT a.* FROM sessions s JOIN accounts a ON a.id = s.account_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .get(hashToken(token), new Date().toISOString()) as AccountRow | undefined;
  return row ?? null;
}

/** 로그인 필수 preHandler. 성공하면 req.account를 채운다. */
export function requireAuth(ctx: AppContext) {
  return async (req: FastifyRequest): Promise<void> => {
    const account = currentAccount(ctx, req);
    if (!account) throw unauthorized();
    req.account = account;
  };
}

/** 권한 코드 기반 preHandler. 메뉴/라우트/API가 같은 코드 체계를 쓴다. */
export function requirePerm(ctx: AppContext, permission: Permission) {
  return async (req: FastifyRequest): Promise<void> => {
    const account = currentAccount(ctx, req);
    if (!account) throw unauthorized();
    req.account = account;
    if (!hasPermission(account.role, permission)) throw forbidden();
  };
}

/** 로그인 실패 제한: 계정+IP 기준 10분 내 10회 실패 시 차단. */
export class LoginRateLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly windowMs = 10 * 60 * 1000;
  private readonly maxFailures = 10;

  private key(username: string, ip: string): string {
    return `${username.toLowerCase()}|${ip}`;
  }

  isBlocked(username: string, ip: string): boolean {
    const now = Date.now();
    const list = (this.failures.get(this.key(username, ip)) ?? []).filter(
      (t) => now - t < this.windowMs,
    );
    this.failures.set(this.key(username, ip), list);
    return list.length >= this.maxFailures;
  }

  recordFailure(username: string, ip: string): void {
    const key = this.key(username, ip);
    const list = this.failures.get(key) ?? [];
    list.push(Date.now());
    this.failures.set(key, list);
  }

  clear(username: string, ip: string): void {
    this.failures.delete(this.key(username, ip));
  }
}
