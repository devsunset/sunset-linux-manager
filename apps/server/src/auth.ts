import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  hasPermission,
  permissionsForRole,
  stripControlChars,
  type ConsoleUser,
  type Permission,
} from "@sunset-linux/shared";
import type { AppContext } from "./context.js";
import type { AccountRow } from "./db.js";
import { forbidden, unauthorized } from "./errors.js";

export const SESSION_COOKIE = "slm_session";

/**
 * 계정이 없을 때도 bcrypt 비교를 수행해 계정 존재 여부를 타이밍으로
 * 알아낼 수 없게 한다. 임의 문자열의 rounds=10 해시다.
 */
export const DUMMY_PASSWORD_HASH =
  "$2b$10$/fjU.jtmzA6hp3j2/W.V2uc7/3rAEWJssv5cruCprpdZMX5AeIKz2";

export function publicUser(account: AccountRow): ConsoleUser {
  return {
    id: account.id,
    username: account.username,
    displayName: account.display_name,
    role: account.role,
    linuxUsername: account.linux_username,
    permissions: permissionsForRole(account.role),
    totpEnabled: account.totp_enabled === 1,
  };
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function sessionHours(ctx: AppContext): number {
  const stored = Number(ctx.db.getSetting("sessionHours"));
  return Number.isFinite(stored) && stored >= 1 && stored <= 24 * 30
    ? stored
    : ctx.config.sessionHours;
}

/** HTTPS 요청이면 Secure 쿠키를 붙인다. COOKIE_SECURE=true면 강제한다. */
function shouldUseSecureCookie(ctx: AppContext, req: FastifyRequest): boolean {
  if (ctx.config.cookieSecure) return true;
  if (req.protocol === "https") return true;
  if (ctx.config.trustProxy) {
    const forwarded = req.headers["x-forwarded-proto"];
    const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (proto?.split(",")[0]?.trim() === "https") return true;
  }
  return false;
}

export function createSession(
  ctx: AppContext,
  req: FastifyRequest,
  reply: FastifyReply,
  account: AccountRow,
): void {
  const token = randomBytes(32).toString("base64url");
  const hours = sessionHours(ctx);
  const now = new Date();
  const expires = new Date(now.getTime() + hours * 3600 * 1000);
  const userAgent = stripControlChars(String(req.headers["user-agent"] ?? "")).slice(0, 256);
  ctx.db.raw
    .prepare(
      `INSERT INTO sessions (token_hash, account_id, expires_at, created_at, id, user_agent, ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      hashToken(token),
      account.id,
      expires.toISOString(),
      now.toISOString(),
      randomUUID(),
      userAgent,
      req.ip ?? "",
    );
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: hours * 3600,
    secure: shouldUseSecureCookie(ctx, req),
  });
}

export function destroySession(ctx: AppContext, req: FastifyRequest, reply: FastifyReply): void {
  const token = req.cookies?.[SESSION_COOKIE];
  if (token) {
    ctx.db.raw.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
  }
  reply.clearCookie(SESSION_COOKIE, { path: "/" });
}

/** 현재 요청 세션의 토큰 해시 (세션 목록에서 현재 세션 표시용). */
export function currentTokenHash(req: FastifyRequest): string | null {
  const token = req.cookies?.[SESSION_COOKIE];
  return token ? hashToken(token) : null;
}

/**
 * 계정의 세션을 무효화한다. keepTokenHash가 있으면 그 세션(현재 세션)만 남긴다.
 * 비밀번호 변경 시 다른 기기 세션을 끊는 용도다.
 */
export function invalidateSessions(
  ctx: AppContext,
  accountId: number,
  keepTokenHash?: string | null,
): void {
  if (keepTokenHash) {
    ctx.db.raw
      .prepare("DELETE FROM sessions WHERE account_id = ? AND token_hash != ?")
      .run(accountId, keepTokenHash);
  } else {
    ctx.db.raw.prepare("DELETE FROM sessions WHERE account_id = ?").run(accountId);
  }
}

/** sessionHours 설정 변경을 기존 세션 만료 시각에 반영한다(생성 시각 기준 재계산). */
export function applySessionHoursToExisting(ctx: AppContext, hours: number): void {
  const rows = ctx.db.raw
    .prepare("SELECT token_hash, created_at FROM sessions")
    .all() as unknown as Array<{ token_hash: string; created_at: string }>;
  const update = ctx.db.raw.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?");
  const remove = ctx.db.raw.prepare("DELETE FROM sessions WHERE token_hash = ?");
  const now = Date.now();
  for (const row of rows) {
    const expires = new Date(row.created_at).getTime() + hours * 3600 * 1000;
    if (expires <= now) remove.run(row.token_hash);
    else update.run(new Date(expires).toISOString(), row.token_hash);
  }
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

/**
 * 로그인 실패 제한.
 * - 계정+IP: 10분 내 10회
 * - 계정 단위(IP 분산 공격 대비): 10분 내 30회
 * - IP 단위(계정 순회 공격 대비): 10분 내 100회
 * 맵 크기에 상한을 둬 무한히 자라지 않게 한다(오래된 항목부터 제거).
 */
export class LoginRateLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly windowMs = 10 * 60 * 1000;
  private readonly maxEntries = 10_000;

  private prune(key: string, now: number): number[] {
    const list = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length === 0) this.failures.delete(key);
    else this.failures.set(key, list);
    return list;
  }

  private keys(username: string, ip: string): Array<{ key: string; limit: number }> {
    const user = username.toLowerCase().slice(0, 64);
    return [
      { key: `u:${user}|${ip}`, limit: 10 },
      { key: `a:${user}`, limit: 30 },
      { key: `i:${ip}`, limit: 100 },
    ];
  }

  isBlocked(username: string, ip: string): boolean {
    const now = Date.now();
    return this.keys(username, ip).some(
      ({ key, limit }) => this.prune(key, now).length >= limit,
    );
  }

  recordFailure(username: string, ip: string): void {
    const now = Date.now();
    for (const { key } of this.keys(username, ip)) {
      const list = this.prune(key, now);
      list.push(now);
      this.failures.set(key, list);
    }
    // 상한 초과 시 가장 오래된 키부터 제거한다(Map 삽입 순서).
    while (this.failures.size > this.maxEntries) {
      const oldest = this.failures.keys().next().value as string;
      this.failures.delete(oldest);
    }
  }

  clear(username: string, ip: string): void {
    const user = username.toLowerCase().slice(0, 64);
    this.failures.delete(`u:${user}|${ip}`);
    this.failures.delete(`a:${user}`);
    // IP 단위 기록은 다른 계정 공격 흔적일 수 있어 유지한다.
  }

  /** 테스트/점검용 현재 추적 키 수 */
  get size(): number {
    return this.failures.size;
  }
}

/**
 * 공유 링크 비밀번호 시도 제한: 토큰+IP 기준 10분 내 10회.
 * 로그인 제한과 같은 상한 있는 맵 구조를 재사용한다.
 */
export class ShareRateLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly windowMs = 10 * 60 * 1000;
  private readonly maxFailures = 10;
  private readonly maxEntries = 10_000;

  private key(tokenHash: string, ip: string): string {
    return `${tokenHash}|${ip}`;
  }

  isBlocked(tokenHash: string, ip: string): boolean {
    const now = Date.now();
    const key = this.key(tokenHash, ip);
    const list = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length === 0) this.failures.delete(key);
    else this.failures.set(key, list);
    return list.length >= this.maxFailures;
  }

  recordFailure(tokenHash: string, ip: string): void {
    const key = this.key(tokenHash, ip);
    const list = this.failures.get(key) ?? [];
    list.push(Date.now());
    this.failures.set(key, list);
    while (this.failures.size > this.maxEntries) {
      const oldest = this.failures.keys().next().value as string;
      this.failures.delete(oldest);
    }
  }

  clear(tokenHash: string, ip: string): void {
    this.failures.delete(this.key(tokenHash, ip));
  }
}
