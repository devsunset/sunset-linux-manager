import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { ApiError, badRequest } from "./errors.js";

export class JailError extends ApiError {
  constructor(message = "허용된 파일 범위를 벗어난 경로입니다.") {
    super(400, "PATH_OUTSIDE_SCOPE", message);
  }
}

function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep);
}

/**
 * 범위(scope) 기준 상대경로를 절대경로로 변환하면서 jail을 강제한다.
 * - 절대경로, NUL, `..` 탈출 거부
 * - realpath로 심볼릭 링크 탈출 차단 (없는 대상은 존재하는 부모까지 검사)
 */
export function resolveInScope(scopeRoot: string, relPath: string): string {
  if (typeof relPath !== "string") throw badRequest("경로가 올바르지 않습니다.");
  if (relPath.includes("\0")) throw new JailError();
  // 범위 기준 상대경로 계약: 선행 슬래시는 루트 기준 표기로 허용하되 탈출은 아래에서 막는다.
  const cleaned = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments: string[] = [];
  for (const segment of cleaned.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") throw new JailError();
    segments.push(segment);
  }

  mkdirSync(scopeRoot, { recursive: true });
  const realRoot = realpathSync(scopeRoot);
  const candidate = segments.length ? join(realRoot, ...segments) : realRoot;
  if (!isWithin(realRoot, resolve(candidate))) throw new JailError();

  // 심볼릭 링크 검사: 존재하는 가장 깊은 조상까지 realpath로 확인한다.
  let existing = candidate;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    rest.unshift(basename(existing));
    const parent = dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const realExisting = realpathSync(existing);
  if (!isWithin(realRoot, realExisting)) throw new JailError();
  const resolved = rest.length ? join(realExisting, ...rest) : realExisting;
  if (!isWithin(realRoot, resolved)) throw new JailError();
  return resolved;
}

/** 범위 기준 상대경로 정규화 ("" = 루트). 표시/저장용. */
export function normalizeRelPath(relPath: string): string {
  const cleaned = (relPath ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const segments: string[] = [];
  for (const segment of cleaned.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") throw new JailError();
    segments.push(segment);
  }
  return segments.join("/");
}

export function parentRelPath(relPath: string): string | null {
  const normalized = normalizeRelPath(relPath);
  if (normalized === "") return null;
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? "" : normalized.slice(0, idx);
}

/** 업로드 파일명 sanitize: 경로 성분 제거, 위험 문자 치환. */
export function sanitizeFileName(name: string): string {
  const base = basename(name.replace(/\\/g, "/"));
  const cleaned = [...base]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code > 0x1f && code !== 0x7f;
    })
    .join("")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw badRequest("파일 이름이 올바르지 않습니다.");
  }
  return cleaned;
}

export function fileExt(name: string): string {
  const ext = extname(name);
  return ext ? ext.slice(1).toLowerCase() : "";
}

const MIME_TYPES: Record<string, string> = {
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  log: "text/plain; charset=utf-8",
  json: "application/json; charset=utf-8",
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  mp4: "video/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  csv: "text/csv; charset=utf-8",
  conf: "text/plain; charset=utf-8",
  example: "text/plain; charset=utf-8",
  ico: "image/x-icon",
  woff2: "font/woff2",
  woff: "font/woff",
};

export function mimeTypeFor(name: string): string {
  return MIME_TYPES[fileExt(name)] ?? "application/octet-stream";
}

export function isTextLike(name: string): boolean {
  return mimeTypeFor(name).startsWith("text/") || fileExt(name) === "json";
}

export function contentDisposition(disposition: "attachment" | "inline", filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
