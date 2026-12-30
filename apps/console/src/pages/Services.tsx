import { useMemo, useState } from "react";
import { FileText, Play, RefreshCw, RotateCcw, Search, Square } from "lucide-react";
import { errText, get, post, qs } from "../api";
import type { ServiceItem } from "../types";
import { Badge, Empty, ListState, Modal, Pagination, Skeleton, useApp, useDebounced, useFetch } from "../ui";

const PAGE_SIZE = 20;
type SvcAction = "start" | "stop" | "restart";

function unitOf(s: ServiceItem): string {
  return s.unit ?? s.name ?? "";
}
function stateOf(s: ServiceItem): string {
  return (s.activeState ?? s.status ?? s.subState ?? "").toLowerCase();
}

export default function Services() {
  const { t, lang, toast, confirm, can } = useApp();
  const canWrite = can("services.write");
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [page, setPage] = useState(1);
  const [busyUnit, setBusyUnit] = useState<string | null>(null);
  const [logUnit, setLogUnit] = useState<string | null>(null);

  const { data, loading, error, reload } = useFetch<ServiceItem[]>(
    async (signal) => {
      const r = await get<{ items?: ServiceItem[] } | ServiceItem[]>("/api/services", signal);
      return Array.isArray(r) ? r : (r.items ?? []);
    },
    [],
  );

  const filtered = useMemo(() => {
    const needle = dq.trim().toLowerCase();
    const all = data ?? [];
    if (!needle) return all;
    return all.filter((s) =>
      unitOf(s).toLowerCase().includes(needle)
      || (s.description ?? "").toLowerCase().includes(needle));
  }, [data, dq]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pages);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const act = async (s: ServiceItem, action: SvcAction) => {
    const unit = unitOf(s);
    const question = action === "start" ? t("svcStartQ", { name: unit })
      : action === "stop" ? t("svcStopQ", { name: unit })
      : t("svcRestartQ", { name: unit });
    const ok = await confirm(
      question,
      action === "stop" ? t("svcStopDesc") : undefined,
      { danger: action === "stop", confirmLabel: t(action === "start" ? "svcStart" : action === "stop" ? "svcStop" : "svcRestart") },
    );
    if (!ok) return;
    setBusyUnit(unit);
    try {
      await post(`/api/services/${encodeURIComponent(unit)}/${action}`);
      toast(t("svcActionDone", {
        name: unit,
        action: t(action === "start" ? "svcStart" : action === "stop" ? "svcStop" : "svcRestart"),
      }));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusyUnit(null); }
  };

  const stateBadge = (s: ServiceItem) => {
    const state = stateOf(s);
    if (state === "active" || state === "running") return <Badge tone="ok">{t("svcActive")}</Badge>;
    if (state === "failed") return <Badge tone="err">{t("svcFailed")}</Badge>;
    if (state === "inactive" || state === "stopped" || state === "dead") return <Badge>{t("svcInactive")}</Badge>;
    return <Badge tone="warn">{state || t("svcUnknown")}</Badge>;
  };

  return (
    <section>
      <div className="page-head">
        <h1>{t("servicesTitle")}</h1>
        <button className="btn" onClick={reload} disabled={loading}>
          <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
        </button>
      </div>
      <div className="toolbar card">
        <div className="search-box grow">
          <Search size={16} />
          <input
            value={q} placeholder={t("searchServices")} aria-label={t("search")}
            onChange={(e) => { setQ(e.target.value); setPage(1); }}
          />
        </div>
      </div>
      <ListState
        loading={loading} error={error} isEmpty={filtered.length === 0}
        searching={dq.trim() !== ""} emptyText={t("noServices")} onRetry={reload}
      >
        <div className="table-wrap card">
          <table className="table cards">
            <thead>
              <tr>
                <th>{t("serviceUnit")}</th><th>{t("serviceDesc")}</th>
                <th>{t("serviceState")}</th><th>{t("serviceEnabled")}</th>
                <th className="actions-col">{t("actions")}</th>
              </tr>
            </thead>
            <tbody>
              {pageItems.map((s) => {
                const unit = unitOf(s);
                const state = stateOf(s);
                const running = state === "active" || state === "running";
                const busy = busyUnit === unit;
                return (
                  <tr key={unit}>
                    <td className="mono strong" data-label={t("serviceUnit")}><span className="ellipsis" title={unit}>{unit}</span></td>
                    <td data-label={t("serviceDesc")}><span className="ellipsis" title={s.description ?? ""}>{s.description || "—"}</span></td>
                    <td data-label={t("serviceState")}>
                      {stateBadge(s)}
                      {s.subState && !["running", "active", "inactive", "dead", "exited", "failed", "stopped"].includes(s.subState.toLowerCase()) && (
                        <span className="muted small"> {s.subState}</span>
                      )}
                    </td>
                    <td data-label={t("serviceEnabled")}>{s.enabled === undefined ? "—"
                      : (s.enabled === true || s.enabled === "enabled") ? t("on") : t("off")}</td>
                    <td className="actions-col">
                      {canWrite && !running && (
                        <button className="btn sm" disabled={busy} onClick={() => void act(s, "start")}>
                          <Play size={14} /> {t("svcStart")}
                        </button>
                      )}
                      {canWrite && running && (
                        <button className="btn sm danger-ghost" disabled={busy} onClick={() => void act(s, "stop")}>
                          <Square size={14} /> {t("svcStop")}
                        </button>
                      )}
                      {canWrite && (
                        <button className="btn sm" disabled={busy} onClick={() => void act(s, "restart")}>
                          <RotateCcw size={14} /> {t("svcRestart")}
                        </button>
                      )}
                      <button className="btn sm" onClick={() => setLogUnit(unit)}>
                        <FileText size={14} /> {t("svcLogs")}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </ListState>
      <Pagination page={safePage} total={filtered.length} pageSize={PAGE_SIZE} onPage={setPage} />
      {logUnit && <ServiceLogsModal unit={logUnit} onClose={() => setLogUnit(null)} />}
    </section>
  );
}

function ServiceLogsModal({ unit, onClose }: { unit: string; onClose: () => void }) {
  const { t } = useApp();
  const [lines, setLines] = useState(200);
  const { data, loading, error, reload } = useFetch<string>(
    async (signal) => {
      const r = await get<{ lines?: string[] | string; log?: string; output?: string } | string>(
        `/api/services/${encodeURIComponent(unit)}/logs${qs({ lines })}`, signal,
      );
      if (typeof r === "string") return r;
      if (Array.isArray(r.lines)) return r.lines.join("\n");
      return r.lines ?? r.log ?? r.output ?? "";
    },
    [unit, lines],
  );

  return (
    <Modal title={`${t("svcLogs")} · ${unit}`} onClose={onClose} wide>
      <div className="toolbar modal-toolbar">
        <label className="inline-field">
          <span>{t("svcLogLines")}</span>
          <select
            className="input select-auto" value={lines} aria-label={t("svcLogLines")}
            onChange={(e) => setLines(Number(e.target.value))}
          >
            {[50, 100, 200, 500, 1000].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <button className="btn" onClick={reload} disabled={loading}>
          <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
        </button>
      </div>
      {loading && !data ? <Skeleton rows={6} /> : error && !data ? (
        <div className="empty error-state" role="alert">
          <p className="strong">{t("loadFailed")}</p>
          <p className="muted">{error}</p>
          <button className="btn" onClick={reload}>{t("retry")}</button>
        </div>
      ) : !data ? <Empty text={t("svcNoLogs")} /> : (
        <pre className="preview-text log-view">{data}</pre>
      )}
      <div className="modal-actions">
        <button className="btn primary" onClick={onClose}>{t("close")}</button>
      </div>
    </Modal>
  );
}
