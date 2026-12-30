import {
  Component, createContext, useCallback, useContext, useEffect, useId, useRef, useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { CheckCircle2, ChevronLeft, ChevronRight, Search, X, XCircle } from "lucide-react";
import { errText, isAbortError } from "./api";
import { translate, type Lang, type MsgKey } from "./i18n";
import type { AgentInfo, ConsoleUser, SiteSettings } from "./types";

export type Skin = "dark" | "light" | "sunset";
export type PageKey =
  | "dashboard" | "files" | "trash" | "users" | "groups" | "services"
  | "processes" | "terminal" | "shares" | "audit" | "settings";

export interface ConfirmOptions {
  danger?: boolean;
  confirmLabel?: string;
}

export interface AppCtx {
  lang: Lang;
  skin: Skin;
  t: (key: MsgKey, params?: Record<string, string | number>) => string;
  user: ConsoleUser;
  can: (perm: string) => boolean;
  agent: AgentInfo;
  settings: SiteSettings;
  setSettings: (s: SiteSettings) => void;
  toast: (msg: string, ok?: boolean) => void;
  confirm: (title: string, desc?: string, opts?: ConfirmOptions) => Promise<boolean>;
  navigate: (page: PageKey) => void;
  updateUser: (patch: Partial<ConsoleUser>) => void;
  refreshMe: () => Promise<void>;
}

export const Ctx = createContext<AppCtx | null>(null);
export function useApp(): AppCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("AppCtx missing");
  return c;
}
function useAppSafe(): { t: AppCtx["t"]; lang: Lang } {
  const c = useContext(Ctx);
  if (c) return c;
  return { t: (k, p) => translate("ko", k, p), lang: "ko" };
}

interface Toast { id: number; msg: string; ok: boolean }
interface ConfirmState { title: string; desc?: string; opts?: ConfirmOptions; resolve: (v: boolean) => void }

