import { useEffect, useState } from "react";
import { Download, RefreshCw, Search, X } from "lucide-react";
import { downloadFrom, errText, fmtDate, get, qs } from "../api";
import { AUDIT_ACTIONS, auditActionLabel } from "../i18n";
import type { AuditItem } from "../types";
import { Badge, ListState, Pagination, useApp, useDebounced, useFetch } from "../ui";

const PAGE_SIZE = 20;

export default function Audit() {
  const { t, lang, toast } = useApp();
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [action, setAction] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [exporting, setExporting] = useState(false);

  useEffect(() => { setPage(1); }, [dq, action, from, to]);

  const { data, loading, error, reload } = useFetch<{ total: number; items: AuditItem[] }>(
    (signal) => get(
      `/api/audit${qs({ q: dq, action, from, to, page, pageSize: PAGE_SIZE })}`, signal,
    ),
    [dq, action, from, to, page],
  );
  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const searching = dq.trim() !== "" || action !== "" || from !== "" || to !== "";

  const exportCsv = async () => {
    setExporting(true);
    try {
      await downloadFrom(
        `/api/audit/export.csv${qs({ q: dq, action, from, to })}`,
        { method: "GET" },
        "audit-log.csv",
      );
    } catch (e) { toast(errText(e, lang), false); }
    finally { setExporting(false); }
  };

  return (
    <section>
      <div className="page-head">
        <h1>{t("auditTitle")}</h1>
        <div className="head-actions">
          <button className="btn" onClick={() => void exportCsv()} disabled={exporting}>
            <Download size={15} /> {t("auditExportCsv")}
          </button>
          <button className="btn" onClick={reload} disabled={loading}>
            <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
          </button>
        </div>
      </div>
      <div className="toolbar card">
        <div className="search-box grow">
          <Search size={16} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("searchAudit")} aria-label={t("search")} />
        </div>
        <select
          className="input select-auto" value={action} aria-label={t("actionFilter")}
          onChange={(e) => setAction(e.target.value)}
        >
          <option value="">{t("allActions")}</option>
          {AUDIT_ACTIONS.map((a) => (
            <option key={a.action} value={a.action}>{t(a.label)} ({a.action})</option>
          ))}
        </select>
        <div className="period-filter" role="group" aria-label={t("auditPeriod")}>
          <label className="inline-field">
            <span>{t("auditFrom")}</span>
            <input
              className="input select-auto" type="date" lang={lang === "ko" ? "ko-KR" : "en-US"} value={from} max={to || undefined}
              aria-label={t("auditFrom")} onChange={(e) => setFrom(e.target.value)}
            />
          </label>
          <label className="inline-field">
            <span>{t("auditTo")}</span>
            <input
              className="input select-auto" type="date" lang={lang === "ko" ? "ko-KR" : "en-US"} value={to} min={from || undefined}
              aria-label={t("auditTo")} onChange={(e) => setTo(e.target.value)}
            />
          </label>
          {(from || to) && (
            <button
              className="btn sm" aria-label={t("auditClearPeriod")} title={t("auditClearPeriod")}
              onClick={() => { setFrom(""); setTo(""); }}
            >
              <X size={14} /> {t("auditClearPeriod")}
            </button>
          )}
        </div>
      </div>
      <ListState
        loading={loading} error={error} isEmpty={items.length === 0}
        searching={searching} onRetry={reload}
      >
        <div className="table-wrap card">
          <table className="table cards">
            <thead>
              <tr>
                <th>{t("at")}</th><th>{t("actor")}</th><th>{t("action")}</th>
                <th>{t("target")}</th><th>{t("detail")}</th><th>{t("ip")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((a) => (
                <tr key={a.id}>
                  <td className="nowrap" data-label={t("at")}>{fmtDate(a.at, lang)}</td>
                  <td data-label={t("actor")}><span className="ellipsis" title={a.actor}>{a.actor}</span></td>
                  <td data-label={t("action")}>
                    <Badge tone={a.action.includes("failed") || a.action.includes("delete") ? "err" : undefined}>
                      {auditActionLabel(lang, a.action)}
                    </Badge>
                    <span className="muted small mono block">{a.action}</span>
                  </td>
                  <td className="mono" data-label={t("target")}><span className="ellipsis" title={a.target}>{a.target}</span></td>
                  <td data-label={t("detail")}><span className="ellipsis" title={a.detail}>{a.detail}</span></td>
                  <td className="mono nowrap" data-label={t("ip")}>{a.ip}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </ListState>
      <Pagination page={page} total={total} pageSize={PAGE_SIZE} onPage={setPage} />
    </section>
  );
}
