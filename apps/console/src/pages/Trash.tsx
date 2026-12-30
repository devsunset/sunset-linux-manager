import { useMemo, useState } from "react";
import { File as FileIcon, Folder, RefreshCw, RotateCcw, Search, Trash2 } from "lucide-react";
import { del, errText, fmtBytes, fmtDate, get, post } from "../api";
import type { TrashItem } from "../types";
import { Badge, ListState, Pagination, useApp, useDebounced, useFetch } from "../ui";

const PAGE_SIZE = 20;

export default function TrashPage() {
  const { t, lang, toast, confirm, can } = useApp();
  const canWrite = can("files.write");
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [page, setPage] = useState(1);

  const { data, loading, error, reload } = useFetch<TrashItem[]>(
    async (signal) => {
      const r = await get<{ items?: TrashItem[] } | TrashItem[]>("/api/trash", signal);
      return Array.isArray(r) ? r : (r.items ?? []);
    },
    [],
  );

  const filtered = useMemo(() => {
    const needle = dq.trim().toLowerCase();
    const all = data ?? [];
    if (!needle) return all;
    return all.filter((i) =>
      i.name.toLowerCase().includes(needle)
      || (i.originalPath ?? i.path ?? "").toLowerCase().includes(needle));
  }, [data, dq]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pages);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const restore = async (item: TrashItem) => {
    try {
      await post(`/api/trash/${encodeURIComponent(String(item.id))}/restore`);
      toast(t("restored"));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
  };

  const permanentDelete = async (item: TrashItem) => {
    if (!(await confirm(t("permanentDeleteQ", { name: item.name }), t("permanentDeleteDesc")))) return;
    try {
      await del(`/api/trash/${encodeURIComponent(String(item.id))}`);
      toast(t("deleted"));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
  };

  const emptyTrash = async () => {
    if (!(await confirm(t("emptyTrashQ"), t("permanentDeleteDesc")))) return;
    try {
      await post("/api/trash/empty");
      toast(t("trashEmptied"));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
  };

  return (
    <section>
      <div className="page-head">
        <h1>{t("trashTitle")}</h1>
        <div className="head-actions">
          {canWrite && (data?.length ?? 0) > 0 && (
            <button className="btn danger-ghost" onClick={() => void emptyTrash()}>
              <Trash2 size={15} /> {t("emptyTrash")}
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
          <input
            value={q} placeholder={t("trashSearch")} aria-label={t("search")}
            onChange={(e) => { setQ(e.target.value); setPage(1); }}
          />
        </div>
      </div>
      <ListState
        loading={loading} error={error} isEmpty={filtered.length === 0}
        searching={dq.trim() !== ""} emptyText={t("trashEmpty")} onRetry={reload}
      >
        <div className="table-wrap card">
          <table className="table cards">
            <thead>
              <tr>
                <th>{t("name")}</th><th>{t("originalPath")}</th>
                <th className="num">{t("size")}</th><th>{t("deletedAt")}</th>
                {canWrite && <th className="actions-col">{t("actions")}</th>}
              </tr>
            </thead>
            <tbody>
              {pageItems.map((item) => (
                <tr key={item.id}>
                  <td data-label={t("name")}>
                    <span className="file-name">
                      {item.type === "dir"
                        ? <Folder size={18} className="file-icon dir" />
                        : <FileIcon size={18} className="file-icon" />}
                      <span className="ellipsis" title={item.name}>{item.name}</span>
                      {item.type === "dir" && <Badge>{t("folder")}</Badge>}
                    </span>
                  </td>
                  <td className="mono" data-label={t("originalPath")}><span className="ellipsis" title={item.originalPath ?? item.path ?? ""}>
                    {item.originalPath ?? item.path ?? "—"}
                  </span></td>
                  <td className="num nowrap" data-label={t("size")}>{item.size !== undefined ? fmtBytes(item.size) : "—"}</td>
                  <td className="nowrap" data-label={t("deletedAt")}>{fmtDate(item.deletedAt ?? item.mtime, lang)}</td>
                  {canWrite && (
                    <td className="actions-col">
                      <button className="btn sm" onClick={() => void restore(item)}>
                        <RotateCcw size={14} /> {t("restore")}
                      </button>
                      <button className="btn sm danger-ghost" onClick={() => void permanentDelete(item)}>
                        <Trash2 size={14} /> {t("permanentDelete")}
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
