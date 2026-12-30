import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  ALLOWED_SHELLS,
  LINUX_NAME_PATTERN,
  validateLinuxName,
  type LinuxGroup,
  type LinuxUser,
} from "@sunset-linux/shared";
import { requirePerm } from "./auth.js";
import { auditLog, paginate, parseBody, parsePagination, type AppContext } from "./context.js";
import type { AccountRow } from "./db.js";
import { ApiError, badRequest, forbidden, notFound } from "./errors.js";

const nameRef = z.string().regex(LINUX_NAME_PATTERN, "이름 형식이 올바르지 않습니다.");

const createUserSchema = z.object({
  username: z.string(),
  password: z.string().min(8, "비밀번호는 8자 이상이어야 합니다.").max(256).optional(),
  shell: z.enum(ALLOWED_SHELLS).default("/bin/bash"),
  groups: z.array(nameRef).max(64).default([]),
});
const patchUserSchema = z.object({
  shell: z.enum(ALLOWED_SHELLS).optional(),
  groups: z.array(nameRef).max(64).optional(),
  locked: z.boolean().optional(),
});
const passwordSchema = z.object({
  password: z.string().min(8, "비밀번호는 8자 이상이어야 합니다.").max(256),
});
const createGroupSchema = z.object({ name: z.string() });
const memberSchema = z.object({ username: nameRef });
const terminalInputSchema = z.object({ data: z.string().max(64 * 1024) });

function assertCreatableName(name: string): void {
  const problem = validateLinuxName(name);
  if (problem) throw badRequest(problem);
}

function assertNameRef(name: string): void {
  if (!LINUX_NAME_PATTERN.test(name)) throw badRequest("이름 형식이 올바르지 않습니다.");
}

