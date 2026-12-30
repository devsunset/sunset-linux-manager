import type { LinuxGroup, LinuxUser } from "@sunset-linux/shared";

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
}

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
}
