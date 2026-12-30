import { createReadStream } from "node:fs";
import {
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { requirePerm } from "./auth.js";
import {
  auditLog,
  paginate,
  parseBody,
  parsePagination,
  scopeRootFor,
  scopeRootForOwner,
  type AppContext,
} from "./context.js";
import type { AccountRow, ShareRow } from "./db.js";
import { ApiError, badRequest, conflict, notFound } from "./errors.js";
import {
  contentDisposition,
  fileExt,
  isTextLike,
  mimeTypeFor,
  normalizeRelPath,
  parentRelPath,
  resolveInScope,
  sanitizeFileName,
} from "./files.js";

const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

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
  password: z.string().min(4).max(256).optional(),
});

function queryString(req: FastifyRequest, key: string): string {
  const value = (req.query as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

async function statOr404(absPath: string) {
  try {
    return await stat(absPath);
  } catch {
    throw notFound("파일 또는 폴더를 찾을 수 없습니다.");
  }
}

async function assertNotExists(absPath: string, relPath: string): Promise<void> {
  try {
    await stat(absPath);
    throw conflict(`이미 존재하는 경로입니다: ${relPath}`);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    // 없으면 정상
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function registerFileRoutes(app: FastifyInstance, ctx: AppContext): void {
  const read = requirePerm(ctx, "files.read");
  const write = requirePerm(ctx, "files.write");
  const share = requirePerm(ctx, "files.share");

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

    const entries = await readdir(absPath, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (q && !entry.name.toLowerCase().includes(q)) continue;
      const childAbs = join(absPath, entry.name);
      let childStat;
      try {
        childStat = await stat(childAbs);
      } catch {
        continue; // 깨진 심볼릭 링크 등은 목록에서 제외
      }
      const isDir = childStat.isDirectory();
      items.push({
        name: entry.name,
        path: relPath ? `${relPath}/${entry.name}` : entry.name,
        type: isDir ? ("dir" as const) : ("file" as const),
        size: isDir ? 0 : childStat.size,
        mtime: childStat.mtime.toISOString(),
        ext: isDir ? "" : fileExt(entry.name),
      });
    }
    items.sort((a, b) => {
      if (sort === "size") return (a.size - b.size) * order;
      if (sort === "mtime") return a.mtime.localeCompare(b.mtime) * order;
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, "ko") * order;
    });
    const pagination = parsePagination(req.query as Record<string, unknown>);
    const page = paginate(items, pagination);
    return { path: relPath, parent: parentRelPath(relPath), total: page.total, items: page.items };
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
    const absPath = resolveInScope(scopeRootFor(ctx, account), relPath);
    try {
      const info = await stat(absPath);
      if (!info.isFile()) throw badRequest("파일이 아닙니다.");
    } catch (err) {
      if (err instanceof ApiError) throw err;
      await mkdir(dirname(absPath), { recursive: true });
    }
    await writeFile(absPath, body.content, "utf8");
    auditLog(ctx, req, "files.write", relPath);
    return { ok: true };
  });

  app.post("/api/files/mkdir", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const body = parseBody(pathBodySchema, req.body);
    const relPath = normalizeRelPath(body.path);
    if (!relPath) throw badRequest("폴더 경로가 필요합니다.");
    const absPath = resolveInScope(scopeRootFor(ctx, account), relPath);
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
      const fromAbs = resolveInScope(scope, fromRel);
      const toAbs = resolveInScope(scope, toRel);
      await statOr404(fromAbs);
      await assertNotExists(toAbs, toRel);
      await mkdir(dirname(toAbs), { recursive: true });
      if (action === "copy") {
        await cp(fromAbs, toAbs, { recursive: true, dereference: false });
      } else {
        await rename(fromAbs, toAbs);
      }
      auditLog(ctx, req, `files.${action}`, fromRel, `to=${toRel}`);
      return { ok: true };
    };

  app.post("/api/files/rename", { preHandler: write }, moveLike("rename"));
  app.post("/api/files/move", { preHandler: write }, moveLike("move"));
  app.post("/api/files/copy", { preHandler: write }, moveLike("copy"));

  app.delete("/api/files", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const relPath = normalizeRelPath(queryString(req, "path"));
    if (!relPath) throw badRequest("루트 폴더는 삭제할 수 없습니다.");
    const absPath = resolveInScope(scopeRootFor(ctx, account), relPath);
    await statOr404(absPath);
    await rm(absPath, { recursive: true, force: false });
    auditLog(ctx, req, "files.delete", relPath);
    return { ok: true };
  });

  app.post("/api/files/upload", { preHandler: write }, async (req) => {
    const account = req.account as AccountRow;
    const relDir = normalizeRelPath(queryString(req, "path"));
    const scope = scopeRootFor(ctx, account);
    const absDir = resolveInScope(scope, relDir);
    const dirInfo = await statOr404(absDir);
    if (!dirInfo.isDirectory()) throw badRequest("업로드 대상이 폴더가 아닙니다.");

    const part = await req.file({ limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });
    if (!part) throw badRequest("업로드할 파일이 없습니다.");
    const name = sanitizeFileName(part.filename);
    const buffer = await part.toBuffer();
    if (part.file.truncated) throw badRequest("파일 크기는 100MB를 초과할 수 없습니다.");
    const targetRel = relDir ? `${relDir}/${name}` : name;
    const targetAbs = resolveInScope(scope, targetRel);
    await writeFile(targetAbs, buffer);
    auditLog(ctx, req, "files.upload", targetRel, `size=${buffer.length}`);
    return { ok: true, name, size: buffer.length };
  });

  const streamFile = async (
    req: FastifyRequest,
    reply: FastifyReply,
    disposition: "attachment" | "inline",
  ): Promise<FastifyReply> => {
    const account = req.account as AccountRow;
    const relPath = normalizeRelPath(queryString(req, "path"));
    if (!relPath) throw badRequest("파일 경로가 필요합니다.");
    const absPath = resolveInScope(scopeRootFor(ctx, account), relPath);
    const info = await statOr404(absPath);
    if (info.isDirectory()) {
      throw badRequest("폴더는 다운로드할 수 없습니다. 파일을 선택해 주세요.");
    }
    if (disposition === "inline" && !mimeTypeFor(relPath).startsWith("image/") && !isTextLike(relPath)) {
      throw badRequest("미리보기를 지원하지 않는 파일 형식입니다.");
    }
    reply.header("content-type", mimeTypeFor(relPath));
    reply.header("content-length", info.size);
    reply.header("content-disposition", contentDisposition(disposition, basename(relPath)));
    return reply.send(createReadStream(absPath));
  };

  app.get("/api/files/download", { preHandler: read }, (req, reply) =>
    streamFile(req, reply, "attachment"),
  );
  app.get("/api/files/preview", { preHandler: read }, (req, reply) =>
    streamFile(req, reply, "inline"),
  );

  // ---- 공유 링크 ----
  const shareView = (row: ShareRow) => ({
    id: row.id,
    path: row.path,
    token: row.token,
    expiresAt: row.expires_at,
    hasPassword: row.password_hash !== null,
    downloads: row.downloads,
    createdAt: row.created_at,
    owner: row.owner,
    url: `/s/${row.token}`,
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
    return { items: rows.map(shareView) };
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
        `INSERT INTO shares (path, token, password_hash, expires_at, downloads, created_at, owner)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(relPath, token, passwordHash, expiresAt, new Date().toISOString(), account.username);
    auditLog(ctx, req, "shares.create", relPath, `expiresInDays=${days}`);
    const created = ctx.db.raw
      .prepare("SELECT * FROM shares WHERE id = ?")
      .get(Number(result.lastInsertRowid)) as unknown as ShareRow;
    reply.status(201);
    return { share: shareView(created) };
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
    const row = ctx.db.raw.prepare("SELECT * FROM shares WHERE token = ?").get(token) as
      | ShareRow
      | undefined;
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
      const ok = body.password
        ? await bcrypt.compare(body.password, row.password_hash)
        : false;
      if (!ok) throw new ApiError(401, "SHARE_PASSWORD", "공유 비밀번호가 올바르지 않습니다.");
    }
    const absPath = resolveInScope(scopeRootForOwner(ctx, row.owner), row.path);
    const info = await statOr404(absPath);
    if (!info.isFile()) throw notFound("공유 파일을 찾을 수 없습니다.");
    ctx.db.raw.prepare("UPDATE shares SET downloads = downloads + 1 WHERE id = ?").run(row.id);
    ctx.db.audit("public", "shares.download", row.path, `owner=${row.owner}`, req.ip);
    reply.header("content-type", mimeTypeFor(row.path));
    reply.header("content-length", info.size);
    reply.header("content-disposition", contentDisposition("attachment", basename(row.path)));
    return reply.send(createReadStream(absPath));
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
