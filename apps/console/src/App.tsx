import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronDown, FolderOpen, Gauge, KeyRound, LogOut, Menu, Moon, ScrollText,
  Settings as SettingsIcon, Share2, Sun, Sunset, TerminalSquare, Users, UsersRound, X,
} from "lucide-react";
import { ApiError, errMsg, get, post } from "./api";
import { translate, type Lang, type MsgKey } from "./i18n";
import type { AgentInfo, ConsoleUser, MeResponse, SiteSettings } from "./types";
import { Badge, Ctx, Field, Modal, Spinner, useToastConfirm, type Skin } from "./ui";
import Dashboard from "./pages/Dashboard";
import Files from "./pages/Files";
import UsersPage from "./pages/Users";
import Groups from "./pages/Groups";
const TerminalPage = lazy(() => import("./pages/TerminalPage"));
import Shares from "./pages/Shares";
import Audit from "./pages/Audit";
import Settings, { PasswordForm } from "./pages/Settings";

type Page = "dashboard" | "files" | "users" | "groups" | "terminal" | "shares" | "audit" | "settings";

/**
 * Parse the hash route. Both the plain form ("#terminal") and the slashed
 * form with a query ("#/terminal?cwd=/some/path", used by the file manager's
 * "open terminal here") are accepted.
 */
function pageFromHash(): Page | null {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const name = raw.split("?")[0] as Page;
  return NAV.some((n) => n.page === name) ? name : null;
}

const NAV: { page: Page; label: MsgKey; perm: string; icon: React.ReactNode }[] = [
  { page: "dashboard", label: "navDashboard", perm: "dashboard.read", icon: <Gauge size={18} /> },
  { page: "files", label: "navFiles", perm: "files.read", icon: <FolderOpen size={18} /> },
  { page: "users", label: "navUsers", perm: "users.read", icon: <Users size={18} /> },
  { page: "groups", label: "navGroups", perm: "groups.read", icon: <UsersRound size={18} /> },
  { page: "terminal", label: "navTerminal", perm: "terminal.use", icon: <TerminalSquare size={18} /> },
  { page: "shares", label: "navShares", perm: "files.share", icon: <Share2 size={18} /> },
  { page: "audit", label: "navAudit", perm: "audit.read", icon: <ScrollText size={18} /> },
  { page: "settings", label: "navSettings", perm: "settings.write", icon: <SettingsIcon size={18} /> },
];

const DEMO = [
  { label: "demoAdmin" as MsgKey, username: "admin", password: "admin1234!" },
  { label: "demoOperator" as MsgKey, username: "operator", password: "operator1234!" },
  { label: "demoViewer" as MsgKey, username: "viewer", password: "viewer1234!" },
];

function Logo() {
  return (
    <svg width="30" height="30" viewBox="0 0 32 32" aria-hidden="true" className="logo">
      <rect width="32" height="32" rx="7" className="logo-bg" />
      <circle cx="16" cy="19" r="7" className="logo-sun" />
      <rect x="5" y="22" width="22" height="3" rx="1.5" className="logo-line" />
      <rect x="8" y="27" width="16" height="2" rx="1" className="logo-line dim" />
    </svg>
  );
}

