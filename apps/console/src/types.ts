export type Role = "admin" | "operator" | "viewer" | string;

export interface ConsoleUser {
  id: string | number;
  username: string;
  displayName: string;
  role: Role;
  linuxUsername: string | null;
  permissions: string[];
  totpEnabled?: boolean;
}

export interface AgentInfo { mode: string; ok: boolean; version?: string }
export interface SiteSettings { siteName: string; terminalEnabled: boolean; sessionHours?: number }

export interface MeResponse { user: ConsoleUser; agent: AgentInfo; settings: SiteSettings }
export interface AuthConfig {
  demoMode: boolean;
  siteName?: string;
  terminalEnabled?: boolean;
  defaultLanguage?: string;
  defaultSkin?: string;
}

export interface AuditItem {
  id: string | number; at: string; actor: string; action: string;
  target: string; detail: string; ip: string;
}

export interface Usage { total: number; free: number; used: number }

export interface DashboardData {
  system: {
    hostname: string; platform: string; release: string; arch: string;
    uptimeSec: number; loadavg: number[]; cpuCount: number;
    cpuPercent?: number | null;
    memory: Usage;
    disk: Usage & { path: string };
  };
  agent: AgentInfo;
  /** counts are nullable when the agent is unreachable; shares/auditToday are
   *  omitted entirely when the user lacks the matching permission. */
  counts: {
    linuxUsers: number | null;
    groups: number | null;
    shares?: number | null;
    auditToday?: number | null;
  };
  /** Omitted when the user has no audit.read permission. */
  recentAudit?: AuditItem[];
}

export interface SystemMetrics {
  cpuPercent: number | null;
  loadavg: number[];
  memory: Usage;
  disk: Usage & { path?: string };
  network?: { rxBytes?: number; txBytes?: number; rx?: number; tx?: number } | null;
  uptimeSec: number;
  hostname: string;
  at: string;
}

export interface FileItem {
  name: string; path: string; type: "dir" | "file";
  size: number; mtime: string; ext: string;
}
export interface FileList { path: string; parent: string | null; total: number; items: FileItem[] }

export interface TrashItem {
  id: string | number;
  name: string;
  path?: string;
  originalPath?: string;
  type?: "dir" | "file";
  size?: number;
  deletedAt?: string;
  mtime?: string;
}

export interface FileProperties {
  path: string;
  name?: string;
  type?: string;
  size?: number;
  mtime?: string;
  ctime?: string;
  atime?: string;
  owner?: string;
  group?: string;
  uid?: number;
  gid?: number;
  mode?: string | number;
  permissions?: string;
  [key: string]: unknown;
}

export interface ShareItem {
  id: string | number; path: string; token: string; expiresAt: string | null;
  hasPassword: boolean; downloads: number; createdAt: string; url: string;
}

export interface LinuxUser {
  username: string; uid: number; gid: number; home: string; shell: string;
  groups: string[]; locked: boolean; expiresAt: string | null;
}
export interface LinuxGroup { name: string; gid: number; members: string[] }

export interface Account {
  id: string | number; username: string; displayName: string;
  role: Role; linuxUsername: string | null;
  totpEnabled?: boolean;
}

export interface ServiceItem {
  unit: string;
  name?: string;
  description?: string;
  loadState?: string;
  activeState?: string;
  subState?: string;
  status?: string;
  enabled?: boolean | string;
  [key: string]: unknown;
}

export interface ProcessItem {
  pid: number;
  ppid?: number;
  user?: string;
  cpuPercent?: number;
  cpu?: number;
  memPercent?: number;
  memory?: number;
  rss?: number;
  command?: string;
  cmd?: string;
  startedAt?: string;
  state?: string;
  [key: string]: unknown;
}

export interface SessionItem {
  id: string | number;
  createdAt?: string;
  lastSeenAt?: string;
  expiresAt?: string;
  ip?: string;
  userAgent?: string;
  current?: boolean;
  [key: string]: unknown;
}

export const SHELLS = ["/bin/bash", "/bin/sh", "/usr/sbin/nologin", "/bin/false"] as const;
export const NAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
