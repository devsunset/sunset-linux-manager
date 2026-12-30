import { pathToFileURL } from "node:url";
import { createAgent, listenAgent } from "./app.js";
import { HostBackend } from "./host.js";
import { MockBackend } from "./mock-store.js";

/**
 * 기동 정책 검사. 테스트 가능하도록 순수 함수로 분리한다.
 * - host 모드: root가 아니면 거부(사용자 uid 강등/계정 관리 불가).
 * - mock 모드: root 실행 거부(터미널 셸이 에이전트 권한= root가 되는 jail 우회 방지).
 *   개발용으로 AGENT_ALLOW_ROOT=1을 명시한 경우만 경고와 함께 허용한다.
 * - 토큰: 모든 모드에서 필수. host 모드에서는 기본/짧은 토큰 거부.
 */
export function checkAgentStartup(input: {
  mode: "mock" | "host";
  uid: number | undefined;
  allowRoot: string | undefined;
  token: string | undefined;
}): { ok: true; warning?: string } | { ok: false; message: string } {
  if (!input.token) {
    return {
      ok: false,
      message:
        "[agent] AGENT_TOKEN 환경변수가 필수입니다. 설치 시 생성한 무작위 토큰을 설정하세요.",
    };
  }
  if (input.mode === "host") {
    if (input.token === "dev-token" || input.token.length < 16) {
      return {
        ok: false,
        message: "[agent] host 모드에서는 AGENT_TOKEN이 16자 이상의 무작위 값이어야 합니다.",
      };
    }
    if (input.uid !== undefined && input.uid !== 0) {
      return {
        ok: false,
        message:
          "[agent] host 모드 에이전트는 root로 실행해야 합니다(계정 관리와 터미널 uid 강등에 필요합니다). " +
          "비특권으로 실행하려면 AGENT_MODE=mock을 사용하세요.",
      };
    }
    return { ok: true };
  }
  if (input.uid === 0) {
    if (input.allowRoot === "1") {
      return {
        ok: true,
        warning:
          "[agent] 경고: AGENT_ALLOW_ROOT=1 로 mock 에이전트의 root 실행을 허용했습니다. " +
          "mock 터미널 셸이 root 권한으로 열리므로 개발 환경에서만 사용하세요.",
      };
    }
    return {
      ok: false,
      message:
        "[agent] mock 모드 에이전트는 root로 실행할 수 없습니다(mock 터미널이 root 셸이 됩니다). " +
        "비특권 계정으로 실행하거나, 개발 환경에서 꼭 필요하면 AGENT_ALLOW_ROOT=1 을 설정하세요.",
    };
  }
  return { ok: true };
}

async function main(): Promise<void> {
  const mode = process.env.AGENT_MODE === "host" ? "host" : "mock";
  const socketPath = process.env.AGENT_SOCKET ?? "/tmp/slm-agent.sock";
  const tcpPortRaw = process.env.AGENT_TCP_PORT;
  const tcpPort = tcpPortRaw ? Number(tcpPortRaw) : undefined;
  if (tcpPort !== undefined && (!Number.isInteger(tcpPort) || tcpPort < 0 || tcpPort > 65535)) {
    console.error(`[agent] AGENT_TCP_PORT 값이 올바르지 않습니다: "${tcpPortRaw}"`);
    process.exit(1);
  }
  const maxTerminalsRaw = process.env.AGENT_MAX_TERMINALS;
  const maxTerminals = maxTerminalsRaw ? Number(maxTerminalsRaw) : undefined;
  if (
    maxTerminals !== undefined &&
    (!Number.isInteger(maxTerminals) || maxTerminals < 1 || maxTerminals > 500)
  ) {
    console.error(`[agent] AGENT_MAX_TERMINALS 값이 올바르지 않습니다: "${maxTerminalsRaw}"`);
    process.exit(1);
  }

  const token = process.env.AGENT_TOKEN;
  const policy = checkAgentStartup({
    mode,
    uid: typeof process.getuid === "function" ? process.getuid() : undefined,
    allowRoot: process.env.AGENT_ALLOW_ROOT,
    token,
  });
  if (!policy.ok) {
    console.error(policy.message);
    process.exit(1);
  }
  if (policy.warning) console.warn(policy.warning);

  const backend =
    mode === "host"
      ? new HostBackend()
      : new MockBackend(process.env.AGENT_STATE_FILE ?? "./data/agent-state.json");

  const handle = createAgent({
    backend,
    token: token as string,
    terminalCwd: process.env.AGENT_TERMINAL_CWD,
    maxTerminals,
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

const isMainModule =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMainModule) {
  main().catch((err: unknown) => {
    console.error(`[agent] 시작 실패: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
