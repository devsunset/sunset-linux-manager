import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hasControlChars, LINUX_NAME_PATTERN } from "@sunset-linux/shared";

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
  /** 데모 모드 여부. 생략하면 seedDemo와 같다. /api/auth/config로 노출된다. */
  demoMode?: boolean;
  /** 세션 쿠키 Secure 강제. 생략하면 HTTPS 요청에서만 자동으로 붙는다. */
  cookieSecure?: boolean;
  /** 역방향 프록시(X-Forwarded-*) 신뢰 여부. 기본 false. */
  trustProxy?: boolean;
  /** 업로드 1건 상한 바이트. 기본 100MiB. */
  maxUploadBytes?: number;
  /** 계정 파일 범위 쿼터 바이트. 0이면 무제한. 기본 2GiB. 설정 화면 값이 우선한다. */
  uploadQuotaBytes?: number;
  /** zip 해제 전개 상한 바이트. 기본 1GiB. */
  unzipMaxBytes?: number;
  /** 감사 로그 보존 일수. 0이면 영구 보존. 기본 365일. */
  auditRetentionDays?: number;
  /** TOTP 비밀 암호화 키(base64 32바이트). 없으면 DB 파일 권한(0600)에 의존해 평문 저장. */
  secretEncryptionKey?: string;
}

export const DEFAULT_ADMIN_PASSWORD = "admin1234!";
export const DEFAULT_AGENT_TOKEN = "dev-token";
export const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const DEFAULT_UPLOAD_QUOTA_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_UNZIP_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * boolean 환경변수 명시 파싱.
 * "false"/"0"/"no"/"off"는 false, "true"/"1"/"yes"/"on"은 true.
 * 그 외 값은 조용히 true로 해석하지 않고 기동을 거부한다.
 * (과거 SEED_DEMO=false가 데모 계정을 끄지 못하던 결함의 재발 방지)
 */
export function parseBooleanEnv(
  name: string,
  value: string | undefined,
  defaultValue: boolean,
): boolean {
  if (value === undefined || value === "") return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(
    `[server] 환경변수 ${name} 값이 올바르지 않습니다: "${value}" (true/false 중 하나여야 합니다)`,
  );
}

function parseIntEnv(
  name: string,
  value: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value === "") return defaultValue;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(
      `[server] 환경변수 ${name} 값이 올바르지 않습니다: "${value}" (${min}~${max} 정수여야 합니다)`,
    );
  }
  return parsed;
}

/** 에이전트 TCP는 loopback만 허용한다(토큰이 평문으로 나가는 구간). */
export function assertLoopbackAgentUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`[server] AGENT_TCP_URL 형식이 올바르지 않습니다: "${rawUrl}"`);
  }
  const host = url.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
    throw new Error(
      "[server] AGENT_TCP_URL은 loopback(127.0.0.1/localhost/::1)만 허용합니다. 원격 에이전트 연결은 지원하지 않습니다.",
    );
  }
  if (url.protocol !== "http:") {
    throw new Error("[server] AGENT_TCP_URL은 http:// loopback 주소여야 합니다.");
  }
  return url;
}

/**
 * 운영 모드(데모 아님) 안전 검사.
 * 기본 관리자 비밀번호/기본 에이전트 토큰으로는 기동하지 않는다.
 * 설치 스크립트(full-setup)가 생성한 값을 환경변수로 주입해야 한다.
 */
