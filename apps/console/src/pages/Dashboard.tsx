import { useCallback, useEffect, useState } from "react";
import { Cpu, HardDrive, MemoryStick, RefreshCw, Share2, ScrollText, Users, UsersRound } from "lucide-react";
import { errMsg, fmtBytes, fmtDate, get } from "../api";
import type { DashboardData } from "../types";
import { Empty, Skeleton, useApp } from "../ui";

function pct(used: number, total: number): number {
  if (!total) return 0;
  return Math.min(100, Math.round((used / total) * 100));
}

export default function Dashboard() {
  const { t, lang, toast } = useApp();
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try { setData(await get<DashboardData>("/api/dashboard")); }
    catch (e) { toast(errMsg(e), false); }
    finally { setLoading(false); }
  }, [toast]);

  useEffect(() => { void load(); }, [load]);

  const uptime = (sec: number) => {
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return [d ? t("days", { n: d }) : "", h ? t("hours", { n: h }) : "", t("minutes", { n: m })]
      .filter(Boolean).join(" ");
  };

  return (
    <section>
      <div className="page-head">
        <h1>{t("dashTitle")}</h1>
        <button className="btn" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
        </button>
      </div>
      {loading && !data ? <Skeleton rows={6} /> : !data ? <Empty text={t("empty")} /> : (
        <>
          <div className="count-grid">
            {[
              { icon: <Users size={20} />, label: t("countUsers"), value: data.counts.linuxUsers },
              { icon: <UsersRound size={20} />, label: t("countGroups"), value: data.counts.groups },
              { icon: <Share2 size={20} />, label: t("countShares"), value: data.counts.shares },
              { icon: <ScrollText size={20} />, label: t("countAuditToday"), value: data.counts.auditToday },
            ].map((c) => (
              <div className="card count-card" key={c.label}>
                <div className="count-icon">{c.icon}</div>
                <div>
                  <div className="count-value">{c.value.toLocaleString()}</div>
                  <div className="muted">{c.label}</div>
                </div>
              </div>
            ))}
          </div>

          <div className="dash-grid">
            <div className="card">
              <h2 className="card-title">{t("system")}</h2>
              <dl className="kv">
                <div><dt>{t("hostname")}</dt><dd>{data.system.hostname}</dd></div>
                <div><dt>{t("os")}</dt><dd>{data.system.platform} {data.system.release} ({data.system.arch})</dd></div>
                <div><dt>{t("uptime")}</dt><dd>{uptime(data.system.uptimeSec)}</dd></div>
                <div><dt>{t("cpu")}</dt><dd>{t("cores", { n: data.system.cpuCount })}</dd></div>
                <div><dt>{t("loadAvg")}</dt><dd>{data.system.loadavg.map((v) => v.toFixed(2)).join(" · ")}</dd></div>
              </dl>
              <div className="meter-block">
                <div className="meter-head">
                  <span><MemoryStick size={15} /> {t("memory")}</span>
                  <span className="muted">
                    {t("usedOf", { used: fmtBytes(data.system.memory.used), total: fmtBytes(data.system.memory.total) })}
                    {" "}({pct(data.system.memory.used, data.system.memory.total)}%)
                  </span>
                </div>
                <div className="meter"><div style={{ width: `${pct(data.system.memory.used, data.system.memory.total)}%` }} /></div>
                <div className="meter-head">
                  <span><HardDrive size={15} /> {t("disk")} <span className="muted mono">{data.system.disk.path}</span></span>
                  <span className="muted">
                    {t("usedOf", { used: fmtBytes(data.system.disk.used), total: fmtBytes(data.system.disk.total) })}
                    {" "}({pct(data.system.disk.used, data.system.disk.total)}%)
                  </span>
                </div>
                <div className="meter"><div style={{ width: `${pct(data.system.disk.used, data.system.disk.total)}%` }} /></div>
                <div className="muted small"><Cpu size={13} /> {data.agent.mode === "host" ? t("agentHost") : data.agent.mode === "mock" || data.agent.mode === "demo" ? t("agentDemo") : data.agent.mode} · {data.agent.ok ? t("agentOk") : t("agentDown")}{data.agent.version ? ` · v${data.agent.version}` : ""}</div>
              </div>
            </div>

            <div className="card">
              <h2 className="card-title">{t("recentAudit")}</h2>
              {data.recentAudit.length === 0 ? <Empty text={t("noAudit")} /> : (
                <ul className="audit-mini">
                  {data.recentAudit.slice(0, 8).map((a) => (
                    <li key={a.id}>
                      <div className="audit-mini-main">
                        <span className="mono">{a.action}</span>
                        <span className="muted">{a.actor} · {a.target}</span>
                      </div>
                      <span className="muted small nowrap">{fmtDate(a.at, lang)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
