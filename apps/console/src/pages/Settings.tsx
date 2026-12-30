import { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, RefreshCw, Save, Trash2 } from "lucide-react";
import { del, errMsg, get, patch, post, put } from "../api";
import type { Account, SiteSettings } from "../types";
import { Badge, Empty, Field, Modal, Skeleton, Toggle, useApp } from "../ui";

export function PasswordForm({ onDone }: { onDone?: () => void }) {
  const { t, toast } = useApp();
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
    } catch (e) { toast(errMsg(e), false); }
    finally { setBusy(false); }
  };

  return (
    <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <Field label={t("currentPassword")} error={errors.current}>
        <input className="input" type="password" value={current} autoComplete="current-password"
          onChange={(e) => setCurrent(e.target.value)} />
      </Field>
      <Field label={t("newPassword")} error={errors.next}>
        <input className="input" type="password" value={next} autoComplete="new-password"
          onChange={(e) => setNext(e.target.value)} />
      </Field>
      <Field label={t("confirmPassword")} error={errors.confirm}>
        <input className="input" type="password" value={confirmPw} autoComplete="new-password"
          onChange={(e) => setConfirmPw(e.target.value)} />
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
  const { t, toast, can, settings, setSettings, user } = useApp();
  const canSettings = can("settings.write");
  const canAccounts = can("accounts.write");

  const [siteName, setSiteName] = useState(settings.siteName);
  const [terminalEnabled, setTerminalEnabled] = useState(settings.terminalEnabled);
  const [sessionHours, setSessionHours] = useState(String(settings.sessionHours ?? 12));
  const [settingsLoading, setSettingsLoading] = useState(canSettings);
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(canAccounts);
  const [modal, setModal] = useState<{ kind: "create" } | { kind: "edit"; account: Account } | null>(null);

  const loadSettings = useCallback(async () => {
    if (!canSettings) return;
    setSettingsLoading(true);
    try {
      const r = await get<SiteSettings & { settings?: SiteSettings }>("/api/settings");
      const s = r.settings ?? r;
      setSiteName(s.siteName ?? "");
      setTerminalEnabled(Boolean(s.terminalEnabled));
      if (s.sessionHours !== undefined) setSessionHours(String(s.sessionHours));
    } catch (e) { toast(errMsg(e), false); }
    finally { setSettingsLoading(false); }
  }, [canSettings, toast]);

  const loadAccounts = useCallback(async () => {
    if (!canAccounts) return;
    setAccountsLoading(true);
    try {
      const r = await get<{ items?: Account[] } | Account[]>("/api/accounts");
      setAccounts(Array.isArray(r) ? r : (r.items ?? []));
    } catch (e) { toast(errMsg(e), false); }
    finally { setAccountsLoading(false); }
  }, [canAccounts, toast]);

  useEffect(() => { void loadSettings(); }, [loadSettings]);
  useEffect(() => { void loadAccounts(); }, [loadAccounts]);

  const saveSettings = async () => {
    const errs: Record<string, string> = {};
    if (!siteName.trim()) errs.siteName = t("required");
    const hours = Number(sessionHours);
    if (!Number.isFinite(hours) || hours <= 0) errs.sessionHours = t("required");
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setSaving(true);
    try {
      const body = { siteName: siteName.trim(), terminalEnabled, sessionHours: hours };
      await put("/api/settings", body);
      setSettings(body);
      toast(t("settingsSaved"));
    } catch (e) { toast(errMsg(e), false); }
    finally { setSaving(false); }
  };

  const deleteAccount = async (a: Account) => {
    // confirm via native app confirm is in ctx
    try {
      await del(`/api/accounts/${encodeURIComponent(String(a.id))}`);
      toast(t("deleted"));
      await loadAccounts();
    } catch (e) { toast(errMsg(e), false); }
  };

  const roleLabel = (role: string) =>
    role === "admin" ? t("roleAdmin") : role === "operator" ? t("roleOperator") : t("roleViewer");

  return (
    <section>
      <div className="page-head"><h1>{t("settingsTitle")}</h1></div>
      <div className="settings-grid">
        {canSettings && (
          <div className="card">
            <h2 className="card-title">{t("settingsTitle")}</h2>
            {settingsLoading ? <Skeleton rows={3} /> : (
              <form onSubmit={(e) => { e.preventDefault(); void saveSettings(); }}>
                <Field label={t("siteName")} error={errors.siteName}>
                  <input className="input" value={siteName} onChange={(e) => setSiteName(e.target.value)} />
                </Field>
                <div className="toggle-row">
                  <span>
                    {t("terminalEnabled")}
                    <span className="muted small block">{t("terminalEnabledDesc")}</span>
                  </span>
                  <span className="toggle-with-label">
                    <span className="muted small">{terminalEnabled ? t("on") : t("off")}</span>
                    <Toggle checked={terminalEnabled} onChange={setTerminalEnabled} label={t("terminalEnabled")} />
                  </span>
                </div>
                <Field label={t("sessionHours")} error={errors.sessionHours}>
                  <input className="input" type="number" min="1" max="720" value={sessionHours}
                    onChange={(e) => setSessionHours(e.target.value)} />
                </Field>
                <div className="modal-actions">
                  <button type="submit" className="btn primary" disabled={saving}>
                    <Save size={15} /> {t("save")}
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        <div className="card">
          <h2 className="card-title">{t("changePassword")}</h2>
          <PasswordForm />
        </div>
      </div>

      {canAccounts && (
        <div className="card accounts-card">
          <div className="card-head-row">
            <h2 className="card-title">{t("accountsTitle")}</h2>
            <div className="head-actions">
              <button className="btn primary" onClick={() => setModal({ kind: "create" })}>
                <Plus size={15} /> {t("newAccount")}
              </button>
              <button className="btn" onClick={() => void loadAccounts()} disabled={accountsLoading}>
                <RefreshCw size={15} className={accountsLoading ? "spin" : ""} /> {t("refresh")}
              </button>
            </div>
          </div>
          {accountsLoading ? <Skeleton rows={3} /> : accounts.length === 0 ? <Empty text={t("empty")} /> : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>{t("username")}</th><th>{t("displayName")}</th><th>{t("role")}</th>
                    <th>{t("linuxUsername")}</th><th className="actions-col">{t("actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((a) => (
                    <tr key={a.id}>
                      <td className="strong">{a.username}</td>
                      <td>{a.displayName}</td>
                      <td><Badge tone={a.role === "admin" ? "accent" : undefined}>{roleLabel(a.role)}</Badge></td>
                      <td className="mono">{a.linuxUsername ?? "-"}</td>
                      <td className="actions-col">
                        <button className="btn sm" onClick={() => setModal({ kind: "edit", account: a })}>
                          <Pencil size={14} /> {t("edit")}
                        </button>
                        {String(a.id) !== String(user.id) && (
                          <DeleteAccountButton account={a} onDelete={() => deleteAccount(a)} />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {modal && (
        <AccountModal
          account={modal.kind === "edit" ? modal.account : undefined}
          onClose={() => setModal(null)}
          onDone={async () => { setModal(null); await loadAccounts(); }}
        />
      )}
    </section>
  );
}

function DeleteAccountButton({ account, onDelete }: { account: Account; onDelete: () => Promise<void> }) {
  const { t, confirm } = useApp();
  return (
    <button
      className="btn sm danger-ghost"
      onClick={async () => {
        if (await confirm(t("deleteAccountQ", { name: account.username }))) await onDelete();
      }}
    >
      <Trash2 size={14} /> {t("delete")}
    </button>
  );
}

function AccountModal({
  account, onClose, onDone,
}: { account?: Account; onClose: () => void; onDone: () => Promise<void> }) {
  const { t, toast } = useApp();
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
    if (!isEdit && !username.trim()) errs.username = t("required");
    if (!displayName.trim()) errs.displayName = t("required");
    if (!isEdit && password.length < 8) errs.password = t("passwordTooShort");
    if (isEdit && password && password.length < 8) errs.password = t("passwordTooShort");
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
      if (isEdit && account) {
        await patch(`/api/accounts/${encodeURIComponent(String(account.id))}`, body);
        toast(t("saved"));
      } else {
        await post("/api/accounts", { username: username.trim(), ...body });
        toast(t("accountCreated"));
      }
      await onDone();
    } catch (e) { toast(errMsg(e), false); }
    finally { setBusy(false); }
  };

  return (
    <Modal title={isEdit ? `${t("editAccount")} · ${account?.username}` : t("newAccount")} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {!isEdit && (
          <Field label={t("username")} error={errors.username}>
            <input className="input" value={username} autoFocus autoComplete="off"
              onChange={(e) => setUsername(e.target.value)} />
          </Field>
        )}
        <Field label={t("displayName")} error={errors.displayName}>
          <input className="input" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        </Field>
        <Field label={isEdit ? t("optionalPassword") : t("password")} error={errors.password}>
          <input className="input" type="password" value={password} autoComplete="new-password"
            onChange={(e) => setPassword(e.target.value)} />
        </Field>
        <Field label={t("role")}>
          <select className="input" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="admin">{t("roleAdmin")}</option>
            <option value="operator">{t("roleOperator")}</option>
            <option value="viewer">{t("roleViewer")}</option>
          </select>
        </Field>
        <Field label={t("linuxUsername")} hint={t("linuxUsernameHint")}>
          <input className="input mono" value={linuxUsername} autoComplete="off"
            onChange={(e) => setLinuxUsername(e.target.value)} />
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