export function useToastConfirm(lang: Lang) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [fullscreenEl, setFullscreenEl] = useState<Element | null>(null);
  const idRef = useRef(0);

  // Toasts must stay visible above the terminal's native fullscreen, so they
  // are portalled into the fullscreen element while one is active.
  useEffect(() => {
    const onChange = () => setFullscreenEl(document.fullscreenElement);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toast = useCallback((msg: string, ok = true) => {
    const id = ++idRef.current;
    setToasts((p) => [...p.slice(-3), { id, msg, ok }]);
    setTimeout(() => setToasts((p) => p.filter((x) => x.id !== id)), 4200);
  }, []);

  const confirm = useCallback(
    (title: string, desc?: string, opts?: ConfirmOptions) =>
      new Promise<boolean>((resolve) => setConfirmState({ title, desc, opts, resolve })),
    [],
  );

  const t = useCallback(
    (key: MsgKey, params?: Record<string, string | number>) => translate(lang, key, params),
    [lang],
  );

  const settle = (v: boolean) => {
    confirmState?.resolve(v);
    setConfirmState(null);
  };

  const overlay = (
    <>
      {createPortal(
        <div className="toasts" role="status" aria-live="polite">
          {toasts.map((x) => (
            <div key={x.id} className={`toast ${x.ok ? "ok" : "err"}`}>
              {x.ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
              <span>{x.msg}</span>
            </div>
          ))}
        </div>,
        fullscreenEl ?? document.body,
      )}
      {confirmState && (
        <Modal title={confirmState.title} onClose={() => settle(false)}>
          {confirmState.desc && <p className="muted confirm-desc">{confirmState.desc}</p>}
          <div className="modal-actions">
            {/* Safe default: initial focus is Cancel, never the destructive action. */}
            <button className="btn" autoFocus onClick={() => settle(false)}>
              {t("cancel")}
            </button>
            <button
              className={`btn ${confirmState.opts?.danger === false ? "primary" : "danger"}`}
              onClick={() => settle(true)}
            >
              {confirmState.opts?.confirmLabel ?? t("confirm")}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
  return { toast, confirm, overlay, t };
}

/* Modal stack: only the topmost modal traps Tab / handles Escape. */
const modalStack: string[] = [];

export function Modal({
  title, onClose, children, wide,
}: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const { t } = useAppSafe();
  const id = useId();
  const boxRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    modalStack.push(id);
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const box = boxRef.current;
    // Focus the element the caller marked autoFocus; otherwise the first
    // focusable control, otherwise the dialog itself.
    const raf = requestAnimationFrame(() => {
      if (!box || box.contains(document.activeElement)) return;
      const target = box.querySelector<HTMLElement>(
        "[data-autofocus], input, select, textarea, button:not([data-modal-close])",
      );
      (target ?? box).focus();
    });
    const onKey = (e: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== id) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab" || !box) return;
      const focusables = Array.from(
        box.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKey, true);
      const i = modalStack.indexOf(id);
      if (i >= 0) modalStack.splice(i, 1);
      previouslyFocused?.focus?.();
    };
  }, [id]);

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        ref={boxRef} tabIndex={-1}
        className={`modal ${wide ? "wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}
      >
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" data-modal-close onClick={onClose} aria-label={t("close")}>
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>,
    document.fullscreenElement ?? document.body,
  );
}

export function Field({
  label, error, children, hint,
}: { label: string; error?: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && !error && <span className="field-hint">{hint}</span>}
      {error && <span className="field-error" role="alert">{error}</span>}
    </label>
  );
}

export function Spinner() {
  const { t } = useAppSafe();
  return <div className="spinner" role="status" aria-label={t("loading")} />;
}

export function Skeleton({ rows = 5 }: { rows?: number }) {
  return (
    <div className="skeleton-wrap" aria-hidden="true">
      {Array.from({ length: rows }).map((_, i) => <div key={i} className="skeleton" />)}
    </div>
  );
}

export function Empty({ text }: { text: string }) {
  return <div className="empty">{text}</div>;
}

/** Distinct loading / error(+retry) / empty / search-empty states for lists. */
export function ListState({
  loading, error, isEmpty, searching, emptyText, onRetry, children,
}: {
  loading: boolean;
  error: string | null;
  isEmpty: boolean;
  searching?: boolean;
  emptyText?: string;
  onRetry: () => void;
  children: ReactNode;
}) {
  const { t } = useApp();
  if (loading && isEmpty && !error) return <Skeleton />;
  if (error && isEmpty) {
    return (
      <div className="empty error-state" role="alert">
        <p className="strong">{t("loadFailed")}</p>
        <p className="muted">{error}</p>
        <button className="btn" onClick={onRetry}>{t("retry")}</button>
      </div>
    );
  }
  if (isEmpty) return <Empty text={searching ? t("noSearchResults") : (emptyText ?? t("empty"))} />;
  return (
    <>
      {error && (
        <div className="inline-error" role="alert">
          <span>{error}</span>
          <button className="btn sm" onClick={onRetry}>{t("retry")}</button>
        </div>
      )}
      {children}
    </>
  );
}

export function Pagination({
  page, total, pageSize, onPage,
}: { page: number; total: number; pageSize: number; onPage: (p: number) => void }) {
  const { t } = useApp();
  const [jump, setJump] = useState("");
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total === 0) return null;
  const go = () => {
    const n = Number(jump);
    if (Number.isFinite(n) && n >= 1) onPage(Math.min(pages, Math.floor(n)));
    setJump("");
  };
  return (
    <div className="pagination">
      <button className="btn sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        <ChevronLeft size={15} /> {t("prev")}
      </button>
      <span className="muted">{t("pageInfo", { page, pages, total })}</span>
      <button className="btn sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        {t("next")} <ChevronRight size={15} />
      </button>
      {pages > 2 && (
        <span className="page-jump">
          <input
            className="input page-jump-input" type="number" min="1" max={pages}
            value={jump} aria-label={t("pageJump")} placeholder={t("pageJump")}
            onChange={(e) => setJump(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") go(); }}
          />
          <button className="btn sm" onClick={go}>{t("goToPage")}</button>
        </span>
      )}
    </div>
  );
}

export function Badge({ tone, children }: { tone?: "ok" | "warn" | "err" | "accent"; children: ReactNode }) {
  return <span className={`badge ${tone ?? ""}`}>{children}</span>;
}

export function Toggle({
  checked, onChange, label,
}: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button" role="switch" aria-checked={checked} aria-label={label}
      className={`toggle ${checked ? "on" : ""}`} onClick={() => onChange(!checked)}
    >
      <span className="toggle-knob" />
    </button>
  );
}

/** Debounced value for search inputs. */
export function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

/**
 * Race-safe data loader: every run aborts the previous request and a
 * sequence number drops stale responses, so fast typing / paging can never
 * render an older result over a newer one.
 */
export function useFetch<T>(
  fetcher: (signal: AbortSignal) => Promise<T>,
  deps: unknown[],
  opts?: { enabled?: boolean },
): { data: T | null; loading: boolean; error: string | null; reload: () => void } {
  const { lang } = useAppSafe();
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(opts?.enabled !== false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const seqRef = useRef(0);
  const enabled = opts?.enabled !== false;

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!enabled) { setLoading(false); return; }
    const seq = ++seqRef.current;
    const controller = new AbortController();
    setLoading(true);
    fetcherRef.current(controller.signal)
      .then((r) => {
        if (seq !== seqRef.current) return;
        setData(r);
        setError(null);
      })
      .catch((e) => {
        if (seq !== seqRef.current || isAbortError(e)) return;
        setError(errText(e, lang));
      })
      .finally(() => {
        if (seq === seqRef.current) setLoading(false);
      });
    return () => controller.abort();
    // deps are supplied by the caller on purpose
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce, enabled]);

  return { data, loading, error, reload };
}

/** Search-as-you-type single-select (combobox) backed by a server query, so
 *  large candidate sets are never loaded wholesale. */
export function SearchSelect({
  placeholder, label, loadOptions, onPick, exclude,
}: {
  placeholder: string;
  label: string;
  loadOptions: (q: string, signal: AbortSignal) => Promise<string[]>;
  onPick: (value: string) => void;
  exclude?: string[];
}) {
  const { t } = useApp();
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 250);
  const [options, setOptions] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [loading, setLoading] = useState(false);
  const seqRef = useRef(0);
  const loadRef = useRef(loadOptions);
  loadRef.current = loadOptions;
  const excludeKey = (exclude ?? []).join("\n");

  useEffect(() => {
    if (!open) return;
    const seq = ++seqRef.current;
    const controller = new AbortController();
    setLoading(true);
    loadRef.current(dq.trim(), controller.signal)
      .then((r) => {
        if (seq !== seqRef.current) return;
        const ex = new Set(excludeKey ? excludeKey.split("\n") : []);
        setOptions(r.filter((x) => !ex.has(x)));
        setHighlight(0);
      })
      .catch(() => { if (seq === seqRef.current) setOptions([]); })
      .finally(() => { if (seq === seqRef.current) setLoading(false); });
    return () => controller.abort();
  }, [dq, open, excludeKey]);

  const pick = (value: string) => {
    onPick(value);
    setQ("");
    setOpen(false);
  };

  return (
    <div className="search-select">
      <div className="search-box grow">
        <Search size={16} />
        <input
          value={q} placeholder={placeholder} aria-label={label}
          role="combobox" aria-expanded={open} aria-controls="search-select-list"
          autoComplete="off"
          onFocus={() => setOpen(true)}
          onBlur={() => window.setTimeout(() => setOpen(false), 150)}
          onChange={(e) => { setQ(e.target.value); setOpen(true); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setHighlight((h) => Math.min(options.length - 1, h + 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setHighlight((h) => Math.max(0, h - 1)); }
            else if (e.key === "Enter" && open && options[highlight]) { e.preventDefault(); pick(options[highlight]); }
            else if (e.key === "Escape") setOpen(false);
          }}
        />
      </div>
      {open && (
        <ul className="search-select-list" id="search-select-list" role="listbox" aria-label={label}>
          {loading ? (
            <li className="search-select-note">{t("loading")}</li>
          ) : options.length === 0 ? (
            <li className="search-select-note">{t("noSearchResults")}</li>
          ) : options.map((o, i) => (
            <li key={o} role="option" aria-selected={i === highlight}>
              <button
                type="button" className={i === highlight ? "active" : ""}
                onMouseDown={(e) => { e.preventDefault(); pick(o); }}
                onMouseEnter={() => setHighlight(i)}
              >
                {o}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export class ErrorBoundary extends Component<
  { lang: Lang; resetKey: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.failed) {
      this.setState({ failed: false });
    }
  }
  render() {
    if (!this.state.failed) return this.props.children;
    const t = (k: MsgKey) => translate(this.props.lang, k);
    return (
      <div className="empty error-state" role="alert">
        <p className="strong">{t("renderError")}</p>
        <p className="muted">{t("renderErrorDesc")}</p>
        <button className="btn" onClick={() => this.setState({ failed: false })}>{t("retry")}</button>
      </div>
    );
  }
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}
