import {
  forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState,
} from "react";
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ClipboardPaste, Copy, Maximize,
  Minimize, Minus, Plus, RotateCcw, Square, TerminalSquare, X,
} from "lucide-react";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { del, errText, post } from "../api";
import { Badge, Empty, copyText, useApp, type Skin } from "../ui";

/**
 * Embedded multi-session terminal.
 *
 * Each tab owns one xterm.js instance and one server session:
 *   POST   /api/terminal/sessions {cwd?, cols, rows} -> {id, username, cwd}
 *   WS     /api/terminal/sessions/:id/ws  (cookie auth, JSON messages)
 *   DELETE /api/terminal/sessions/:id
 * Input/output/resize all travel over the WebSocket; there is no polling,
 * no popup and no iframe — the terminal lives inside this console screen.
 */

type TabStatus = "connecting" | "connected" | "exited" | "error";

interface TabState {
  key: number;
  no: number;
  requestedCwd?: string;
  status: TabStatus;
  username: string | null;
  cwd: string | null;
  exitCode: number | null;
  error: string | null;
}

interface SessionResponse { id: string; username: string; cwd: string }

type ServerMessage =
  | { type: "ready"; username: string; cwd: string }
  | { type: "output"; data: string }
  | { type: "exit"; code: number }
  | { type: "error"; message: string }
  | { type: "pong" };

const THEMES: Record<Skin, ITheme> = {
  dark: {
    background: "#0d1117", foreground: "#e6edf3", cursor: "#f59e0b",
    cursorAccent: "#0d1117", selectionBackground: "rgba(245,158,11,.30)",
    selectionInactiveBackground: "rgba(139,148,158,.28)",
    scrollbarSliderBackground: "rgba(139,148,158,.35)",
    scrollbarSliderHoverBackground: "rgba(139,148,158,.55)",
    scrollbarSliderActiveBackground: "rgba(139,148,158,.75)",
    overviewRulerBorder: "transparent",
    black: "#484f58", red: "#ff7b72", green: "#3fb950", yellow: "#d29922",
    blue: "#58a6ff", magenta: "#bc8cff", cyan: "#39c5cf", white: "#b1bac4",
    brightBlack: "#6e7681", brightRed: "#ffa198", brightGreen: "#56d364",
    brightYellow: "#e3b341", brightBlue: "#79c0ff", brightMagenta: "#d2a8ff",
    brightCyan: "#56d4dd", brightWhite: "#f0f6fc",
  },
  light: {
    background: "#ffffff", foreground: "#1f2328", cursor: "#b45309",
    cursorAccent: "#ffffff", selectionBackground: "rgba(180,83,9,.24)",
    selectionInactiveBackground: "rgba(89,99,110,.22)",
    scrollbarSliderBackground: "rgba(89,99,110,.35)",
    scrollbarSliderHoverBackground: "rgba(89,99,110,.55)",
    scrollbarSliderActiveBackground: "rgba(89,99,110,.75)",
    overviewRulerBorder: "transparent",
    black: "#24292f", red: "#cf222e", green: "#116329", yellow: "#9a6700",
    blue: "#0969da", magenta: "#8250df", cyan: "#1b7c83", white: "#6e7781",
    brightBlack: "#57606a", brightRed: "#a40e26", brightGreen: "#1a7f37",
    brightYellow: "#bf8700", brightBlue: "#218bff", brightMagenta: "#a475f9",
    brightCyan: "#3192aa", brightWhite: "#8c959f",
  },
  sunset: {
    background: "#1c130c", foreground: "#f7ead9", cursor: "#f59e0b",
    cursorAccent: "#1c130c", selectionBackground: "rgba(245,158,11,.32)",
    selectionInactiveBackground: "rgba(196,165,130,.28)",
    scrollbarSliderBackground: "rgba(196,165,130,.35)",
    scrollbarSliderHoverBackground: "rgba(196,165,130,.55)",
    scrollbarSliderActiveBackground: "rgba(196,165,130,.75)",
    overviewRulerBorder: "transparent",
    black: "#4a3421", red: "#fb7185", green: "#a3e635", yellow: "#facc15",
    blue: "#93c5fd", magenta: "#f0abfc", cyan: "#5eead4", white: "#e7d8c3",
    brightBlack: "#8a6d4f", brightRed: "#fda4af", brightGreen: "#bef264",
    brightYellow: "#fde047", brightBlue: "#bfdbfe", brightMagenta: "#f5d0fe",
    brightCyan: "#99f6e4", brightWhite: "#fff7ed",
  },
};

