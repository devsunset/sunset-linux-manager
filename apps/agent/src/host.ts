import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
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
import { AgentError, badRequest, conflict, forbidden, notFound } from "./errors.js";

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
    entries.push({ username: parts[0] as string, uid, gid, home: parts[5] as string, shell: parts[6] as string });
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
      name: parts[0] as string,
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
 * 실행 허용 명령과 절대경로 후보. PATH 검색에 의존하지 않고
 * 허용목록에 있는 명령만 절대경로로 실행한다.
 */
const COMMAND_PATHS: Record<string, string[]> = {
  useradd: ["/usr/sbin/useradd", "/sbin/useradd"],
  usermod: ["/usr/sbin/usermod", "/sbin/usermod"],
  userdel: ["/usr/sbin/userdel", "/sbin/userdel"],
  chpasswd: ["/usr/sbin/chpasswd", "/sbin/chpasswd"],
  groupadd: ["/usr/sbin/groupadd", "/sbin/groupadd"],
  groupdel: ["/usr/sbin/groupdel", "/sbin/groupdel"],
  gpasswd: ["/usr/bin/gpasswd", "/bin/gpasswd"],
  systemctl: ["/usr/bin/systemctl", "/bin/systemctl"],
  journalctl: ["/usr/bin/journalctl", "/bin/journalctl"],
};

