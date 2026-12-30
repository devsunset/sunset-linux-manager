import { useCallback, useEffect, useRef, useState } from "react";
import {
  Cpu, HardDrive, MemoryStick, Network, RefreshCw, Share2, ScrollText, Users, UsersRound,
} from "lucide-react";
import { errText, fmtBytes, fmtDate, get, isAbortError } from "../api";
import { auditActionLabel } from "../i18n";
import type { DashboardData, SystemMetrics } from "../types";
import { Empty, Skeleton, useApp, type PageKey } from "../ui";

function pct(used: number, total: number): number {
  if (!total) return 0;
  return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
}
function gaugeTone(v: number): string {
  return v >= 90 ? "err" : v >= 75 ? "warn" : "";
}

interface HistoryPoint { at: number; cpu: number | null; mem: number | null }
const HISTORY_MAX = 60;

export default function Dashboard() {
  const { t, lang, can, navigate } = useApp();
  const [data, setData] = useState<DashboardData | null>(null);
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null);
  const [history, setHistory] = useState<HistoryPoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const load = useCallback(async (signal?: AbortSignal) => {
    const seq = ++seqRef.current;
    try {
      const r = await get<DashboardData>("/api/dashboard", signal);
      if (seq !== seqRef.current) return;
      setData(r);
      setError(null);
    } catch (e) {
      if (seq !== seqRef.current || isAbortError(e)) return;
      setError(errText(e, lang));
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [lang]);

  const loadMetrics = useCallback(async (signal?: AbortSignal) => {
    try {
      const m = await get<SystemMetrics>("/api/system/metrics", signal);
      setMetrics(m);
      const memPct = m.memory ? pct(m.memory.used, m.memory.total) : null;
      setHistory((h) => [...h.slice(-(HISTORY_MAX - 1)), {
        at: m.at ? new Date(m.at).getTime() || Date.now() : Date.now(),
        cpu: typeof m.cpuPercent === "number" ? m.cpuPercent : null,
        mem: memPct,
      }]);
    } catch (e) {
      if (!isAbortError(e)) setMetrics(null);
    }
  }, []);

  // Dashboard data every 30s, live metrics every 5s; both pause while the
  // tab is hidden and catch up immediately when it becomes visible again.
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    void loadMetrics(controller.signal);
    const dashTimer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 30_000);
    const metricTimer = window.setInterval(() => {
      if (!document.hidden) void loadMetrics();
    }, 5_000);
    const onVisible = () => {
      if (!document.hidden) { void load(); void loadMetrics(); }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      controller.abort();
      window.clearInterval(dashTimer);
      window.clearInterval(metricTimer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, loadMetrics]);

  const manualRefresh = async () => {
    setLoading(true);
    await Promise.all([load(), loadMetrics()]);
    setLoading(false);
  };

  const uptime = (sec: number | null | undefined) => {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return "—";
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return [d ? t("days", { n: d }) : "", h ? t("hours", { n: h }) : "", t("minutes", { n: m })]
      .filter(Boolean).join(" ");
  };

  const sys = data?.system;
  const cpuPercent = metrics?.cpuPercent ?? sys?.cpuPercent ?? null;
  const loadavg = metrics?.loadavg ?? sys?.loadavg ?? [];
  const memory = metrics?.memory ?? sys?.memory;
  const disk = metrics?.disk ?? sys?.disk;
  const memPct = memory ? pct(memory.used, memory.total) : 0;
  const diskPct = disk ? pct(disk.used, disk.total) : 0;
  const rx = metrics?.network?.rxBytes ?? metrics?.network?.rx;
  const tx = metrics?.network?.txBytes ?? metrics?.network?.tx;

  const cards: { icon: React.ReactNode; label: string; value: number | null; page: PageKey; perm: string }[] = [];
  if (data) {
    cards.push({ icon: <Users size={20} />, label: t("countUsers"), value: data.counts.linuxUsers, page: "users", perm: "users.read" });
    cards.push({ icon: <UsersRound size={20} />, label: t("countGroups"), value: data.counts.groups, page: "groups", perm: "groups.read" });
    if (data.counts.shares !== undefined) {
      cards.push({ icon: <Share2 size={20} />, label: t("countShares"), value: data.counts.shares, page: "shares", perm: "files.share" });
    }
    if (data.counts.auditToday !== undefined) {
      cards.push({ icon: <ScrollText size={20} />, label: t("countAuditToday"), value: data.counts.auditToday, page: "audit", perm: "audit.read" });
    }
  }

  return (
    <section>
      <div className="page-head">
        <h1>{t("dashTitle")}</h1>
        <div className="head-actions">
          <span className="muted small hide-sm">{t("autoRefreshNote")}</span>
          <button className="btn" onClick={() => void manualRefresh()} disabled={loading}>
            <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
          </button>
        </div>
      </div>

      {data && !data.agent.ok && (
        <div className="inline-error warn-banner" role="alert">
          <span>{t("agentDownNotice")}</span>
          <button className="btn sm" onClick={() => void manualRefresh()}>{t("retry")}</button>
        </div>
      )}
      {error && data && (
        <div className="inline-error" role="alert">
          <span>{error}</span>
          <button className="btn sm" onClick={() => void manualRefresh()}>{t("retry")}</button>
        </div>
      )}

      {loading && !data ? <Skeleton rows={6} /> : !data ? (
        <div className="empty error-state" role="alert">
          <p className="strong">{t("loadFailed")}</p>
          <p className="muted">{error ?? t("empty")}</p>
          <button className="btn" onClick={() => void manualRefresh()}>{t("retry")}</button>
        </div>
      ) : (
        <>
          <div className="count-grid">
            {cards.map((c) => {
              const clickable = can(c.perm);
              const inner = (
                <>
                  <div className="count-icon">{c.icon}</div>
                  <div className="count-text">
                    <div className="count-value">
                      {c.value === null || c.value === undefined ? "—" : c.value.toLocaleString()}
                    </div>
                    <div className="muted">{c.label}</div>
                  </div>
                </>
              );
              return clickable ? (
                <button
                  key={c.label} className="card count-card count-card-btn"
                  aria-label={t("openPage", { name: c.label })}
                  onClick={() => navigate(c.page)}
                >
                  {inner}
                </button>
              ) : (
                <div className="card count-card" key={c.label}>{inner}</div>
              );
            })}
          </div>

          <div className={`dash-grid ${data.recentAudit === undefined ? "single" : ""}`}>
            <div className="card">
              <h2 className="card-title">{t("system")}</h2>
              <dl className="kv">
                <div><dt>{t("hostname")}</dt><dd>{metrics?.hostname || sys?.hostname || "—"}</dd></div>
                <div><dt>{t("os")}</dt><dd>{sys ? `${sys.platform} ${sys.release} (${sys.arch})` : "—"}</dd></div>
                <div><dt>{t("uptime")}</dt><dd>{uptime(metrics?.uptimeSec ?? sys?.uptimeSec)}</dd></div>
                <div><dt>{t("cpu")}</dt><dd>{sys ? t("cores", { n: sys.cpuCount }) : "—"}</dd></div>
                <div>
                  <dt>{t("loadAvg")}</dt>
                  <dd className="loadavg">
                    {[t("load1"), t("load5"), t("load15")].map((label, i) => (
                      <span key={label} className="loadavg-item">
                        <span className="muted small">{label}</span>
                        <strong>{typeof loadavg[i] === "number" ? loadavg[i].toFixed(2) : "—"}</strong>
                      </span>
                    ))}
                  </dd>
                </div>
                {(rx !== undefined || tx !== undefined) && (
                  <div>
                    <dt><Network size={14} /> {t("network")}</dt>
                    <dd className="network-value">
                      <span className="nowrap">{t("netRx")} {fmtBytes(rx)}</span>
                      {" · "}
                      <span className="nowrap">{t("netTx")} {fmtBytes(tx)}</span>
                    </dd>
                  </div>
                )}
              </dl>

              <div className="meter-block">
                <div className="meter-head">
                  <span><Cpu size={15} /> {t("cpuUsage")}</span>
                  <span className="muted">
                    {cpuPercent === null || cpuPercent === undefined ? "—" : `${Math.round(cpuPercent)}%`}
                  </span>
                </div>
                <div className="meter" role="progressbar" aria-label={t("cpuUsage")}
                  aria-valuenow={cpuPercent ?? undefined} aria-valuemin={0} aria-valuemax={100}>
                  <div className={gaugeTone(cpuPercent ?? 0)} style={{ width: `${Math.min(100, Math.max(0, cpuPercent ?? 0))}%` }} />
                </div>

                <div className="meter-head">
                  <span><MemoryStick size={15} /> {t("memory")}</span>
                  <span className="muted">
                    {memory
                      ? `${t("usedOf", { used: fmtBytes(memory.used), total: fmtBytes(memory.total) })} (${memPct}%)`
                      : "—"}
                  </span>
                </div>
                <div className="meter" role="progressbar" aria-label={t("memory")}
                  aria-valuenow={memPct} aria-valuemin={0} aria-valuemax={100}>
                  <div className={gaugeTone(memPct)} style={{ width: `${memPct}%` }} />
                </div>

                <div className="meter-head">
                  <span><HardDrive size={15} /> {t("disk")}{disk?.path ? ` (${disk.path})` : ""}</span>
                  <span className="muted">
                    {disk
                      ? `${t("usedOf", { used: fmtBytes(disk.used), total: fmtBytes(disk.total) })} (${diskPct}%)`
                      : "—"}
                  </span>
                </div>
                <div className="meter" role="progressbar" aria-label={t("disk")}
                  aria-valuenow={diskPct} aria-valuemin={0} aria-valuemax={100}>
                  <div className={gaugeTone(diskPct)} style={{ width: `${diskPct}%` }} />
                </div>
              </div>

              <MetricsChart history={history} />
            </div>

            {data.recentAudit !== undefined && (
              <div className="card">
                <h2 className="card-title">{t("recentAudit")}</h2>
                {data.recentAudit.length === 0 ? <Empty text={t("noAudit")} /> : (
                  <ul className="audit-mini">
                    {data.recentAudit.slice(0, 8).map((a) => (
                      <li key={a.id}>
                        <div className="audit-mini-main">
                          <span className="strong ellipsis" title={a.action}>
                            {auditActionLabel(lang, a.action)}
                          </span>
                          <span className="muted ellipsis">{a.actor} · {a.target}</span>
                        </div>
                        <span className="muted small nowrap">{fmtDate(a.at, lang)}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {can("audit.read") && (
                  <button className="btn sm dash-more" onClick={() => navigate("audit")}>
                    {t("navAudit")}
                  </button>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/** Recent CPU/memory history as a dependency-free SVG line chart. */
function MetricsChart({ history }: { history: HistoryPoint[] }) {
  const { t, lang } = useApp();
  const W = 560;
  const H = 140;
  const PAD = 28;
  const line = (pick: (p: HistoryPoint) => number | null): string => {
    const pts = history
      .map((p, i) => {
        const v = pick(p);
        if (v === null || !Number.isFinite(v)) return null;
        const x = PAD + (history.length <= 1 ? 0 : (i / (history.length - 1)) * (W - PAD - 8));
        const y = 8 + (1 - Math.min(100, Math.max(0, v)) / 100) * (H - 32);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .filter(Boolean);
    return pts.join(" ");
  };
  const cpuLine = line((p) => p.cpu);
  const memLine = line((p) => p.mem);
  const last = history[history.length - 1];
  const timeLabel = (ms: number) => new Date(ms).toLocaleTimeString(lang === "ko" ? "ko-KR" : "en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

  return (
    <div className="metrics-chart">
      <div className="meter-head">
        <span>{t("metricsChart")}</span>
        <span className="chart-legend muted small">
          <span className="legend-dot cpu" /> {t("chartCpu")}
          {last?.cpu !== null && last?.cpu !== undefined ? ` ${Math.round(last.cpu)}%` : ""}
          <span className="legend-dot mem" /> {t("chartMemory")}
          {last?.mem !== null && last?.mem !== undefined ? ` ${Math.round(last.mem)}%` : ""}
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label={t("metricsChart")}>
        {[0, 25, 50, 75, 100].map((v) => {
          const y = 8 + (1 - v / 100) * (H - 32);
          return (
            <g key={v}>
              <line x1={PAD} x2={W - 8} y1={y} y2={y} className="chart-grid" />
              <text x={PAD - 5} y={y + 4} textAnchor="end" className="chart-axis">{v}%</text>
            </g>
          );
        })}
        {memLine && <polyline points={memLine} className="chart-line mem" fill="none" />}
        {cpuLine && <polyline points={cpuLine} className="chart-line cpu" fill="none" />}
        {history.length > 1 && (
          <>
            <text x={PAD} y={H - 4} className="chart-axis">{timeLabel(history[0].at)}</text>
            <text x={W - 8} y={H - 4} textAnchor="end" className="chart-axis">
              {timeLabel(history[history.length - 1].at)}
            </text>
          </>
        )}
      </svg>
    </div>
  );
}
