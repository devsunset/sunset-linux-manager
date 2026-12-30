import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Plus, RefreshCw, Search, Trash2, UserMinus, UserPlus, X } from "lucide-react";
import { del, errMsg, get, post } from "../api";
import { NAME_RE, type LinuxGroup, type LinuxUser } from "../types";
import { Badge, Empty, Field, Modal, Skeleton, useApp } from "../ui";

export default function Groups() {
  const { t, toast, confirm, can } = useApp();
  const canWrite = can("groups.write");
  const [items, setItems] = useState<LinuxGroup[]>([]);
  const [users, setUsers] = useState<LinuxUser[]>([]);
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [memberPick, setMemberPick] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await get<{ items: LinuxGroup[] }>("/api/linux-groups");
      setItems(r.items);
    } catch (e) { toast(errMsg(e), false); }
    finally { setLoading(false); }
  }, [toast]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (canWrite && can("users.read")) {
      get<{ items: LinuxUser[] }>("/api/linux-users?page=1&pageSize=200")
        .then((r) => setUsers(r.items))
        .catch(() => setUsers([]));
    }
  }, [canWrite, can]);

  const filtered = useMemo(
    () => items.filter((g) => g.name.toLowerCase().includes(q.trim().toLowerCase())),
    [items, q],
  );

  const removeGroup = async (g: LinuxGroup) => {
    if (!(await confirm(t("deleteGroupQ", { name: g.name })))) return;
    try {
      await del(`/api/linux-groups/${encodeURIComponent(g.name)}`);
      toast(t("deleted"));
      await load();
    } catch (e) { toast(errMsg(e), false); }
  };

  const addMember = async (g: LinuxGroup) => {
    const username = memberPick[g.name];
    if (!username) return;
    try {
      await post(`/api/linux-groups/${encodeURIComponent(g.name)}/members`, { username });
      toast(t("saved"));
      setMemberPick((p) => ({ ...p, [g.name]: "" }));
      await load();
    } catch (e) { toast(errMsg(e), false); }
  };

  const removeMember = async (g: LinuxGroup, username: string) => {
    try {
      await del(`/api/linux-groups/${encodeURIComponent(g.name)}/members/${encodeURIComponent(username)}`);
      toast(t("deleted"));
      await load();
    } catch (e) { toast(errMsg(e), false); }
  };

  return (
    <section>
      <div className="page-head">
        <h1>{t("groupsTitle")}</h1>
        <div className="head-actions">
          {canWrite && (
            <button className="btn primary" onClick={() => setCreating(true)}>
              <Plus size={15} /> {t("newGroup")}
            </button>
          )}
          <button className="btn" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
          </button>
        </div>
      </div>
      <div className="toolbar card">
        <div className="search-box grow">
          <Search size={16} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("searchGroups")} aria-label={t("search")} />
        </div>
      </div>
      {loading ? <Skeleton /> : filtered.length === 0 ? <Empty text={t("empty")} /> : (
        <div className="card group-list">
          {filtered.map((g) => {
            const open = expanded === g.name;
            const candidates = users.filter((u) => !g.members.includes(u.username));
            return (
              <div key={g.name} className="group-row">
                <div className="group-head">
                  <button
                    className="group-toggle" aria-expanded={open}
                    onClick={() => setExpanded(open ? null : g.name)}
                  >
                    {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                    <span className="strong">{g.name}</span>
                    <Badge>{t("gid")} {g.gid}</Badge>
                    <span className="muted">{t("memberCount", { n: g.members.length })}</span>
                  </button>
                  {canWrite && (
                    <button className="btn sm danger-ghost" onClick={() => void removeGroup(g)}>
                      <Trash2 size={14} /> {t("delete")}
                    </button>
                  )}
                </div>
                {open && (
                  <div className="group-body">
                    <div className="badge-row">
                      {g.members.length === 0
                        ? <span className="muted">{t("noMembers")}</span>
                        : g.members.map((m) => (
                          <span key={m} className="member-chip">
                            {m}
                            {canWrite && (
                              <button
                                className="chip-x" aria-label={`${t("removeMember")} ${m}`}
                                title={t("removeMember")}
                                onClick={() => void removeMember(g, m)}
                              ><X size={13} /></button>
                            )}
                          </span>
                        ))}
                    </div>
                    {canWrite && (
                      <div className="add-member">
                        <select
                          className="input grow" value={memberPick[g.name] ?? ""}
                          aria-label={t("selectUser")}
                          onChange={(e) => setMemberPick((p) => ({ ...p, [g.name]: e.target.value }))}
                        >
                          <option value="">{t("selectUser")}</option>
                          {candidates.map((u) => <option key={u.username} value={u.username}>{u.username}</option>)}
                        </select>
                        <button
                          className="btn" disabled={!memberPick[g.name]}
                          onClick={() => void addMember(g)}
                        >
                          <UserPlus size={15} /> {t("addMember")}
                        </button>
                        {g.members.length > 0 && (
                          <span className="muted small hide-sm"><UserMinus size={13} /> {t("removeMember")}</span>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {creating && (
        <CreateGroupModal onClose={() => setCreating(false)} onDone={async () => { setCreating(false); await load(); }} />
      )}
    </section>
  );
}

function CreateGroupModal({ onClose, onDone }: { onClose: () => void; onDone: () => Promise<void> }) {
  const { t, toast } = useApp();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!NAME_RE.test(name.trim())) { setError(t("invalidUsername")); return; }
    setBusy(true);
    try {
      await post("/api/linux-groups", { name: name.trim() });
      toast(t("groupCreated"));
      await onDone();
    } catch (e) { toast(errMsg(e), false); }
    finally { setBusy(false); }
  };

  return (
    <Modal title={t("newGroup")} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label={t("groupName")} error={error} hint={t("invalidUsername")}>
          <input className="input" value={name} autoFocus autoComplete="off"
            onChange={(e) => { setName(e.target.value); setError(""); }} />
        </Field>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>{t("cancel")}</button>
          <button type="submit" className="btn primary" disabled={busy}>{t("create")}</button>
        </div>
      </form>
    </Modal>
  );
}
