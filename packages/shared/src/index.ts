/**
 * SUNSET Linux Manager 공통 계약: 권한 코드/역할 매트릭스, 이름 검증, 셸 허용목록.
 * docs/security.md 표를 그대로 코드화한 단일 출처다. 메뉴·라우트·API가 모두 이 표를 쓴다.
 */

export const ROLES = ["admin", "operator", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  "dashboard.read",
  "files.read",
  "files.write",
  "files.share",
  "users.read",
  "users.write",
  "groups.read",
  "groups.write",
  "terminal.use",
  "audit.read",
  "settings.write",
  "accounts.write",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** docs/security.md 권한 매트릭스 */
export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  admin: [...PERMISSIONS],
  operator: [
    "dashboard.read",
    "files.read",
    "files.write",
    "files.share",
    "users.read",
    "groups.read",
    "terminal.use",
  ],
  viewer: ["dashboard.read", "files.read", "users.read", "groups.read"],
};

export function permissionsForRole(role: Role): Permission[] {
  return [...ROLE_PERMISSIONS[role]];
}

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export function isRole(value: unknown): value is Role {
  return value === "admin" || value === "operator" || value === "viewer";
}

/** 리눅스 사용자/그룹 이름 규칙 (docs/security.md) */
export const LINUX_NAME_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;

/** 시스템 계정 등 절대 만들거나 건드릴 수 없는 예약 이름 */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([
  "root",
  "daemon",
  "bin",
  "sys",
  "sync",
  "games",
  "man",
  "lp",
  "mail",
  "news",
  "uucp",
  "proxy",
  "www-data",
  "backup",
  "list",
  "irc",
  "gnats",
  "nobody",
  "systemd",
  "systemd-network",
  "systemd-resolve",
  "systemd-timesync",
  "messagebus",
  "sshd",
  "postgres",
  "mysql",
  "redis",
  "docker",
  "adm",
  "sudo",
  "wheel",
  "shadow",
  "tty",
  "disk",
  "kmem",
  "dialout",
  "cdrom",
  "floppy",
  "tape",
  "video",
  "plugdev",
  "staff",
  "nogroup",
  "admin",
  "operator",
  "viewer",
]);

export function isReservedName(name: string): boolean {
  return RESERVED_NAMES.has(name) || name.startsWith("systemd-");
}

/**
 * 이름 검증. 통과하면 null, 실패하면 사람이 읽을 사유를 돌려준다.
 * 명령 주입 문자열(`; rm -rf`, `$(...)`, 공백, 슬래시 등)은 정규식에서 전부 걸린다.
 */
export function validateLinuxName(name: unknown): string | null {
  if (typeof name !== "string" || name.length === 0) return "이름을 입력해 주세요.";
  if (!LINUX_NAME_PATTERN.test(name)) {
    return "이름은 소문자·숫자·_·- 만 사용할 수 있고, 소문자나 _ 로 시작해야 하며 32자 이하여야 합니다.";
  }
  if (isReservedName(name)) return "시스템 예약 이름은 사용할 수 없습니다.";
  return null;
}

export function isValidLinuxName(name: unknown): name is string {
  return validateLinuxName(name) === null;
}

/** 로그인 셸 허용목록 (docs/security.md) */
export const ALLOWED_SHELLS = [
  "/bin/bash",
  "/bin/sh",
  "/usr/sbin/nologin",
  "/bin/false",
] as const;
export type AllowedShell = (typeof ALLOWED_SHELLS)[number];

export function isAllowedShell(shell: unknown): shell is AllowedShell {
  return typeof shell === "string" && (ALLOWED_SHELLS as readonly string[]).includes(shell);
}

/** 홈 디렉터리는 /home/<이름> 고정 패턴만 허용한다. */
export function homeDirFor(username: string): string {
  return `/home/${username}`;
}

export interface LinuxUser {
  username: string;
  uid: number;
  gid: number;
  home: string;
  shell: string;
  groups: string[];
  locked: boolean;
  expiresAt: string | null;
}

export interface LinuxGroup {
  name: string;
  gid: number;
  members: string[];
}

export interface ConsoleUser {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  linuxUsername: string | null;
  permissions: Permission[];
}

export interface ApiErrorBody {
  error: string;
  code: string;
}

/**
 * 웹 터미널 계약 (콘솔 내장 xterm.js <-> 서버 WebSocket <-> 에이전트 PTY).
 * cwd는 파일 범위 기준 상대경로("" = 범위 루트)이며, 서버가 jail 검증 후
 * 에이전트가 사용자 홈(mock은 AGENT_TERMINAL_CWD) 기준 하위 경로로 매핑한다.
 */
export interface TerminalSessionInfo {
  id: string;
  username: string;
  /** 범위 기준 상대경로. ""는 루트. */
  cwd: string;
}

export type TerminalClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "ping" };

export type TerminalServerMessage =
  | { type: "ready"; username: string; cwd: string }
  | { type: "output"; data: string }
  | { type: "exit"; code: number | null }
  | { type: "error"; message: string }
  | { type: "pong" };

export const TERMINAL_DEFAULT_COLS = 80;
export const TERMINAL_DEFAULT_ROWS = 24;
export const TERMINAL_MIN_COLS = 2;
export const TERMINAL_MAX_COLS = 500;
export const TERMINAL_MIN_ROWS = 1;
export const TERMINAL_MAX_ROWS = 200;

/** cols/rows를 안전한 범위로 clamp한다. 숫자가 아니면 기본값. */
export function clampTerminalSize(
  cols: unknown,
  rows: unknown,
): { cols: number; rows: number } {
  const clamp = (value: unknown, fallback: number, min: number, max: number): number => {
    const n = typeof value === "number" ? Math.floor(value) : Number.NaN;
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  return {
    cols: clamp(cols, TERMINAL_DEFAULT_COLS, TERMINAL_MIN_COLS, TERMINAL_MAX_COLS),
    rows: clamp(rows, TERMINAL_DEFAULT_ROWS, TERMINAL_MIN_ROWS, TERMINAL_MAX_ROWS),
  };
}
