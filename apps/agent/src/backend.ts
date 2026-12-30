import type { LinuxGroup, LinuxUser, ProcessInfo, ServiceInfo } from "@sunset-linux/shared";

export interface CreateUserInput {
  username: string;
  password?: string;
  shell: string;
  groups: string[];
}

export interface PatchUserInput {
  shell?: string;
  groups?: string[];
  locked?: boolean;
}

export interface TerminalUserInfo {
  username: string;
  shell: string;
  home: string;
  uid?: number;
  gid?: number;
  /** 보조 그룹 gid 목록. 터미널 자식의 그룹을 정확히 이 목록으로 설정한다. */
  groupIds?: number[];
  locked?: boolean;
}

export type ServiceAction = "start" | "stop" | "restart";

/**
 * 에이전트 백엔드(mock/host) 공통 인터페이스.
 * 허용목록 작업만 존재한다. 임의 명령 실행은 이 인터페이스에 없다.
 */
export interface AgentBackend {
  readonly mode: "mock" | "host";
  listUsers(): Promise<LinuxUser[]>;
  createUser(input: CreateUserInput): Promise<LinuxUser>;
  patchUser(name: string, patch: PatchUserInput): Promise<LinuxUser>;
  deleteUser(name: string, removeHome: boolean): Promise<void>;
  setPassword(name: string, password: string): Promise<void>;
  listGroups(): Promise<LinuxGroup[]>;
  createGroup(name: string): Promise<LinuxGroup>;
  deleteGroup(name: string): Promise<void>;
  addMember(group: string, username: string): Promise<LinuxGroup>;
  removeMember(group: string, username: string): Promise<LinuxGroup>;
  terminalUser(username: string): Promise<TerminalUserInfo | null>;
  listServices(): Promise<ServiceInfo[]>;
  serviceAction(unit: string, action: ServiceAction): Promise<ServiceInfo>;
  serviceLogs(unit: string, lines: number): Promise<string[]>;
  listProcesses(): Promise<ProcessInfo[]>;
  killProcess(pid: number): Promise<void>;
}
