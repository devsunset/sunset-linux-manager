import type { FastifyInstance } from "fastify";
import { validateServiceUnit, type ProcessInfo, type ServiceInfo } from "@sunset-linux/shared";
import { requirePerm } from "./auth.js";
import { auditLog, parsePagination, type AppContext } from "./context.js";
import { badRequest } from "./errors.js";

/**
 * 서비스(systemd)/프로세스 관리 라우트.
 * 실제 실행은 에이전트 허용목록(systemctl/journalctl argv, /proc)으로만 이뤄지고,
 * 여기서는 권한·입력 검증·감사만 담당한다. 임의 명령 실행 경로는 없다.
 */
export function registerSystemRoutes(app: FastifyInstance, ctx: AppContext): void {
  const assertUnit = (unit: string): string => {
    const problem = validateServiceUnit(unit);
    if (problem) throw badRequest(problem);
    return unit;
  };

  app.get("/api/services", { preHandler: requirePerm(ctx, "services.read") }, async (req) => {
    const query = req.query as Record<string, unknown>;
    const q = String(query.q ?? "");
    const pagination = parsePagination(query);
    const params = new URLSearchParams({
      q,
      page: String(pagination.page),
      pageSize: String(pagination.pageSize),
    });
    return ctx.agent.call<{ items: ServiceInfo[]; total: number }>(
      "GET",
      `/services?${params.toString()}`,
    );
  });

  for (const action of ["start", "stop", "restart"] as const) {
    app.post(
      `/api/services/:unit/${action}`,
      { preHandler: requirePerm(ctx, "services.write") },
      async (req) => {
        const { unit } = req.params as { unit: string };
        assertUnit(unit);
        const result = await ctx.agent.call<{ service: ServiceInfo }>(
          "POST",
          `/services/${encodeURIComponent(unit)}/${action}`,
          {},
        );
        auditLog(ctx, req, `services.${action}`, unit);
        return result;
      },
    );
  }

  app.get(
    "/api/services/:unit/logs",
    { preHandler: requirePerm(ctx, "services.read") },
    async (req) => {
      const { unit } = req.params as { unit: string };
      assertUnit(unit);
      const linesRaw = Number((req.query as Record<string, unknown>).lines ?? 200);
      const lines = Number.isFinite(linesRaw)
        ? Math.min(1000, Math.max(1, Math.floor(linesRaw)))
        : 200;
      return ctx.agent.call<{ unit: string; lines: string[]; text: string }>(
        "GET",
        `/services/${encodeURIComponent(unit)}/logs?lines=${lines}`,
      );
    },
  );

  app.get("/api/processes", { preHandler: requirePerm(ctx, "processes.read") }, async (req) => {
    const query = req.query as Record<string, unknown>;
    const q = String(query.q ?? "");
    const sortRaw = String(query.sort ?? "cpu");
    const sort = ["cpu", "memory", "pid"].includes(sortRaw) ? sortRaw : "cpu";
    const params = new URLSearchParams({ q, sort });
    return ctx.agent.call<{ items: ProcessInfo[]; total: number }>(
      "GET",
      `/processes?${params.toString()}`,
    );
  });

  app.delete(
    "/api/processes/:pid",
    { preHandler: requirePerm(ctx, "processes.write") },
    async (req) => {
      const pid = Number((req.params as { pid: string }).pid);
      if (!Number.isInteger(pid) || pid <= 1) {
        throw badRequest("프로세스 번호가 올바르지 않습니다.");
      }
      const result = await ctx.agent.call<{ ok: true; pid: number }>("DELETE", `/processes/${pid}`);
      auditLog(ctx, req, "processes.kill", String(pid));
      return result;
    },
  );
}
