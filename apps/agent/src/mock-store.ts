import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import bcrypt from "bcryptjs";
import {
  homeDirFor,
  isReservedName,
  validatePassword,
  validateServiceUnit,
  type LinuxGroup,
  type LinuxUser,
  type ProcessInfo,
  type ServiceInfo,
} from "@sunset-linux/shared";
import type {
  AgentBackend,
  CreateUserInput,
  PatchUserInput,
  ServiceAction,
  TerminalUserInfo,
} from "./backend.js";
import { badRequest, conflict, forbidden, notFound } from "./errors.js";

interface StoredUser extends LinuxUser {
  /** 해시만 저장한다. 응답/로그에 절대 포함하지 않는다. */
  passwordHash: string | null;
}

interface StoredService extends ServiceInfo {
  logs: string[];
}

interface StoredState {
  users: StoredUser[];
  groups: LinuxGroup[];
  nextUid: number;
  nextGid: number;
  services?: StoredService[];
  processes?: ProcessInfo[];
}

function seedServices(): StoredService[] {
  const make = (
    unit: string,
    description: string,
    active: boolean,
    enabled: boolean,
  ): StoredService => ({
    unit,
    description,
    activeState: active ? "active" : "inactive",
    subState: active ? "running" : "dead",
    enabled,
    logs: [
      `${unit}: 가상 서비스 로그입니다(mock 모드).`,
      active ? `${unit}: Started ${description}.` : `${unit}: Stopped ${description}.`,
    ],
  });
  return [
    make("ssh.service", "OpenBSD Secure Shell server", true, true),
    make("cron.service", "Regular background program processing daemon", true, true),
    make("nginx.service", "A high performance web server", true, true),
    make("postgresql.service", "PostgreSQL RDBMS", false, true),
    make("docker.service", "Docker Application Container Engine", false, false),
    make("redis-server.service", "Advanced key-value store", true, true),
    make("sunset-linux-manager.service", "SUNSET Linux Manager server", true, true),
    make("backup.timer.service", "Daily backup job", false, false),
  ];
}

function seedProcesses(): ProcessInfo[] {
  return [
    { pid: 1, user: "root", cpuPercent: 0.1, memoryBytes: 12 * 1024 * 1024, command: "/sbin/init" },
    { pid: 412, user: "root", cpuPercent: 0.4, memoryBytes: 28 * 1024 * 1024, command: "/usr/sbin/sshd -D" },
    { pid: 918, user: "demo", cpuPercent: 2.3, memoryBytes: 180 * 1024 * 1024, command: "node apps/server/dist/index.js" },
    { pid: 1024, user: "operator1", cpuPercent: 0.8, memoryBytes: 64 * 1024 * 1024, command: "-bash" },
    { pid: 2048, user: "www-data", cpuPercent: 1.2, memoryBytes: 96 * 1024 * 1024, command: "nginx: worker process" },
    { pid: 3072, user: "postgres", cpuPercent: 0.0, memoryBytes: 140 * 1024 * 1024, command: "postgres: checkpointer" },
  ];
}

function seedState(): StoredState {
  const users: StoredUser[] = [
    {
      username: "demo", uid: 1000, gid: 1000, home: "/home/demo", shell: "/bin/bash",
      groups: ["demo", "sudo"], locked: false, expiresAt: null, passwordHash: null,
    },
    {
      username: "operator1", uid: 1001, gid: 1001, home: "/home/operator1", shell: "/bin/bash",
      groups: ["operator1", "developers"], locked: false, expiresAt: null, passwordHash: null,
    },
    {
      username: "viewer1", uid: 1002, gid: 1002, home: "/home/viewer1", shell: "/bin/bash",
      groups: ["viewer1"], locked: false, expiresAt: null, passwordHash: null,
    },
  ];
  const groups: LinuxGroup[] = [
    { name: "demo", gid: 1000, members: ["demo"] },
    { name: "sudo", gid: 27, members: ["demo"] },
    { name: "operator1", gid: 1001, members: ["operator1"] },
    { name: "viewer1", gid: 1002, members: ["viewer1"] },
    { name: "developers", gid: 1003, members: ["operator1"] },
  ];
  return {
    users,
    groups,
    nextUid: 1003,
    nextGid: 1004,
    services: seedServices(),
    processes: seedProcesses(),
  };
}

function toPublicUser(user: StoredUser): LinuxUser {
  const { passwordHash: _passwordHash, ...rest } = user;
  return { ...rest, groups: [...rest.groups] };
}

/**
 * mock 모드: 가상 리눅스 사용자/그룹을 JSON 파일에 영속한다.
 * 실제 호스트 계정은 건드리지 않는다(데모/개발용).
 */
export class MockBackend implements AgentBackend {
  readonly mode = "mock" as const;
  private state: StoredState;
  private readonly stateFile: string;
  private readonly bcryptRounds: number;