/** Read "#/terminal?cwd=…" (file manager "open terminal here"). */
function terminalHashCwd(): { hasCwd: boolean; cwd?: string } {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const q = raw.indexOf("?");
  if (q < 0 || raw.slice(0, q) !== "terminal") return { hasCwd: false };
  const cwd = new URLSearchParams(raw.slice(q + 1)).get("cwd");
  if (cwd === null) return { hasCwd: false };
  return { hasCwd: true, cwd: cwd || undefined };
}

function baseName(path: string | null | undefined): string | null {
  if (!path) return null;
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return "/";
  return trimmed.split("/").pop() ?? trimmed;
}

interface PaneHandle {
  copy: () => Promise<void>;
  paste: () => Promise<void>;
  end: () => Promise<void>;
  reconnect: () => void;
  focusFit: () => void;
  sendInput: (data: string) => void;
}

export const MAX_TERMINAL_TABS = 8;

const TerminalPane = forwardRef<PaneHandle, {
  tabKey: number;
  initialCwd?: string;
  active: boolean;
  fontSize: number;
  ctrlArmed: boolean;
  onCtrlConsumed: () => void;
  onPatch: (key: number, patch: Partial<TabState>) => void;
}>(function TerminalPane({ tabKey, initialCwd, active, fontSize, ctrlArmed, onCtrlConsumed, onPatch }, ref) {
  const { t, lang, toast, skin } = useApp();
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const statusRef = useRef<TabStatus>("connecting");
  const cwdRef = useRef<string | undefined>(initialCwd);
  const generationRef = useRef(0);
  const pingRef = useRef<number | null>(null);
  const lastSizeRef = useRef<{ cols: number; rows: number } | null>(null);

  // Latest callbacks/values for use inside long-lived socket handlers.
  const tRef = useRef(t); tRef.current = t;
  const langRef = useRef(lang); langRef.current = lang;
  const fontSizeRef = useRef(fontSize); fontSizeRef.current = fontSize;
  const ctrlArmedRef = useRef(ctrlArmed); ctrlArmedRef.current = ctrlArmed;
  const onCtrlConsumedRef = useRef(onCtrlConsumed); onCtrlConsumedRef.current = onCtrlConsumed;
  const toastRef = useRef(toast); toastRef.current = toast;
  const skinRef = useRef(skin); skinRef.current = skin;
  const activeRef = useRef(active); activeRef.current = active;

  const stopPing = useCallback(() => {
    if (pingRef.current !== null) {
      window.clearInterval(pingRef.current);
      pingRef.current = null;
    }
  }, []);

  const sendResize = useCallback((force = false) => {
    const term = termRef.current;
    const ws = wsRef.current;
    if (!term || !ws || ws.readyState !== WebSocket.OPEN) return;
    const last = lastSizeRef.current;
    if (!force && last && last.cols === term.cols && last.rows === term.rows) return;
    lastSizeRef.current = { cols: term.cols, rows: term.rows };
    ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
  }, []);

  /** Fit xterm to its host (when visible) and report the new size. */
  const fitVisible = useCallback(() => {
    const host = hostRef.current;
    const fit = fitRef.current;
    if (!host || !fit || host.clientWidth === 0 || host.clientHeight === 0) return;
    try { fit.fit(); } catch { /* host mid-layout */ }
    sendResize();
  }, [sendResize]);

  const setStatus = useCallback((status: TabStatus, patch: Partial<TabState> = {}) => {
    statusRef.current = status;
    onPatch(tabKey, { status, ...patch });
  }, [onPatch, tabKey]);

  const start = useCallback(async (cwd: string | undefined) => {
    const term = termRef.current;
    if (!term) return;
    const gen = ++generationRef.current;
    stopPing();
    const oldWs = wsRef.current;
    wsRef.current = null;
    oldWs?.close();
    const oldId = sessionIdRef.current;
    sessionIdRef.current = null;
    if (oldId) void del(`/api/terminal/sessions/${encodeURIComponent(oldId)}`).catch(() => undefined);
    lastSizeRef.current = null;
    setStatus("connecting", { exitCode: null, error: null });
    fitVisible();

    try {
      const body: { cwd?: string; cols: number; rows: number } = { cols: term.cols, rows: term.rows };
      if (cwd) body.cwd = cwd;
      const r = await post<SessionResponse>("/api/terminal/sessions", body);
      if (gen !== generationRef.current) {
        // Tab closed / ended / reconnected while creating: drop this session.
        void del(`/api/terminal/sessions/${encodeURIComponent(r.id)}`).catch(() => undefined);
        return;
      }
      sessionIdRef.current = r.id;
      cwdRef.current = r.cwd || cwd;
      onPatch(tabKey, { username: r.username, cwd: r.cwd || cwd || null });

      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(
        `${proto}//${window.location.host}/api/terminal/sessions/${encodeURIComponent(r.id)}/ws`,
      );
      wsRef.current = ws;
      let settled = false; // server sent exit/error; a following close is normal

      ws.onopen = () => {
        if (gen !== generationRef.current) return;
        sendResize(true);
        stopPing();
        pingRef.current = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
        }, 30_000);
      };
      ws.onmessage = (ev) => {
        if (gen !== generationRef.current) return;
        let msg: ServerMessage;
        try { msg = JSON.parse(String(ev.data)) as ServerMessage; } catch { return; }
        const tr = tRef.current;
        switch (msg.type) {
          case "ready":
            cwdRef.current = msg.cwd || cwdRef.current;
            setStatus("connected", { username: msg.username, cwd: msg.cwd || cwd || null });
            fitVisible();
            sendResize(true);
            break;
          case "output":
            term.write(msg.data);
            break;
          case "exit":
            settled = true;
            stopPing();
            sessionIdRef.current = null;
            setStatus("exited", { exitCode: msg.code });
            term.writeln(`\r\n[${tr("sessionEnded")} · ${tr("terminalExitCode", { code: msg.code })}]`);
            break;
          case "error":
            settled = true;
            stopPing();
            sessionIdRef.current = null;
            setStatus("error", { error: msg.message });
            term.writeln(`\r\n[${msg.message}]`);
            break;
          case "pong":
            break;
        }
      };
      ws.onclose = () => {
        if (gen !== generationRef.current) return;
        stopPing();
        if (settled) return;
        if (statusRef.current === "connecting" || statusRef.current === "connected") {
          sessionIdRef.current = null;
          setStatus("error", { error: tRef.current("terminalConnectionClosed") });
          term.writeln(`\r\n[${tRef.current("terminalConnectionClosed")}]`);
        }
      };
      // onerror is always followed by onclose, which reports the failure.
      ws.onerror = () => undefined;
    } catch (e) {
      if (gen !== generationRef.current) return;
      setStatus("error", { error: errText(e, langRef.current) });
      term.writeln(`\r\n[${errText(e, langRef.current)}]`);
      toastRef.current(errText(e, langRef.current), false);
    }
  }, [fitVisible, onPatch, sendResize, setStatus, stopPing, tabKey]);

  const copySelection = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    const selection = term.getSelection();
    if (!selection) {
      toastRef.current(tRef.current("terminalNoSelection"), false);
      term.focus();
      return;
    }
    const ok = await copyText(selection);
    toastRef.current(ok ? tRef.current("copied") : tRef.current("copyFailed"), ok);
    term.focus();
  }, []);

  const pasteClipboard = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    if (statusRef.current !== "connected") {
      toastRef.current(tRef.current("terminalNotConnected"), false);
      return;
    }
    try {
      if (!navigator.clipboard?.readText) throw new Error("clipboard unavailable");
      const text = await navigator.clipboard.readText();
      // term.paste honours bracketed-paste mode and flows through onData.
      if (text) term.paste(text);
    } catch {
      toastRef.current(tRef.current("terminalPasteFailed"), false);
    }
    term.focus();
  }, []);

  const copyRef = useRef(copySelection); copyRef.current = copySelection;
  const pasteRef = useRef(pasteClipboard); pasteRef.current = pasteClipboard;

  const end = useCallback(async () => {
    const term = termRef.current;
    generationRef.current++;
    stopPing();
    const ws = wsRef.current;
    wsRef.current = null;
    ws?.close();
    const id = sessionIdRef.current;
    sessionIdRef.current = null;
    setStatus("exited", { exitCode: null });
    if (id) {
      try { await del(`/api/terminal/sessions/${encodeURIComponent(id)}`); }
      catch { /* already gone */ }
    }
    term?.writeln(`\r\n[${tRef.current("sessionEnded")}]`);
    toastRef.current(tRef.current("sessionEnded"));
  }, [setStatus, stopPing]);

  const reconnect = useCallback(() => {
    const term = termRef.current;
    term?.writeln(`\r\n[${tRef.current("terminalReconnect")}…]`);
    void start(cwdRef.current ?? initialCwd);
    term?.focus();
  }, [initialCwd, start]);

  const focusFit = useCallback(() => {
    requestAnimationFrame(() => {
      fitVisible();
      termRef.current?.focus();
    });
  }, [fitVisible]);

  const sendInput = useCallback((data: string) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "input", data }));
    }
    termRef.current?.focus();
  }, []);

  useImperativeHandle(ref, () => ({
    copy: copySelection,
    paste: pasteClipboard,
    end,
    reconnect,
    focusFit,
    sendInput,
  }));

  // Skin changes re-theme the live terminal without touching the session.
  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = THEMES[skin];
  }, [skin]);

  // Font size applies live to every tab and is persisted by the page.
  useEffect(() => {
    const term = termRef.current;
    if (term && term.options.fontSize !== fontSize) {
      term.options.fontSize = fontSize;
      fitVisible();
    }
  }, [fontSize, fitVisible]);

  // Becoming the active tab: refit (hidden hosts have no size) and focus.
  useEffect(() => {
    if (active) focusFit();
  }, [active, focusFit]);

  // Create the xterm instance and its session once per tab.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Noto Sans Mono', monospace",
      fontSize: fontSizeRef.current,
      lineHeight: 1.25,
      scrollback: 5000,
      theme: THEMES[skinRef.current],
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    fitVisible();

    const dataSub = term.onData((data) => {
      let out = data;
      // Mobile key bar: an armed Ctrl turns the next typed character into
      // its control code (e.g. Ctrl then "c" sends ^C).
      if (ctrlArmedRef.current && data.length > 0) {
        const code = data[0].toUpperCase().charCodeAt(0);
        if (code >= 64 && code <= 95) out = String.fromCharCode(code - 64) + data.slice(1);
        onCtrlConsumedRef.current();
      }
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data: out }));
      }
    });

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown" || !(e.ctrlKey || e.metaKey) || !e.shiftKey) return true;
      const key = e.key.toLowerCase();
      if (key === "c") { void copyRef.current(); return false; }
      if (key === "v") { void pasteRef.current(); return false; }
      return true;
    });

    // Covers window resize, sidebar/layout changes, fullscreen and the
    // keep-alive show/hide when switching console menus.
    let wasVisible = host.clientWidth > 0 && host.clientHeight > 0;
    const ro = new ResizeObserver(() => {
      const visible = host.clientWidth > 0 && host.clientHeight > 0;
      if (visible) {
        fitVisible();
        if (!wasVisible && activeRef.current) term.focus();
      }
      wasVisible = visible;
    });
    ro.observe(host);

    void start(initialCwd);

    return () => {
      generationRef.current++;
      stopPing();
      const ws = wsRef.current;
      wsRef.current = null;
      ws?.close();
      const id = sessionIdRef.current;
      sessionIdRef.current = null;
      if (id) void del(`/api/terminal/sessions/${encodeURIComponent(id)}`).catch(() => undefined);
      ro.disconnect();
      dataSub.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // initialCwd is fixed for the life of a tab; start is stable per tab.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [start]);

  return <div ref={hostRef} className="terminal-host" hidden={!active} />;
});

