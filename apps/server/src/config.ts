import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ServerConfig {
  port: number;
  host: string;
  dataDir: string;
  filesRoot: string;
  agentSocket: string;
  agentTcpUrl?: string;
  agentToken: string;
  adminUsername: string;
  adminPassword: string;
  sessionHours: number;
  seedDemo: boolean;
  consoleDist: string;
  bcryptRounds: number;
  logger: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const dataDir = resolve(env.DATA_DIR ?? "./data");
  const here = fileURLToPath(new URL(".", import.meta.url));
  return {
    port: Number(env.SERVER_PORT ?? "3300"),
    host: env.SERVER_HOST ?? "0.0.0.0",
    dataDir,
    filesRoot: env.FILES_ROOT ? resolve(env.FILES_ROOT) : join(dataDir, "files"),
    agentSocket: env.AGENT_SOCKET ?? "/tmp/slm-agent.sock",
    agentTcpUrl: env.AGENT_TCP_URL || undefined,
    agentToken: env.AGENT_TOKEN ?? "dev-token",
    adminUsername: env.ADMIN_USERNAME ?? "admin",
    adminPassword: env.ADMIN_PASSWORD ?? "admin1234!",
    sessionHours: Number(env.SESSION_HOURS ?? "12"),
    seedDemo: env.SEED_DEMO !== "0",
    consoleDist: env.CONSOLE_DIST
      ? resolve(env.CONSOLE_DIST)
      : resolve(here, "../../console/dist"),
    bcryptRounds: Number(env.BCRYPT_ROUNDS ?? "10"),
    logger: env.LOG_LEVEL !== "silent",
  };
}

/**
 * root 실행 거부 정책 (docs/security.md 원칙 1).
 * 웹/API는 비특권 전용 계정으로만 실행한다. ALLOW_ROOT=1은 개발용 예외이며 경고를 남긴다.
 */
export function checkRootPolicy(input: {
  uid: number | undefined;
  allowRoot: string | undefined;
}): { ok: true; warning?: string } | { ok: false; message: string } {
  if (input.uid !== 0) return { ok: true };
  if (input.allowRoot === "1") {
    return {
      ok: true,
      warning:
        "[server] 경고: ALLOW_ROOT=1 로 root 실행을 허용했습니다. 개발 환경에서만 사용하세요. 운영에서는 비특권 전용 계정으로 실행해야 합니다.",
    };
  }
  return {
    ok: false,
    message:
      "[server] 오류: SUNSET Linux Manager 서버는 root로 실행할 수 없습니다. " +
      "웹/API는 비특권 전용 계정으로 실행하고, root 작업은 특권 에이전트만 수행합니다. " +
      "개발 환경에서 꼭 필요하면 ALLOW_ROOT=1 을 설정하세요.",
  };
}
