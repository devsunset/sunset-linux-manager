import {
  createContext, useCallback, useContext, useEffect, useRef, useState,
  type ReactNode,
} from "react";
import { CheckCircle2, ChevronLeft, ChevronRight, X, XCircle } from "lucide-react";
import { translate, type Lang, type MsgKey } from "./i18n";
import type { AgentInfo, ConsoleUser, SiteSettings } from "./types";

export type Skin = "dark" | "light" | "sunset";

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
  confirm: (title: string, desc?: string) => Promise<boolean>;
}

export const Ctx = createContext<AppCtx | null>(null);
export function useApp(): AppCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("AppCtx missing");
  return c;
}

interface Toast { id: number; msg: string; ok: boolean }
interface ConfirmState { title: string; desc?: string; resolve: (v: boolean) => void }

export function useToastConfirm(lang: Lang) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const idRef = useRef(0);

  const toast = useCallback((msg: string, ok = true) => {
    const id = ++idRef.current;
    setToasts((p) => [...p.slice(-3), { id, msg, ok }]);
    setTimeout(() => setToasts((p) => p.filter((x) => x.id !== id)), 4200);
  }, []);

  const confirm = useCallback(
    (title: string, desc?: string) =>
      new Promise<boolean>((resolve) => setConfirmState({ title, desc, resolve })),
    [],
  );

  const t = useCallback(
    (key: MsgKey, params?: Record<string, string | number>) => translate(lang, key, params),
    [lang],
  );

  const overlay = (
    <>
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((x) => (
          <div key={x.id} className={`toast ${x.ok ? "ok" : "err"}`}>
            {x.ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
            <span>{x.msg}</span>
          </div>
        ))}
      </div>
      {confirmState && (
        <Modal title={confirmState.title} onClose={() => { confirmState.resolve(false); setConfirmState(null); }}>
          {confirmState.desc && <p className="muted">{confirmState.desc}</p>}
          <div className="modal-actions">
            <button className="btn" onClick={() => { confirmState.resolve(false); setConfirmState(null); }}>
              {t("cancel")}
            </button>
            <button className="btn danger" autoFocus onClick={() => { confirmState.resolve(true); setConfirmState(null); }}>
              {t("confirm")}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
  return { toast, confirm, overlay, t };
}

export function Modal({
  title, onClose, children, wide,
}: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const { t } = useAppSafe();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal ${wide ? "wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label={t("close")}><X size={18} /></button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

// Modal is also used before login (confirm overlay), where Ctx may exist anyway;
// fall back to Korean labels if not.
function useAppSafe(): { t: AppCtx["t"] } {
  const c = useContext(Ctx);
  if (c) return c;
  return { t: (k, p) => translate("ko", k, p) };
}

export function Field({
  label, error, children, hint,
}: { label: string; error?: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && !error && <span className="field-hint">{hint}</span>}
      {error && <span className="field-error">{error}</span>}
    </label>
  );
}

export function Spinner() {
  return <div className="spinner" aria-label="loading" />;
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

export function Pagination({
  page, total, pageSize, onPage,
}: { page: number; total: number; pageSize: number; onPage: (p: number) => void }) {
  const { t } = useApp();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total === 0) return null;
  return (
    <div className="pagination">
      <button className="btn sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
        <ChevronLeft size={15} /> {t("prev")}
      </button>
      <span className="muted">{t("pageInfo", { page, pages, total })}</span>
      <button className="btn sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>
        {t("next")} <ChevronRight size={15} />
      </button>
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
