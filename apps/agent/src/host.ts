import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  homeDirFor,
  isReservedName,
  type LinuxGroup,
  type LinuxUser,
} from "@sunset-linux/shared";
import type { AgentBackend, CreateUserInput, PatchUserInput, TerminalUserInfo } from "./backend.js";
import { AgentError, conflict, forbidden, notFound } from "./errors.js";

interface PasswdEntry {
  username: string;
  uid: number;
  gid: number;
  home: string;
  shell: string;
}

interface GroupEntry {
  name: string;
  gid: number;
  members: string[];
}

export function parsePasswd(content: string): PasswdEntry[] {
  const entries: PasswdEntry[] = [];
  for (const line of content.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(":");
    if (parts.length < 7) continue;
    const uid = Number(parts[2]);
    const gid = Number(parts[3]);
    if (!Number.isInteger(uid) || !Number.isInteger(gid)) continue;
    entries.push({ username: parts[0], uid, gid, home: parts[5], shell: parts[6] });
  }
  return entries;
}

export function parseGroup(content: string): GroupEntry[] {
  const entries: GroupEntry[] = [];
  for (const line of content.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(":");
    if (parts.length < 4) continue;
    const gid = Number(parts[2]);
    if (!Number.isInteger(gid)) continue;
    entries.push({
      name: parts[0],
      gid,
      members: parts[3] ? parts[3].split(",").filter(Boolean) : [],
    });
  }
  return entries;
}

/** /etc/shadow를 읽을 수 있을 때만 잠금 여부를 안다. 못 읽으면 false로 둔다. */
function lockedUsers(): Set<string> {
  const locked = new Set<string>();
  try {
    const content = readFileSync("/etc/shadow", "utf8");
    for (const line of content.split("\n")) {
      const [name, hash] = line.split(":");
      if (name && hash && (hash.startsWith("!") || hash.startsWith("*"))) locked.add(name);
    }
  } catch {
    // shadow를 읽을 권한이 없으면 잠금 상태를 알 수 없다.
  }
  return locked;
}

/**
 * 외부 명령 실행의 유일한 통로.
 * - shell:false 고정, 인자 배열만 사용한다. 셸 문자열 조립은 존재하지 않는다.
 * - 비밀번호 등 민감값은 stdin으로만 전달하고 로그에 남기지 않는다.
 */
export function runCommand(
  command: string,
  args: string[],
  stdinData?: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new AgentError(500, "COMMAND_FAILED", `명령 실행 실패: ${command} (${err.message})`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const detail = stderr.trim().split("\n").slice(-2).join(" ").slice(0, 300);
        reject(
          new AgentError(400, "COMMAND_FAILED", `${command} 실패 (종료 코드 ${code})${detail ? `: ${detail}` : ""}`),
        );
      }
    });
    if (stdinData !== undefined) child.stdin.write(stdinData);
    child.stdin.end();
  });
}

/**
 * host 모드: 실제 리눅스 계정을 관리한다. 에이전트는 호스트에서 root로 실행되는 것을 전제한다.
 * 조회는 /etc/passwd·/etc/group 파싱, 변경은 허용목록 명령을 인자 배열로만 실행한다.
 */
export class HostBackend implements AgentBackend {
  readonly mode = "host" as const;

  private passwd(): PasswdEntry[] {
    return parsePasswd(readFileSync("/etc/passwd", "utf8"));
  }

  private groups(): GroupEntry[] {
    return parseGroup(readFileSync("/etc/group", "utf8"));
  }

  private toUser(entry: PasswdEntry, groups: GroupEntry[], locked: Set<string>): LinuxUser {
    const memberOf = groups
      .filter((g) => g.gid === entry.gid || g.members.includes(entry.username))
      .map((g) => g.name);
    return {
      username: entry.username,
      uid: entry.uid,
      gid: entry.gid,
      home: entry.home,
      shell: entry.shell,
      groups: [...new Set(memberOf)],
      locked: locked.has(entry.username),
      expiresAt: null,
    };
  }

  private findEntry(name: string): PasswdEntry {
    const entry = this.passwd().find((e) => e.username === name);
    if (!entry) throw notFound(`리눅스 사용자 '${name}'을(를) 찾을 수 없습니다.`);
    return entry;
  }

  /** 시스템 계정(uid<1000, 예약 이름)은 어떤 변경도 거부한다. */
  private assertManageable(name: string): PasswdEntry {
    const entry = this.findEntry(name);
    if (entry.uid < 1000 || entry.uid >= 65534 || isReservedName(name)) {
      throw forbidden("시스템 계정은 관리 대상이 아닙니다.");
    }
    return entry;
  }

  async listUsers(): Promise<LinuxUser[]> {
    const groups = this.groups();
    const locked = lockedUsers();
    return this.passwd()
      .filter((e) => e.uid >= 1000 && e.uid < 65534)
      .map((e) => this.toUser(e, groups, locked))
      .sort((a, b) => a.uid - b.uid);
  }

