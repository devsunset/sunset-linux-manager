export type Role = "admin" | "operator" | "viewer" | string;

export interface ConsoleUser {
  id: string | number;
  username: string;
  displayName: string;
  role: Role;
  linuxUsername: string | null;
  permissions: string[];
}

export interface AgentInfo { mode: string; ok: boolean; version?: string }
export interface SiteSettings { siteName: string; terminalEnabled: boolean; sessionHours?: number }

export interface MeResponse { user: ConsoleUser; agent: AgentInfo; settings: SiteSettings }

export interface AuditItem {
  id: string | number; at: string; actor: string; action: string;
  target: string; detail: string; ip: string;
}

export interface DashboardData {
  system: {
    hostname: string; platform: string; release: string; arch: string;
    uptimeSec: number; loadavg: number[]; cpuCount: number;
    memory: { total: number; free: number; used: number };
    disk: { total: number; free: number; used: number; path: string };
  };
  agent: AgentInfo;
  counts: { linuxUsers: number; groups: number; shares: number; auditToday: number };
  recentAudit: AuditItem[];
}

export interface FileItem {
  name: string; path: string; type: "dir" | "file";
  size: number; mtime: string; ext: string;
}
export interface FileList { path: string; parent: string | null; total: number; items: FileItem[] }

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
}

export const SHELLS = ["/bin/bash", "/bin/sh", "/usr/sbin/nologin", "/bin/false"] as const;
export const NAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
