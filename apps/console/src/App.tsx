import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity, ChevronDown, FolderOpen, Gauge, KeyRound, LogOut, Menu, Moon,
  ScrollText, Server, Settings as SettingsIcon, Share2, Sun, Sunset,
  TerminalSquare, Trash2, Users, UsersRound, X,
} from "lucide-react";
import { ApiError, errText, get, post, setUnauthorizedHandler } from "./api";
import { translate, type Lang, type MsgKey } from "./i18n";
import type { AgentInfo, AuthConfig, ConsoleUser, MeResponse, SiteSettings } from "./types";
import {
  Badge, Ctx, ErrorBoundary, Field, Modal, Spinner, useToastConfirm,
  type PageKey, type Skin,
} from "./ui";
import Dashboard from "./pages/Dashboard";
import Files from "./pages/Files";
import TrashPage from "./pages/Trash";
import UsersPage from "./pages/Users";
import Groups from "./pages/Groups";
import Services from "./pages/Services";
import Processes from "./pages/Processes";
const TerminalPage = lazy(() => import("./pages/TerminalPage"));
import Shares from "./pages/Shares";
import Audit from "./pages/Audit";
import Settings, { PasswordForm } from "./pages/Settings";

type Page = PageKey;

/**
 * Parse the hash route. Both the plain form ("#terminal") and the slashed
 * form with a query ("#/terminal?cwd=/some/path", "#files?path=…") are accepted.
 */
function pageFromHash(): Page | null {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const name = raw.split("?")[0] as Page;
  return NAV.some((n) => n.page === name) ? name : null;
}

const NAV: { page: Page; label: MsgKey; perm: string | null; icon: React.ReactNode }[] = [
  { page: "dashboard", label: "navDashboard", perm: "dashboard.read", icon: <Gauge size={18} /> },
  { page: "files", label: "navFiles", perm: "files.read", icon: <FolderOpen size={18} /> },
  { page: "trash", label: "navTrash", perm: "files.read", icon: <Trash2 size={18} /> },
  { page: "users", label: "navUsers", perm: "users.read", icon: <Users size={18} /> },
  { page: "groups", label: "navGroups", perm: "groups.read", icon: <UsersRound size={18} /> },
  { page: "services", label: "navServices", perm: "services.read", icon: <Server size={18} /> },
  { page: "processes", label: "navProcesses", perm: "processes.read", icon: <Activity size={18} /> },
  { page: "terminal", label: "navTerminal", perm: "terminal.use", icon: <TerminalSquare size={18} /> },
  { page: "shares", label: "navShares", perm: "files.share", icon: <Share2 size={18} /> },
  { page: "audit", label: "navAudit", perm: "audit.read", icon: <ScrollText size={18} /> },
  // Settings also hosts the user's own sessions / 2FA, so it is always visible.
  { page: "settings", label: "navSettings", perm: null, icon: <SettingsIcon size={18} /> },
];

const DEMO = [
  { label: "demoAdmin" as MsgKey, username: "admin", password: "admin1234!" },
  { label: "demoOperator" as MsgKey, username: "operator", password: "operator1234!" },
  { label: "demoViewer" as MsgKey, username: "viewer", password: "viewer1234!" },
];

function initialLang(): Lang {
  const stored = localStorage.getItem("slm-lang");
  if (stored === "ko" || stored === "en") return stored;
  return navigator.language.toLowerCase().startsWith("ko") ? "ko" : "en";
}
function initialSkin(): Skin {
  const fromDom = document.documentElement.dataset.skin;
  if (fromDom === "light" || fromDom === "sunset" || fromDom === "dark") return fromDom;
  const s = localStorage.getItem("slm-skin");
  return s === "light" || s === "sunset" ? s : "dark";
}

function Logo() {
  // SUNSET mark: a setting sun carrying the terminal prompt, ringed by an
  // orbit arc with a satellite dot, over a horizon and its reflections.
  return (
    <svg width="30" height="30" viewBox="0 0 64 64" aria-hidden="true" className="logo">
      <rect x="2" y="2" width="60" height="60" rx="14" className="logo-bg" />
      <rect x="5.5" y="5.5" width="53" height="53" rx="11" className="logo-frame" />
      <path d="M14.5 38a17.5 17.5 0 0 1 35 0" className="logo-orbit" />
      <circle cx="43.3" cy="24.6" r="2.3" className="logo-dot" />
      <path d="M20 38a12 12 0 0 1 24 0Z" className="logo-sun" />
      <path d="M28.6 28.8 34 32.6l-5.4 3.8" className="logo-prompt" />
      <path d="M13 38h38" className="logo-horizon" />
      <path d="M22 45h20" className="logo-reflection" />
      <path d="M26.5 51h11" className="logo-reflection dim" />
    </svg>
  );
}

