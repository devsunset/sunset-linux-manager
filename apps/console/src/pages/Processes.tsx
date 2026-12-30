import { useEffect, useMemo, useState } from "react";
import { RefreshCw, Search, Square } from "lucide-react";
import { del, errText, get } from "../api";
import type { ProcessItem } from "../types";
import { ListState, Pagination, useApp, useDebounced, useFetch } from "../ui";

const PAGE_SIZE = 25;
type SortKey = "pid" | "user" | "cpu" | "mem" | "command";

const cpuOf = (p: ProcessItem) => p.cpuPercent ?? p.cpu ?? 0;
const memOf = (p: ProcessItem) => p.memPercent ?? p.memory ?? 0;
const cmdOf = (p: ProcessItem) => p.command ?? p.cmd ?? "";

export default function Processes() {
  const { t, lang, toast, confirm, can } = useApp();
  const canWrite = can("processes.write");
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState<SortKey>("cpu");
  const [order, setOrder] = useState<"asc" | "desc">("desc");
  const [busyPid, setBusyPid] = useState<number | null>(null);

  const { data, loading, error, reload } = useFetch<ProcessItem[]>(
    async (signal) => {
      const r = await get<{ items?: ProcessItem[] } | ProcessItem[]>("/api/processes", signal);
      return Array.isArray(r) ? r : (r.items ?? []);
    },
    [],
  );

  // Live list: refresh every 10s, paused while the tab is hidden.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) reload();
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [reload]);

  const filtered = useMemo(() => {
    const needle = dq.trim().toLowerCase();
    const all = data ?? [];
    const matched = !needle ? all : all.filter((p) =>
      cmdOf(p).toLowerCase().includes(needle)
      || (p.user ?? "").toLowerCase().includes(needle)
      || String(p.pid).includes(needle));
    const dir = order === "asc" ? 1 : -1;
    return [...matched].sort((a, b) => {
      switch (sort) {
        case "pid": return (a.pid - b.pid) * dir;
        case "user": return (a.user ?? "").localeCompare(b.user ?? "") * dir;
        case "mem": return (memOf(a) - memOf(b)) * dir;
        case "command": return cmdOf(a).localeCompare(cmdOf(b)) * dir;
        default: return (cpuOf(a) - cpuOf(b)) * dir;
      }
    });
  }, [data, dq, sort, order]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pages);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const toggleSort = (key: SortKey) => {
    if (sort === key) setOrder(order === "asc" ? "desc" : "asc");
    else { setSort(key); setOrder(key === "cpu" || key === "mem" ? "desc" : "asc"); }
  };
  const sortMark = (key: SortKey) => (sort === key ? (order === "asc" ? " ↑" : " ↓") : "");

  const kill = async (p: ProcessItem) => {
    const ok = await confirm(
      t("killProcessQ", { pid: p.pid, command: cmdOf(p).slice(0, 80) }),
      t("killProcessDesc"),
      { confirmLabel: t("killProcess") },
    );
    if (!ok) return;
    setBusyPid(p.pid);
    try {
      await del(`/api/processes/${p.pid}`);
      toast(t("processKilled", { pid: p.pid }));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusyPid(null); }
  };

  return (
    <section>
      <div className="page-head">
        <h1>{t("processesTitle")}</h1>
        <div className="head-actions">
          <span className="muted small hide-sm">{t("processAutoRefresh")}</span>
          <button className="btn" onClick={reload} disabled={loading}>
            <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
          </button>
        </div>
      </div>
      <div className="toolbar card">
        <div className="search-box grow">
          <Search size={16} />
          <input
            value={q} placeholder={t("searchProcesses")} aria-label={t("search")}
            onChange={(e) => { setQ(e.target.value); setPage(1); }}
          />
        </div>
      </div>
      <ListState
        loading={loading} error={error} isEmpty={filtered.length === 0}
        searching={dq.trim() !== ""} emptyText={t("noProcesses")} onRetry={reload}
      >
        <div className="table-wrap card">
          <table className="table cards">
            <thead>
              <tr>
                <th className="num"><button className="th-btn" onClick={() => toggleSort("pid")}>{t("pid")}{sortMark("pid")}</button></th>
                <th><button className="th-btn" onClick={() => toggleSort("user")}>{t("processUser")}{sortMark("user")}</button></th>
                <th className="num"><button className="th-btn" onClick={() => toggleSort("cpu")}>{t("cpuPercent")}{sortMark("cpu")}</button></th>
                <th className="num"><button className="th-btn" onClick={() => toggleSort("mem")}>{t("memPercent")}{sortMark("mem")}</button></th>
                <th><button className="th-btn" onClick={() => toggleSort("command")}>{t("processCommand")}{sortMark("command")}</button></th>
                {canWrite && <th className="actions-col">{t("actions")}</th>}
              </tr>
            </thead>
            <tbody>
              {pageItems.map((p) => (
                <tr key={p.pid}>
                  <td className="num mono" data-label={t("pid")}>{p.pid}</td>
                  <td data-label={t("processUser")}>{p.user ?? "—"}</td>
                  <td data-label={t("cpuPercent")} className={`num nowrap ${cpuOf(p) >= 90 ? "text-err strong" : cpuOf(p) >= 75 ? "text-warn strong" : ""}`}>
                    {cpuOf(p).toFixed(1)}%
                  </td>
                  <td className="num nowrap" data-label={t("memPercent")}>{memOf(p).toFixed(1)}%</td>
                  <td className="mono" data-label={t("processCommand")}><span className="ellipsis cmd-ellipsis" title={cmdOf(p)}>{cmdOf(p)}</span></td>
                  {canWrite && (
                    <td className="actions-col">
                      <button
                        className="btn sm danger-ghost" disabled={busyPid === p.pid}
                        onClick={() => void kill(p)}
                      >
                        <Square size={14} /> {t("killProcess")}
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </ListState>
      <Pagination page={safePage} total={filtered.length} pageSize={PAGE_SIZE} onPage={setPage} />
    </section>
  );
}
