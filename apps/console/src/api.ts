import { translate, type Lang, type MsgKey } from "./i18n";

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function isAbortError(e: unknown): boolean {
  return e instanceof DOMException && e.name === "AbortError";
}

/* Session-expiry hook: App registers a handler so any 401 (outside the auth
 * endpoints themselves) returns the user to the login screen instead of
 * leaving a dead, half-loaded console. */
let unauthorizedHandler: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

const AUTH_PATHS = ["/api/auth/login", "/api/auth/me", "/api/auth/config"];
const DEFAULT_TIMEOUT_MS = 30_000;

async function parseError(res: Response): Promise<ApiError> {
  let msg = `HTTP ${res.status}`;
  let code: string | undefined;
  try {
    const body = (await res.json()) as { error?: string; code?: string };
    if (body.error) msg = body.error;
    code = body.code;
  } catch { /* keep default */ }
  return new ApiError(msg, res.status, code);
}

export async function api<T>(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal: outerSignal, ...rest } = init ?? {};
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), timeoutMs);
  const onOuterAbort = () => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort(outerSignal.reason);
    else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  let res: Response;
  try {
    res = await fetch(path, {
      credentials: "same-origin",
      headers: rest.body ? { "Content-Type": "application/json" } : undefined,
      ...rest,
      signal: controller.signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "TimeoutError") {
      throw new ApiError("request timed out", 0, "TIMEOUT");
    }
    if (isAbortError(e)) throw e;
    throw new ApiError(e instanceof Error ? e.message : "network error", 0, "NETWORK");
  } finally {
    window.clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
  if (!res.ok) {
    const err = await parseError(res);
    if (res.status === 401 && !AUTH_PATHS.some((p) => path.startsWith(p))) {
      unauthorizedHandler?.();
    }
    throw err;
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const get = <T,>(path: string, signal?: AbortSignal) => api<T>(path, { signal });
export const post = <T,>(path: string, body?: unknown) =>
  api<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
export const put = <T,>(path: string, body: unknown) =>
  api<T>(path, { method: "PUT", body: JSON.stringify(body) });
export const patch = <T,>(path: string, body: unknown) =>
  api<T>(path, { method: "PATCH", body: JSON.stringify(body) });
export const del = <T,>(path: string, body?: unknown) =>
  api<T>(path, { method: "DELETE", body: body === undefined ? undefined : JSON.stringify(body) });

export function qs(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

/** Download a file produced by an authenticated request (CSV export, zip…). */
export async function downloadFrom(path: string, init: RequestInit, filename: string): Promise<void> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 120_000);
  let res: Response;
  try {
    res = await fetch(path, { credentials: "same-origin", ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
  if (!res.ok) {
    const err = await parseError(res);
    if (res.status === 401) unauthorizedHandler?.();
    throw err;
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export interface UploadHandle {
  promise: Promise<{ ok: boolean; name: string; size: number }>;
  abort: () => void;
}

/** Multipart upload with progress and cancellation (fetch has no upload progress). */
export function uploadFile(
  dirPath: string,
  file: File,
  onProgress: (pct: number) => void,
  opts?: { overwrite?: boolean },
): UploadHandle {
  let xhrRef: XMLHttpRequest | null = null;
  let aborted = false;
  const promise = new Promise<{ ok: boolean; name: string; size: number }>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhrRef = xhr;
    xhr.open("POST", `/api/files/upload${qs({ path: dirPath, overwrite: opts?.overwrite ? 1 : undefined })}`);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText)); }
        catch { resolve({ ok: true, name: file.name, size: file.size }); }
      } else {
        let msg = `HTTP ${xhr.status}`;
        let code: string | undefined;
        try {
          const body = JSON.parse(xhr.responseText) as { error?: string; code?: string };
          msg = body.error ?? msg;
          code = body.code;
        } catch { /* noop */ }
        if (xhr.status === 401) unauthorizedHandler?.();
        reject(new ApiError(msg, xhr.status, code));
      }
    };
    xhr.onerror = () => reject(new ApiError("network error", 0, "NETWORK"));
    xhr.onabort = () => reject(new ApiError("upload cancelled", 0, "CANCELLED"));
    const form = new FormData();
    form.append("file", file);
    xhr.send(form);
  });
  return {
    promise,
    abort: () => { if (!aborted) { aborted = true; xhrRef?.abort(); } },
  };
}

export function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function fmtDate(iso: string | null | undefined, lang: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(lang === "ko" ? "ko-KR" : "en-US", {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit",
  });
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Server error codes rendered in the UI language; unknown codes keep the
 *  server's own message so nothing useful is hidden. */
const ERROR_KEYS: Record<string, MsgKey> = {
  UNAUTHORIZED: "errUnauthorized",
  SESSION_EXPIRED: "sessionExpired",
  FORBIDDEN: "errForbidden",
  NOT_FOUND: "errNotFound",
  CONFLICT: "errConflict",
  ALREADY_EXISTS: "errAlreadyExists",
  VALIDATION: "errValidation",
  INVALID_INPUT: "errValidation",
  RATE_LIMITED: "errRateLimited",
  TOO_MANY_REQUESTS: "errRateLimited",
  AGENT_UNAVAILABLE: "errAgentUnavailable",
  AGENT_DOWN: "errAgentUnavailable",
  FILE_TOO_LARGE: "errFileTooLarge",
  PAYLOAD_TOO_LARGE: "errFileTooLarge",
  TOTP_REQUIRED: "totpRequired",
  TOTP_INVALID: "totpInvalid",
  INVALID_TOTP: "totpInvalid",
  TIMEOUT: "errTimeout",
  NETWORK: "errNetwork",
  INTERNAL: "errInternal",
  INTERNAL_ERROR: "errInternal",
};

export function errText(e: unknown, lang: Lang): string {
  if (e instanceof ApiError) {
    const key = e.code ? ERROR_KEYS[e.code] : undefined;
    if (key) return translate(lang, key);
    if (e.status === 401) return translate(lang, "errUnauthorized");
    if (e.status === 403) return translate(lang, "errForbidden");
    if (e.status === 404) return translate(lang, "errNotFound");
    if (e.status === 413) return translate(lang, "errFileTooLarge");
    if (e.status === 429) return translate(lang, "errRateLimited");
    if (e.status >= 500 && (!e.message || e.message.startsWith("HTTP"))) {
      return translate(lang, "errInternal");
    }
    return e.message;
  }
  return errMsg(e);
}