  constructor(stateFile: string, bcryptRounds = 10) {
    this.stateFile = stateFile;
    this.bcryptRounds = bcryptRounds;
    if (existsSync(stateFile)) {
      const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as StoredState;
      if (!parsed.services) parsed.services = seedServices();
      if (!parsed.processes) parsed.processes = seedProcesses();
      this.state = parsed;
    } else {
      this.state = seedState();
      this.persist();
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    renameSync(tmp, this.stateFile);
  }

  private findUser(name: string): StoredUser {
    const user = this.state.users.find((u) => u.username === name);
    if (!user) throw notFound(`리눅스 사용자 '${name}'을(를) 찾을 수 없습니다.`);
    return user;
  }

  private findGroup(name: string): LinuxGroup {
    const group = this.state.groups.find((g) => g.name === name);
    if (!group) throw notFound(`그룹 '${name}'을(를) 찾을 수 없습니다.`);
    return group;
  }

  /** user.groups와 group.members를 양방향으로 맞춘다. */
  private syncMembership(username: string, desiredGroups: string[]): void {
    for (const group of this.state.groups) {
      const shouldBeMember = desiredGroups.includes(group.name);
      const isMember = group.members.includes(username);
      if (shouldBeMember && !isMember) group.members.push(username);
      if (!shouldBeMember && isMember) {
        group.members = group.members.filter((m) => m !== username);
      }
    }
  }

  async listUsers(): Promise<LinuxUser[]> {
    return this.state.users
      .map(toPublicUser)
      .sort((a, b) => a.uid - b.uid);
  }

  async createUser(input: CreateUserInput): Promise<LinuxUser> {
    if (input.password !== undefined) {
      const problem = validatePassword(input.password);
      if (problem) throw badRequest(problem);
    }
    if (this.state.users.some((u) => u.username === input.username)) {
      throw conflict(`이미 존재하는 사용자입니다: ${input.username}`);
    }
    for (const groupName of input.groups) {
      if (!this.state.groups.some((g) => g.name === groupName)) {
        throw badRequest(`존재하지 않는 그룹입니다: ${groupName}`);
      }
    }
    const uid = this.state.nextUid++;
    let primary = this.state.groups.find((g) => g.name === input.username);
    if (!primary) {
      primary = { name: input.username, gid: this.state.nextGid++, members: [] };
      this.state.groups.push(primary);
    }
    const groups = [...new Set([input.username, ...input.groups])];
    const user: StoredUser = {
      username: input.username,
      uid,
      gid: primary.gid,
      home: homeDirFor(input.username),
      shell: input.shell,
      groups,
      locked: false,
      expiresAt: null,
      passwordHash: input.password
        ? await bcrypt.hash(input.password, this.bcryptRounds)
        : null,
    };
    this.state.users.push(user);
    this.syncMembership(user.username, groups);
    this.persist();
    return toPublicUser(user);
  }

  async patchUser(name: string, patch: PatchUserInput): Promise<LinuxUser> {
    const user = this.findUser(name);
    // 부분 적용 방지: 그룹 검증을 먼저 끝낸 뒤 적용한다.
    if (patch.groups !== undefined) {
      for (const groupName of patch.groups) {
        if (!this.state.groups.some((g) => g.name === groupName)) {
          throw badRequest(`존재하지 않는 그룹입니다: ${groupName}`);
        }
      }
    }
    if (patch.shell !== undefined) user.shell = patch.shell;
    if (patch.locked !== undefined) user.locked = patch.locked;
    if (patch.groups !== undefined) {
      user.groups = [...new Set([name, ...patch.groups])];
      this.syncMembership(name, user.groups);
    }
    this.persist();
    return toPublicUser(user);
  }

  async deleteUser(name: string, _removeHome: boolean): Promise<void> {
    const user = this.findUser(name);
    this.state.users = this.state.users.filter((u) => u.username !== name);
    for (const group of this.state.groups) {
      group.members = group.members.filter((m) => m !== name);
    }
    // 비어 있는 개인 그룹은 함께 정리한다.
    this.state.groups = this.state.groups.filter(
      (g) => !(g.name === name && g.gid === user.gid && g.members.length === 0),
    );
    this.persist();
  }

  async setPassword(name: string, password: string): Promise<void> {
    const problem = validatePassword(password);
    if (problem) throw badRequest(problem);
    const user = this.findUser(name);
    user.passwordHash = await bcrypt.hash(password, this.bcryptRounds);
    this.persist();
  }

  async listGroups(): Promise<LinuxGroup[]> {
    return this.state.groups
      .map((g) => ({ ...g, members: [...g.members] }))
      .sort((a, b) => a.gid - b.gid);
  }

  async createGroup(name: string): Promise<LinuxGroup> {
    if (this.state.groups.some((g) => g.name === name)) {
      throw conflict(`이미 존재하는 그룹입니다: ${name}`);
    }
    const group: LinuxGroup = { name, gid: this.state.nextGid++, members: [] };
    this.state.groups.push(group);
    this.persist();
    return { ...group, members: [] };
  }

  async deleteGroup(name: string): Promise<void> {
    const group = this.findGroup(name);
    if (this.state.users.some((u) => u.gid === group.gid)) {
      throw conflict("사용자의 기본 그룹은 삭제할 수 없습니다.");
    }
    this.state.groups = this.state.groups.filter((g) => g.name !== name);
    for (const user of this.state.users) {
      user.groups = user.groups.filter((g) => g !== name);
    }
    this.persist();
  }

  async addMember(groupName: string, username: string): Promise<LinuxGroup> {
    const group = this.findGroup(groupName);
    const user = this.findUser(username);
    if (!group.members.includes(username)) group.members.push(username);
    if (!user.groups.includes(groupName)) user.groups.push(groupName);
    this.persist();
    return { ...group, members: [...group.members] };
  }

  async removeMember(groupName: string, username: string): Promise<LinuxGroup> {
    const group = this.findGroup(groupName);
    const user = this.findUser(username);
    if (user.gid === group.gid && group.name === username) {
      throw conflict("개인 기본 그룹에서는 제거할 수 없습니다.");
    }
    group.members = group.members.filter((m) => m !== username);
    user.groups = user.groups.filter((g) => g !== groupName);
    this.persist();
    return { ...group, members: [...group.members] };
  }

  async terminalUser(username: string): Promise<TerminalUserInfo | null> {
    const user = this.state.users.find((u) => u.username === username);
    if (!user) return null;
    if (user.uid < 1000 || user.uid >= 65534 || isReservedName(username)) {
      throw forbidden("시스템 계정으로는 터미널을 열 수 없습니다.");
    }
    if (user.locked) {
      throw forbidden("잠긴 계정으로는 터미널을 열 수 없습니다.");
    }
    return {
      username: user.username,
      shell: user.shell,
      home: user.home,
      uid: user.uid,
      gid: user.gid,
      locked: false,
    };
  }

  // ---- 가상 서비스 ----
  private services(): StoredService[] {
    if (!this.state.services) this.state.services = seedServices();
    return this.state.services;
  }

  async listServices(): Promise<ServiceInfo[]> {
    return this.services().map(({ logs: _logs, ...rest }) => ({ ...rest }));
  }

  async serviceAction(unit: string, action: ServiceAction): Promise<ServiceInfo> {
    const problem = validateServiceUnit(unit);
    if (problem) throw badRequest(problem);
    const normalized = unit.includes(".") ? unit : `${unit}.service`;
    const service = this.services().find((s) => s.unit === normalized);
    if (!service) throw notFound(`서비스 '${normalized}'을(를) 찾을 수 없습니다.`);
    const at = new Date().toISOString();
    if (action === "stop") {
      service.activeState = "inactive";
      service.subState = "dead";
      service.logs.push(`${at} ${normalized}: Stopped ${service.description}.`);
    } else {
      service.activeState = "active";
      service.subState = "running";
      service.logs.push(
        `${at} ${normalized}: ${action === "restart" ? "Restarted" : "Started"} ${service.description}.`,
      );
    }
    service.logs = service.logs.slice(-200);
    this.persist();
    const { logs: _logs, ...rest } = service;
    return { ...rest };
  }

  async serviceLogs(unit: string, lines: number): Promise<string[]> {
    const problem = validateServiceUnit(unit);
    if (problem) throw badRequest(problem);
    const normalized = unit.includes(".") ? unit : `${unit}.service`;
    const service = this.services().find((s) => s.unit === normalized);
    if (!service) throw notFound(`서비스 '${normalized}'을(를) 찾을 수 없습니다.`);
    const clamped = Math.min(1000, Math.max(1, Math.floor(lines) || 200));
    return service.logs.slice(-clamped);
  }

  // ---- 가상 프로세스 ----
  private processes(): ProcessInfo[] {
    if (!this.state.processes) this.state.processes = seedProcesses();
    return this.state.processes;
  }

  async listProcesses(): Promise<ProcessInfo[]> {
    return this.processes().map((proc) => ({ ...proc }));
  }

  async killProcess(pid: number): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 1) {
      throw badRequest("프로세스 번호가 올바르지 않습니다.");
    }
    const processes = this.processes();
    const index = processes.findIndex((proc) => proc.pid === pid);
    if (index === -1) throw notFound(`프로세스 ${pid}을(를) 찾을 수 없습니다.`);
    processes.splice(index, 1);
    this.persist();
  }
}