  async createUser(input: CreateUserInput): Promise<LinuxUser> {
    if (this.passwd().some((e) => e.username === input.username)) {
      throw conflict(`이미 존재하는 사용자입니다: ${input.username}`);
    }
    const knownGroups = new Set(this.groups().map((g) => g.name));
    for (const groupName of input.groups) {
      if (!knownGroups.has(groupName)) {
        throw new AgentError(400, "VALIDATION", `존재하지 않는 그룹입니다: ${groupName}`);
      }
    }
    const args = ["-m", "-d", homeDirFor(input.username), "-s", input.shell];
    if (input.groups.length > 0) args.push("-G", input.groups.join(","));
    args.push(input.username);
    await runCommand("useradd", args);
    if (input.password) await this.setPassword(input.username, input.password);
    const groups = this.groups();
    return this.toUser(this.findEntry(input.username), groups, lockedUsers());
  }

  async patchUser(name: string, patch: PatchUserInput): Promise<LinuxUser> {
    this.assertManageable(name);
    if (patch.shell !== undefined) await runCommand("usermod", ["-s", patch.shell, name]);
    if (patch.groups !== undefined) {
      const knownGroups = new Set(this.groups().map((g) => g.name));
      for (const groupName of patch.groups) {
        if (!knownGroups.has(groupName)) {
          throw new AgentError(400, "VALIDATION", `존재하지 않는 그룹입니다: ${groupName}`);
        }
      }
      // 개인 기본 그룹은 보조 그룹 목록에서 제외한다(usermod -G는 보조 그룹만 바꾼다).
      const supplementary = patch.groups.filter((g) => g !== name);
      await runCommand("usermod", ["-G", supplementary.join(","), name]);
    }
    if (patch.locked !== undefined) {
      await runCommand("usermod", [patch.locked ? "-L" : "-U", name]);
    }
    return this.toUser(this.findEntry(name), this.groups(), lockedUsers());
  }

  async deleteUser(name: string, removeHome: boolean): Promise<void> {
    this.assertManageable(name);
    await runCommand("userdel", removeHome ? ["-r", name] : [name]);
  }

  async setPassword(name: string, password: string): Promise<void> {
    this.assertManageable(name);
    // 비밀번호는 argv가 아닌 stdin으로만 전달한다(프로세스 목록/로그 노출 방지).
    await runCommand("chpasswd", [], `${name}:${password}\n`);
  }

  async listGroups(): Promise<LinuxGroup[]> {
    const users = this.passwd();
    return this.groups()
      .map((g) => {
        const primaryMembers = users.filter((u) => u.gid === g.gid).map((u) => u.username);
        return { name: g.name, gid: g.gid, members: [...new Set([...primaryMembers, ...g.members])] };
      })
      .sort((a, b) => a.gid - b.gid);
  }

  async createGroup(name: string): Promise<LinuxGroup> {
    if (this.groups().some((g) => g.name === name)) {
      throw conflict(`이미 존재하는 그룹입니다: ${name}`);
    }
    await runCommand("groupadd", [name]);
    const created = (await this.listGroups()).find((g) => g.name === name);
    if (!created) throw new AgentError(500, "COMMAND_FAILED", "그룹 생성 결과를 확인할 수 없습니다.");
    return created;
  }

  async deleteGroup(name: string): Promise<void> {
    const group = this.groups().find((g) => g.name === name);
    if (!group) throw notFound(`그룹 '${name}'을(를) 찾을 수 없습니다.`);
    if (group.gid < 1000 || isReservedName(name)) {
      throw forbidden("시스템 그룹은 삭제할 수 없습니다.");
    }
    await runCommand("groupdel", [name]);
  }

  async addMember(groupName: string, username: string): Promise<LinuxGroup> {
    if (!this.groups().some((g) => g.name === groupName)) {
      throw notFound(`그룹 '${groupName}'을(를) 찾을 수 없습니다.`);
    }
    this.assertManageable(username);
    await runCommand("gpasswd", ["-a", username, groupName]);
    const updated = (await this.listGroups()).find((g) => g.name === groupName);
    if (!updated) throw notFound(`그룹 '${groupName}'을(를) 찾을 수 없습니다.`);
    return updated;
  }

  async removeMember(groupName: string, username: string): Promise<LinuxGroup> {
    if (!this.groups().some((g) => g.name === groupName)) {
      throw notFound(`그룹 '${groupName}'을(를) 찾을 수 없습니다.`);
    }
    this.assertManageable(username);
    await runCommand("gpasswd", ["-d", username, groupName]);
    const updated = (await this.listGroups()).find((g) => g.name === groupName);
    if (!updated) throw notFound(`그룹 '${groupName}'을(를) 찾을 수 없습니다.`);
    return updated;
  }

  async terminalUser(username: string): Promise<TerminalUserInfo | null> {
    const entry = this.passwd().find((e) => e.username === username);
    if (!entry) return null;
    return {
      username: entry.username,
      shell: entry.shell,
      home: entry.home,
      uid: entry.uid,
      gid: entry.gid,
    };
  }
}
