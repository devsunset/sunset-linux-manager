import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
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
 * realpath 캐시. 같은 범위 루트를 반복 해석할 때 syscall을 줄인다.
 * 루트 심볼릭 링크가 바뀌는 경우는 TTL(5초) 안에 반영된다.
 */
const realRootCache = new Map<string, { real: string; expiresAt: number }>();
const REAL_ROOT_TTL_MS = 5000;

function realScopeRoot(scopeRoot: string): string {
  const cached = realRootCache.get(scopeRoot);
  if (cached && cached.expiresAt > Date.now() && existsSync(cached.real)) {
    return cached.real;
  }
  mkdirSync(scopeRoot, { recursive: true });
  const real = realpathSync(scopeRoot);
  if (realRootCache.size > 256) realRootCache.clear();
  realRootCache.set(scopeRoot, { real, expiresAt: Date.now() + REAL_ROOT_TTL_MS });
  return real;
}

export interface ResolveOptions {
  /**
   * false면 마지막 성분이 심볼릭 링크여도 링크 자체를 대상으로 삼는다
   * (삭제/이동/속성 조회용). 부모 경로는 여전히 realpath jail 검사를 받는다.
   * 기본값 true: 링크를 따라가며 대상이 범위 밖이면 거부한다.
   */
  followFinalSymlink?: boolean;
}

/**
 * 범위(scope) 기준 상대경로를 절대경로로 변환하면서 jail을 강제한다.
 * - 절대경로, NUL, `..` 탈출 거부
 * - realpath로 심볼릭 링크 탈출 차단 (없는 대상은 존재하는 부모까지 검사)
 */
export function resolveInScope(
  scopeRoot: string,
  relPath: string,
  options: ResolveOptions = {},
): string {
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

  const realRoot = realScopeRoot(scopeRoot);
  const candidate = segments.length ? join(realRoot, ...segments) : realRoot;
  if (!isWithin(realRoot, resolve(candidate))) throw new JailError();
  if (segments.length === 0) return realRoot;

  if (options.followFinalSymlink === false) {
    // 부모까지만 realpath 검사하고 마지막 성분(링크일 수 있음)은 그대로 붙인다.
    const parentRel = segments.slice(0, -1).join("/");
    const realParent = resolveInScope(scopeRoot, parentRel);
    const target = join(realParent, segments[segments.length - 1] as string);
    if (!isWithin(realRoot, target)) throw new JailError();
    return target;
  }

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

/** 권한 비트를 8진 문자열로 (예: 0o100644 -> "0644", setuid 포함 시 "4755"). */
export function modeString(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, "0");
}

interface IdNameCache {
  users: Map<number, string>;
  groups: Map<number, string>;
  expiresAt: number;
}
let idNameCache: IdNameCache | null = null;

function loadIdNames(): IdNameCache {
  if (idNameCache && idNameCache.expiresAt > Date.now()) return idNameCache;
  const users = new Map<number, string>();
  const groups = new Map<number, string>();
  try {
    for (const line of readFileSync("/etc/passwd", "utf8").split("\n")) {
      const parts = line.split(":");
      const uid = Number(parts[2]);
      if (parts[0] && Number.isInteger(uid)) users.set(uid, parts[0]);
    }
  } catch {
    // passwd를 읽을 수 없으면 uid 숫자로 표시한다.
  }
  try {
    for (const line of readFileSync("/etc/group", "utf8").split("\n")) {
      const parts = line.split(":");
      const gid = Number(parts[2]);
      if (parts[0] && Number.isInteger(gid)) groups.set(gid, parts[0]);
    }
  } catch {
    // group을 읽을 수 없으면 gid 숫자로 표시한다.
  }
  idNameCache = { users, groups, expiresAt: Date.now() + 60_000 };
  return idNameCache;
}

export function ownerName(uid: number): string {
  return loadIdNames().users.get(uid) ?? String(uid);
}

export function groupName(gid: number): string {
  return loadIdNames().groups.get(gid) ?? String(gid);
}

/** 동시성 제한 병렬 map. 파일 stat 등 syscall 병렬화에 쓴다. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = Array.from({ length: items.length }) as R[];
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), Math.max(1, items.length)) },
    async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await fn(items[index] as T, index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}
