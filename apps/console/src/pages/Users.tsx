import { useEffect, useMemo, useState } from "react";
import { KeyRound, Lock, Pencil, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { del, errText, get, patch, post, qs } from "../api";
import { NAME_RE, SHELLS, type LinuxGroup, type LinuxUser } from "../types";
import {
  Badge, Field, ListState, Modal, Pagination, Toggle, useApp, useDebounced, useFetch,
} from "../ui";

const PAGE_SIZE = 20;

type ModalState =
  | { kind: "create" }
  | { kind: "edit"; user: LinuxUser }
  | { kind: "password"; user: LinuxUser }
  | { kind: "delete"; user: LinuxUser }
  | null;

export default function Users() {
  const { t, can } = useApp();
  const canWrite = can("users.write");
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [page, setPage] = useState(1);
  const [modal, setModal] = useState<ModalState>(null);

  useEffect(() => { setPage(1); }, [dq]);

  const { data, loading, error, reload } = useFetch<{ total: number; items: LinuxUser[] }>(
    (signal) => get(`/api/linux-users${qs({ q: dq, page, pageSize: PAGE_SIZE })}`, signal),
    [dq, page],
  );
  const items = data?.items ?? [];
  const total = data?.total ?? 0;

  return (
    <section>
      <div className="page-head">
        <h1>{t("usersTitle")}</h1>
        <div className="head-actions">
          {canWrite && (
            <button className="btn primary" onClick={() => setModal({ kind: "create" })}>
              <Plus size={15} /> {t("newUser")}
            </button>
          )}
          <button className="btn" onClick={reload} disabled={loading}>
            <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
          </button>
        </div>
      </div>
      <div className="toolbar card">
        <div className="search-box grow">
          <Search size={16} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("searchUsers")} aria-label={t("search")} />
        </div>
      </div>
      <ListState
        loading={loading} error={error} isEmpty={items.length === 0}
        searching={dq.trim() !== ""} onRetry={reload}
      >
        <div className="table-wrap card">
          <table className="table cards">
            <thead>
              <tr>
                <th>{t("username")}</th><th className="num">{t("uid")}</th><th>{t("home")}</th>
                <th>{t("shell")}</th><th>{t("groups")}</th><th>{t("status")}</th>
                {canWrite && <th className="actions-col">{t("actions")}</th>}
              </tr>
            </thead>
            <tbody>
              {items.map((u) => (
                <tr key={u.username}>
                  <td className="strong" data-label={t("username")}><span className="ellipsis" title={u.username}>{u.username}</span></td>
                  <td className="num" data-label={t("uid")}>{u.uid}</td>
                  <td className="mono" data-label={t("home")}><span className="ellipsis" title={u.home}>{u.home}</span></td>
                  <td className="mono nowrap" data-label={t("shell")}>{u.shell}</td>
                  <td data-label={t("groups")}>
                    <span className="badge-row">
                      {u.groups.length === 0
                        ? <span className="muted">{t("noGroups")}</span>
                        : u.groups.map((g) => <Badge key={g}>{g}</Badge>)}
                    </span>
                  </td>
                  <td data-label={t("status")}>{u.locked
                    ? <Badge tone="err"><Lock size={12} /> {t("locked")}</Badge>
                    : <Badge tone="ok">{t("active")}</Badge>}</td>
                  {canWrite && (
                    <td className="actions-col">
                      <button className="btn sm" onClick={() => setModal({ kind: "edit", user: u })}>
                        <Pencil size={14} /> {t("edit")}
                      </button>
                      <button className="btn sm" onClick={() => setModal({ kind: "password", user: u })}>
                        <KeyRound size={14} /> {t("resetPassword")}
                      </button>
                      <button className="btn sm danger-ghost" onClick={() => setModal({ kind: "delete", user: u })}>
                        <Trash2 size={14} /> {t("delete")}
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </ListState>
      <Pagination page={page} total={total} pageSize={PAGE_SIZE} onPage={setPage} />

      {modal?.kind === "create" && (
        <UserFormModal onClose={() => setModal(null)} onDone={() => { setModal(null); reload(); }} />
      )}
      {modal?.kind === "edit" && (
        <UserFormModal user={modal.user} onClose={() => setModal(null)} onDone={() => { setModal(null); reload(); }} />
      )}
      {modal?.kind === "password" && (
        <PasswordModal user={modal.user} onClose={() => setModal(null)} />
      )}
      {modal?.kind === "delete" && (
        <DeleteUserModal user={modal.user} onClose={() => setModal(null)} onDone={() => { setModal(null); reload(); }} />
      )}
    </section>
  );
}

/** Group chips with a search filter; groups are queried from the server so
 *  large group counts stay usable. Selected groups always stay visible. */
function GroupPicker({
  selected, onChange,
}: { selected: string[]; onChange: (g: string[]) => void }) {
  const { t, can } = useApp();
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 250);

  const { data, loading } = useFetch<LinuxGroup[]>(
    async (signal) => {
      const r = await get<{ items?: LinuxGroup[] } | LinuxGroup[]>(
        `/api/linux-groups${qs({ q: dq, page: 1, pageSize: 100 })}`, signal,
      );
      return Array.isArray(r) ? r : (r.items ?? []);
    },
    [dq],
    { enabled: can("groups.read") },
  );

  const names = useMemo(() => {
    const fromServer = (data ?? []).map((g) => g.name);
    return [...new Set([...selected, ...fromServer])];
  }, [data, selected]);

  if (!can("groups.read")) return <p className="muted small">{t("noGroups")}</p>;
  return (
    <div>
      <div className="search-box picker-search">
        <Search size={15} />
        <input
          value={q} placeholder={t("searchGroupsToAdd")} aria-label={t("searchGroupsToAdd")}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      {loading && names.length === 0 ? (
        <p className="muted small">{t("loading")}</p>
      ) : names.length === 0 ? (
        <p className="muted small">{dq ? t("noSearchResults") : t("noGroups")}</p>
      ) : (
        <div className="chip-grid">
          {names.map((name) => {
            const on = selected.includes(name);
            return (
              <button
                type="button" key={name} aria-pressed={on}
                className={`chip ${on ? "active" : ""}`}
                onClick={() => onChange(on ? selected.filter((x) => x !== name) : [...selected, name])}
              >
                {name}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function UserFormModal({
  user, onClose, onDone,
}: {
  user?: LinuxUser;
  onClose: () => void; onDone: () => void;
}) {
  const { t, lang, toast } = useApp();
  const isEdit = Boolean(user);
  const [username, setUsername] = useState(user?.username ?? "");
  const [password, setPassword] = useState("");
  const [shell, setShell] = useState(user?.shell ?? "/bin/bash");
  const [selected, setSelected] = useState<string[]>(user?.groups ?? []);
  const [locked, setLocked] = useState(user?.locked ?? false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const errs: Record<string, string> = {};
    if (!isEdit && !NAME_RE.test(username.trim())) errs.username = t("invalidUsername");
    if (!isEdit && password && password.length < 8) errs.password = t("passwordTooShort");
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    try {
      if (isEdit && user) {
        await patch(`/api/linux-users/${encodeURIComponent(user.username)}`, {
          shell, groups: selected, locked,
        });
        toast(t("saved"));
      } else {
        await post("/api/linux-users", {
          username: username.trim(),
          ...(password ? { password } : {}),
          shell, groups: selected,
        });
        toast(t("userCreated"));
      }
      onDone();
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  return (
    <Modal title={isEdit ? `${t("editUser")} · ${user?.username}` : t("newUser")} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {!isEdit && (
          <>
            <Field label={t("username")} error={errors.username} hint={t("invalidUsername")}>
              <input className="input" value={username} autoFocus autoComplete="off"
                aria-invalid={Boolean(errors.username)}
                onChange={(e) => { setUsername(e.target.value); setErrors((p) => ({ ...p, username: "" })); }} />
            </Field>
            <Field label={t("userPassword")} error={errors.password}>
              <input className="input" type="password" value={password} autoComplete="new-password"
                aria-invalid={Boolean(errors.password)}
                onChange={(e) => { setPassword(e.target.value); setErrors((p) => ({ ...p, password: "" })); }} />
            </Field>
          </>
        )}
        <Field label={t("shell")}>
          <select className="input" value={shell} onChange={(e) => setShell(e.target.value)}>
            {SHELLS.map((s) => <option key={s} value={s}>{s}</option>)}
            {!SHELLS.includes(shell as typeof SHELLS[number]) && <option value={shell}>{shell}</option>}
          </select>
        </Field>
        <Field label={t("groups")}>
          <GroupPicker selected={selected} onChange={setSelected} />
        </Field>
        {isEdit && (
          <div className="toggle-row">
            <span>{t("lockAccount")}</span>
            <span className="toggle-with-label">
              <span className="muted small">{locked ? t("on") : t("off")}</span>
              <Toggle checked={locked} onChange={setLocked} label={t("lockAccount")} />
            </span>
          </div>
        )}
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

function PasswordModal({ user, onClose }: { user: LinuxUser; onClose: () => void }) {
  const { t, lang, toast } = useApp();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (password.length < 8) { setError(t("passwordTooShort")); return; }
    setBusy(true);
    try {
      await post(`/api/linux-users/${encodeURIComponent(user.username)}/password`, { password });
      toast(t("passwordReset"));
      onClose();
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  return (
    <Modal title={`${t("resetPassword")} · ${user.username}`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label={t("newPassword")} error={error}>
          <input className="input" type="password" value={password} autoFocus autoComplete="new-password"
            aria-invalid={Boolean(error)}
            onChange={(e) => { setPassword(e.target.value); setError(""); }} />
        </Field>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>{t("cancel")}</button>
          <button type="submit" className="btn primary" disabled={busy}>{t("confirm")}</button>
        </div>
      </form>
    </Modal>
  );
}

function DeleteUserModal({
  user, onClose, onDone,
}: { user: LinuxUser; onClose: () => void; onDone: () => void }) {
  const { t, lang, toast } = useApp();
  const [removeHome, setRemoveHome] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    try {
      await del(`/api/linux-users/${encodeURIComponent(user.username)}${qs({ removeHome: removeHome ? "true" : "false" })}`);
      toast(t("deleted"));
      onDone();
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  return (
    <Modal title={t("deleteUserQ", { name: user.username })} onClose={onClose}>
      <div className="toggle-row">
        <span>{t("removeHome")} <span className="muted mono small">{user.home}</span></span>
        <Toggle checked={removeHome} onChange={setRemoveHome} label={t("removeHome")} />
      </div>
      <div className="modal-actions">
        <button className="btn" autoFocus onClick={onClose}>{t("cancel")}</button>
        <button className="btn danger" disabled={busy} onClick={() => void submit()}>{t("delete")}</button>
      </div>
    </Modal>
  );
}
