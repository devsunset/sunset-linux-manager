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
  "services.read",
  "services.write",
  "processes.read",
  "processes.write",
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
    "services.read",
    "processes.read",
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
  totpEnabled: boolean;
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
  | { type: "output"; data: string; droppedBytes?: number }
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

/**
 * 감사 액션명 단일 출처. 서버는 이 목록에 있는 액션만 기록하고,
 * 콘솔 필터/라벨도 이 목록을 그대로 쓴다.
 */
export const AUDIT_ACTIONS = [
  "auth.login",
  "auth.login_failed",
  "auth.logout",
  "auth.password_change",
  "auth.totp_setup",
  "auth.totp_enable",
  "auth.totp_disable",
  "auth.sessions_revoke",
  "accounts.create",
  "accounts.update",
  "accounts.delete",
  "files.write",
  "files.mkdir",
  "files.rename",
  "files.move",
  "files.copy",
  "files.delete",
  "files.upload",
  "files.bulk_delete",
  "files.bulk_move",
  "files.bulk_copy",
  "files.zip",
  "files.unzip",
  "files.chmod",
  "trash.restore",
  "trash.delete",
  "trash.empty",
  "shares.create",
  "shares.delete",
  "shares.download",
  "linux_users.create",
  "linux_users.update",
  "linux_users.delete",
  "linux_users.password",
  "linux_groups.create",
  "linux_groups.delete",
  "linux_groups.member_add",
  "linux_groups.member_remove",
  "terminal.open",
  "terminal.close",
  "settings.update",
  "services.start",
  "services.stop",
  "services.restart",
  "processes.kill",
  "audit.export",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export function isAuditAction(value: unknown): value is AuditAction {
  return typeof value === "string" && (AUDIT_ACTIONS as readonly string[]).includes(value);
}

/** 제어문자(C0 + DEL) 포함 여부. 개행 주입(chpasswd 두 줄 입력 등) 차단의 기본 검사다. */
export function hasControlChars(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 감사/표시용 문자열에서 제어문자를 공백으로 바꾼다(로그 위조 방지). */
export function stripControlChars(value: string): string {
  return [...value]
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f ? " " : ch;
    })
    .join("");
}

/** bcrypt는 72바이트까지만 반영하므로 그 이상은 조용히 잘리지 않게 거부한다. */
export const BCRYPT_MAX_PASSWORD_BYTES = 72;

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

/**
 * 비밀번호 정책. 통과하면 null, 실패하면 사유를 돌려준다.
 * 서버·에이전트·공유 비밀번호가 모두 같은 검사를 쓴다.
 * - 제어문자(개행/CR/NUL 등) 거부: chpasswd stdin 두 줄 주입으로 root 비밀번호를
 *   바꾸는 공격을 원천 차단한다.
 * - UTF-8 72바이트 초과 거부(bcrypt 절단으로 인한 동등 비밀번호 방지).
 */
export function validatePassword(
  password: unknown,
  options: { minLength?: number } = {},
): string | null {
  const minLength = options.minLength ?? 8;
  if (typeof password !== "string" || password.length < minLength) {
    return `비밀번호는 ${minLength}자 이상이어야 합니다.`;
  }
  if (hasControlChars(password)) {
    return "비밀번호에 개행 등 제어문자를 사용할 수 없습니다.";
  }
  if (utf8ByteLength(password) > BCRYPT_MAX_PASSWORD_BYTES) {
    return `비밀번호는 UTF-8 기준 ${BCRYPT_MAX_PASSWORD_BYTES}바이트 이하여야 합니다.`;
  }
  return null;
}

/**
 * systemd 유닛 이름 엄격 검증. 슬래시/공백/선행 대시(옵션 주입)/제어문자를 막고
 * 템플릿 유닛(foo@bar.service)만 추가로 허용한다.
 */
export const SERVICE_UNIT_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,100}(?:@[A-Za-z0-9][A-Za-z0-9_.:-]{0,63})?(?:\.(?:service|socket|timer|target|mount|path))?$/;

export function validateServiceUnit(unit: unknown): string | null {
  if (typeof unit !== "string" || unit.length === 0 || unit.length > 180) {
    return "서비스 이름이 올바르지 않습니다.";
  }
  if (hasControlChars(unit) || unit.includes("/") || unit.includes("..")) {
    return "서비스 이름이 올바르지 않습니다.";
  }
  if (!SERVICE_UNIT_PATTERN.test(unit)) return "서비스 이름이 올바르지 않습니다.";
  return null;
}

export function isValidServiceUnit(unit: unknown): unit is string {
  return validateServiceUnit(unit) === null;
}

/** 서비스 목록 항목 (GET /api/services) */
export interface ServiceInfo {
  unit: string;
  description: string;
  activeState: string;
  subState: string;
  enabled: boolean | null;
}

/** 프로세스 목록 항목 (GET /api/processes) */
export interface ProcessInfo {
  pid: number;
  user: string;
  cpuPercent: number;
  memoryBytes: number;
  command: string;
}

/** 파일 목록/검색 항목. mode는 8진 문자열(예: "0644"), owner는 소유자 이름 또는 uid 문자열. */
export interface FileEntryInfo {
  name: string;
  path: string;
  type: "dir" | "file";
  size: number;
  mtime: string;
  ext: string;
  mode: string;
  owner: string;
  isSymlink?: boolean;
}

/** 휴지통 항목 (GET /api/trash) */
export interface TrashItemInfo {
  id: string;
  name: string;
  originalPath: string;
  deletedAt: string;
  owner: string;
  size: number;
  type: "dir" | "file" | "link";
}

/** 시스템 지표 (GET /api/system/metrics) */
export interface SystemMetrics {
  cpuPercent: number;
  cpuCount: number;
  loadavg: [number, number, number];
  memory: { total: number; free: number; used: number; usedPercent: number };
  disk: { total: number; free: number; used: number; usedPercent: number };
  network: {
    rxBytes: number;
    txBytes: number;
    rxBytesPerSec: number | null;
    txBytesPerSec: number | null;
  } | null;
  uptimeSec: number;
  hostname: string;
  at: string;
}
