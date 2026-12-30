import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, type Stats } from "node:fs";
import {
  chmod,
  cp,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { validatePassword, type FileEntryInfo } from "@sunset-linux/shared";
import { DUMMY_PASSWORD_HASH, requirePerm, ShareRateLimiter } from "./auth.js";
import {
  auditLog,
  parseBody,
  parsePagination,
  scopeRootFor,
  scopeRootForOwner,
  type AppContext,
} from "./context.js";
import { hashShareToken, type AccountRow, type ShareRow, type TrashRow } from "./db.js";
import { ApiError, badRequest, conflict, notFound } from "./errors.js";
import {
  contentDisposition,
  fileExt,
  groupName,
  isTextLike,
  mapWithConcurrency,
  mimeTypeFor,
  modeString,
  normalizeRelPath,
  ownerName,
  parentRelPath,
  resolveInScope,
  sanitizeFileName,
} from "./files.js";
import { uploadQuotaBytes } from "./routes-auth.js";
import { extractZipEntryToFile, readZipEntries, readZipEntryText, ZipWriter } from "./zip.js";

const MAX_TEXT_BYTES = 1024 * 1024;
const SEARCH_MAX_DEPTH = 12;
const SEARCH_MAX_RESULTS = 200;
const SEARCH_MAX_SCANNED = 50_000;
const ZIP_MAX_ENTRIES = 10_000;
const nameCollator = new Intl.Collator("ko", { numeric: true, sensitivity: "base" });

const pathBodySchema = z.object({ path: z.string().max(1024) });
const contentBodySchema = z.object({
  path: z.string().max(1024),
  content: z.string().max(MAX_TEXT_BYTES),
});
const fromToSchema = z.object({
  from: z.string().max(1024),
  to: z.string().max(1024),
});
const shareCreateSchema = z.object({
  path: z.string().max(1024),
  expiresInDays: z.number().int().min(0).max(365).optional(),
  password: z
    .string()
    .max(256)
    .refine((value) => validatePassword(value, { minLength: 1 }) === null, {
      message: "공유 비밀번호에 제어문자를 사용할 수 없고 UTF-8 72바이트 이하여야 합니다.",
    })
    .optional(),
});
const bulkSchema = z.object({
  action: z.enum(["delete", "move", "copy"]),
  paths: z.array(z.string().max(1024)).min(1).max(200),
  to: z.string().max(1024).optional(),
});
const zipCreateSchema = z.object({
  paths: z.array(z.string().max(1024)).min(1).max(200),
  destPath: z.string().max(1024),
});
const unzipSchema = z.object({
  path: z.string().max(1024),
  destDir: z.string().max(1024).optional(),
});
const chmodSchema = z.object({
  path: z.string().max(1024),
  mode: z.union([z.string().max(8), z.number().int()]),
});

function queryString(req: FastifyRequest, key: string): string {
  const value = (req.query as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

async function lstatOr404(absPath: string): Promise<Stats> {
  try {
    return await lstat(absPath);
  } catch {
    throw notFound("파일 또는 폴더를 찾을 수 없습니다.");
  }
}

async function statOr404(absPath: string): Promise<Stats> {
  try {
    return await stat(absPath);
  } catch {
    throw notFound("파일 또는 폴더를 찾을 수 없습니다.");
  }
}

async function existsLstat(absPath: string): Promise<boolean> {
  try {
    await lstat(absPath);
    return true;
  } catch {
    return false;
  }
}

async function assertNotExists(absPath: string, relPath: string): Promise<void> {
  if (await existsLstat(absPath)) throw conflict(`이미 존재하는 경로입니다: ${relPath}`);
}

/** rename, 파일시스템이 다르면(EXDEV) 복사 후 삭제. 심볼릭 링크는 링크 자체를 옮긴다. */
async function movePath(sourceAbs: string, destAbs: string): Promise<void> {
  try {
    await rename(sourceAbs, destAbs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    const info = await lstat(sourceAbs);
    if (info.isSymbolicLink()) {
      await symlink(await readlink(sourceAbs), destAbs);
    } else {
      await cp(sourceAbs, destAbs, { recursive: true, dereference: false, errorOnExist: true, force: false });
    }
    await rm(sourceAbs, { recursive: true, force: false });
  }
}

/** 디렉터리 총 크기. cap을 넘으면 그 이상 세지 않고 cap 초과 값을 돌려준다. */
async function dirSize(rootAbs: string, cap: number): Promise<number> {
  let total = 0;
  const stack: string[] = [rootAbs];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let info: Stats;
    try {
      info = await lstat(current);
    } catch {
      continue;
    }
    if (info.isDirectory()) {
      let entries;
      try {
        entries = await readdir(current);
      } catch {
        continue;
      }
      for (const name of entries) stack.push(join(current, name));
    } else {
      total += info.size;
      if (total > cap) return total;
    }
  }
  return total;
}

const scopeSizeCache = new Map<string, { size: number; expiresAt: number }>();

async function scopeSize(scopeRoot: string, cap: number): Promise<number> {
  const cached = scopeSizeCache.get(scopeRoot);
  if (cached && cached.expiresAt > Date.now()) return cached.size;
  const size = await dirSize(scopeRoot, cap);
  scopeSizeCache.set(scopeRoot, { size, expiresAt: Date.now() + 5000 });
  return size;
}

function invalidateScopeSize(scopeRoot: string): void {
  scopeSizeCache.delete(scopeRoot);
}

async function assertQuota(
  ctx: AppContext,
  scopeRoot: string,
  additionalBytes: number,
): Promise<void> {
  const quota = uploadQuotaBytes(ctx);
  if (quota <= 0) return;
  const current = await scopeSize(scopeRoot, quota);
  if (current + additionalBytes > quota) {
    throw new ApiError(
      413,
      "QUOTA_EXCEEDED",
      `파일 공간 쿼터(${Math.round(quota / (1024 * 1024))}MB)를 초과합니다. 불필요한 파일을 정리해 주세요.`,
    );
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

interface EntryMeta {
  type: "dir" | "file";
  size: number;
  mtime: string;
  mode: string;
  owner: string;
  isSymlink: boolean;
}

/** 목록 항목 메타데이터. 깨진 링크도 lstat 기준으로 표시한다. */
async function entryMeta(absPath: string): Promise<EntryMeta> {
  const linkInfo = await lstat(absPath);
  const isSymlink = linkInfo.isSymbolicLink();
  let info = linkInfo;
  if (isSymlink) {
    try {
      info = await stat(absPath);
    } catch {
      info = linkInfo;
    }
  }
  const isDir = info.isDirectory();
  return {
    type: isDir ? "dir" : "file",
    size: isDir ? 0 : info.size,
    mtime: info.mtime.toISOString(),
    mode: modeString(info.mode),
    owner: ownerName(info.uid),
    isSymlink,
  };
}

function toFileEntry(name: string, relPath: string, meta: EntryMeta): FileEntryInfo {
  return {
    name,
    path: relPath,
    type: meta.type,
    size: meta.size,
    mtime: meta.mtime,
    ext: meta.type === "dir" ? "" : fileExt(name),
    mode: meta.mode,
    owner: meta.owner,
    ...(meta.isSymlink ? { isSymlink: true } : {}),
  };
}

/**
 * 파일 스트림 응답: Range(단일 구간)/ETag/If-None-Match 지원.
 * 미리보기(inline)는 CSP sandbox로 저장형 XSS를 막는다.
 */
async function streamFileResponse(
  req: FastifyRequest,
  reply: FastifyReply,
  absPath: string,
  filename: string,
  disposition: "attachment" | "inline",
): Promise<FastifyReply> {
  const info = await statOr404(absPath);
  if (!info.isFile()) throw badRequest("파일이 아닙니다.");
  const etag = `W/"${info.size}-${Math.floor(info.mtimeMs)}"`;
  reply.header("content-type", mimeTypeFor(filename));
  reply.header("content-disposition", contentDisposition(disposition, filename));
  reply.header("etag", etag);
  reply.header("accept-ranges", "bytes");
  reply.header("x-content-type-options", "nosniff");
  if (disposition === "inline") {
    // 업로드된 HTML/SVG가 콘솔 출처에서 스크립트를 실행하지 못하게 격리한다.
    reply.header(
      "content-security-policy",
      "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:",
    );
  }
  const ifNoneMatch = req.headers["if-none-match"];
  if (ifNoneMatch && ifNoneMatch.split(",").map((v) => v.trim()).includes(etag)) {
    reply.status(304);
    return reply.send();
  }
  const range = req.headers.range;
  if (range && disposition === "attachment") {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match || (match[1] === "" && match[2] === "")) {
      reply.header("content-range", `bytes */${info.size}`);
      reply.header("content-type", "application/json; charset=utf-8");
      reply.status(416);
      return reply.send({ error: "요청한 구간이 올바르지 않습니다.", code: "RANGE_NOT_SATISFIABLE" });
    }
    let start: number;
    let end: number;
    if (match[1] === "") {
      const suffix = Number(match[2]);
      start = Math.max(0, info.size - suffix);
      end = info.size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === "" ? info.size - 1 : Math.min(Number(match[2]), info.size - 1);
    }
    if (start > end || start >= info.size) {
      reply.header("content-range", `bytes */${info.size}`);
      reply.header("content-type", "application/json; charset=utf-8");
      reply.status(416);
      return reply.send({ error: "요청한 구간이 올바르지 않습니다.", code: "RANGE_NOT_SATISFIABLE" });
    }
    reply.status(206);
    reply.header("content-range", `bytes ${start}-${end}/${info.size}`);
    reply.header("content-length", end - start + 1);
    return reply.send(createReadStream(absPath, { start, end }));
  }
  reply.header("content-length", info.size);
  return reply.send(createReadStream(absPath));
}

export function registerFileRoutes(app: FastifyInstance, ctx: AppContext): void {
  const read = requirePerm(ctx, "files.read");
  const write = requirePerm(ctx, "files.write");
  const share = requirePerm(ctx, "files.share");
  const shareLimiter = new ShareRateLimiter();
  const trashRoot = join(ctx.config.dataDir, "trash");

  // ---- 휴지통 이동 헬퍼 ----
  const moveToTrash = async (
    account: AccountRow,
    relPath: string,
  ): Promise<{ trashId: string }> => {
    const scope = scopeRootFor(ctx, account);
    const absPath = resolveInScope(scope, relPath, { followFinalSymlink: false });
    const info = await lstatOr404(absPath);
    const type = info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : "file";
    const size = type === "dir" ? await dirSize(absPath, Number.MAX_SAFE_INTEGER) : info.size;
    const id = randomUUID();
    await mkdir(trashRoot, { recursive: true, mode: 0o700 });
    ctx.db.raw
      .prepare(
        "INSERT INTO trash (id, owner, original_path, deleted_at, size, type) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, account.username, relPath, new Date().toISOString(), size, type);
    try {
      await movePath(absPath, join(trashRoot, id));
    } catch (err) {
      ctx.db.raw.prepare("DELETE FROM trash WHERE id = ?").run(id);
      throw err;
    }
    invalidateScopeSize(scope);
    return { trashId: id };
  };

  app.get("/api/files", { preHandler: read }, async (req) => {
    const account = req.account as AccountRow;
    const scope = scopeRootFor(ctx, account);
    const relPath = normalizeRelPath(queryString(req, "path"));
    const absPath = resolveInScope(scope, relPath);
    const info = await statOr404(absPath);
    if (!info.isDirectory()) throw badRequest("폴더가 아닙니다.");

    const q = queryString(req, "q").toLowerCase();
    const sort = queryString(req, "sort") || "name";
    const order = queryString(req, "order") === "desc" ? -1 : 1;
    const pagination = parsePagination(req.query as Record<string, unknown>);

    const entries = (await readdir(absPath, { withFileTypes: true })).filter(
      (entry) => !q || entry.name.toLowerCase().includes(q),
    );
    const total = entries.length;

    let items: FileEntryInfo[];
    if (sort === "size" || sort === "mtime") {
      // 크기/수정일 정렬은 전체 stat이 필요하므로 동시성 제한 병렬로 수행한다.
      const metas = await mapWithConcurrency(entries, 32, async (entry) => {
        try {
          return await entryMeta(join(absPath, entry.name));
        } catch {
          return null;
        }
      });
      const all = entries
        .map((entry, index) => {
          const meta = metas[index];
          if (!meta) return null;
          return toFileEntry(entry.name, relPath ? `${relPath}/${entry.name}` : entry.name, meta);
        })
        .filter((item): item is FileEntryInfo => item !== null);
      all.sort((a, b) => {
        if (sort === "size") return (a.size - b.size) * order;
        return a.mtime.localeCompare(b.mtime) * order;
      });
      items = all.slice(pagination.offset, pagination.offset + pagination.pageSize);
    } else {
      // 이름순은 정렬 후 페이지 분량만 stat한다(1만 파일에서도 빠르다).
      entries.sort((a, b) => {
        const aDir = a.isDirectory();
        const bDir = b.isDirectory();
        if (aDir !== bDir) return aDir ? -1 : 1;
        return nameCollator.compare(a.name, b.name) * order;
      });
      const pageEntries = entries.slice(
        pagination.offset,
        pagination.offset + pagination.pageSize,
      );
      const metas = await mapWithConcurrency(pageEntries, 32, async (entry) => {
        try {
          return await entryMeta(join(absPath, entry.name));
        } catch {
          return null;
        }
      });
      items = pageEntries
        .map((entry, index) => {
          const meta = metas[index];
          if (!meta) return null;
          return toFileEntry(entry.name, relPath ? `${relPath}/${entry.name}` : entry.name, meta);
        })
        .filter((item): item is FileEntryInfo => item !== null);
    }
    return { path: relPath, parent: parentRelPath(relPath), total, items };
  });

  // 재귀 이름 검색. 심볼릭 링크 디렉터리는 따라가지 않아 루프를 차단한다.
  app.get("/api/files/search", { preHandler: read }, async (req) => {
    const account = req.account as AccountRow;
    const scope = scopeRootFor(ctx, account);
    const baseRel = normalizeRelPath(queryString(req, "path"));
    const q = queryString(req, "q").trim().toLowerCase();
    if (!q) throw badRequest("검색어를 입력해 주세요.");
    const baseAbs = resolveInScope(scope, baseRel);
    const baseInfo = await statOr404(baseAbs);
    if (!baseInfo.isDirectory()) throw badRequest("폴더가 아닙니다.");

    const matches: Array<{ name: string; rel: string; abs: string }> = [];
    const visitedRealDirs = new Set<string>();
    let scanned = 0;
    let truncated = false;
    const stack: Array<{ abs: string; rel: string; depth: number }> = [
      { abs: baseAbs, rel: baseRel, depth: 0 },
    ];
    while (stack.length > 0) {
      const current = stack.pop() as { abs: string; rel: string; depth: number };
      let realDir: string;
      try {
        realDir = await realpath(current.abs);
      } catch {
        continue;
      }
      if (visitedRealDirs.has(realDir)) continue;
      visitedRealDirs.add(realDir);
      let entries;
      try {
        entries = await readdir(current.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        scanned += 1;
        if (scanned > SEARCH_MAX_SCANNED) {
          truncated = true;
          break;
        }
        const childRel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
        const childAbs = join(current.abs, entry.name);
        if (entry.name.toLowerCase().includes(q)) {
          if (matches.length >= SEARCH_MAX_RESULTS) {
            truncated = true;
          } else {
            matches.push({ name: entry.name, rel: childRel, abs: childAbs });
          }
        }
        if (entry.isDirectory() && current.depth < SEARCH_MAX_DEPTH) {
          stack.push({ abs: childAbs, rel: childRel, depth: current.depth + 1 });
        }
      }
      if (truncated && matches.length >= SEARCH_MAX_RESULTS) break;
    }
    matches.sort((a, b) => nameCollator.compare(a.rel, b.rel));
    const items = await mapWithConcurrency(matches, 32, async (match) => {
      try {
        return toFileEntry(match.name, match.rel, await entryMeta(match.abs));
      } catch {
        return null;
      }
    });
    return {
      q: queryString(req, "q"),
      path: baseRel,
      total: items.filter(Boolean).length,
      truncated,
      items: items.filter((item): item is FileEntryInfo => item !== null),
    };
  });

  app.get("/api/files/content", { preHandler: read }, async (req) => {
    const account = req.account as AccountRow;
    const relPath = normalizeRelPath(queryString(req, "path"));
    if (!relPath) throw badRequest("파일 경로가 필요합니다.");
    const absPath = resolveInScope(scopeRootFor(ctx, account), relPath);
    const info = await statOr404(absPath);
    if (!info.isFile()) throw badRequest("파일이 아닙니다.");
    if (info.size > MAX_TEXT_BYTES) throw badRequest("텍스트 편집은 1MB 이하 파일만 가능합니다.");
    const buffer = await readFile(absPath);
    if (buffer.includes(0)) throw badRequest("바이너리 파일은 텍스트로 열 수 없습니다.");
    return { path: relPath, content: buffer.toString("utf8"), size: info.size };
  });

  app.put("/api/files/content", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const body = parseBody(contentBodySchema, req.body);
    const relPath = normalizeRelPath(body.path);
    if (!relPath) throw badRequest("파일 경로가 필요합니다.");
    const scope = scopeRootFor(ctx, account);
    const absPath = resolveInScope(scope, relPath);
    let existingSize = 0;
    try {
      const info = await stat(absPath);
      if (!info.isFile()) throw badRequest("파일이 아닙니다.");
      existingSize = info.size;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      await mkdir(dirname(absPath), { recursive: true });
    }
    await assertQuota(ctx, scope, Buffer.byteLength(body.content, "utf8") - existingSize);
    await writeFile(absPath, body.content, "utf8");
    invalidateScopeSize(scope);
    auditLog(ctx, req, "files.write", relPath);
    return { ok: true };
  });

  app.post("/api/files/mkdir", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const body = parseBody(pathBodySchema, req.body);
    const relPath = normalizeRelPath(body.path);
    if (!relPath) throw badRequest("폴더 경로가 필요합니다.");
    const absPath = resolveInScope(scopeRootFor(ctx, account), relPath, {
      followFinalSymlink: false,
    });
    await assertNotExists(absPath, relPath);
    await mkdir(absPath, { recursive: true });
    auditLog(ctx, req, "files.mkdir", relPath);
    return { ok: true };
  });

  const moveLike = (action: "rename" | "move" | "copy") =>
    async (req: FastifyRequest): Promise<{ ok: true }> => {
      const account = req.account as AccountRow;
      const body = parseBody(fromToSchema, req.body);
      const fromRel = normalizeRelPath(body.from);
      const toRel = normalizeRelPath(body.to);
      if (!fromRel || !toRel) throw badRequest("원본과 대상 경로가 필요합니다.");
      if (toRel === fromRel || toRel.startsWith(`${fromRel}/`)) {
        throw badRequest("자기 자신 안으로 이동/복사할 수 없습니다.");
      }
      const scope = scopeRootFor(ctx, account);
      // 원본이 심볼릭 링크면 링크 자체를 대상으로 한다.
      const fromAbs = resolveInScope(scope, fromRel, { followFinalSymlink: false });
      const toAbs = resolveInScope(scope, toRel, { followFinalSymlink: false });
      await lstatOr404(fromAbs);
      await assertNotExists(toAbs, toRel);
      if (action === "copy") {
        await assertQuota(ctx, scope, await dirSize(fromAbs, Number.MAX_SAFE_INTEGER));
      }
      await mkdir(dirname(toAbs), { recursive: true });
      if (action === "copy") {
        const info = await lstat(fromAbs);
        if (info.isSymbolicLink()) {
          await symlink(await readlink(fromAbs), toAbs);
        } else {
          await cp(fromAbs, toAbs, {
            recursive: true,
            dereference: false,
            errorOnExist: true,
            force: false,
          });
        }
      } else {
        await movePath(fromAbs, toAbs);
      }
      invalidateScopeSize(scope);
      auditLog(ctx, req, `files.${action}`, fromRel, `to=${toRel}`);
      return { ok: true };
    };

  app.post("/api/files/rename", { preHandler: write }, moveLike("rename"));
  app.post("/api/files/move", { preHandler: write }, moveLike("move"));
  app.post("/api/files/copy", { preHandler: write }, moveLike("copy"));

  // 삭제는 영구 삭제가 아니라 휴지통 이동이다.
  app.delete("/api/files", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const relPath = normalizeRelPath(queryString(req, "path"));
    if (!relPath) throw badRequest("루트 폴더는 삭제할 수 없습니다.");
    const { trashId } = await moveToTrash(account, relPath);
    auditLog(ctx, req, "files.delete", relPath, `trashId=${trashId}`);
    return { ok: true, trashId };
  });

  // 일괄 작업: 항목별 부분 실패를 보고한다.
  app.post("/api/files/bulk", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const body = parseBody(bulkSchema, req.body);
    const scope = scopeRootFor(ctx, account);
    const destRel = body.to !== undefined ? normalizeRelPath(body.to) : "";
    if ((body.action === "move" || body.action === "copy") && body.to === undefined) {
      throw badRequest("대상 폴더(to)가 필요합니다.");
    }
    const results: Array<{ path: string; ok: boolean; error?: string }> = [];
    for (const rawPath of body.paths) {
      try {
        const relPath = normalizeRelPath(rawPath);
        if (!relPath) throw badRequest("루트 폴더는 대상으로 할 수 없습니다.");
        if (body.action === "delete") {
          await moveToTrash(account, relPath);
        } else {
          const targetRel = destRel ? `${destRel}/${basename(relPath)}` : basename(relPath);
          if (targetRel === relPath || targetRel.startsWith(`${relPath}/`)) {
            throw badRequest("자기 자신 안으로 이동/복사할 수 없습니다.");
          }
          const fromAbs = resolveInScope(scope, relPath, { followFinalSymlink: false });
          const toAbs = resolveInScope(scope, targetRel, { followFinalSymlink: false });
          await lstatOr404(fromAbs);
          await assertNotExists(toAbs, targetRel);
          await mkdir(dirname(toAbs), { recursive: true });
          if (body.action === "copy") {
            const info = await lstat(fromAbs);
            if (info.isSymbolicLink()) await symlink(await readlink(fromAbs), toAbs);
            else {
              await cp(fromAbs, toAbs, {
                recursive: true,
                dereference: false,
                errorOnExist: true,
                force: false,
              });
            }
          } else {
            await movePath(fromAbs, toAbs);
          }
        }
        results.push({ path: rawPath, ok: true });
      } catch (err) {
        results.push({
          path: rawPath,
          ok: false,
          error: err instanceof Error ? err.message : "처리하지 못했습니다.",
        });
      }
    }
    invalidateScopeSize(scope);
    const succeeded = results.filter((r) => r.ok).length;
    auditLog(
      ctx,
      req,
      `files.bulk_${body.action}`,
      destRel || ".",
      `total=${results.length} succeeded=${succeeded} failed=${results.length - succeeded}`,
    );
    return { ok: succeeded === results.length, succeeded, failed: results.length - succeeded, results };
  });

  // ---- 휴지통 ----
  const trashView = (row: TrashRow) => ({
    id: row.id,
    name: basename(row.original_path),
    originalPath: row.original_path,
    deletedAt: row.deleted_at,
    owner: row.owner,
    size: row.size,
    type: row.type,
  });

  const findTrashItem = (account: AccountRow, id: string): TrashRow => {
    const row = ctx.db.raw.prepare("SELECT * FROM trash WHERE id = ?").get(id) as
      | TrashRow
      | undefined;
    if (!row || (account.role !== "admin" && row.owner !== account.username)) {
      throw notFound("휴지통 항목을 찾을 수 없습니다.");
    }
    return row;
  };

  app.get("/api/trash", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const rows = (
      account.role === "admin"
        ? ctx.db.raw.prepare("SELECT * FROM trash ORDER BY deleted_at DESC").all()
        : ctx.db.raw
            .prepare("SELECT * FROM trash WHERE owner = ? ORDER BY deleted_at DESC")
            .all(account.username)
    ) as unknown as TrashRow[];
    return { items: rows.map(trashView) };
  });

  app.post("/api/trash/:id/restore", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const { id } = req.params as { id: string };
    const row = findTrashItem(account, id);
    const storedAbs = join(trashRoot, row.id);
    await lstatOr404(storedAbs);
    const ownerScope = scopeRootForOwner(ctx, row.owner);
    const destAbs = resolveInScope(ownerScope, row.original_path, {
      followFinalSymlink: false,
    });
    if (await existsLstat(destAbs)) {
      throw conflict(
        `원래 위치에 이미 같은 이름이 있어 복원할 수 없습니다: ${row.original_path}`,
      );
    }
    await mkdir(dirname(destAbs), { recursive: true });
    // 부모가 심볼릭 링크로 바뀌어 범위 밖을 가리키면 resolveInScope가 이미 거부했다.
    await movePath(storedAbs, destAbs);
    ctx.db.raw.prepare("DELETE FROM trash WHERE id = ?").run(row.id);
    invalidateScopeSize(ownerScope);
    auditLog(ctx, req, "trash.restore", row.original_path, `owner=${row.owner}`);
    return { ok: true, path: row.original_path };
  });

  app.delete("/api/trash/:id", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const { id } = req.params as { id: string };
    const row = findTrashItem(account, id);
    await rm(join(trashRoot, row.id), { recursive: true, force: true });
    ctx.db.raw.prepare("DELETE FROM trash WHERE id = ?").run(row.id);
    auditLog(ctx, req, "trash.delete", row.original_path, `owner=${row.owner}`);
    return { ok: true };
  });

  app.post("/api/trash/empty", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const rows = (
      account.role === "admin"
        ? ctx.db.raw.prepare("SELECT * FROM trash").all()
        : ctx.db.raw.prepare("SELECT * FROM trash WHERE owner = ?").all(account.username)
    ) as unknown as TrashRow[];
    for (const row of rows) {
      await rm(join(trashRoot, row.id), { recursive: true, force: true });
    }
    if (account.role === "admin") ctx.db.raw.prepare("DELETE FROM trash").run();
    else ctx.db.raw.prepare("DELETE FROM trash WHERE owner = ?").run(account.username);
    auditLog(ctx, req, "trash.empty", account.username, `count=${rows.length}`);
    return { ok: true, count: rows.length };
  });

  // ---- 업로드: 스트리밍 + 덮어쓰기 409 + 쿼터 ----
  app.post("/api/files/upload", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const relDir = normalizeRelPath(queryString(req, "path"));
    const overwrite = queryString(req, "overwrite") === "1";
    const scope = scopeRootFor(ctx, account);
    const absDir = resolveInScope(scope, relDir);
    const dirInfo = await statOr404(absDir);
    if (!dirInfo.isDirectory()) throw badRequest("업로드 대상이 폴더가 아닙니다.");

    const maxUploadBytes = ctx.config.maxUploadBytes ?? 100 * 1024 * 1024;
    const part = await req.file({ limits: { fileSize: maxUploadBytes, files: 1 } });
    if (!part) throw badRequest("업로드할 파일이 없습니다.");
    const name = sanitizeFileName(part.filename);
    const targetRel = relDir ? `${relDir}/${name}` : name;
    // 링크를 따라가지 않는 해석으로 대상 자체를 검사한다.
    // (범위 밖을 가리키는 링크 위에 덮어써서 밖 파일을 바꾸는 것을 막는다)
    const targetAbs = resolveInScope(scope, targetRel, { followFinalSymlink: false });
    const existing = await lstat(targetAbs).catch(() => null);
    if (existing && !overwrite) {
      // 본문을 소비하지 않고 즉시 거부한다.
      part.file.resume();
      throw conflict(`이미 존재하는 파일입니다: ${targetRel} (덮어쓰려면 overwrite=1)`);
    }
    if (existing?.isDirectory()) throw badRequest("같은 이름의 폴더가 있어 업로드할 수 없습니다.");
    if (existing?.isSymbolicLink()) {
      // 링크 위에 쓰면 대상 파일을 바꾸게 되므로 링크 자체를 교체한다.
      await unlink(targetAbs);
    }
    const quota = uploadQuotaBytes(ctx);
    const currentSize = quota > 0 ? await scopeSize(scope, quota) : 0;
    const existingSize = existing && !existing.isSymbolicLink() ? existing.size : 0;

    const tmpAbs = join(absDir, `.upload-${randomBytes(8).toString("hex")}.tmp`);
    let written = 0;
    try {
      const counter = async function* (source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          written += chunk.length;
          if (written > maxUploadBytes) {
            throw new ApiError(413, "TOO_LARGE", "파일 크기가 업로드 상한을 초과했습니다.");
          }
          if (quota > 0 && currentSize - existingSize + written > quota) {
            throw new ApiError(
              413,
              "QUOTA_EXCEEDED",
              `파일 공간 쿼터(${Math.round(quota / (1024 * 1024))}MB)를 초과합니다.`,
            );
          }
          yield chunk;
        }
      };
      await pipeline(Readable.from(counter(part.file)), createWriteStream(tmpAbs, { flags: "wx" }));
      if (part.file.truncated) {
        throw new ApiError(413, "TOO_LARGE", "파일 크기가 업로드 상한을 초과했습니다.");
      }
      if (overwrite) {
        await rename(tmpAbs, targetAbs);
      } else {
        // link+unlink로 경합 상황에서도 기존 파일을 덮지 않는다.
        try {
          await link(tmpAbs, targetAbs);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") {
            throw conflict(`이미 존재하는 파일입니다: ${targetRel} (덮어쓰려면 overwrite=1)`);
          }
          throw err;
        }
        await unlink(tmpAbs);
      }
    } catch (err) {
      await rm(tmpAbs, { force: true }).catch(() => undefined);
      throw err;
    }
    invalidateScopeSize(scope);
    auditLog(ctx, req, "files.upload", targetRel, `size=${written}`);
    return { ok: true, name, size: written };
  });

  // ---- zip 생성/해제, 폴더 다운로드 ----
  interface CollectedEntry {
    arcName: string;
    absPath: string;
    type: "file" | "dir" | "link";
    mode: number;
    mtime: Date;
    size: number;
    linkTarget?: string;
  }

  const collectZipEntries = async (
    scope: string,
    relPaths: string[],
  ): Promise<CollectedEntry[]> => {
    const collected: CollectedEntry[] = [];
    const seenArcNames = new Set<string>();
    const addRecursive = async (absPath: string, arcName: string): Promise<void> => {
      if (collected.length >= ZIP_MAX_ENTRIES) {
        throw badRequest(`zip 항목 수 상한(${ZIP_MAX_ENTRIES}개)을 초과했습니다.`);
      }
      const info = await lstatOr404(absPath);
      const type = info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : "file";
      collected.push({
        arcName,
        absPath,
        type,
        mode: info.mode & 0o7777,
        mtime: info.mtime,
        size: type === "file" ? info.size : 0,
        ...(type === "link" ? { linkTarget: await readlink(absPath) } : {}),
      });
      if (type === "dir") {
        const children = (await readdir(absPath)).sort((a, b) => nameCollator.compare(a, b));
        for (const child of children) {
          await addRecursive(join(absPath, child), `${arcName}/${child}`);
        }
      }
    };
    for (const relPath of relPaths) {
      const normalized = normalizeRelPath(relPath);
      if (!normalized) throw badRequest("압축할 경로가 필요합니다.");
      const arcName = basename(normalized);
      if (seenArcNames.has(arcName)) {
        throw badRequest(`같은 이름이 중복되어 압축할 수 없습니다: ${arcName}`);
      }
      seenArcNames.add(arcName);
      const absPath = resolveInScope(scope, normalized, { followFinalSymlink: false });
      await addRecursive(absPath, arcName);
    }
    return collected;
  };

  const writeZipTo = async (entries: CollectedEntry[], out: NodeJS.WritableStream): Promise<void> => {
    const writer = new ZipWriter(out as never);
    for (const entry of entries) {
      await writer.add({
        arcName: entry.arcName,
        type: entry.type,
        mode: entry.type === "link" ? 0o777 : entry.mode || (entry.type === "dir" ? 0o755 : 0o644),
        mtime: entry.mtime,
        openStream:
          entry.type === "file"
            ? () => createReadStream(entry.absPath)
            : entry.type === "link"
              ? () => Readable.from([Buffer.from(entry.linkTarget ?? "", "utf8")])
              : undefined,
      });
    }
    await writer.finish();
  };
  app.post("/api/files/zip", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const body = parseBody(zipCreateSchema, req.body);
    const scope = scopeRootFor(ctx, account);
    const destRel = normalizeRelPath(body.destPath);
    if (!destRel) throw badRequest("압축 파일 경로가 필요합니다.");
    const destAbs = resolveInScope(scope, destRel, { followFinalSymlink: false });
    await assertNotExists(destAbs, destRel);
    const entries = await collectZipEntries(scope, body.paths);
    const totalSize = entries.reduce((sum, entry) => sum + entry.size, 0);
    await assertQuota(ctx, scope, totalSize);
    await mkdir(dirname(destAbs), { recursive: true });
    const tmpAbs = join(dirname(destAbs), `.zip-${randomBytes(8).toString("hex")}.tmp`);
    try {
      const out = createWriteStream(tmpAbs, { flags: "wx" });
      await writeZipTo(entries, out);
      await new Promise<void>((resolve, reject) => {
        out.once("error", reject);
        out.end(() => resolve());
      });
      try {
        await link(tmpAbs, destAbs);
        await unlink(tmpAbs);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          throw conflict(`이미 존재하는 경로입니다: ${destRel}`);
        }
        throw err;
      }
    } catch (err) {
      await rm(tmpAbs, { force: true }).catch(() => undefined);
      throw err;
    }
    const info = await stat(destAbs);
    invalidateScopeSize(scope);
    auditLog(ctx, req, "files.zip", destRel, `entries=${entries.length} size=${info.size}`);
    return { ok: true, path: destRel, size: info.size, entries: entries.length };
  });

  app.post("/api/files/unzip", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const body = parseBody(unzipSchema, req.body);
    const scope = scopeRootFor(ctx, account);
    const zipRel = normalizeRelPath(body.path);
    if (!zipRel) throw badRequest("zip 파일 경로가 필요합니다.");
    const zipAbs = resolveInScope(scope, zipRel);
    const zipInfo = await statOr404(zipAbs);
    if (!zipInfo.isFile()) throw badRequest("zip 파일이 아닙니다.");
    const destRel =
      body.destDir !== undefined ? normalizeRelPath(body.destDir) : (parentRelPath(zipRel) ?? "");
    const destAbs = resolveInScope(scope, destRel);
    await mkdir(destAbs, { recursive: true });
    const destReal = await realpath(destAbs);

    const entries = await readZipEntries(zipAbs, zipInfo.size);
    if (entries.length > ZIP_MAX_ENTRIES) {
      throw badRequest(`zip 항목 수 상한(${ZIP_MAX_ENTRIES}개)을 초과했습니다.`);
    }
    const unzipMax = ctx.config.unzipMaxBytes ?? 1024 * 1024 * 1024;
    let totalSize = 0;
    // 부분 적용 방지: 추출 전에 전 항목을 검증한다(zip slip/폭탄/충돌).
    const planned: Array<{ entry: (typeof entries)[number]; segments: string[]; destAbs: string }> = [];
    for (const entry of entries) {
      const rawName = entry.name.replace(/\\/g, "/");
      if (
        rawName.startsWith("/") ||
        /^[A-Za-z]:/.test(rawName) ||
        rawName.includes("\0")
      ) {
        throw badRequest(`zip 항목 경로가 올바르지 않습니다: ${entry.name}`);
      }
      const segments = rawName.split("/").filter((s) => s !== "" && s !== ".");
      if (segments.length === 0) continue;
      if (segments.some((s) => s === "..")) {
        throw badRequest(`zip 항목이 대상 폴더를 벗어납니다(zip slip): ${entry.name}`);
      }
      totalSize += entry.size;
      if (totalSize > unzipMax) {
        throw badRequest("zip 전개 크기가 상한을 초과했습니다(압축폭탄 의심).");
      }
      if (entry.size > 10 * 1024 * 1024 && entry.compressedSize > 0 && entry.size / entry.compressedSize > 100) {
        throw badRequest("zip 압축률이 비정상적으로 높습니다(압축폭탄 의심).");
      }
      const entryDestAbs = join(destReal, ...segments);
      if (entryDestAbs !== destReal && !entryDestAbs.startsWith(destReal + sep)) {
        throw badRequest(`zip 항목이 대상 폴더를 벗어납니다(zip slip): ${entry.name}`);
      }
      planned.push({ entry, segments, destAbs: entryDestAbs });
    }
    await assertQuota(ctx, scope, totalSize);
    for (const plan of planned) {
      if (plan.entry.isDirectory) continue;
      if (await existsLstat(plan.destAbs)) {
        throw conflict(`이미 존재하는 파일이 있어 해제할 수 없습니다: ${plan.segments.join("/")}`);
      }
    }

    const created: string[] = [];
    let extracted = 0;
    let remaining = unzipMax;
    try {
      for (const plan of planned) {
        // 부모 성분에 심볼릭 링크가 있으면 그 너머로 쓰지 않는다.
        let parentAbs = destReal;
        for (const segment of plan.segments.slice(0, -1)) {
          parentAbs = join(parentAbs, segment);
          const parentInfo = await lstat(parentAbs).catch(() => null);
          if (parentInfo?.isSymbolicLink()) {
            throw badRequest("zip 해제 경로에 심볼릭 링크가 있어 중단했습니다.");
          }
          if (!parentInfo) {
            await mkdir(parentAbs);
            created.push(parentAbs);
          }
        }
        if (plan.entry.isDirectory) {
          if (!(await existsLstat(plan.destAbs))) {
            await mkdir(plan.destAbs, { recursive: true });
            created.push(plan.destAbs);
          }
          continue;
        }
        if (plan.entry.isSymlink) {
          const target = await readZipEntryText(zipAbs, plan.entry);
          if (target.startsWith("/") || target.includes("\0")) {
            throw badRequest("zip 심볼릭 링크 대상이 올바르지 않습니다.");
          }
          const resolvedTarget = join(dirname(plan.destAbs), target);
          if (resolvedTarget !== destReal && !resolvedTarget.startsWith(destReal + sep)) {
            throw badRequest("zip 심볼릭 링크가 대상 폴더를 벗어납니다.");
          }
          await symlink(target, plan.destAbs);
          created.push(plan.destAbs);
          extracted += 1;
          continue;
        }
        const written = await extractZipEntryToFile(zipAbs, plan.entry, plan.destAbs, remaining);
        remaining -= written;
        created.push(plan.destAbs);
        const mode = plan.entry.mode & 0o777;
        await chmod(plan.destAbs, mode === 0 ? 0o644 : mode).catch(() => undefined);
        extracted += 1;
      }
    } catch (err) {
      // 실패 시 이번에 만든 것만 되돌린다.
      for (const createdPath of [...created].reverse()) {
        await rm(createdPath, { recursive: true, force: true }).catch(() => undefined);
      }
      throw err;
    }
    invalidateScopeSize(scope);
    auditLog(ctx, req, "files.unzip", zipRel, `dest=${destRel || "."} extracted=${extracted}`);
    return { ok: true, extracted, destDir: destRel };
  });

  app.get("/api/files/checksum", { preHandler: read }, async (req) => {
    const account = req.account as AccountRow;
    const relPath = normalizeRelPath(queryString(req, "path"));
    if (!relPath) throw badRequest("파일 경로가 필요합니다.");
    const absPath = resolveInScope(scopeRootFor(ctx, account), relPath);
    const info = await statOr404(absPath);
    if (!info.isFile()) throw badRequest("파일이 아닙니다.");
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of createReadStream(absPath)) {
      const buffer = chunk as Buffer;
      size += buffer.length;
      hash.update(buffer);
    }
    return { path: relPath, sha256: hash.digest("hex"), size };
  });

  app.get("/api/files/properties", { preHandler: read }, async (req) => {
    const account = req.account as AccountRow;
    const relPath = normalizeRelPath(queryString(req, "path"));
    const absPath = resolveInScope(scopeRootFor(ctx, account), relPath, {
      followFinalSymlink: false,
    });
    const info = await lstatOr404(absPath);
    const type = info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : "file";
    return {
      path: relPath,
      name: relPath ? basename(relPath) : "",
      type,
      mode: modeString(info.mode),
      owner: ownerName(info.uid),
      group: groupName(info.gid),
      size: type === "dir" ? await dirSize(absPath, Number.MAX_SAFE_INTEGER) : info.size,
      mtime: info.mtime.toISOString(),
      ctime: info.ctime.toISOString(),
      ext: type === "file" ? fileExt(relPath) : "",
      ...(type === "link" ? { linkTarget: await readlink(absPath) } : {}),
    };
  });

  app.post("/api/files/chmod", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const body = parseBody(chmodSchema, req.body);
    const relPath = normalizeRelPath(body.path);
    if (!relPath) throw badRequest("루트 폴더의 권한은 변경할 수 없습니다.");
    let bits: number;
    if (typeof body.mode === "string") {
      if (!/^[0-7]{3,4}$/.test(body.mode)) {
        throw badRequest("권한은 8진 문자열(예: \"0644\")이어야 합니다.");
      }
      bits = Number.parseInt(body.mode, 8);
    } else {
      bits = body.mode;
    }
    if (!Number.isInteger(bits) || bits < 0 || bits > 0o777) {
      throw badRequest("권한은 000~777 범위여야 합니다(setuid/setgid/sticky는 허용하지 않습니다).");
    }
    // 심볼릭 링크면 대상 파일에 적용되므로 jail 검사를 통과한 경로만 쓴다.
    const absPath = resolveInScope(scopeRootFor(ctx, account), relPath);
    await statOr404(absPath);
    await chmod(absPath, bits);
    auditLog(ctx, req, "files.chmod", relPath, `mode=${modeString(bits)}`);
    return { ok: true, mode: modeString(bits) };
  });

  app.get("/api/files/download", { preHandler: read }, async (req, reply) => {
    const account = req.account as AccountRow;
    const relPath = normalizeRelPath(queryString(req, "path"));
    if (!relPath) throw badRequest("파일 경로가 필요합니다.");
    const scope = scopeRootFor(ctx, account);
    const absPath = resolveInScope(scope, relPath, { followFinalSymlink: false });
    const info = await lstatOr404(absPath);
    if (info.isDirectory()) {
      // 폴더는 zip 스트림으로 내려준다.
      const entries = await collectZipEntries(scope, [relPath]);
        reply.header("content-type", "application/zip");
      reply.header(
        "content-disposition",
        contentDisposition("attachment", `${basename(relPath)}.zip`),
      );
      const stream = new PassThrough();
      void (async () => {
        try {
          await writeZipTo(entries, stream);
          stream.end();
        } catch (err) {
          stream.destroy(err instanceof Error ? err : new Error("zip 생성 실패"));
        }
      })();
      return reply.send(stream);
    }
    // 파일/링크는 대상 파일 기준으로 jail 검사를 다시 통과해야 한다.
    const followedAbs = resolveInScope(scope, relPath);
    return streamFileResponse(req, reply, followedAbs, basename(relPath), "attachment");
  });

  app.get("/api/files/preview", { preHandler: read }, async (req, reply) => {
    const account = req.account as AccountRow;
    const relPath = normalizeRelPath(queryString(req, "path"));
    if (!relPath) throw badRequest("파일 경로가 필요합니다.");
    const absPath = resolveInScope(scopeRootFor(ctx, account), relPath);
    const info = await statOr404(absPath);
    if (info.isDirectory()) throw badRequest("폴더는 미리볼 수 없습니다.");
    if (!mimeTypeFor(relPath).startsWith("image/") && !isTextLike(relPath)) {
      throw badRequest("미리보기를 지원하지 않는 파일 형식입니다.");
    }
    return streamFileResponse(req, reply, absPath, basename(relPath), "inline");
  });

  // ---- 공유 링크 ----
  const shareView = (row: ShareRow, token?: string) => ({
    id: row.id,
    path: row.path,
    // 토큰 원문은 생성 응답에서만 보여준다. 목록에서는 해시만 있어 복원할 수 없다.
    token: token ?? null,
    expiresAt: row.expires_at,
    hasPassword: row.password_hash !== null,
    downloads: row.downloads,
    createdAt: row.created_at,
    owner: row.owner,
    url: token ? `/s/${token}` : null,
  });

  app.get("/api/shares", { preHandler: share }, async (req) => {
    const account = req.account as AccountRow;
    const rows = (
      account.role === "admin"
        ? ctx.db.raw.prepare("SELECT * FROM shares ORDER BY id DESC").all()
        : ctx.db.raw
            .prepare("SELECT * FROM shares WHERE owner = ? ORDER BY id DESC")
            .all(account.username)
    ) as unknown as ShareRow[];
    return { items: rows.map((row) => shareView(row)) };
  });

  app.post("/api/shares", { preHandler: share }, async (req, reply) => {
    const account = req.account as AccountRow;
    const body = parseBody(shareCreateSchema, req.body);
    const relPath = normalizeRelPath(body.path);
    if (!relPath) throw badRequest("공유할 파일 경로가 필요합니다.");
    const absPath = resolveInScope(scopeRootFor(ctx, account), relPath);
    const info = await statOr404(absPath);
    if (!info.isFile()) throw badRequest("파일만 공유할 수 있습니다.");
    const days = body.expiresInDays ?? 7;
    const expiresAt =
      days === 0 ? null : new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
    const token = randomBytes(24).toString("base64url");
    const passwordHash = body.password
      ? await bcrypt.hash(body.password, ctx.config.bcryptRounds)
      : null;
    const result = ctx.db.raw
      .prepare(
        `INSERT INTO shares (path, token_hash, password_hash, expires_at, downloads, created_at, owner)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(relPath, hashShareToken(token), passwordHash, expiresAt, new Date().toISOString(), account.username);
    auditLog(ctx, req, "shares.create", relPath, `expiresInDays=${days}`);
    const created = ctx.db.raw
      .prepare("SELECT * FROM shares WHERE id = ?")
      .get(Number(result.lastInsertRowid)) as unknown as ShareRow;
    reply.status(201);
    return { share: shareView(created, token) };
  });

  app.delete("/api/shares/:id", { preHandler: share }, async (req) => {
    const account = req.account as AccountRow;
    const id = Number((req.params as { id: string }).id);
    const row = ctx.db.raw.prepare("SELECT * FROM shares WHERE id = ?").get(id) as
      | ShareRow
      | undefined;
    if (!row || (account.role !== "admin" && row.owner !== account.username)) {
      throw notFound("공유 링크를 찾을 수 없습니다.");
    }
    ctx.db.raw.prepare("DELETE FROM shares WHERE id = ?").run(id);
    auditLog(ctx, req, "shares.delete", row.path);
    return { ok: true };
  });

  // ---- 공개 공유 페이지 ----
  const findShare = (token: string): ShareRow => {
    const row = ctx.db.raw
      .prepare("SELECT * FROM shares WHERE token_hash = ?")
      .get(hashShareToken(token)) as ShareRow | undefined;
    if (!row) throw notFound("공유 링크를 찾을 수 없습니다.");
    return row;
  };
  const isExpired = (row: ShareRow): boolean =>
    row.expires_at !== null && new Date(row.expires_at).getTime() <= Date.now();

  app.get("/s/:token", async (req, reply) => {
    const { token } = req.params as { token: string };
    let row: ShareRow;
    try {
      row = findShare(token);
    } catch {
      reply.status(404).type("text/html; charset=utf-8");
      return sharePageHtml("링크를 찾을 수 없습니다", "<p>공유 링크가 존재하지 않거나 삭제되었습니다.</p>");
    }
    if (isExpired(row)) {
      reply.status(410).type("text/html; charset=utf-8");
      return sharePageHtml("만료된 링크입니다", "<p>이 공유 링크는 만료되었습니다. 공유한 사람에게 새 링크를 요청하세요.</p>");
    }
    const filename = basename(row.path);
    const passwordField = row.password_hash
      ? `<label>비밀번호<input type="password" name="password" required autocomplete="current-password"></label>`
      : "";
    reply.type("text/html; charset=utf-8");
    return sharePageHtml(
      escapeHtml(filename),
      `<p class="file">${escapeHtml(filename)}</p>
       <form method="post" action="/s/${encodeURIComponent(token)}/download">
         ${passwordField}
         <button type="submit">다운로드</button>
       </form>`,
    );
  });

  app.post("/s/:token/download", async (req, reply) => {
    const { token } = req.params as { token: string };
    const row = findShare(token);
    if (isExpired(row)) {
      throw new ApiError(410, "SHARE_EXPIRED", "만료된 공유 링크입니다.");
    }
    const body = (req.body ?? {}) as { password?: string };
    if (row.password_hash) {
      if (shareLimiter.isBlocked(row.token_hash, req.ip)) {
        throw new ApiError(429, "TOO_MANY_ATTEMPTS", "비밀번호 시도가 너무 많습니다. 10분 후 다시 시도해 주세요.");
      }
      const ok = await bcrypt.compare(
        typeof body.password === "string" ? body.password : "",
        row.password_hash,
      );
      if (!ok) {
        shareLimiter.recordFailure(row.token_hash, req.ip);
        throw new ApiError(401, "SHARE_PASSWORD", "공유 비밀번호가 올바르지 않습니다.");
      }
      shareLimiter.clear(row.token_hash, req.ip);
    } else if (typeof body.password === "string" && body.password) {
      // 비밀번호 없는 링크에서도 비교 비용을 맞춰 타이밍 차이를 줄인다.
      await bcrypt.compare(body.password, DUMMY_PASSWORD_HASH);
    }
    const absPath = resolveInScope(scopeRootForOwner(ctx, row.owner), row.path);
    const info = await statOr404(absPath);
    if (!info.isFile()) throw notFound("공유 파일을 찾을 수 없습니다.");
    ctx.db.raw.prepare("UPDATE shares SET downloads = downloads + 1 WHERE id = ?").run(row.id);
    ctx.db.audit("public", "shares.download", row.path, `owner=${row.owner}`, req.ip);
    return streamFileResponse(req, reply, absPath, basename(row.path), "attachment");
  });
}

function sharePageHtml(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} - SUNSET Linux Manager</title>
<style>
  body { font-family: system-ui, sans-serif; background: #101418; color: #e8edf2;
         display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  main { background: #171d24; border: 1px solid #2a333f; border-radius: 16px;
         padding: 32px; width: min(420px, calc(100vw - 48px)); box-shadow: 0 18px 48px rgba(0,0,0,.45); }
  h1 { font-size: 18px; margin: 0 0 8px; word-break: break-all; }
  .brand { color: #f5a623; font-size: 12px; letter-spacing: .14em; text-transform: uppercase; margin-bottom: 16px; }
  .file { color: #9fb0c1; word-break: break-all; }
  label { display: block; margin: 16px 0; font-size: 14px; }
  input { display: block; width: 100%; box-sizing: border-box; margin-top: 6px; padding: 10px 12px;
          border-radius: 8px; border: 1px solid #2a333f; background: #0d1117; color: inherit; }
  button { width: 100%; padding: 12px; border: 0; border-radius: 8px; cursor: pointer;
           background: #f5a623; color: #1a1206; font-weight: 700; font-size: 15px; }
</style>
</head>
<body>
<main>
  <div class="brand">SUNSET Linux Manager</div>
  <h1>${title}</h1>
  ${bodyHtml}
</main>
</body>
</html>`;
}
