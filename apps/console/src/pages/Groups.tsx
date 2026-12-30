import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { del, errText, get, post, qs } from "../api";
import { NAME_RE, type LinuxGroup, type LinuxUser } from "../types";
import {
  Badge, Field, ListState, Modal, Pagination, SearchSelect, useApp, useDebounced, useFetch,
} from "../ui";

const PAGE_SIZE = 20;

export default function Groups() {
  const { t, lang, toast, confirm, can } = useApp();
  const canWrite = can("groups.write");
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  useEffect(() => { setPage(1); }, [dq]);

  const { data, loading, error, reload } = useFetch<{ total: number; items: LinuxGroup[] }>(
    async (signal) => {
      const r = await get<{ total?: number; items?: LinuxGroup[] } | LinuxGroup[]>(
        `/api/linux-groups${qs({ q: dq, page, pageSize: PAGE_SIZE })}`, signal,
      );
      if (Array.isArray(r)) {
        const needle = dq.trim().toLowerCase();
        const filtered = needle ? r.filter((g) => g.name.toLowerCase().includes(needle)) : r;
        return { total: filtered.length, items: filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE) };
      }
      const items = r.items ?? [];
      if (r.total === undefined) {
        // Server returned the full list: filter/page on the client.
        const needle = dq.trim().toLowerCase();
        const filtered = needle ? items.filter((g) => g.name.toLowerCase().includes(needle)) : items;
        return { total: filtered.length, items: filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE) };
      }
      return { total: r.total, items };
    },
    [dq, page],
  );
  const items = data?.items ?? [];
  const total = data?.total ?? 0;

  const removeGroup = async (g: LinuxGroup) => {
    if (!(await confirm(t("deleteGroupQ", { name: g.name })))) return;
    try {
      await del(`/api/linux-groups/${encodeURIComponent(g.name)}`);
      toast(t("deleted"));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
  };

  const addMember = async (g: LinuxGroup, username: string) => {
    try {
      await post(`/api/linux-groups/${encodeURIComponent(g.name)}/members`, { username });
      toast(t("memberAdded", { name: username }));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
  };

  const removeMember = async (g: LinuxGroup, username: string) => {
    if (!(await confirm(t("removeMemberQ", { name: username })))) return;
    try {
      await del(`/api/linux-groups/${encodeURIComponent(g.name)}/members/${encodeURIComponent(username)}`);
      toast(t("memberRemoved", { name: username }));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
  };

  const loadUserOptions = useMemo(
    () => async (query: string, signal: AbortSignal): Promise<string[]> => {
      const r = await get<{ items?: LinuxUser[] } | LinuxUser[]>(
        `/api/linux-users${qs({ q: query, page: 1, pageSize: 20 })}`, signal,
      );
      const users = Array.isArray(r) ? r : (r.items ?? []);
      return users.map((u) => u.username);
    },
    [],
  );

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
          <button className="btn" onClick={reload} disabled={loading}>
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
      <ListState
        loading={loading} error={error} isEmpty={items.length === 0}
        searching={dq.trim() !== ""} onRetry={reload}
      >
        <div className="card group-list">
          {items.map((g) => {
            const open = expanded === g.name;
            return (
              <div key={g.name} className="group-row">
                <div className="group-head">
                  <button
                    className="group-toggle" aria-expanded={open}
                    aria-label={open ? t("collapseGroup", { name: g.name }) : t("expandGroup", { name: g.name })}
                    onClick={() => setExpanded(open ? null : g.name)}
                  >
                    {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                    <span className="strong ellipsis" title={g.name}>{g.name}</span>
                    <Badge>{t("gid")} {g.gid}</Badge>
                    <span className="muted">{t("members")} {t("memberCount", { n: g.members.length })}</span>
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
                            <span className="ellipsis" title={m}>{m}</span>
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
                    {canWrite && can("users.read") && (
                      <div className="add-member">
                        <SearchSelect
                          placeholder={t("searchUserToAdd")}
                          label={`${t("addMember")}: ${g.name}`}
                          loadOptions={loadUserOptions}
                          exclude={g.members}
                          onPick={(username) => void addMember(g, username)}
                        />
                        <span className="muted small">{t("addMember")}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </ListState>
      <Pagination page={page} total={total} pageSize={PAGE_SIZE} onPage={setPage} />
      {creating && (
        <CreateGroupModal onClose={() => setCreating(false)} onDone={() => { setCreating(false); reload(); }} />
      )}
    </section>
  );
}

function CreateGroupModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t, lang, toast } = useApp();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!NAME_RE.test(name.trim())) { setError(t("invalidUsername")); return; }
    setBusy(true);
    try {
      await post("/api/linux-groups", { name: name.trim() });
      toast(t("groupCreated"));
      onDone();
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  return (
    <Modal title={t("newGroup")} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label={t("groupName")} error={error} hint={t("invalidUsername")}>
          <input className="input" value={name} autoFocus autoComplete="off"
            aria-invalid={Boolean(error)}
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