export default function App() {
  // 개인 선택(localStorage)이 없을 때만 config.xml 기본 언어·스킨을 적용합니다.
  const hadStoredLang = useRef(localStorage.getItem("slm-lang") !== null);
  const hadStoredSkin = useRef(localStorage.getItem("slm-skin") !== null);
  const [lang, setLang] = useState<Lang>(initialLang);
  const [skin, setSkin] = useState<Skin>(initialSkin);
  const { toast, confirm, overlay, t } = useToastConfirm(lang);

  const [booting, setBooting] = useState(true);
  const [user, setUser] = useState<ConsoleUser | null>(null);
  const [agent, setAgent] = useState<AgentInfo>({ mode: "demo", ok: false });
  const [settings, setSettings] = useState<SiteSettings>({ siteName: "SUNSET Linux Manager", terminalEnabled: true });
  const [page, setPageState] = useState<Page>(() => pageFromHash() ?? "dashboard");
  const userRef = useRef<ConsoleUser | null>(null);
  userRef.current = user;

  /** Menu navigation pushes a history entry so the browser back button works. */
  const setPage = useCallback((p: Page) => {
    setPageState(p);
    if (pageFromHash() !== p) {
      window.history.pushState(null, "", `#${p}`);
    }
  }, []);

  // Follow back/forward and hash changes made outside the nav (file manager
  // "open terminal here" sets "#/terminal?cwd=…", file path links, …).
  useEffect(() => {
    const sync = () => {
      const p = pageFromHash();
      if (p) { setPageState(p); setSidebarOpen(false); }
    };
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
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

  // config.xml 기본값(사이트 이름·언어·스킨)을 로그인 전에도 반영합니다.
  useEffect(() => {
    let alive = true;
    get<AuthConfig>("/api/auth/config")
      .then((c) => {
        if (!alive) return;
        if (!hadStoredLang.current && (c.defaultLanguage === "ko" || c.defaultLanguage === "en")) {
          setLang(c.defaultLanguage);
        }
        if (!hadStoredSkin.current &&
            (c.defaultSkin === "dark" || c.defaultSkin === "light" || c.defaultSkin === "sunset")) {
          setSkin(c.defaultSkin);
        }
        if (c.siteName) {
          setSettings((prev) => ({ ...prev, siteName: c.siteName as string,
            terminalEnabled: c.terminalEnabled ?? prev.terminalEnabled }));
        }
      })
      .catch(() => { /* 기본값 유지 */ });
    return () => { alive = false; };
  }, []);

  // Session expiry anywhere in the app returns to the login screen.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      if (userRef.current) {
        setUser(null);
        setPwModal(false);
        toast(translate(lang, "sessionExpired"), false);
      }
    });
    return () => setUnauthorizedHandler(null);
  }, [lang, toast]);

  const applyMe = useCallback((me: MeResponse) => {
    setUser(me.user);
    setAgent(me.agent);
    setSettings(me.settings);
    const allowed = (n: (typeof NAV)[number]) =>
      n.perm === null || me.user.permissions.includes(n.perm);
    setPageState((cur) => {
      const curNav = NAV.find((n) => n.page === cur);
      if (curNav && allowed(curNav)) return cur;
      return NAV.find(allowed)?.page ?? "settings";
    });
  }, []);

  const refreshMe = useCallback(async () => {
    applyMe(await get<MeResponse>("/api/auth/me"));
  }, [applyMe]);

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
    (n: (typeof NAV)[number]) => n.perm === null || can(n.perm),
    [can],
  );
  const updateUser = useCallback((patch: Partial<ConsoleUser>) => {
    setUser((u) => (u ? { ...u, ...patch } : u));
  }, []);

  const logout = async () => {
    setUserMenuOpen(false);
    try { await post("/api/auth/logout"); } catch { /* session already gone */ }
    setUser(null);
  };

  const ctx = useMemo(
    () => (user ? {
      lang, skin, t, user, can, agent, settings, setSettings, toast, confirm,
      navigate: setPage, updateUser, refreshMe,
    } : null),
    [lang, skin, t, user, can, agent, settings, toast, confirm, setPage, updateUser, refreshMe],
  );

  if (booting) {
    return <div className="boot"><Logo /><Spinner /></div>;
  }

  if (!user || !ctx) {
    return (
      <>
        <Login
          lang={lang} setLang={setLang} skin={skin} setSkin={setSkin}
          onLogin={refreshMe}
        />
        {overlay}
      </>
    );
  }

  const agentLabel = agent.mode === "host" ? t("agentHost") : agent.mode === "mock" || agent.mode === "demo" ? t("agentDemo") : agent.mode;
  const agentFull = `${agentLabel} · ${agent.ok ? t("agentOk") : t("agentDown")}${agent.version ? ` · v${agent.version}` : ""}`;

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
                aria-current={page === n.page ? "page" : undefined}
                onClick={() => { setPage(n.page); setSidebarOpen(false); }}
              >
                {n.icon}<span>{t(n.label)}</span>
              </button>
            ))}
          </nav>
        </aside>

        <div className="main-col">
          <header className="topbar">
            <button className="icon-btn hamburger" aria-label={t("menu")} onClick={() => setSidebarOpen(true)}>
              <Menu size={20} />
            </button>
            <strong className="topbar-site">{settings.siteName || t("appName")}</strong>
            {/* Agent status lives here only (no duplicate in sidebar/dashboard). */}
            <Badge tone={agent.ok ? "ok" : "err"}>
              <span className={`status-dot ${agent.ok ? "connected" : "error"}`} aria-hidden="true" />
              <span className="agent-badge-text" title={agentFull}>
                {agentLabel} · {agent.ok ? t("agentOk") : t("agentDown")}
              </span>
              <span className="agent-badge-short">{agent.ok ? t("agentOk") : t("agentDown")}</span>
            </Badge>
            <div className="topbar-spacer" />
            <div className="seg" role="group" aria-label={t("language")}>
              <button className={lang === "ko" ? "seg-btn active" : "seg-btn"} aria-pressed={lang === "ko"} onClick={() => setLang("ko")}>KO</button>
              <button className={lang === "en" ? "seg-btn active" : "seg-btn"} aria-pressed={lang === "en"} onClick={() => setLang("en")}>EN</button>
            </div>
            <div className="seg" role="group" aria-label={t("skin")}>
              <button className={skin === "dark" ? "seg-btn active" : "seg-btn"} title={t("skinDark")} aria-label={t("skinDark")} aria-pressed={skin === "dark"} onClick={() => setSkin("dark")}><Moon size={15} /></button>
              <button className={skin === "light" ? "seg-btn active" : "seg-btn"} title={t("skinLight")} aria-label={t("skinLight")} aria-pressed={skin === "light"} onClick={() => setSkin("light")}><Sun size={15} /></button>
              <button className={skin === "sunset" ? "seg-btn active" : "seg-btn"} title={t("skinSunset")} aria-label={t("skinSunset")} aria-pressed={skin === "sunset"} onClick={() => setSkin("sunset")}><Sunset size={15} /></button>
            </div>
            <div className="user-menu-wrap">
              <button
                className="btn user-btn" aria-haspopup="menu" aria-expanded={userMenuOpen}
                onClick={() => setUserMenuOpen(!userMenuOpen)}
                onKeyDown={(e) => { if (e.key === "Escape") setUserMenuOpen(false); }}
              >
                <span className="avatar">{(user.displayName || user.username).slice(0, 1).toUpperCase()}</span>
                <span className="hide-sm user-btn-name">{user.displayName || user.username}</span>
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
                    {/* Password change lives here only (not duplicated in Settings). */}
                    <button role="menuitem" onClick={() => { setUserMenuOpen(false); setPwModal(true); }}>
                      <KeyRound size={15} /> {t("changePassword")}
                    </button>
                    <button role="menuitem" onClick={() => void logout()}>
                      <LogOut size={15} /> {t("logout")}
                    </button>
                  </div>
                </>
              )}
            </div>
          </header>

          <main className="content">
            <ErrorBoundary lang={lang} resetKey={page}>
              {page === "dashboard" && (can("dashboard.read") ? <Dashboard /> : <p className="empty">{t("noPermission")}</p>)}
              {page === "files" && (can("files.read") ? <Files /> : <p className="empty">{t("noPermission")}</p>)}
              {page === "trash" && (can("files.read") ? <TrashPage /> : <p className="empty">{t("noPermission")}</p>)}
              {page === "users" && (can("users.read") ? <UsersPage /> : <p className="empty">{t("noPermission")}</p>)}
              {page === "groups" && (can("groups.read") ? <Groups /> : <p className="empty">{t("noPermission")}</p>)}
              {page === "services" && (can("services.read") ? <Services /> : <p className="empty">{t("noPermission")}</p>)}
              {page === "processes" && (can("processes.read") ? <Processes /> : <p className="empty">{t("noPermission")}</p>)}
              {page === "terminal" && !can("terminal.use") && <p className="empty">{t("noPermission")}</p>}
              {terminalVisited && can("terminal.use") && (
                <div className="terminal-keepalive" hidden={page !== "terminal"}>
                  <Suspense fallback={<Spinner />}><TerminalPage /></Suspense>
                </div>
              )}
              {page === "shares" && (can("files.share") ? <Shares /> : <p className="empty">{t("noPermission")}</p>)}
              {page === "audit" && (can("audit.read") ? <Audit /> : <p className="empty">{t("noPermission")}</p>)}
              {page === "settings" && <Settings />}
            </ErrorBoundary>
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
  const [totp, setTotp] = useState("");
  const [needTotp, setNeedTotp] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [demoMode, setDemoMode] = useState(false);

  // Demo credentials are shown only when the server says demo mode is on.
  useEffect(() => {
    let alive = true;
    get<AuthConfig>("/api/auth/config")
      .then((c) => { if (alive) setDemoMode(Boolean(c.demoMode)); })
      .catch(() => { if (alive) setDemoMode(false); });
    return () => { alive = false; };
  }, []);

  const submit = async (u = username, p = password, code?: string) => {
    if (!u.trim() || !p) { setError(t("required")); return; }
    if (needTotp && !(code ?? totp).trim()) { setError(t("totpCodeHint")); return; }
    setBusy(true);
    setError("");
    try {
      const body: { username: string; password: string; totp?: string } = {
        username: u.trim(), password: p,
      };
      const c = (code ?? totp).trim();
      if (c) body.totp = c;
      await post("/api/auth/login", body);
      await onLogin();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && e.code === "TOTP_REQUIRED") {
        setNeedTotp(true);
        setError("");
      } else if (e instanceof ApiError && e.status === 401 && needTotp) {
        setError(t("totpInvalid"));
      } else if (e instanceof ApiError && e.status === 401) {
        setError(t("loginFailed"));
      } else {
        setError(errText(e, lang));
      }
    } finally { setBusy(false); }
  };

  return (
    <div className="login-wrap">
      <div className="login-tools">
        <div className="seg" role="group" aria-label={t("language")}>
          <button className={lang === "ko" ? "seg-btn active" : "seg-btn"} aria-pressed={lang === "ko"} onClick={() => setLang("ko")}>KO</button>
          <button className={lang === "en" ? "seg-btn active" : "seg-btn"} aria-pressed={lang === "en"} onClick={() => setLang("en")}>EN</button>
        </div>
        <div className="seg" role="group" aria-label={t("skin")}>
          <button className={skin === "dark" ? "seg-btn active" : "seg-btn"} aria-label={t("skinDark")} aria-pressed={skin === "dark"} onClick={() => setSkin("dark")}><Moon size={15} /></button>
          <button className={skin === "light" ? "seg-btn active" : "seg-btn"} aria-label={t("skinLight")} aria-pressed={skin === "light"} onClick={() => setSkin("light")}><Sun size={15} /></button>
          <button className={skin === "sunset" ? "seg-btn active" : "seg-btn"} aria-label={t("skinSunset")} aria-pressed={skin === "sunset"} onClick={() => setSkin("sunset")}><Sunset size={15} /></button>
        </div>
      </div>
      <div className="login-card card">
        <div className="login-brand">
          <Logo />
          <h1>{t("appName")}</h1>
          <p className="muted">{t("appTagline")}</p>
        </div>
        {needTotp ? (
          <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
            <h2 className="login-step-title">{t("totpLoginTitle")}</h2>
            <p className="muted">{t("totpLoginDesc")}</p>
            <Field label={t("totpCode")}>
              <input
                className="input mono totp-input" value={totp} autoFocus
                inputMode="numeric" autoComplete="one-time-code" maxLength={16}
                onChange={(e) => setTotp(e.target.value)}
              />
            </Field>
            {error && <div className="form-error" role="alert">{error}</div>}
            <button type="submit" className="btn primary block" disabled={busy}>
              {busy ? t("loggingIn") : t("verify")}
            </button>
            <button
              type="button" className="btn block login-back"
              onClick={() => { setNeedTotp(false); setTotp(""); setError(""); }}
            >
              {t("backToLogin")}
            </button>
          </form>
        ) : (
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
        )}
        {demoMode && !needTotp && (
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
        )}
      </div>
    </div>
  );
}
