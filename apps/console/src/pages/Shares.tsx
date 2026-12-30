import { useCallback, useEffect, useState } from "react";
import { Copy, Lock, LockOpen, RefreshCw, Trash2 } from "lucide-react";
import { del, errMsg, fmtDate, get } from "../api";
import type { ShareItem } from "../types";
import { Badge, Empty, Skeleton, copyText, useApp } from "../ui";

export default function Shares() {
  const { t, lang, toast, confirm, can } = useApp();
  const [items, setItems] = useState<ShareItem[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try { setItems((await get<{ items: ShareItem[] }>("/api/shares")).items); }
    catch (e) { toast(errMsg(e), false); }
    finally { setLoading(false); }
  }, [toast]);

  useEffect(() => { void load(); }, [load]);

  const absUrl = (url: string) => (url.startsWith("http") ? url : `${window.location.origin}${url.startsWith("/") ? "" : "/"}${url}`);

  const remove = async (s: ShareItem) => {
    if (!(await confirm(t("deleteShareQ"), s.path))) return;
    try {
      await del(`/api/shares/${encodeURIComponent(String(s.id))}`);
      toast(t("deleted"));
      await load();
    } catch (e) { toast(errMsg(e), false); }
  };

  return (
    <section>
      <div className="page-head">
        <h1>{t("sharesTitle")}</h1>
        <button className="btn" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
        </button>
      </div>
      {loading ? <Skeleton /> : items.length === 0 ? <Empty text={t("noShares")} /> : (
        <div className="table-wrap card">
          <table className="table">
            <thead>
              <tr>
                <th>{t("sharePath")}</th><th>{t("expiresAt")}</th><th>{t("password")}</th>
                <th className="num">{t("downloads")}</th><th>{t("createdAt")}</th><th className="actions-col">{t("actions")}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((s) => {
                const expired = s.expiresAt ? new Date(s.expiresAt).getTime() < Date.now() : false;
                return (
                  <tr key={s.id}>
                    <td className="mono break">{s.path}</td>
                    <td className="nowrap">
                      {s.expiresAt ? fmtDate(s.expiresAt, lang) : t("neverExpires")}
                      {expired && <> <Badge tone="err">{t("expired")}</Badge></>}
                    </td>
                    <td>{s.hasPassword
                      ? <Badge tone="warn"><Lock size={12} /> {t("hasPassword")}</Badge>
                      : <Badge><LockOpen size={12} /> {t("noPassword")}</Badge>}</td>
                    <td className="num">{s.downloads.toLocaleString()}</td>
                    <td className="nowrap">{fmtDate(s.createdAt, lang)}</td>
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
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