export function resolveCommandPath(command: string): string {
  const candidates = COMMAND_PATHS[command];
  if (!candidates) {
    throw new AgentError(500, "COMMAND_NOT_ALLOWED", `허용되지 않은 명령입니다: ${command}`);
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new AgentError(500, "COMMAND_FAILED", `명령을 찾을 수 없습니다: ${command}`);
}

const MAX_COMMAND_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * 외부 명령 실행의 유일한 통로.
 * - shell:false 고정, 인자 배열만 사용한다. 셸 문자열 조립은 존재하지 않는다.
 * - 허용목록 명령을 절대경로로만 실행하고, 환경변수는 최소로 정리한다.
 * - 출력 상한을 넘으면 죽인다. 비밀번호 등 민감값은 stdin으로만 전달한다.
 */
export function runCommand(
  command: string,
  args: string[],
  stdinData?: string,
  options: { timeoutMs?: number; maxOutputBytes?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  const commandPath = resolveCommandPath(command);
  const maxOutput = options.maxOutputBytes ?? MAX_COMMAND_OUTPUT_BYTES;
  return new Promise((resolve, reject) => {
    const child = spawn(commandPath, args, {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
      },
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 15000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutput) {
        child.kill("SIGKILL");
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxOutput) {
        child.kill("SIGKILL");
        return;
      }
      stderrChunks.push(chunk);
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new AgentError(500, "COMMAND_FAILED", `명령 실행 실패: ${command} (${err.message})`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (stdoutBytes > maxOutput || stderrBytes > maxOutput) {
        reject(new AgentError(500, "COMMAND_FAILED", `${command} 출력이 상한을 초과했습니다.`));
        return;
      }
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

function assertPasswordPolicy(password: string): void {
  const problem = validatePassword(password);
  if (problem) throw badRequest(problem);
}

/** 중지하면 시스템이 망가지는 핵심 유닛. start는 허용하고 stop/restart만 막는다. */
const PROTECTED_UNITS = new Set([
  "systemd-journald.service",
  "systemd-logind.service",
  "systemd-udevd.service",
  "dbus.service",
  "systemd-networkd.service",
  "systemd-resolved.service",
  "init.scope",
  "-.mount",
]);

function normalizeUnit(unit: string): string {
  return unit.includes(".") ? unit : `${unit}.service`;
}

/**
 * host 모드: 실제 리눅스 계정을 관리한다. 에이전트는 호스트에서 root로 실행되는 것을 전제한다.
 * 조회는 /etc/passwd·/etc/group 파싱, 변경은 허용목록 명령을 인자 배열로만 실행한다.
 */
export class HostBackend implements AgentBackend {
  readonly mode = "host" as const;
  private processSample: { at: number; jiffies: Map<number, number> } | null = null;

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

  private assertGroupsExist(groupNames: string[]): void {
    const knownGroups = new Set(this.groups().map((g) => g.name));
    for (const groupName of groupNames) {
      if (!knownGroups.has(groupName)) {
        throw badRequest(`존재하지 않는 그룹입니다: ${groupName}`);
      }
    }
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
    // 부분 적용 방지: 실행 전에 전부 검증한다.
    if (input.password !== undefined) assertPasswordPolicy(input.password);
    if (this.passwd().some((e) => e.username === input.username)) {
      throw conflict(`이미 존재하는 사용자입니다: ${input.username}`);
    }
    this.assertGroupsExist(input.groups);
    const args = ["-m", "-d", homeDirFor(input.username), "-s", input.shell];
    if (input.groups.length > 0) args.push("-G", input.groups.join(","));
    args.push(input.username);
    await runCommand("useradd", args);
    if (input.password) {
      try {
        await this.setPassword(input.username, input.password);
      } catch (err) {
        // 비밀번호 설정 실패 시 방금 만든 계정을 되돌린다.
        await runCommand("userdel", ["-r", input.username]).catch(() => undefined);
        throw err;
      }
    }
    const groups = this.groups();
    return this.toUser(this.findEntry(input.username), groups, lockedUsers());
  }

  async patchUser(name: string, patch: PatchUserInput): Promise<LinuxUser> {
    this.assertManageable(name);
    // 검증 선행: 그룹이 없으면 셸 변경 같은 앞 단계도 적용하지 않는다.
    if (patch.groups !== undefined) this.assertGroupsExist(patch.groups);
    if (patch.shell !== undefined) await runCommand("usermod", ["-s", patch.shell, name]);
    if (patch.groups !== undefined) {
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
    // 개행 주입 차단: chpasswd stdin에 두 줄이 들어가 root 비밀번호를 바꾸는 것을 막는다.
    assertPasswordPolicy(password);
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
    // 시스템/잠긴 계정은 터미널 대상이 아니다(root 포함).
    if (entry.uid < 1000 || entry.uid >= 65534 || isReservedName(username)) {
      throw forbidden("시스템 계정으로는 터미널을 열 수 없습니다.");
    }
    if (lockedUsers().has(username)) {
      throw forbidden("잠긴 계정으로는 터미널을 열 수 없습니다.");
    }
    const groupIds = this.groups()
      .filter((g) => g.gid === entry.gid || g.members.includes(username))
      .map((g) => g.gid);
    return {
      username: entry.username,
      shell: entry.shell,
      home: entry.home,
      uid: entry.uid,
      gid: entry.gid,
      groupIds: [...new Set(groupIds)],
      locked: false,
    };
  }

  // ---- 서비스 (systemctl/journalctl 허용목록) ----
  async listServices(): Promise<ServiceInfo[]> {
    const [unitsResult, filesResult] = await Promise.all([
      runCommand("systemctl", [
        "list-units",
        "--type=service",
        "--all",
        "--no-legend",
        "--no-pager",
        "--plain",
      ]),
      runCommand("systemctl", [
        "list-unit-files",
        "--type=service",
        "--no-legend",
        "--no-pager",
      ]).catch(() => ({ stdout: "", stderr: "" })),
    ]);
    const enabledByUnit = new Map<string, boolean>();
    for (const line of filesResult.stdout.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 2 && parts[0]) {
        enabledByUnit.set(parts[0], parts[1] === "enabled" || parts[1] === "enabled-runtime");
      }
    }
    const services: ServiceInfo[] = [];
    for (const line of unitsResult.stdout.split("\n")) {
      const trimmed = line.trim().replace(/^●\s*/, "");
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 4 || !parts[0]?.endsWith(".service")) continue;
      services.push({
        unit: parts[0],
        description: parts.slice(4).join(" "),
        activeState: parts[2] ?? "",
        subState: parts[3] ?? "",
        enabled: enabledByUnit.get(parts[0]) ?? null,
      });
    }
    // 로드되지 않은 unit 파일도 목록에 포함한다.
    const seen = new Set(services.map((s) => s.unit));
    for (const [unit, enabled] of enabledByUnit) {
      if (!seen.has(unit) && unit.endsWith(".service") && !unit.includes("@")) {
        services.push({
          unit,
          description: "",
          activeState: "inactive",
          subState: "dead",
          enabled,
        });
      }
    }
    return services.sort((a, b) => a.unit.localeCompare(b.unit));
  }

  async serviceAction(unit: string, action: ServiceAction): Promise<ServiceInfo> {
    const problem = validateServiceUnit(unit);
    if (problem) throw badRequest(problem);
    const normalized = normalizeUnit(unit);
    if (action !== "start" && PROTECTED_UNITS.has(normalized)) {
      throw forbidden(`핵심 시스템 서비스는 중지/재시작할 수 없습니다: ${normalized}`);
    }
    await runCommand("systemctl", [action, normalized], undefined, { timeoutMs: 60000 });
    const services = await this.listServices();
    const found = services.find((s) => s.unit === normalized);
    return (
      found ?? {
        unit: normalized,
        description: "",
        activeState: action === "stop" ? "inactive" : "active",
        subState: action === "stop" ? "dead" : "running",
        enabled: null,
      }
    );
  }

  async serviceLogs(unit: string, lines: number): Promise<string[]> {
    const problem = validateServiceUnit(unit);
    if (problem) throw badRequest(problem);
    const clamped = Math.min(1000, Math.max(1, Math.floor(lines) || 200));
    const result = await runCommand(
      "journalctl",
      ["-u", normalizeUnit(unit), "-n", String(clamped), "--no-pager", "-o", "short-iso"],
      undefined,
      { maxOutputBytes: 1024 * 1024 },
    );
    return result.stdout.split("\n").filter((line) => line.length > 0);
  }

  // ---- 프로세스 (/proc) ----
  async listProcesses(): Promise<ProcessInfo[]> {
    const passwdByUid = new Map(this.passwd().map((e) => [e.uid, e.username]));
    const pageSize = 4096;
    const clockTicks = 100;
    let uptimeSec = 0;
    try {
      uptimeSec = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) || 0;
    } catch {
      uptimeSec = 0;
    }
    const now = Date.now();
    const previous = this.processSample;
    const currentJiffies = new Map<number, number>();
    const processes: ProcessInfo[] = [];

    let pidDirs: string[] = [];
    try {
      pidDirs = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
    } catch {
      return [];
    }
    for (const pidDir of pidDirs) {
      const pid = Number(pidDir);
      try {
        const statContent = readFileSync(`/proc/${pid}/stat`, "utf8");
        const commStart = statContent.indexOf("(");
        const commEnd = statContent.lastIndexOf(")");
        if (commStart === -1 || commEnd === -1) continue;
        const comm = statContent.slice(commStart + 1, commEnd);
        const rest = statContent.slice(commEnd + 2).split(" ");
        // rest[0]=state(field3) 기준: utime=field14, stime=field15, starttime=field22, rss=field24
        const utime = Number(rest[11]) || 0;
        const stime = Number(rest[12]) || 0;
        const startTime = Number(rest[19]) || 0;
        const rssPages = Number(rest[21]) || 0;
        const totalJiffies = utime + stime;
        currentJiffies.set(pid, totalJiffies);

        let cpuPercent = 0;
        if (previous && previous.jiffies.has(pid) && now > previous.at) {
          const deltaJiffies = totalJiffies - (previous.jiffies.get(pid) ?? 0);
          cpuPercent = Math.max(
            0,
            Math.round(((deltaJiffies / clockTicks) / ((now - previous.at) / 1000)) * 1000) / 10,
          );
        } else if (uptimeSec > 0) {
          const ageSec = Math.max(1, uptimeSec - startTime / clockTicks);
          cpuPercent = Math.round(((totalJiffies / clockTicks) / ageSec) * 1000) / 10;
        }

        let uid = -1;
        try {
          const status = readFileSync(`/proc/${pid}/status`, "utf8");
          const uidLine = status.split("\n").find((line) => line.startsWith("Uid:"));
          uid = Number(uidLine?.split(/\s+/)[1]) || 0;
        } catch {
          uid = -1;
        }
        let command = comm;
        try {
          const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8")
            .split("\0")
            .filter(Boolean)
            .join(" ")
            .trim();
          if (cmdline) command = cmdline.slice(0, 512);
        } catch {
          // 커널 스레드 등은 comm만 쓴다.
        }
        processes.push({
          pid,
          user: passwdByUid.get(uid) ?? (uid >= 0 ? String(uid) : ""),
          cpuPercent,
          memoryBytes: Math.max(0, rssPages) * pageSize,
          command,
        });
      } catch {
        // 조회 중 종료된 프로세스는 건너뛴다.
      }
    }
    this.processSample = { at: now, jiffies: currentJiffies };
    return processes;
  }

  async killProcess(pid: number): Promise<void> {
    if (!Number.isInteger(pid) || pid <= 1) {
      throw badRequest("프로세스 번호가 올바르지 않습니다.");
    }
    if (pid === process.pid || pid === process.ppid) {
      throw forbidden("에이전트 자신/부모 프로세스는 종료할 수 없습니다.");
    }
    // 커널 스레드(cmdline 비어 있고 ppid 0)는 보호한다.
    try {
      const statContent = readFileSync(`/proc/${pid}/stat`, "utf8");
      const commEnd = statContent.lastIndexOf(")");
      const rest = statContent.slice(commEnd + 2).split(" ");
      const ppid = Number(rest[1]) || 0;
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (ppid === 0 && cmdline.length === 0) {
        throw forbidden("커널 프로세스는 종료할 수 없습니다.");
      }
    } catch (err) {
      if (err instanceof AgentError) throw err;
      throw notFound(`프로세스 ${pid}을(를) 찾을 수 없습니다.`);
    }
    try {
      process.kill(pid, "SIGTERM");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") throw notFound(`프로세스 ${pid}을(를) 찾을 수 없습니다.`);
      if (code === "EPERM") throw forbidden("이 프로세스를 종료할 권한이 없습니다.");
      throw err;
    }
  }
}
