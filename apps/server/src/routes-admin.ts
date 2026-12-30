import { arch, cpus, freemem, hostname, loadavg, platform, release, totalmem, uptime } from "node:os";
import { statfsSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { LinuxGroup, LinuxUser } from "@sunset-linux/shared";
import { requirePerm } from "./auth.js";
import { auditLog, paginate, parseBody, parsePagination, type AppContext } from "./context.js";
import type { AuditRow } from "./db.js";
import { settingsView } from "./routes-auth.js";

const settingsSchema = z.object({
  siteName: z.string().min(1).max(80).optional(),
  terminalEnabled: z.boolean().optional(),
  sessionHours: z.number().int().min(1).max(24 * 30).optional(),
});

export function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get("/api/dashboard", { preHandler: requirePerm(ctx, "dashboard.read") }, async () => {
    const health = await ctx.agent.health();
    let linuxUsers: number | null = null;
    let groups: number | null = null;
    if (health?.ok) {
      try {
        const users = await ctx.agent.call<{ items: LinuxUser[] }>("GET", "/users");
        const groupList = await ctx.agent.call<{ items: LinuxGroup[] }>("GET", "/groups");
        linuxUsers = users.items.length;
        groups = groupList.items.length;
      } catch {
        linuxUsers = null;
        groups = null;
      }
    }
    const shares = ctx.db.raw.prepare("SELECT COUNT(*) AS c FROM shares").get() as { c: number };
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const auditToday = ctx.db.raw
      .prepare("SELECT COUNT(*) AS c FROM audit WHERE at >= ?")
      .get(todayStart.toISOString()) as { c: number };
    const recentAudit = ctx.db.raw
      .prepare("SELECT * FROM audit ORDER BY id DESC LIMIT 10")
      .all() as unknown as AuditRow[];

    let disk = { total: 0, free: 0, used: 0, path: ctx.config.filesRoot };
    try {
      const stats = statfsSync(ctx.config.filesRoot);
      const total = stats.blocks * stats.bsize;
      const free = stats.bavail * stats.bsize;
      disk = { total, free, used: total - free, path: ctx.config.filesRoot };
    } catch {
      // 파일 루트가 아직 없으면 0으로 표시
    }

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
        disk,
      },
      agent: {
        mode: health?.mode ?? "unknown",
        ok: health?.ok ?? false,
        version: health?.version ?? null,
      },
      counts: {
        linuxUsers,
        groups,
        shares: shares.c,
        auditToday: auditToday.c,
      },
      recentAudit: recentAudit.map((row) => ({
        id: row.id,
        at: row.at,
        actor: row.actor,
        action: row.action,
        target: row.target,
        detail: row.detail,
        ip: row.ip,
      })),
    };
  });

  app.get("/api/audit", { preHandler: requirePerm(ctx, "audit.read") }, async (req) => {
    const query = req.query as Record<string, unknown>;
    const q = String(query.q ?? "").toLowerCase();
    const action = String(query.action ?? "");
    const rows = ctx.db.raw
      .prepare("SELECT * FROM audit ORDER BY id DESC LIMIT 5000")
      .all() as unknown as AuditRow[];
    const filtered = rows.filter((row) => {
      if (action && row.action !== action) return false;
      if (!q) return true;
      return [row.actor, row.action, row.target, row.detail]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
    const page = paginate(filtered, parsePagination(query));
    return {
      total: page.total,
      items: page.items.map((row) => ({
        id: row.id,
        at: row.at,
        actor: row.actor,
        action: row.action,
        target: row.target,
        detail: row.detail,
        ip: row.ip,
      })),
    };
  });

  app.get("/api/settings", { preHandler: requirePerm(ctx, "dashboard.read") }, async () => {
    return { settings: settingsView(ctx) };
  });

  app.put("/api/settings", { preHandler: requirePerm(ctx, "settings.write") }, async (req) => {
    const body = parseBody(settingsSchema, req.body);
    if (body.siteName !== undefined) ctx.db.setSetting("siteName", body.siteName);
    if (body.terminalEnabled !== undefined) {
      ctx.db.setSetting("terminalEnabled", body.terminalEnabled ? "1" : "0");
    }
    if (body.sessionHours !== undefined) {
      ctx.db.setSetting("sessionHours", String(body.sessionHours));
    }
    auditLog(ctx, req, "settings.update", "settings", JSON.stringify(Object.keys(body)));
    return { settings: settingsView(ctx) };
  });
}
