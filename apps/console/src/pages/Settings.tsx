import { useMemo, useState } from "react";
import {
  Copy, MonitorSmartphone, Pencil, Plus, RefreshCw, Save, Search, Settings2, ShieldCheck, Trash2,
} from "lucide-react";
import { del, errText, fmtDate, get, patch, post, put } from "../api";
import { NAME_RE, type Account, type SessionItem, type SiteSettings } from "../types";
import {
  Badge, Field, ListState, Modal, Pagination, Skeleton, Toggle, copyText, useApp,
  useDebounced, useFetch,
} from "../ui";

export function PasswordForm({ onDone }: { onDone?: () => void }) {
  const { t, lang, toast } = useApp();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const errs: Record<string, string> = {};
    if (!current) errs.current = t("required");
    if (next.length < 8) errs.next = t("passwordTooShort");
    if (next !== confirmPw) errs.confirm = t("passwordMismatch");
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    try {
      await post("/api/auth/password", { currentPassword: current, newPassword: next });
      toast(t("passwordChanged"));
      setCurrent(""); setNext(""); setConfirmPw("");
      onDone?.();
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  return (
    <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <Field label={t("currentPassword")} error={errors.current}>
        <input className="input" type="password" value={current} autoComplete="current-password"
          aria-invalid={Boolean(errors.current)}
          onChange={(e) => { setCurrent(e.target.value); setErrors((p) => ({ ...p, current: "" })); }} />
      </Field>
      <Field label={t("newPassword")} error={errors.next}>
        <input className="input" type="password" value={next} autoComplete="new-password"
          aria-invalid={Boolean(errors.next)}
          onChange={(e) => { setNext(e.target.value); setErrors((p) => ({ ...p, next: "" })); }} />
      </Field>
      <Field label={t("confirmPassword")} error={errors.confirm}>
        <input className="input" type="password" value={confirmPw} autoComplete="new-password"
          aria-invalid={Boolean(errors.confirm)}
          onChange={(e) => { setConfirmPw(e.target.value); setErrors((p) => ({ ...p, confirm: "" })); }} />
      </Field>
      <div className="modal-actions">
        <button type="submit" className="btn primary" disabled={busy}>
          <Save size={15} /> {t("changePassword")}
        </button>
      </div>
    </form>
  );
}

export default function Settings() {
  const { t, can } = useApp();
  const canSettings = can("settings.write");
  const canAccounts = can("accounts.write");

  return (
    <section>
      <div className="page-head"><h1>{t("settingsTitle")}</h1></div>
      <div className="settings-grid">
        {canSettings && <SiteSettingsCard />}
        <SessionsCard />
        <TotpCard />
      </div>
      {canAccounts && <AccountsCard />}
    </section>
  );
}

function SiteSettingsCard() {
  const { t, lang, toast, settings, setSettings } = useApp();
  const { data, loading, error, reload } = useFetch<SiteSettings>(
    async (signal) => {
      const r = await get<SiteSettings & { settings?: SiteSettings }>("/api/settings", signal);
      return r.settings ?? r;
    },
    [],
  );
  const [draft, setDraft] = useState<{ siteName: string; terminalEnabled: boolean; sessionHours: string } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  const siteName = draft?.siteName ?? data?.siteName ?? settings.siteName;
  const terminalEnabled = draft?.terminalEnabled ?? data?.terminalEnabled ?? settings.terminalEnabled;
  const sessionHours = draft?.sessionHours ?? String(data?.sessionHours ?? settings.sessionHours ?? 12);
  const update = (patch: Partial<NonNullable<typeof draft>>) =>
    setDraft({ siteName, terminalEnabled, sessionHours, ...patch });

  const save = async () => {
    const errs: Record<string, string> = {};
    if (!siteName.trim()) errs.siteName = t("required");
    else if (siteName.trim().length > 60) errs.siteName = t("siteNameTooLong");
    const hours = Number(sessionHours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) errs.sessionHours = t("sessionHoursInvalid");
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setSaving(true);
    try {
      const body = { siteName: siteName.trim(), terminalEnabled, sessionHours: hours };
      await put("/api/settings", body);
      setSettings(body);
      setDraft(null);
      toast(t("settingsSaved"));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
    finally { setSaving(false); }
  };

  return (
    <div className="card">
      <h2 className="card-title"><Settings2 size={16} /> {t("generalSettings")}</h2>
      {loading && !data ? <Skeleton rows={3} /> : error && !data ? (
        <div className="empty error-state" role="alert">
          <p className="strong">{t("loadFailed")}</p>
          <p className="muted">{error}</p>
          <button className="btn" onClick={reload}>{t("retry")}</button>
        </div>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <Field label={t("siteName")} error={errors.siteName}>
            <input
              className="input" value={siteName} maxLength={80}
              aria-invalid={Boolean(errors.siteName)}
              onChange={(e) => { update({ siteName: e.target.value }); setErrors((p) => ({ ...p, siteName: "" })); }}
            />
          </Field>
          <div className="toggle-row">
            <span>
              {t("terminalEnabled")}
              <span className="muted small block">{t("terminalEnabledDesc")}</span>
            </span>
            <span className="toggle-with-label">
              <span className="muted small">{terminalEnabled ? t("on") : t("off")}</span>
              <Toggle
                checked={terminalEnabled} label={t("terminalEnabled")}
                onChange={(v) => update({ terminalEnabled: v })}
              />
            </span>
          </div>
          <Field label={t("sessionHours")} error={errors.sessionHours} hint={t("sessionHoursHint")}>
            <input
              className="input" type="number" min="1" max="720" step="1" value={sessionHours}
              aria-invalid={Boolean(errors.sessionHours)}
              onChange={(e) => { update({ sessionHours: e.target.value }); setErrors((p) => ({ ...p, sessionHours: "" })); }}
            />
          </Field>
          <div className="modal-actions">
            <button type="submit" className="btn primary" disabled={saving}>
              <Save size={15} /> {t("save")}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

function SessionsCard() {
  const { t, lang, toast, confirm } = useApp();
  const [busy, setBusy] = useState(false);
  const { data, loading, error, reload } = useFetch<SessionItem[]>(
    async (signal) => {
      const r = await get<{ items?: SessionItem[]; sessions?: SessionItem[] } | SessionItem[]>(
        "/api/auth/sessions", signal,
      );
      return Array.isArray(r) ? r : (r.items ?? r.sessions ?? []);
    },
    [],
  );
  const sessions = data ?? [];

  const revokeOthers = async () => {
    if (!(await confirm(t("revokeOtherSessionsQ"), t("revokeOtherSessionsDesc")))) return;
    setBusy(true);
    try {
      await del("/api/auth/sessions/others");
      toast(t("otherSessionsRevoked"));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  return (
    <div className="card">
      <div className="card-head-row">
        <h2 className="card-title"><MonitorSmartphone size={16} /> {t("sessionsTitle")}</h2>
        <button className="btn sm" onClick={reload} disabled={loading}>
          <RefreshCw size={14} className={loading ? "spin" : ""} /> {t("refresh")}
        </button>
      </div>
      <p className="muted small card-desc">{t("sessionsDesc")}</p>
      <ListState
        loading={loading} error={error} isEmpty={sessions.length === 0}
        emptyText={t("noSessions")} onRetry={reload}
      >
        <ul className="session-list">
          {sessions.map((s) => (
            <li key={s.id} className="session-row">
              <div className="session-main">
                <span className="strong ellipsis" title={s.userAgent ?? ""}>
                  {s.userAgent || t("sessionDevice")}
                </span>
                <span className="muted small">
                  {s.ip ? `${t("ip")} ${s.ip} · ` : ""}
                  {t("sessionCreated")} {fmtDate(s.createdAt, lang)}
                  {s.lastSeenAt ? ` · ${t("sessionLastSeen")} ${fmtDate(s.lastSeenAt, lang)}` : ""}
                  {s.expiresAt ? ` · ${t("sessionExpires")} ${fmtDate(s.expiresAt, lang)}` : ""}
                </span>
              </div>
              {s.current && <Badge tone="ok">{t("sessionCurrent")}</Badge>}
            </li>
          ))}
        </ul>
      </ListState>
      {sessions.some((s) => !s.current) && (
        <div className="modal-actions">
          <button className="btn danger-ghost" disabled={busy} onClick={() => void revokeOthers()}>
            {t("revokeOtherSessions")}
          </button>
        </div>
      )}
    </div>
  );
}

interface TotpSetup { secret?: string; otpauthUrl?: string; url?: string; qr?: string }

function TotpCard() {
  const { t, lang, toast, confirm, user, updateUser } = useApp();
  const [setup, setSetup] = useState<TotpSetup | null>(null);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const enabled = Boolean(user.totpEnabled);

  const startSetup = async () => {
    setBusy(true);
    try {
      const r = await post<TotpSetup>("/api/auth/totp/setup");
      setSetup(r);
      setRecoveryCodes(null);
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  const enable = async () => {
    if (!code.trim()) { toast(t("totpCodeHint"), false); return; }
    setBusy(true);
    try {
      const r = await post<{ recoveryCodes?: string[]; codes?: string[] }>(
        "/api/auth/totp/enable", { code: code.trim() },
      );
      updateUser({ totpEnabled: true });
      setSetup(null);
      setCode("");
      setRecoveryCodes(r.recoveryCodes ?? r.codes ?? []);
      toast(t("totpEnabledDone"));
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  const disable = async () => {
    if (!(await confirm(t("totpDisableQ"), t("totpDisableDesc")))) return;
    setBusy(true);
    try {
      await post("/api/auth/totp/disable", {
        ...(password ? { password } : {}),
        ...(code.trim() ? { code: code.trim() } : {}),
      });
      updateUser({ totpEnabled: false });
      setPassword("");
      setCode("");
      setRecoveryCodes(null);
      toast(t("totpDisabledDone"));
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  return (
    <div className="card">
      <div className="card-head-row">
        <h2 className="card-title"><ShieldCheck size={16} /> {t("totpTitle")}</h2>
        <Badge tone={enabled ? "ok" : undefined}>{enabled ? t("totpOn") : t("totpOff")}</Badge>
      </div>
      <p className="muted small card-desc">{t("totpDesc")}</p>

      {recoveryCodes !== null && recoveryCodes.length > 0 && (
        <div className="recovery-box">
          <h3 className="props-title">{t("recoveryCodes")}</h3>
          <p className="muted small">{t("recoveryCodesHint")}</p>
          <ul className="recovery-list mono">
            {recoveryCodes.map((c) => <li key={c}>{c}</li>)}
          </ul>
          <button className="btn sm" onClick={async () => {
            const ok = await copyText(recoveryCodes.join("\n"));
            toast(ok ? t("copied") : t("copyFailed"), ok);
          }}>
            <Copy size={14} /> {t("recoveryCodesCopy")}
          </button>
        </div>
      )}

      {!enabled && !setup && (
        <button className="btn primary" disabled={busy} onClick={() => void startSetup()}>
          <ShieldCheck size={15} /> {t("totpSetup")}
        </button>
      )}

      {!enabled && setup && (
        <div>
          {setup.secret && (
            <Field label={t("totpSecret")} hint={t("totpSecretHint")}>
              <input
                className="input mono" readOnly value={setup.secret}
                onFocus={(e) => e.target.select()}
              />
            </Field>
          )}
          {(setup.otpauthUrl ?? setup.url) && (
            <p>
              <a href={setup.otpauthUrl ?? setup.url}>{t("totpOpenApp")}</a>
            </p>
          )}
          <Field label={t("totpCode")} hint={t("totpCodeHint")}>
            <input
              className="input mono totp-input" value={code} inputMode="numeric"
              autoComplete="one-time-code" maxLength={16}
              onChange={(e) => setCode(e.target.value)}
            />
          </Field>
          <div className="modal-actions">
            <button className="btn" onClick={() => { setSetup(null); setCode(""); }}>{t("cancel")}</button>
            <button className="btn primary" disabled={busy} onClick={() => void enable()}>
              {t("totpEnable")}
            </button>
          </div>
        </div>
      )}

      {enabled && (
        <div>
          <Field label={t("currentPassword")}>
            <input
              className="input" type="password" value={password} autoComplete="current-password"
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
          <Field label={t("totpCode")} hint={t("totpCodeHint")}>
            <input
              className="input mono totp-input" value={code} inputMode="numeric"
              autoComplete="one-time-code" maxLength={16}
              onChange={(e) => setCode(e.target.value)}
            />
          </Field>
          <div className="modal-actions">
            <button className="btn danger-ghost" disabled={busy} onClick={() => void disable()}>
              {t("totpDisable")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const ACCOUNT_PAGE_SIZE = 10;

function AccountsCard() {
  const { t, lang, toast, confirm, user, updateUser } = useApp();
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [page, setPage] = useState(1);
  const [modal, setModal] = useState<{ kind: "create" } | { kind: "edit"; account: Account } | null>(null);

  const { data, loading, error, reload } = useFetch<Account[]>(
    async (signal) => {
      const r = await get<{ items?: Account[] } | Account[]>("/api/accounts", signal);
      return Array.isArray(r) ? r : (r.items ?? []);
    },
    [],
  );

  const filtered = useMemo(() => {
    const needle = dq.trim().toLowerCase();
    const all = data ?? [];
    if (!needle) return all;
    return all.filter((a) =>
      a.username.toLowerCase().includes(needle)
      || a.displayName.toLowerCase().includes(needle)
      || (a.linuxUsername ?? "").toLowerCase().includes(needle));
  }, [data, dq]);

  const pages = Math.max(1, Math.ceil(filtered.length / ACCOUNT_PAGE_SIZE));
  const safePage = Math.min(page, pages);
  const pageItems = filtered.slice((safePage - 1) * ACCOUNT_PAGE_SIZE, safePage * ACCOUNT_PAGE_SIZE);

  const roleLabel = (role: string) =>
    role === "admin" ? t("roleAdmin") : role === "operator" ? t("roleOperator") : t("roleViewer");

  const deleteAccount = async (a: Account) => {
    if (!(await confirm(t("deleteAccountQ", { name: a.username })))) return;
    try {
      await del(`/api/accounts/${encodeURIComponent(String(a.id))}`);
      toast(t("deleted"));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
  };

  return (
    <div className="card accounts-card">
      <div className="card-head-row">
        <h2 className="card-title">{t("accountsTitle")}</h2>
        <div className="head-actions">
          <button className="btn primary" onClick={() => setModal({ kind: "create" })}>
            <Plus size={15} /> {t("newAccount")}
          </button>
          <button className="btn" onClick={reload} disabled={loading}>
            <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
          </button>
        </div>
      </div>
      <div className="toolbar modal-toolbar">
        <div className="search-box grow">
          <Search size={16} />
          <input
            value={q} placeholder={t("searchAccounts")} aria-label={t("search")}
            onChange={(e) => { setQ(e.target.value); setPage(1); }}
          />
        </div>
      </div>
      <ListState
        loading={loading} error={error} isEmpty={filtered.length === 0}
        searching={dq.trim() !== ""} onRetry={reload}
      >
        <div className="table-wrap">
          <table className="table cards">
            <thead>
              <tr>
                <th>{t("username")}</th><th>{t("displayName")}</th><th>{t("role")}</th>
                <th>{t("linuxUsername")}</th><th className="actions-col">{t("actions")}</th>
              </tr>
            </thead>
            <tbody>
              {pageItems.map((a) => (
                <tr key={a.id}>
                  <td className="strong" data-label={t("username")}><span className="ellipsis" title={a.username}>{a.username}</span></td>
                  <td data-label={t("displayName")}><span className="ellipsis" title={a.displayName}>{a.displayName}</span></td>
                  <td data-label={t("role")}><Badge tone={a.role === "admin" ? "accent" : undefined}>{roleLabel(a.role)}</Badge></td>
                  <td className="mono" data-label={t("linuxUsername")}>{a.linuxUsername ?? "—"}</td>
                  <td className="actions-col">
                    <button className="btn sm" onClick={() => setModal({ kind: "edit", account: a })}>
                      <Pencil size={14} /> {t("edit")}
                    </button>
                    {String(a.id) !== String(user.id) && (
                      <button className="btn sm danger-ghost" onClick={() => void deleteAccount(a)}>
                        <Trash2 size={14} /> {t("delete")}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </ListState>
      <Pagination page={safePage} total={filtered.length} pageSize={ACCOUNT_PAGE_SIZE} onPage={setPage} />
      {modal && (
        <AccountModal
          account={modal.kind === "edit" ? modal.account : undefined}
          onClose={() => setModal(null)}
          onDone={(saved) => {
            setModal(null);
            // Editing my own account reflects in the header immediately.
            if (saved && String(saved.id) === String(user.id)) {
              updateUser({
                displayName: saved.displayName,
                role: saved.role,
                linuxUsername: saved.linuxUsername,
              });
            }
            reload();
          }}
        />
      )}
    </div>
  );
}

function AccountModal({
  account, onClose, onDone,
}: { account?: Account; onClose: () => void; onDone: (saved?: Account) => void }) {
  const { t, lang, toast } = useApp();
  const isEdit = Boolean(account);
  const [username, setUsername] = useState(account?.username ?? "");
  const [displayName, setDisplayName] = useState(account?.displayName ?? "");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState(account?.role ?? "viewer");
  const [linuxUsername, setLinuxUsername] = useState(account?.linuxUsername ?? "");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const errs: Record<string, string> = {};
    if (!isEdit && !NAME_RE.test(username.trim())) errs.username = t("accountIdHint");
    if (!displayName.trim()) errs.displayName = t("required");
    if (!isEdit && password.length < 8) errs.password = t("passwordTooShort");
    if (isEdit && password && password.length < 8) errs.password = t("passwordTooShort");
    if (linuxUsername.trim() && !NAME_RE.test(linuxUsername.trim())) {
      errs.linuxUsername = t("invalidUsername");
    }
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    try {
      const body = {
        displayName: displayName.trim(),
        role,
        linuxUsername: linuxUsername.trim() || null,
        ...(password ? { password } : {}),
      };
      let saved: Account | undefined;
      if (isEdit && account) {
        const r = await patch<{ item?: Account } & Partial<Account>>(
          `/api/accounts/${encodeURIComponent(String(account.id))}`, body,
        );
        saved = (r.item ?? { ...account, ...body }) as Account;
        toast(t("saved"));
      } else {
        await post("/api/accounts", { username: username.trim(), ...body });
        toast(t("accountCreated"));
      }
      onDone(saved);
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  return (
    <Modal title={isEdit ? `${t("editAccount")} · ${account?.username}` : t("newAccount")} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {!isEdit && (
          <Field label={t("username")} error={errors.username} hint={t("accountIdHint")}>
            <input className="input" value={username} autoFocus autoComplete="off"
              aria-invalid={Boolean(errors.username)}
              onChange={(e) => { setUsername(e.target.value); setErrors((p) => ({ ...p, username: "" })); }} />
          </Field>
        )}
        <Field label={t("displayName")} error={errors.displayName}>
          <input className="input" value={displayName} aria-invalid={Boolean(errors.displayName)}
            onChange={(e) => { setDisplayName(e.target.value); setErrors((p) => ({ ...p, displayName: "" })); }} />
        </Field>
        <Field label={isEdit ? t("optionalPassword") : t("password")} error={errors.password}>
          <input className="input" type="password" value={password} autoComplete="new-password"
            aria-invalid={Boolean(errors.password)}
            onChange={(e) => { setPassword(e.target.value); setErrors((p) => ({ ...p, password: "" })); }} />
        </Field>
        <Field label={t("role")}>
          <select className="input" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="admin">{t("roleAdmin")}</option>
            <option value="operator">{t("roleOperator")}</option>
            <option value="viewer">{t("roleViewer")}</option>
          </select>
        </Field>
        <Field label={t("linuxUsername")} error={errors.linuxUsername} hint={t("linuxUsernameHint")}>
          <input className="input mono" value={linuxUsername} autoComplete="off"
            aria-invalid={Boolean(errors.linuxUsername)}
            onChange={(e) => { setLinuxUsername(e.target.value); setErrors((p) => ({ ...p, linuxUsername: "" })); }} />
        </Field>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>{t("cancel")}</button>
          <button type="submit" className="btn primary" disabled={busy}>
            {isEdit ? t("save") : t("create")}
          </button>
        </div>
      </form>
    </Modal>
  );
}
