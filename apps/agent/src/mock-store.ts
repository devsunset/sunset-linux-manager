import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import bcrypt from "bcryptjs";
import {
  homeDirFor,
  type LinuxGroup,
  type LinuxUser,
} from "@sunset-linux/shared";
import type { AgentBackend, CreateUserInput, PatchUserInput, TerminalUserInfo } from "./backend.js";
import { badRequest, conflict, notFound } from "./errors.js";

interface StoredUser extends LinuxUser {
  /** 해시만 저장한다. 응답/로그에 절대 포함하지 않는다. */
  passwordHash: string | null;
}

interface StoredState {
  users: StoredUser[];
  groups: LinuxGroup[];
  nextUid: number;
  nextGid: number;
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
  return { users, groups, nextUid: 1003, nextGid: 1004 };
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
    if (patch.shell !== undefined) user.shell = patch.shell;
    if (patch.locked !== undefined) user.locked = patch.locked;
    if (patch.groups !== undefined) {
      for (const groupName of patch.groups) {
        if (!this.state.groups.some((g) => g.name === groupName)) {
          throw badRequest(`존재하지 않는 그룹입니다: ${groupName}`);
        }
      }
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
    return { username: user.username, shell: user.shell, home: user.home };
  }
}