export default function App() {
  const [lang, setLang] = useState<Lang>(() => (localStorage.getItem("slm-lang") === "en" ? "en" : "ko"));
  const [skin, setSkin] = useState<Skin>(() => {
    const s = localStorage.getItem("slm-skin");
    return s === "light" || s === "sunset" ? s : "dark";
  });
  const { toast, confirm, overlay, t } = useToastConfirm(lang);

  const [booting, setBooting] = useState(true);
  const [user, setUser] = useState<ConsoleUser | null>(null);
  const [agent, setAgent] = useState<AgentInfo>({ mode: "demo", ok: false });
  const [settings, setSettings] = useState<SiteSettings>({ siteName: "SUNSET Linux Manager", terminalEnabled: true });
  const [page, setPageState] = useState<Page>(() => pageFromHash() ?? "dashboard");
  const setPage = useCallback((p: Page) => {
    setPageState(p);
    // Keep an existing "#/terminal?cwd=…" hash intact; TerminalPage reads it.
    const keepTerminalHash = p === "terminal" && pageFromHash() === "terminal";
    if (!keepTerminalHash && window.location.hash !== `#${p}`) {
      window.history.replaceState(null, "", `#${p}`);
    }
  }, []);
  // Follow hash changes made outside the nav (file manager "open terminal
  // here" sets "#/terminal?cwd=…", browser back/forward, manual edits).
  useEffect(() => {
    const onHashChange = () => {
      const p = pageFromHash();
      if (p) { setPageState(p); setSidebarOpen(false); }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  // Once visited, the terminal stays mounted (hidden) so its sessions and
  // scrollback survive switching to another menu and back.
  const [terminalVisited, setTerminalVisited] = useState(() => pageFromHash() === "terminal");
  useEffect(() => { if (page === "terminal") setTerminalVisited(true); }, [page]);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [pwModal, setPwModal] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.skin = skin;
    localStorage.setItem("slm-skin", skin);
  }, [skin]);
  useEffect(() => {
    document.documentElement.lang = lang;
    localStorage.setItem("slm-lang", lang);
  }, [lang]);
  useEffect(() => { document.title = settings.siteName || "SUNSET Linux Manager"; }, [settings.siteName]);

  const applyMe = useCallback((me: MeResponse) => {
    setUser(me.user);
    setAgent(me.agent);
    setSettings(me.settings);
    const allowed = (n: (typeof NAV)[number]) =>
      me.user.permissions.includes(n.perm)
      || (n.page === "settings" && me.user.permissions.includes("accounts.write"));
    setPageState((cur) => {
      const curNav = NAV.find((n) => n.page === cur);
      if (curNav && allowed(curNav)) return cur;
      return NAV.find(allowed)?.page ?? "dashboard";
    });
  }, []);

  useEffect(() => {
    get<MeResponse>("/api/auth/me")
      .then(applyMe)
      .catch(() => setUser(null))
      .finally(() => setBooting(false));
  }, [applyMe]);

  const can = useCallback(
    (perm: string) => Boolean(user?.permissions.includes(perm)),
    [user],
  );
  const navVisible = useCallback(
    (n: (typeof NAV)[number]) => can(n.perm) || (n.page === "settings" && can("accounts.write")),
    [can],
  );

  const logout = async () => {
    setUserMenuOpen(false);
    try { await post("/api/auth/logout"); } catch { /* session already gone */ }
    setUser(null);
  };

  const ctx = useMemo(
    () => (user ? { lang, skin, t, user, can, agent, settings, setSettings, toast, confirm } : null),
    [lang, skin, t, user, can, agent, settings, toast, confirm],
  );

  if (booting) {
    return <div className="boot"><Logo /><Spinner /></div>;
  }

  if (!user || !ctx) {
    return (
      <>
        <Login
          lang={lang} setLang={setLang} skin={skin} setSkin={setSkin}
          onLogin={async () => {
            const me = await get<MeResponse>("/api/auth/me");
            applyMe(me);
          }}
        />
        {overlay}
      </>
    );
  }

  const agentLabel = agent.mode === "host" ? t("agentHost") : agent.mode === "mock" || agent.mode === "demo" ? t("agentDemo") : agent.mode;

  return (
    <Ctx.Provider value={ctx}>
      <div className="layout">
        {sidebarOpen && <div className="sidebar-scrim" onClick={() => setSidebarOpen(false)} />}
        <aside className={`sidebar ${sidebarOpen ? "open" : ""}`}>
          <div className="sidebar-brand">
            <Logo />
            <div className="brand-text">
              <strong>{settings.siteName || t("appName")}</strong>
              {settings.siteName && settings.siteName !== t("appName") && (
                <span className="muted small">{t("appName")}</span>
              )}
            </div>
            <button className="icon-btn sidebar-close" aria-label={t("close")} onClick={() => setSidebarOpen(false)}>
              <X size={18} />
            </button>
          </div>
          <nav className="nav" aria-label={t("menu")}>
            {NAV.filter(navVisible).map((n) => (
              <button
                key={n.page}
                className={`nav-item ${page === n.page ? "active" : ""}`}
                onClick={() => { setPage(n.page); setSidebarOpen(false); }}
              >
                {n.icon}<span>{t(n.label)}</span>
              </button>
            ))}
          </nav>
          <div className="sidebar-foot muted small">
            {agentLabel} · {agent.ok ? t("agentOk") : t("agentDown")}
            {agent.version ? ` · v${agent.version}` : ""}
          </div>
        </aside>

        <div className="main-col">
          <header className="topbar">
            <button className="icon-btn hamburger" aria-label={t("menu")} onClick={() => setSidebarOpen(true)}>
              <Menu size={20} />
            </button>
            <strong className="topbar-site">{settings.siteName || t("appName")}</strong>
            <Badge tone={agent.ok ? "ok" : "err"}>
              {agentLabel} · {agent.ok ? t("agentOk") : t("agentDown")}
            </Badge>
            <div className="topbar-spacer" />
            <div className="seg" role="group" aria-label={t("language")}>
              <button className={lang === "ko" ? "seg-btn active" : "seg-btn"} onClick={() => setLang("ko")}>KO</button>
              <button className={lang === "en" ? "seg-btn active" : "seg-btn"} onClick={() => setLang("en")}>EN</button>
            </div>
            <div className="seg" role="group" aria-label={t("skin")}>
              <button className={skin === "dark" ? "seg-btn active" : "seg-btn"} title={t("skinDark")} aria-label={t("skinDark")} onClick={() => setSkin("dark")}><Moon size={15} /></button>
              <button className={skin === "light" ? "seg-btn active" : "seg-btn"} title={t("skinLight")} aria-label={t("skinLight")} onClick={() => setSkin("light")}><Sun size={15} /></button>
              <button className={skin === "sunset" ? "seg-btn active" : "seg-btn"} title={t("skinSunset")} aria-label={t("skinSunset")} onClick={() => setSkin("sunset")}><Sunset size={15} /></button>
            </div>
            <div className="user-menu-wrap">
              <button className="btn user-btn" onClick={() => setUserMenuOpen(!userMenuOpen)} aria-haspopup="menu">
                <span className="avatar">{(user.displayName || user.username).slice(0, 1).toUpperCase()}</span>
                <span className="hide-sm">{user.displayName || user.username}</span>
                <ChevronDown size={15} />
              </button>
              {userMenuOpen && (
                <>
                  <div className="menu-scrim" onClick={() => setUserMenuOpen(false)} />
                  <div className="user-menu" role="menu">
                    <div className="user-menu-head">
                      <strong>{user.displayName || user.username}</strong>
                      <span className="muted small">{user.username} · {user.role}
                        {user.linuxUsername ? ` · ${user.linuxUsername}` : ""}</span>
                    </div>
                    <button onClick={() => { setUserMenuOpen(false); setPwModal(true); }}>
                      <KeyRound size={15} /> {t("changePassword")}
                    </button>
                    <button onClick={() => void logout()}>
                      <LogOut size={15} /> {t("logout")}
                    </button>
                  </div>
                </>
              )}
            </div>
          </header>

          <main className="content">
            {page === "dashboard" && (can("dashboard.read") ? <Dashboard /> : <p className="empty">{t("noPermission")}</p>)}
            {page === "files" && (can("files.read") ? <Files /> : <p className="empty">{t("noPermission")}</p>)}
            {page === "users" && (can("users.read") ? <UsersPage /> : <p className="empty">{t("noPermission")}</p>)}
            {page === "groups" && (can("groups.read") ? <Groups /> : <p className="empty">{t("noPermission")}</p>)}
            {page === "terminal" && !can("terminal.use") && <p className="empty">{t("noPermission")}</p>}
            {terminalVisited && can("terminal.use") && (
              <div className="terminal-keepalive" hidden={page !== "terminal"}>
                <Suspense fallback={<Spinner />}><TerminalPage /></Suspense>
              </div>
            )}
            {page === "shares" && (can("files.share") ? <Shares /> : <p className="empty">{t("noPermission")}</p>)}
            {page === "audit" && (can("audit.read") ? <Audit /> : <p className="empty">{t("noPermission")}</p>)}
            {page === "settings" && <Settings />}
          </main>
        </div>
      </div>
      {pwModal && (
        <Modal title={t("changePassword")} onClose={() => setPwModal(false)}>
          <PasswordForm onDone={() => setPwModal(false)} />
        </Modal>
      )}
      {overlay}
    </Ctx.Provider>
  );
}

function Login({
  lang, setLang, skin, setSkin, onLogin,
}: {
  lang: Lang; setLang: (l: Lang) => void;
  skin: Skin; setSkin: (s: Skin) => void;
  onLogin: () => Promise<void>;
}) {
  const t = (k: MsgKey, params?: Record<string, string | number>) => translate(lang, k, params);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (u = username, p = password) => {
    if (!u.trim() || !p) { setError(t("required")); return; }
    setBusy(true);
    setError("");
    try {
      await post("/api/auth/login", { username: u.trim(), password: p });
      await onLogin();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 401 ? t("loginFailed") : errMsg(e));
    } finally { setBusy(false); }
  };

  return (
    <div className="login-wrap">
      <div className="login-tools">
        <div className="seg" role="group" aria-label={t("language")}>
          <button className={lang === "ko" ? "seg-btn active" : "seg-btn"} onClick={() => setLang("ko")}>KO</button>
          <button className={lang === "en" ? "seg-btn active" : "seg-btn"} onClick={() => setLang("en")}>EN</button>
        </div>
        <div className="seg" role="group" aria-label={t("skin")}>
          <button className={skin === "dark" ? "seg-btn active" : "seg-btn"} aria-label={t("skinDark")} onClick={() => setSkin("dark")}><Moon size={15} /></button>
          <button className={skin === "light" ? "seg-btn active" : "seg-btn"} aria-label={t("skinLight")} onClick={() => setSkin("light")}><Sun size={15} /></button>
          <button className={skin === "sunset" ? "seg-btn active" : "seg-btn"} aria-label={t("skinSunset")} onClick={() => setSkin("sunset")}><Sunset size={15} /></button>
        </div>
      </div>
      <div className="login-card card">
        <div className="login-brand">
          <Logo />
          <h1>{t("appName")}</h1>
          <p className="muted">{t("appTagline")}</p>
        </div>
        <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <Field label={t("username")}>
            <input className="input" value={username} autoFocus autoComplete="username"
              onChange={(e) => setUsername(e.target.value)} />
          </Field>
          <Field label={t("password")}>
            <input className="input" type="password" value={password} autoComplete="current-password"
              onChange={(e) => setPassword(e.target.value)} />
          </Field>
          {error && <div className="form-error" role="alert">{error}</div>}
          <button type="submit" className="btn primary block" disabled={busy}>
            {busy ? t("loggingIn") : t("login")}
          </button>
        </form>
        <div className="demo-box">
          <div className="muted small">{t("demoAccounts")}</div>
          <div className="demo-grid">
            {DEMO.map((d) => (
              <button
                key={d.username} className="demo-btn"
                onClick={() => { setUsername(d.username); setPassword(d.password); setError(""); }}
              >
                <strong>{t(d.label)}</strong>
                <span className="mono small">{d.username}</span>
                <span className="mono small">{d.password}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
