import { arch, cpus, freemem, hostname, loadavg, platform, release, totalmem, uptime } from "node:os";
import { readFileSync, statfsSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  hasControlChars,
  hasPermission,
  type LinuxGroup,
  type LinuxUser,
  type SystemMetrics,
} from "@sunset-linux/shared";
import { applySessionHoursToExisting, requirePerm } from "./auth.js";
import { auditLog, parseBody, parsePagination, type AppContext } from "./context.js";
import type { AccountRow, AuditRow } from "./db.js";
import { settingsView } from "./routes-auth.js";

const settingsSchema = z.object({
  siteName: z
    .string()
    .min(1)
    .max(80)
    .refine((value) => !hasControlChars(value), {
      message: "사이트 이름에 제어문자를 사용할 수 없습니다.",
    })
    .optional(),
  terminalEnabled: z.boolean().optional(),
  sessionHours: z.number().int().min(1).max(24 * 30).optional(),
  uploadQuotaMb: z.number().int().min(0).max(1024 * 1024).optional(),
});

function diskUsage(path: string): { total: number; free: number; used: number; usedPercent: number } {
  try {
    const stats = statfsSync(path);
    const total = stats.blocks * stats.bsize;
    const free = stats.bavail * stats.bsize;
    const used = total - free;
    return { total, free, used, usedPercent: total > 0 ? Math.round((used / total) * 1000) / 10 : 0 };
  } catch {
    return { total: 0, free: 0, used: 0, usedPercent: 0 };
  }
}

// CPU 사용률 샘플링: 이전 호출과의 차이로 계산한다.
let lastCpuSample: { idle: number; total: number; at: number; percent: number } | null = null;

function cpuPercent(): number {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  const now = Date.now();
  if (!lastCpuSample) {
    lastCpuSample = { idle, total, at: now, percent: 0 };
    return 0;
  }
  const totalDelta = total - lastCpuSample.total;
  const idleDelta = idle - lastCpuSample.idle;
  if (now - lastCpuSample.at < 250 || totalDelta <= 0) {
    return lastCpuSample.percent;
  }
  const percent = Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 1000) / 10));
  lastCpuSample = { idle, total, at: now, percent };
  return percent;
}

// 네트워크 카운터 샘플링 (/proc/net/dev, loopback 제외)
let lastNetSample: { rx: number; tx: number; at: number } | null = null;

function networkMetrics(): SystemMetrics["network"] {
  try {
    const content = readFileSync("/proc/net/dev", "utf8");
    let rx = 0;
    let tx = 0;
    for (const line of content.split("\n").slice(2)) {
      const [ifacePart, dataPart] = line.split(":");
      if (!ifacePart || !dataPart) continue;
      const iface = ifacePart.trim();
      if (!iface || iface === "lo") continue;
      const fields = dataPart.trim().split(/\s+/).map(Number);
      rx += fields[0] ?? 0;
      tx += fields[8] ?? 0;
    }
    const now = Date.now();
    let rxBytesPerSec: number | null = null;
    let txBytesPerSec: number | null = null;
    if (lastNetSample && now > lastNetSample.at) {
      const seconds = (now - lastNetSample.at) / 1000;
      rxBytesPerSec = Math.max(0, Math.round((rx - lastNetSample.rx) / seconds));
      txBytesPerSec = Math.max(0, Math.round((tx - lastNetSample.tx) / seconds));
    }
    lastNetSample = { rx, tx, at: now };
    return { rxBytes: rx, txBytes: tx, rxBytesPerSec, txBytesPerSec };
  } catch {
    return null;
  }
}

function auditView(row: AuditRow) {
  return {
    id: row.id,
    at: row.at,
    actor: row.actor,
    action: row.action,
    target: row.target,
    detail: row.detail,
    ip: row.ip,
  };
}

interface AuditFilter {
  where: string;
  params: string[];
}