export function registerLinuxRoutes(app: FastifyInstance, ctx: AppContext): void {
  // ---- 리눅스 사용자 ----
  app.get("/api/linux-users", { preHandler: requirePerm(ctx, "users.read") }, async (req) => {
    const { items } = await ctx.agent.call<{ items: LinuxUser[] }>("GET", "/users");
    const q = String((req.query as Record<string, unknown>).q ?? "").toLowerCase();
    const filtered = q
      ? items.filter(
          (u) =>
            u.username.toLowerCase().includes(q) ||
            u.groups.some((g) => g.toLowerCase().includes(q)),
        )
      : items;
    return paginate(filtered, parsePagination(req.query as Record<string, unknown>));
  });

  app.post("/api/linux-users", { preHandler: requirePerm(ctx, "users.write") }, async (req, reply) => {
    const body = parseBody(createUserSchema, req.body);
    assertCreatableName(body.username);
    const result = await ctx.agent.call<{ user: LinuxUser }>("POST", "/users", body);
    auditLog(ctx, req, "linux_users.create", body.username, `shell=${body.shell}`);
    reply.status(201);
    return result;
  });

  app.patch(
    "/api/linux-users/:name",
    { preHandler: requirePerm(ctx, "users.write") },
    async (req) => {
      const { name } = req.params as { name: string };
      assertNameRef(name);
      const body = parseBody(patchUserSchema, req.body);
      const result = await ctx.agent.call<{ user: LinuxUser }>(
        "PATCH",
        `/users/${encodeURIComponent(name)}`,
        body,
      );
      auditLog(ctx, req, "linux_users.update", name, JSON.stringify(Object.keys(body)));
      return result;
    },
  );

  app.delete(
    "/api/linux-users/:name",
    { preHandler: requirePerm(ctx, "users.write") },
    async (req) => {
      const { name } = req.params as { name: string };
      assertNameRef(name);
      const removeHome =
        String((req.query as Record<string, unknown>).removeHome ?? "") === "true";
      const result = await ctx.agent.call(
        "DELETE",
        `/users/${encodeURIComponent(name)}?removeHome=${removeHome}`,
      );
      auditLog(ctx, req, "linux_users.delete", name, `removeHome=${removeHome}`);
      return result;
    },
  );

  app.post(
    "/api/linux-users/:name/password",
    { preHandler: requirePerm(ctx, "users.write") },
    async (req) => {
      const { name } = req.params as { name: string };
      assertNameRef(name);
      const body = parseBody(passwordSchema, req.body);
      const result = await ctx.agent.call(
        "POST",
        `/users/${encodeURIComponent(name)}/password`,
        body,
      );
      // 비밀번호 값은 감사 로그에 남기지 않는다.
      auditLog(ctx, req, "linux_users.password", name);
      return result;
    },
  );

  // ---- 리눅스 그룹 ----
  app.get("/api/linux-groups", { preHandler: requirePerm(ctx, "groups.read") }, async () => {
    return ctx.agent.call<{ items: LinuxGroup[] }>("GET", "/groups");
  });

  app.post("/api/linux-groups", { preHandler: requirePerm(ctx, "groups.write") }, async (req, reply) => {
    const body = parseBody(createGroupSchema, req.body);
    assertCreatableName(body.name);
    const result = await ctx.agent.call<{ group: LinuxGroup }>("POST", "/groups", body);
    auditLog(ctx, req, "linux_groups.create", body.name);
    reply.status(201);
    return result;
  });

  app.delete(
    "/api/linux-groups/:name",
    { preHandler: requirePerm(ctx, "groups.write") },
    async (req) => {
      const { name } = req.params as { name: string };
      assertNameRef(name);
      const result = await ctx.agent.call("DELETE", `/groups/${encodeURIComponent(name)}`);
      auditLog(ctx, req, "linux_groups.delete", name);
      return result;
    },
  );

  app.post(
    "/api/linux-groups/:name/members",
    { preHandler: requirePerm(ctx, "groups.write") },
    async (req) => {
      const { name } = req.params as { name: string };
      assertNameRef(name);
      const body = parseBody(memberSchema, req.body);
      const result = await ctx.agent.call<{ group: LinuxGroup }>(
        "POST",
        `/groups/${encodeURIComponent(name)}/members`,
        body,
      );
      auditLog(ctx, req, "linux_groups.member_add", name, `username=${body.username}`);
      return result;
    },
  );

  app.delete(
    "/api/linux-groups/:name/members/:username",
    { preHandler: requirePerm(ctx, "groups.write") },
    async (req) => {
      const { name, username } = req.params as { name: string; username: string };
      assertNameRef(name);
      assertNameRef(username);
      const result = await ctx.agent.call<{ group: LinuxGroup }>(
        "DELETE",
        `/groups/${encodeURIComponent(name)}/members/${encodeURIComponent(username)}`,
      );
      auditLog(ctx, req, "linux_groups.member_remove", name, `username=${username}`);
      return result;
    },
  );

  // ---- 터미널 (에이전트 세션 프록시, 폴링) ----
  app.post("/api/terminal/sessions", { preHandler: requirePerm(ctx, "terminal.use") }, async (req, reply) => {
    const account = req.account as AccountRow;
    if (ctx.db.getSetting("terminalEnabled") === "0") {
      throw forbidden("웹 터미널이 설정에서 비활성화되어 있습니다.");
    }
    if (!account.linux_username) {
      throw badRequest("연결된 리눅스 계정이 없어 터미널을 열 수 없습니다. 관리자에게 문의하세요.");
    }
    const result = await ctx.agent.call<{ id: string; username: string }>(
      "POST",
      "/terminal/sessions",
      { username: account.linux_username },
    );
    ctx.terminalOwners.set(result.id, account.id);
    auditLog(ctx, req, "terminal.open", account.linux_username);
    reply.status(201);
    return result;
  });

  const assertSessionOwner = (req: { account?: AccountRow; params: unknown }): string => {
    const { id } = req.params as { id: string };
    const owner = ctx.terminalOwners.get(id);
    if (owner === undefined || owner !== req.account?.id) {
      throw notFound("터미널 세션을 찾을 수 없습니다.");
    }
    return id;
  };

  app.post(
    "/api/terminal/sessions/:id/input",
    { preHandler: requirePerm(ctx, "terminal.use") },
    async (req) => {
      const id = assertSessionOwner(req);
      const body = parseBody(terminalInputSchema, req.body);
      return ctx.agent.call("POST", `/terminal/sessions/${encodeURIComponent(id)}/input`, body);
    },
  );

  app.get(
    "/api/terminal/sessions/:id/output",
    { preHandler: requirePerm(ctx, "terminal.use") },
    async (req) => {
      const id = assertSessionOwner(req);
      const since = String((req.query as Record<string, unknown>).since ?? "0");
      return ctx.agent.call(
        "GET",
        `/terminal/sessions/${encodeURIComponent(id)}/output?since=${encodeURIComponent(since)}`,
      );
    },
  );

  app.delete(
    "/api/terminal/sessions/:id",
    { preHandler: requirePerm(ctx, "terminal.use") },
    async (req) => {
      const id = assertSessionOwner(req);
      const result = await ctx.agent.call(
        "DELETE",
        `/terminal/sessions/${encodeURIComponent(id)}`,
      ).catch((err: unknown) => {
        if (err instanceof ApiError && err.code === "AGENT_UNAVAILABLE") throw err;
        return { ok: true };
      });
      ctx.terminalOwners.delete(id);
      auditLog(ctx, req, "terminal.close", req.account?.linux_username ?? "");
      return result;
    },
  );
}