export default function TerminalPage() {
  const { t, settings, user, toast, confirm } = useApp();
  const counterRef = useRef(1);
  const [tabs, setTabs] = useState<TabState[]>(() => {
    const { cwd } = terminalHashCwd();
    return [{
      key: 1, no: 1, requestedCwd: cwd, status: "connecting",
      username: null, cwd: cwd ?? null, exitCode: null, error: null,
    }];
  });
  const [activeKey, setActiveKey] = useState<number | null>(1);
  const tabsRef = useRef<TabState[]>(tabs);
  tabsRef.current = tabs;
  const paneRefs = useRef(new Map<number, PaneHandle>());
  const shellRef = useRef<HTMLDivElement>(null);
  const tabbarRef = useRef<HTMLDivElement>(null);
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const [fontSize, setFontSize] = useState<number>(() => {
    const saved = Number(localStorage.getItem("slm-terminal-font-size"));
    return Number.isFinite(saved) && saved >= 10 && saved <= 22 ? saved : 14;
  });
  const [ctrlArmed, setCtrlArmed] = useState(false);
  useEffect(() => {
    localStorage.setItem("slm-terminal-font-size", String(fontSize));
  }, [fontSize]);
  const [cssFullscreen, setCssFullscreen] = useState(false);
  const lastHashRef = useRef(window.location.hash);

  const activeTab = tabs.find((tab) => tab.key === activeKey) ?? null;
  const fullscreen = nativeFullscreen || cssFullscreen;

  const onPatch = useCallback((key: number, patch: Partial<TabState>) => {
    setTabs((prev) => prev.map((tab) => (tab.key === key ? { ...tab, ...patch } : tab)));
  }, []);

  const addTab = useCallback((cwd?: string) => {
    if (tabsRef.current.length >= MAX_TERMINAL_TABS) {
      toast(t("terminalTabLimit", { n: MAX_TERMINAL_TABS }), false);
      return;
    }
    const key = ++counterRef.current;
    setTabs((prev) => [...prev, {
      key, no: key, requestedCwd: cwd, status: "connecting",
      username: null, cwd: cwd ?? null, exitCode: null, error: null,
    }]);
    setActiveKey(key);
  }, [t, toast]);

  const closeTab = async (key: number) => {
    const tab = tabs.find((x) => x.key === key);
    if (tab && (tab.status === "connected" || tab.status === "connecting")) {
      if (!(await confirm(t("terminalCloseTabQ"), t("terminalEndDesc")))) return;
    }
    const idx = tabs.findIndex((x) => x.key === key);
    const next = tabs.filter((tab) => tab.key !== key);
    setTabs(next);
    if (activeKey === key) {
      setActiveKey(next.length === 0 ? null : next[Math.min(idx, next.length - 1)].key);
    }
  };

  // "Open terminal here" while this screen is already mounted (keep-alive):
  // a hash change to #/terminal?cwd=… opens a new tab at that folder.
  useEffect(() => {
    const onHashChange = () => {
      if (window.location.hash === lastHashRef.current) return;
      lastHashRef.current = window.location.hash;
      const { hasCwd, cwd } = terminalHashCwd();
      if (hasCwd) addTab(cwd);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [addTab]);

  useEffect(() => {
    const onChange = () => setNativeFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  useEffect(() => {
    if (!cssFullscreen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setCssFullscreen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cssFullscreen]);

  useEffect(() => {
    const reveal = () => tabbarRef.current?.querySelector(".terminal-tab.active")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [activeKey, tabs.length]);

  // Refit after entering/leaving either fullscreen mode.
  useEffect(() => {
    if (activeKey !== null) paneRefs.current.get(activeKey)?.focusFit();
  }, [fullscreen, activeKey]);

  const toggleFullscreen = useCallback(async () => {
    if (cssFullscreen) { setCssFullscreen(false); return; }
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (shellRef.current) await shellRef.current.requestFullscreen();
    } catch {
      // Fullscreen API unavailable/blocked: fall back to a CSS overlay.
      setCssFullscreen(true);
    }
  }, [cssFullscreen]);

  const activePane = () => (activeKey !== null ? paneRefs.current.get(activeKey) : undefined);

  if (!settings.terminalEnabled) {
    return (
      <section>
        <div className="page-head"><h1>{t("terminalTitle")}</h1></div>
        <Empty text={t("terminalDisabled")} />
      </section>
    );
  }
  if (!user.linuxUsername) {
    return (
      <section>
        <div className="page-head"><h1>{t("terminalTitle")}</h1></div>
        <Empty text={t("terminalNoLinuxUser")} />
      </section>
    );
  }

  const statusBadge = (tab: TabState) => {
    switch (tab.status) {
      case "connected": return <Badge tone="ok">{t("connected")}</Badge>;
      case "connecting": return <Badge tone="warn">{t("connecting")}</Badge>;
      case "exited": return <Badge>{t("terminalExited")}</Badge>;
      case "error": return <Badge tone="err">{t("terminalError")}</Badge>;
    }
  };

  return (
    <section>
      <div className="page-head">
        <h1>{t("terminalTitle")}</h1>
      </div>
      <p className="muted terminal-meta">
        <TerminalSquare size={15} />
        <span>{t("terminalAs", { name: activeTab?.username ?? user.linuxUsername })}</span>
        {activeTab?.cwd && <span className="mono">{t("terminalCwd", { path: activeTab.cwd })}</span>}
        <span>{t("terminalHint")}</span>
      </p>

      <div ref={shellRef} className={`terminal-shell card${cssFullscreen ? " fs-fallback" : ""}`}>
        <div className="terminal-toolbar">
          {activeTab ? statusBadge(activeTab) : <Badge>{t("disconnected")}</Badge>}
          {activeTab?.cwd && (
            <span className="terminal-cwd" title={activeTab.cwd}>{activeTab.cwd}</span>
          )}
          {activeTab?.status === "exited" && activeTab.exitCode !== null && (
            <span className="muted small">{t("terminalExitCode", { code: activeTab.exitCode })}</span>
          )}
          {activeTab?.status === "error" && activeTab.error && (
            <span className="text-err small break">{activeTab.error}</span>
          )}
          <div className="terminal-toolbar-spacer" />
          <button
            className="btn sm" disabled={!activeTab} title={t("terminalCopyHint")}
            onClick={() => void activePane()?.copy()}
          >
            <Copy size={15} /> <span>{t("copy")}</span>
          </button>
          <button
            className="btn sm" disabled={activeTab?.status !== "connected"}
            title={t("terminalPasteHint")}
            onClick={() => void activePane()?.paste()}
          >
            <ClipboardPaste size={15} /> <span>{t("paste")}</span>
          </button>
          <button
            className="btn sm"
            disabled={!activeTab || activeTab.status === "connecting" || activeTab.status === "connected"}
            onClick={() => activePane()?.reconnect()}
          >
            <RotateCcw size={15} /> {t("terminalReconnect")}
          </button>
          <button
            className="btn sm danger-ghost"
            disabled={!activeTab || activeTab.status === "exited" || activeTab.status === "error"}
            onClick={async () => {
              if (await confirm(t("terminalEndQ"), t("terminalEndDesc"))) {
                await activePane()?.end();
              }
            }}
          >
            <Square size={15} /> {t("endSession")}
          </button>
          <span className="terminal-font-label muted small">{t("terminalFontSize")}</span>
          <span className="seg" role="group" aria-label={t("terminalFontSize")}>
            <button
              className="seg-btn" aria-label={t("terminalFontSmaller")} title={t("terminalFontSmaller")}
              disabled={fontSize <= 10}
              onClick={() => setFontSize((v) => Math.max(10, v - 1))}
            ><Minus size={14} /></button>
            <span className="seg-value" aria-label={`${t("terminalFontSize")} ${fontSize}`}>{fontSize}px</span>
            <button
              className="seg-btn" aria-label={t("terminalFontLarger")} title={t("terminalFontLarger")}
              disabled={fontSize >= 22}
              onClick={() => setFontSize((v) => Math.min(22, v + 1))}
            ><Plus size={14} /></button>
          </span>
          <button
            className="btn sm"
            title={fullscreen ? t("terminalExitFullscreen") : t("terminalFullscreen")}
            aria-label={fullscreen ? t("terminalExitFullscreen") : t("terminalFullscreen")}
            onClick={() => void toggleFullscreen()}
          >
            {fullscreen ? <Minimize size={15} /> : <Maximize size={15} />}
            <span>
              {fullscreen ? t("terminalExitFullscreen") : t("terminalFullscreen")}
            </span>
          </button>
        </div>

        <div className="terminal-tabbar" ref={tabbarRef}>
          <div className="terminal-tabs" role="tablist" aria-label={t("terminalTitle")}>
            {tabs.map((tab) => {
              const label = baseName(tab.cwd) ?? t("terminalTab", { n: tab.no });
              return (
                <div
                  key={tab.key}
                  className={`terminal-tab${tab.key === activeKey ? " active" : ""}`}
                  title={tab.cwd ?? label}
                >
                  <button
                    className="terminal-tab-main" role="tab"
                    aria-selected={tab.key === activeKey}
                    onClick={() => setActiveKey(tab.key)}
                  >
                    <span className={`status-dot ${tab.status}`} aria-hidden="true" />
                    <span className="terminal-tab-label">{label}</span>
                  </button>
                  <button
                    className="terminal-tab-close" aria-label={t("terminalCloseTab")}
                    title={t("terminalCloseTab")}
                    onClick={() => void closeTab(tab.key)}
                  >
                    <X size={14} />
                  </button>
                </div>
              );
            })}
          </div>
          <button
            className="btn sm terminal-add-tab" onClick={() => addTab()}
            disabled={tabs.length >= MAX_TERMINAL_TABS}
            title={tabs.length >= MAX_TERMINAL_TABS ? t("terminalTabLimit", { n: MAX_TERMINAL_TABS }) : undefined}
          >
            <Plus size={15} /> {t("terminalNewTab")}
          </button>
        </div>

        <div className="terminal-panes">
          {tabs.length === 0 ? (
            <div className="terminal-empty">
              <Empty text={t("terminalEmpty")} />
              <button className="btn primary" onClick={() => addTab()}>
                <Plus size={15} /> {t("startSession")}
              </button>
            </div>
          ) : tabs.map((tab) => (
            <TerminalPane
              key={tab.key}
              ref={(handle) => {
                if (handle) paneRefs.current.set(tab.key, handle);
                else paneRefs.current.delete(tab.key);
              }}
              tabKey={tab.key}
              initialCwd={tab.requestedCwd}
              active={tab.key === activeKey}
              fontSize={fontSize}
              ctrlArmed={ctrlArmed && tab.key === activeKey}
              onCtrlConsumed={() => setCtrlArmed(false)}
              onPatch={onPatch}
            />
          ))}
        </div>

        <div className="terminal-keybar" role="group" aria-label={t("terminalKeys")}>
          <button className="key-btn" aria-label={t("keyEsc")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => activePane()?.sendInput("\x1b")}>{t("keyEsc")}</button>
          <button className="key-btn" aria-label={t("keyTab")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => activePane()?.sendInput("\t")}>{t("keyTab")}</button>
          <button
            className={`key-btn ${ctrlArmed ? "armed" : ""}`} aria-label={t("keyCtrl")}
            aria-pressed={ctrlArmed}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => { setCtrlArmed(!ctrlArmed); activePane()?.focusFit(); }}
          >{t("keyCtrl")}</button>
          <button className="key-btn" aria-label={t("keyCtrlC")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => activePane()?.sendInput("\x03")}>^C</button>
          <button className="key-btn" aria-label={t("keyLeft")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => activePane()?.sendInput("\x1b[D")}><ArrowLeft size={16} /></button>
          <button className="key-btn" aria-label={t("keyUp")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => activePane()?.sendInput("\x1b[A")}><ArrowUp size={16} /></button>
          <button className="key-btn" aria-label={t("keyDown")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => activePane()?.sendInput("\x1b[B")}><ArrowDown size={16} /></button>
          <button className="key-btn" aria-label={t("keyRight")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => activePane()?.sendInput("\x1b[C")}><ArrowRight size={16} /></button>
        </div>
      </div>
    </section>
  );
}