function auditFilter(query: Record<string, unknown>): AuditFilter {
  const clauses: string[] = [];
  const params: string[] = [];
  const q = String(query.q ?? "").trim();
  const action = String(query.action ?? "").trim();
  const actor = String(query.actor ?? "").trim();
  const from = String(query.from ?? "").trim();
  const to = String(query.to ?? "").trim();
  if (action) {
    clauses.push("action = ?");
    params.push(action);
  }
  if (actor) {
    clauses.push("actor = ?");
    params.push(actor);
  }
  if (from) {
    clauses.push("at >= ?");
    params.push(from);
  }
  if (to) {
    clauses.push("at <= ?");
    params.push(to);
  }
  if (q) {
    const escaped = q.replace(/[%_\\]/g, (ch) => `\\${ch}`);
    clauses.push(
      "(actor LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\' OR target LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')",
    );
    const pattern = `%${escaped}%`;
    params.push(pattern, pattern, pattern, pattern);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

/** CSV 셀 이스케이프 + 수식 인젝션(=,+,-,@ 시작) 무력화. */
export function csvCell(value: string): string {
  let cell = value;
  if (/^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`;
  if (/[",\n\r]/.test(cell)) cell = `"${cell.replace(/"/g, '""')}"`;
  return cell;
}

export function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  // 에이전트 카운트 짧은 캐시(대시보드 폴링 부하 절감)
  let countsCache: { linuxUsers: number | null; groups: number | null; expiresAt: number } | null =
    null;

  app.get("/api/dashboard", { preHandler: requirePerm(ctx, "dashboard.read") }, async (req) => {
    const account = req.account as AccountRow;
    const canAudit = hasPermission(account.role, "audit.read");
    const canShare = hasPermission(account.role, "files.share");
    const canUsers = hasPermission(account.role, "users.read");
    const canGroups = hasPermission(account.role, "groups.read");

    const health = await ctx.agent.health();
    let linuxUsers: number | null = null;
    let groups: number | null = null;
    if (health?.ok && (canUsers || canGroups)) {
      if (countsCache && countsCache.expiresAt > Date.now()) {
        linuxUsers = canUsers ? countsCache.linuxUsers : null;
        groups = canGroups ? countsCache.groups : null;
      } else {
        try {
          const [users, groupList] = await Promise.all([
            ctx.agent.call<{ items: LinuxUser[] }>("GET", "/users"),
            ctx.agent.call<{ items: LinuxGroup[] }>("GET", "/groups"),
          ]);
          countsCache = {
            linuxUsers: users.items.length,
            groups: groupList.items.length,
            expiresAt: Date.now() + 3000,
          };
          linuxUsers = canUsers ? countsCache.linuxUsers : null;
          groups = canGroups ? countsCache.groups : null;
        } catch {
          linuxUsers = null;
          groups = null;
        }
      }
    }

    // 권한이 없으면 필드 자체를 생략한다(프론트 계약).
    const shares = canShare
      ? (ctx.db.raw.prepare("SELECT COUNT(*) AS c FROM shares").get() as { c: number }).c
      : undefined;
    let auditToday: number | undefined;
    let recentAudit: ReturnType<typeof auditView>[] | undefined;
    if (canAudit) {
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      auditToday = (
        ctx.db.raw
          .prepare("SELECT COUNT(*) AS c FROM audit WHERE at >= ?")
          .get(todayStart.toISOString()) as { c: number }
      ).c;
      const rows = ctx.db.raw
        .prepare("SELECT * FROM audit ORDER BY id DESC LIMIT 10")
        .all() as unknown as AuditRow[];
      recentAudit = rows.map(auditView);
    }

    const disk = diskUsage(ctx.config.filesRoot);
    return {
      system: {
        hostname: hostname(),
        platform: platform(),
        release: release(),
        arch: arch(),
        uptimeSec: Math.floor(uptime()),
        loadavg: loadavg(),
        cpuCount: cpus().length,
        memory: { total: totalmem(), free: freemem(), used: totalmem() - freemem() },
        // 파일 루트 실제 경로는 노출하지 않는다.
        disk: { total: disk.total, free: disk.free, used: disk.used },
      },
      agent: {
        mode: health?.mode ?? "unknown",
        ok: health?.ok ?? false,
        version: health?.version ?? null,
      },
      counts: {
        linuxUsers,
        groups,
        ...(shares !== undefined ? { shares } : {}),
        ...(auditToday !== undefined ? { auditToday } : {}),
      },
      ...(recentAudit !== undefined ? { recentAudit } : {}),
    };
  });

  app.get("/api/system/metrics", { preHandler: requirePerm(ctx, "dashboard.read") }, async () => {
    const memoryTotal = totalmem();
    const memoryFree = freemem();
    const memoryUsed = memoryTotal - memoryFree;
    const load = loadavg();
    const metrics: SystemMetrics = {
      cpuPercent: cpuPercent(),
      cpuCount: cpus().length,
      loadavg: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
      memory: {
        total: memoryTotal,
        free: memoryFree,
        used: memoryUsed,
        usedPercent: memoryTotal > 0 ? Math.round((memoryUsed / memoryTotal) * 1000) / 10 : 0,
      },
      disk: diskUsage(ctx.config.filesRoot),
      network: networkMetrics(),
      uptimeSec: Math.floor(uptime()),
      hostname: hostname(),
      at: new Date().toISOString(),
    };
    return metrics;
  });

  app.get("/api/audit", { preHandler: requirePerm(ctx, "audit.read") }, async (req) => {
    const query = req.query as Record<string, unknown>;
    const filter = auditFilter(query);
    const pagination = parsePagination(query);
    const totalRow = ctx.db.raw
      .prepare(`SELECT COUNT(*) AS c FROM audit ${filter.where}`)
      .get(...filter.params) as { c: number };
    const rows = ctx.db.raw
      .prepare(`SELECT * FROM audit ${filter.where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...filter.params, pagination.pageSize, pagination.offset) as unknown as AuditRow[];
    return { total: totalRow.c, items: rows.map(auditView) };
  });

  app.get("/api/audit/export.csv", { preHandler: requirePerm(ctx, "audit.read") }, async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const filter = auditFilter(query);
    const rows = ctx.db.raw
      .prepare(`SELECT * FROM audit ${filter.where} ORDER BY id DESC LIMIT 100000`)
      .all(...filter.params) as unknown as AuditRow[];
    const lines = ["id,at,actor,action,target,detail,ip"];
    for (const row of rows) {
      lines.push(
        [
          String(row.id),
          csvCell(row.at),
          csvCell(row.actor),
          csvCell(row.action),
          csvCell(row.target),
          csvCell(row.detail),
          csvCell(row.ip),
        ].join(","),
      );
    }
    auditLog(ctx, req, "audit.export", "audit", `rows=${rows.length}`);
    reply.header("content-type", "text/csv; charset=utf-8");
    reply.header("content-disposition", 'attachment; filename="audit.csv"');
    // 엑셀 한글 깨짐 방지 BOM
    return `\ufeff${lines.join("\r\n")}\r\n`;
  });

  app.get("/api/settings", { preHandler: requirePerm(ctx, "dashboard.read") }, async () => {
    return { settings: settingsView(ctx) };
  });

  app.put("/api/settings", { preHandler: requirePerm(ctx, "settings.write") }, async (req) => {
    const body = parseBody(settingsSchema, req.body);
    if (body.siteName !== undefined) ctx.db.setSetting("siteName", body.siteName);
    if (body.uploadQuotaMb !== undefined) {
      ctx.db.setSetting("uploadQuotaMb", String(body.uploadQuotaMb));
    }
    if (body.sessionHours !== undefined) {
      ctx.db.setSetting("sessionHours", String(body.sessionHours));
      // 기존 세션 만료 시각에도 즉시 반영한다.
      applySessionHoursToExisting(ctx, body.sessionHours);
    }
    if (body.terminalEnabled !== undefined) {
      ctx.db.setSetting("terminalEnabled", body.terminalEnabled ? "1" : "0");
      if (!body.terminalEnabled) {
        // 끄면 이미 열려 있는 터미널 세션도 모두 종료한다.
        await ctx.closeAllTerminals?.();
      }
    }
    auditLog(ctx, req, "settings.update", "settings", JSON.stringify(Object.keys(body)));
    return { settings: settingsView(ctx) };
  });
}
