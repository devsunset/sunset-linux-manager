import { useCallback, useEffect, useRef, useState } from "react";
import { Play, Square, TerminalSquare } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { del, errMsg, get, post, qs } from "../api";
import { Badge, Empty, useApp } from "../ui";

type Status = "idle" | "connecting" | "connected";

export default function TerminalPage() {
  const { t, toast, settings, user } = useApp();
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const sessionRef = useRef<string | null>(null);
  const sinceRef = useRef(0);
  const pollRef = useRef<number | null>(null);
  const inputQueue = useRef<Promise<unknown>>(Promise.resolve());
  const [status, setStatus] = useState<Status>("idle");
  const [sessionUser, setSessionUser] = useState<string | null>(null);

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const endSession = useCallback(async (notify: boolean) => {
    stopPolling();
    const id = sessionRef.current;
    sessionRef.current = null;
    setStatus("idle");
    setSessionUser(null);
    if (id) {
      try { await del(`/api/terminal/sessions/${encodeURIComponent(id)}`); }
      catch { /* already gone */ }
      if (notify) {
        termRef.current?.writeln(`\r\n[${t("sessionEnded")}]`);
        toast(t("sessionEnded"));
      }
    }
  }, [stopPolling, t, toast]);

  // Create the xterm instance once.
  useEffect(() => {
    if (!hostRef.current) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 14,
      theme: { background: "#0d1117", foreground: "#e6edf3", cursor: "#f59e0b" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(hostRef.current);
    fit.fit();
    requestAnimationFrame(() => { try { fit.fit(); } catch { /* noop */ } });
    termRef.current = term;

    const onResize = () => { try { fit.fit(); } catch { /* hidden */ } };
    window.addEventListener("resize", onResize);

    const sub = term.onData((data) => {
      const id = sessionRef.current;
      if (!id) return;
      // Serialize input posts so keystroke order is preserved.
      inputQueue.current = inputQueue.current
        .then(() => post(`/api/terminal/sessions/${encodeURIComponent(id)}/input`, { data }))
        .catch(() => undefined);
    });

    return () => {
      window.removeEventListener("resize", onResize);
      sub.dispose();
      stopPolling();
      const id = sessionRef.current;
      sessionRef.current = null;
      if (id) void del(`/api/terminal/sessions/${encodeURIComponent(id)}`).catch(() => undefined);
      term.dispose();
      termRef.current = null;
    };
  }, [stopPolling]);

  const start = async () => {
    setStatus("connecting");
    try {
      const r = await post<{ id: string; username: string }>("/api/terminal/sessions");
      sessionRef.current = r.id;
      sinceRef.current = 0;
      setSessionUser(r.username);
      setStatus("connected");
      termRef.current?.clear();
      termRef.current?.focus();
      stopPolling();
      pollRef.current = window.setInterval(async () => {
        const id = sessionRef.current;
        if (!id) return;
        try {
          const out = await get<{ data: string; next: number; alive: boolean }>(
            `/api/terminal/sessions/${encodeURIComponent(id)}/output${qs({ since: sinceRef.current })}`,
          );
          if (out.data) termRef.current?.write(out.data);
          sinceRef.current = out.next;
          if (!out.alive) void endSession(true);
        } catch {
          void endSession(true);
        }
      }, 300);
    } catch (e) {
      setStatus("idle");
      toast(errMsg(e), false);
    }
  };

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

  return (
    <section>
      <div className="page-head">
        <h1>{t("terminalTitle")}</h1>
        <div className="head-actions">
          <Badge tone={status === "connected" ? "ok" : status === "connecting" ? "warn" : "err"}>
            {status === "connected" ? t("connected") : status === "connecting" ? t("connecting") : t("disconnected")}
          </Badge>
          {status === "idle" ? (
            <button className="btn primary" onClick={() => void start()}>
              <Play size={15} /> {t("startSession")}
            </button>
          ) : (
            <button className="btn danger" onClick={() => void endSession(true)} disabled={status === "connecting"}>
              <Square size={15} /> {t("endSession")}
            </button>
          )}
        </div>
      </div>
      <p className="muted terminal-meta">
        <TerminalSquare size={15} /> {t("terminalAs", { name: sessionUser ?? user.linuxUsername })}
        {" · "}{t("terminalHint")}
      </p>
      <div className="terminal-card card">
        <div ref={hostRef} className="terminal-host" />
      </div>
    </section>
  );
}
