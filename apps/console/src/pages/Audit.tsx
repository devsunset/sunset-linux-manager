import { useCallback, useEffect, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { errMsg, fmtDate, get, qs } from "../api";
import type { AuditItem } from "../types";
import { Empty, Pagination, Skeleton, useApp, useDebounced } from "../ui";

const PAGE_SIZE = 20;
const KNOWN_ACTIONS = [
  "auth.login", "auth.login_failed", "auth.logout", "auth.password_change",
  "files.upload", "files.mkdir", "files.rename", "files.copy", "files.move",
  "files.delete", "files.write", "shares.create", "shares.delete",
  "users.create", "users.update", "users.delete", "users.password",
  "groups.create", "groups.delete", "groups.member.add", "groups.member.remove",
  "terminal.start", "terminal.end", "settings.update",
  "accounts.create", "accounts.update", "accounts.delete",
];

export default function Audit() {
  const { t, lang, toast } = useApp();
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [action, setAction] = useState("");
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<AuditItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await get<{ total: number; items: AuditItem[] }>(
        `/api/audit${qs({ q: dq, action, page, pageSize: PAGE_SIZE })}`,
      );
      setItems(r.items);
      setTotal(r.total);
    } catch (e) { toast(errMsg(e), false); }
    finally { setLoading(false); }
  }, [dq, action, page, toast]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setPage(1); }, [dq, action]);

  return (
    <section>
      <div className="page-head">
        <h1>{t("auditTitle")}</h1>
        <button className="btn" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
        </button>
      </div>
      <div className="toolbar card">
        <div className="search-box grow">
          <Search size={16} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("searchAudit")} aria-label={t("search")} />
        </div>
        <select className="input select-auto" value={action} onChange={(e) => setAction(e.target.value)} aria-label={t("actionFilter")}>
          <option value="">{t("allActions")}</option>
          {KNOWN_ACTIONS.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
      </div>
      {loading ? <Skeleton /> : items.length === 0 ? <Empty text={t("empty")} /> : (
        <div className="table-wrap card">
          <table className="table">
            <thead>
              <tr>
                <th>{t("at")}</th><th>{t("actor")}</th><th>{t("action")}</th>
                <th>{t("target")}</th><th>{t("detail")}</th><th>{t("ip")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((a) => (
                <tr key={a.id}>
                  <td className="nowrap">{fmtDate(a.at, lang)}</td>
                  <td>{a.actor}</td>
                  <td className="mono">{a.action}</td>
                  <td className="mono break">{a.target}</td>
                  <td className="break">{a.detail}</td>
                  <td className="mono">{a.ip}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Pagination page={page} total={total} pageSize={PAGE_SIZE} onPage={setPage} />
    </section>
  );
}
