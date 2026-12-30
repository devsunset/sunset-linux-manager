import { useMemo, useState } from "react";
import { Copy, Lock, LockOpen, RefreshCw, Search, Trash2 } from "lucide-react";
import { del, errText, fmtDate, get } from "../api";
import type { ShareItem } from "../types";
import { Badge, ListState, Pagination, copyText, useApp, useDebounced, useFetch } from "../ui";

const PAGE_SIZE = 20;
type SortKey = "createdDesc" | "createdAsc" | "expiresAsc" | "downloadsDesc" | "pathAsc";

export default function Shares() {
  const { t, lang, toast, confirm, can } = useApp();
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [sort, setSort] = useState<SortKey>("createdDesc");
  const [page, setPage] = useState(1);

  const { data, loading, error, reload } = useFetch<ShareItem[]>(
    async (signal) => {
      const r = await get<{ items?: ShareItem[] } | ShareItem[]>("/api/shares", signal);
      return Array.isArray(r) ? r : (r.items ?? []);
    },
    [],
  );

  const filtered = useMemo(() => {
    const needle = dq.trim().toLowerCase();
    const all = (data ?? []).filter((s) => !needle || s.path.toLowerCase().includes(needle));
    const time = (v: string | null) => (v ? new Date(v).getTime() : Number.POSITIVE_INFINITY);
    return [...all].sort((a, b) => {
      switch (sort) {
        case "createdAsc": return time(a.createdAt) - time(b.createdAt);
        case "expiresAsc": return time(a.expiresAt) - time(b.expiresAt);
        case "downloadsDesc": return b.downloads - a.downloads;
        case "pathAsc": return a.path.localeCompare(b.path);
        default: return time(b.createdAt) - time(a.createdAt);
      }
    });
  }, [data, dq, sort]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pages);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const absUrl = (url: string) => (url.startsWith("http") ? url : `${window.location.origin}${url.startsWith("/") ? "" : "/"}${url}`);

  const remove = async (s: ShareItem) => {
    if (!(await confirm(t("deleteShareQ"), s.path))) return;
    try {
      await del(`/api/shares/${encodeURIComponent(String(s.id))}`);
      toast(t("deleted"));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
  };

  const expiryCell = (s: ShareItem) => {
    if (!s.expiresAt) return <>{t("neverExpires")}</>;
    const ms = new Date(s.expiresAt).getTime() - Date.now();
    const days = Math.ceil(ms / 86_400_000);
    return (
      <>
        <span className="nowrap">{fmtDate(s.expiresAt, lang)}</span>{" "}
        {ms < 0
          ? <Badge tone="err">{t("expired")}</Badge>
          : days <= 1
            ? <Badge tone="err">{t("expiringSoon")} · {t("expiresToday")}</Badge>
            : days <= 7
              ? <Badge tone="warn">{t("expiringSoon")} · {t("expiresInDays", { n: days })}</Badge>
              : <span className="muted small">{t("expiresInDays", { n: days })}</span>}
      </>
    );
  };

  return (
    <section>
      <div className="page-head">
        <h1>{t("sharesTitle")}</h1>
        <button className="btn" onClick={reload} disabled={loading}>
          <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
        </button>
      </div>
      <div className="toolbar card">
        <div className="search-box grow">
          <Search size={16} />
          <input
            value={q} placeholder={t("searchShares")} aria-label={t("search")}
            onChange={(e) => { setQ(e.target.value); setPage(1); }}
          />
        </div>
        <select
          className="input select-auto" value={sort} aria-label={t("sortBy")}
          onChange={(e) => { setSort(e.target.value as SortKey); setPage(1); }}
        >
          <option value="createdDesc">{t("sortCreatedDesc")}</option>
          <option value="createdAsc">{t("sortCreatedAsc")}</option>
          <option value="expiresAsc">{t("sortExpiresAsc")}</option>
          <option value="downloadsDesc">{t("sortDownloadsDesc")}</option>
          <option value="pathAsc">{t("sortPathAsc")}</option>
        </select>
      </div>
      <ListState
        loading={loading} error={error} isEmpty={filtered.length === 0}
        searching={dq.trim() !== ""} emptyText={t("noShares")} onRetry={reload}
      >
        <div className="table-wrap card">
          <table className="table cards">
            <thead>
              <tr>
                <th>{t("sharePath")}</th><th>{t("expiresAt")}</th><th>{t("password")}</th>
                <th className="num">{t("downloads")}</th><th>{t("createdAt")}</th><th className="actions-col">{t("actions")}</th>
              </tr>
            </thead>
            <tbody>
              {pageItems.map((s) => (
                <tr key={s.id}>
                  <td className="mono" data-label={t("sharePath")}><span className="ellipsis" title={s.path}>{s.path}</span></td>
                  <td data-label={t("expiresAt")}>{expiryCell(s)}</td>
                  <td data-label={t("password")}>{s.hasPassword
                    ? <Badge tone="warn"><Lock size={12} /> {t("hasPassword")}</Badge>
                    : <Badge><LockOpen size={12} /> {t("noPassword")}</Badge>}</td>
                  <td className="num" data-label={t("downloads")}>{s.downloads.toLocaleString()}</td>
                  <td className="nowrap" data-label={t("createdAt")}>{fmtDate(s.createdAt, lang)}</td>
                  <td className="actions-col">
                    <button className="btn sm" onClick={async () => {
                      const ok = await copyText(absUrl(s.url));
                      toast(ok ? t("copied") : t("copyFailed"), ok);
                    }}>
                      <Copy size={14} /> {t("copyUrl")}
                    </button>
                    {can("files.share") && (
                      <button className="btn sm danger-ghost" onClick={() => void remove(s)}>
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
      <Pagination page={safePage} total={filtered.length} pageSize={PAGE_SIZE} onPage={setPage} />
    </section>
  );
}
