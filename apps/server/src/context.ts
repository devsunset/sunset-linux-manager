import { join } from "node:path";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuditAction } from "@sunset-linux/shared";
import type { AgentClient } from "./agent-client.js";
import type { ServerConfig } from "./config.js";
import type { AccountRow, Db } from "./db.js";
import { badRequest } from "./errors.js";

export interface TerminalSessionOwner {
  accountId: number;
  /** 본인 Linux 계정명 */
  username: string;
  /** 범위 기준 상대경로 ("" = 루트) */
  cwd: string;
}

export interface AppContext {
  config: ServerConfig;
  db: Db;
  agent: AgentClient;
  /** 터미널 세션 소유자 매핑 (세션 id -> 소유 정보). 다른 사용자의 세션 접근 차단용. */
  terminalSessions: Map<string, TerminalSessionOwner>;
  /**
   * 계정의 터미널 세션을 모두 종료한다(routes-terminal이 등록).
   * 비밀번호 변경/계정 삭제/역할 변경 시 세션 무효화와 함께 호출된다.
   */
  closeTerminalsForAccount?: (accountId: number) => Promise<void>;
  /** 모든 터미널 세션을 종료한다(설정에서 터미널을 끌 때). */
  closeAllTerminals?: () => Promise<void>;
}

declare module "fastify" {
  interface FastifyRequest {
    account?: AccountRow;
  }
}

/** 파일 범위: admin은 FILES_ROOT 전체, 그 외는 FILES_ROOT/<username>. */
export function scopeRootFor(ctx: AppContext, account: AccountRow): string {
  if (account.role === "admin") return ctx.config.filesRoot;
  return join(ctx.config.filesRoot, account.username);
}

/** 공유 소유자 기준 범위 (공개 다운로드 시 사용). */
export function scopeRootForOwner(ctx: AppContext, owner: string): string {
  const row = ctx.db.raw
    .prepare("SELECT * FROM accounts WHERE username = ?")
    .get(owner) as AccountRow | undefined;
  if (row) return scopeRootFor(ctx, row);
  return join(ctx.config.filesRoot, owner);
}

/** 모든 변경 작업 감사 로그. 비밀번호 등 민감값은 detail에 넣지 않는다. */
export function auditLog(
  ctx: AppContext,
  req: FastifyRequest,
  action: AuditAction,
  target: string,
  detail = "",
): void {
  ctx.db.audit(req.account?.username ?? "anonymous", action, target, detail, req.ip ?? "");
}

export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    throw badRequest(issue ? issue.message : "입력값이 올바르지 않습니다.");
  }
  return result.data;
}

export interface Pagination {
  page: number;
  pageSize: number;
  offset: number;
}

export function parsePagination(query: Record<string, unknown>): Pagination {
  const page = Math.max(1, Math.floor(Number(query.page ?? 1)) || 1);
  const pageSize = Math.min(200, Math.max(1, Math.floor(Number(query.pageSize ?? 50)) || 50));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export function paginate<T>(items: T[], pagination: Pagination): { total: number; items: T[] } {
  return {
    total: items.length,
    items: items.slice(pagination.offset, pagination.offset + pagination.pageSize),
  };
}
