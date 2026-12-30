import { createAgent, listenAgent } from "./app.js";
import { HostBackend } from "./host.js";
import { MockBackend } from "./mock-store.js";

async function main(): Promise<void> {
  const mode = process.env.AGENT_MODE === "host" ? "host" : "mock";
  const socketPath = process.env.AGENT_SOCKET ?? "/tmp/slm-agent.sock";
  const tcpPortRaw = process.env.AGENT_TCP_PORT;
  const tcpPort = tcpPortRaw ? Number(tcpPortRaw) : undefined;

  let token = process.env.AGENT_TOKEN;
  if (!token) {
    if (mode === "host") {
      console.error(
        "[agent] AGENT_MODE=host에서는 AGENT_TOKEN 환경변수가 필수입니다. 토큰 없이 특권 에이전트를 열 수 없습니다.",
      );
      process.exit(1);
    }
    token = "dev-token";
    console.warn("[agent] AGENT_TOKEN이 없어 개발용 기본 토큰을 사용합니다. 운영에서는 반드시 설정하세요.");
  }

  const backend =
    mode === "host"
      ? new HostBackend()
      : new MockBackend(process.env.AGENT_STATE_FILE ?? "./data/agent-state.json");

  const handle = createAgent({
    backend,
    token,
    terminalCwd: process.env.AGENT_TERMINAL_CWD,
    maxTerminals: process.env.AGENT_MAX_TERMINALS
      ? Number(process.env.AGENT_MAX_TERMINALS)
      : undefined,
  });

  const listening = await listenAgent(handle, {
    socketPath: process.env.AGENT_SOCKET === "" ? undefined : socketPath,
    tcpPort,
  });
  console.log(
    `[agent] SUNSET Linux Manager 에이전트 시작 (mode=${mode}` +
      `${listening.socketPath ? `, socket=${listening.socketPath}` : ""}` +
      `${listening.tcpPort ? `, tcp=127.0.0.1:${listening.tcpPort}` : ""})`,
  );

  const shutdown = (): void => {
    void listening.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err: unknown) => {
  console.error(`[agent] 시작 실패: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