export function assertProductionSecrets(config: {
  seedDemo: boolean;
  demoMode?: boolean;
  adminPassword: string;
  agentToken: string;
}): void {
  const demoMode = config.demoMode ?? config.seedDemo;
  if (demoMode) return;
  if (!config.adminPassword || config.adminPassword === DEFAULT_ADMIN_PASSWORD) {
    throw new Error(
      "[server] 운영 모드에서는 기본 관리자 비밀번호로 기동할 수 없습니다. " +
        "ADMIN_PASSWORD에 설치 시 생성한 강한 비밀번호를 설정하세요. " +
        "데모로 실행하려면 SEED_DEMO=true를 명시하세요.",
    );
  }
  if (!config.agentToken || config.agentToken === DEFAULT_AGENT_TOKEN) {
    throw new Error(
      "[server] 운영 모드에서는 기본 에이전트 토큰으로 기동할 수 없습니다. " +
        "AGENT_TOKEN에 설치 시 생성한 무작위 토큰(16자 이상)을 설정하세요.",
    );
  }
  if (config.agentToken.length < 16) {
    throw new Error("[server] 운영 모드에서는 AGENT_TOKEN이 16자 이상이어야 합니다.");
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const dataDir = resolve(env.DATA_DIR ?? "./data");
  const here = fileURLToPath(new URL(".", import.meta.url));
  // 기본은 데모 끔. 데모 계정/샘플 파일은 SEED_DEMO=true를 명시했을 때만 만든다.
  const seedDemo = parseBooleanEnv("SEED_DEMO", env.SEED_DEMO, false);
  const demoMode = parseBooleanEnv("DEMO_MODE", env.DEMO_MODE, seedDemo);
  const adminUsername = env.ADMIN_USERNAME ?? "admin";
  if (!LINUX_NAME_PATTERN.test(adminUsername)) {
    throw new Error(`[server] ADMIN_USERNAME 형식이 올바르지 않습니다: "${adminUsername}"`);
  }
  const adminPassword = env.ADMIN_PASSWORD ?? DEFAULT_ADMIN_PASSWORD;
  if (hasControlChars(adminPassword)) {
    throw new Error("[server] ADMIN_PASSWORD에 제어문자를 사용할 수 없습니다.");
  }
  const agentToken = env.AGENT_TOKEN ?? DEFAULT_AGENT_TOKEN;
  if (env.AGENT_TCP_URL) assertLoopbackAgentUrl(env.AGENT_TCP_URL);

  const config: ServerConfig = {
    port: parseIntEnv("SERVER_PORT", env.SERVER_PORT, 3300, 0, 65535),
    // 기본 바인딩은 loopback. 외부 공개는 SERVER_HOST를 명시하고
    // 앞단 프록시(nginx/TLS) 뒤에 두는 것이 전제다.
    host: env.SERVER_HOST ?? "127.0.0.1",
    dataDir,
    filesRoot: env.FILES_ROOT ? resolve(env.FILES_ROOT) : join(dataDir, "files"),
    agentSocket: env.AGENT_SOCKET ?? "/tmp/slm-agent.sock",
    agentTcpUrl: env.AGENT_TCP_URL || undefined,
    agentToken,
    adminUsername,
    adminPassword,
    sessionHours: parseIntEnv("SESSION_HOURS", env.SESSION_HOURS, 12, 1, 24 * 30),
    seedDemo,
    demoMode,
    consoleDist: env.CONSOLE_DIST
      ? resolve(env.CONSOLE_DIST)
      : resolve(here, "../../console/dist"),
    bcryptRounds: parseIntEnv("BCRYPT_ROUNDS", env.BCRYPT_ROUNDS, 10, 4, 15),
    logger: env.LOG_LEVEL !== "silent",
    cookieSecure: parseBooleanEnv("COOKIE_SECURE", env.COOKIE_SECURE, false),
    trustProxy: parseBooleanEnv("TRUST_PROXY", env.TRUST_PROXY, false),
    maxUploadBytes: parseIntEnv(
      "MAX_UPLOAD_BYTES",
      env.MAX_UPLOAD_BYTES,
      DEFAULT_MAX_UPLOAD_BYTES,
      1024,
      10 * 1024 * 1024 * 1024,
    ),
    uploadQuotaBytes: parseIntEnv(
      "UPLOAD_QUOTA_BYTES",
      env.UPLOAD_QUOTA_BYTES,
      DEFAULT_UPLOAD_QUOTA_BYTES,
      0,
      1024 * 1024 * 1024 * 1024,
    ),
    unzipMaxBytes: parseIntEnv(
      "UNZIP_MAX_BYTES",
      env.UNZIP_MAX_BYTES,
      DEFAULT_UNZIP_MAX_BYTES,
      1024 * 1024,
      100 * 1024 * 1024 * 1024,
    ),
    auditRetentionDays: parseIntEnv("AUDIT_RETENTION_DAYS", env.AUDIT_RETENTION_DAYS, 365, 0, 36500),
    secretEncryptionKey: env.SECRET_ENCRYPTION_KEY || undefined,
  };
  assertProductionSecrets(config);
  return config;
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
