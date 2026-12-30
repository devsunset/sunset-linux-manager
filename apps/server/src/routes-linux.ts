import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  ALLOWED_SHELLS,
  isReservedName,
  LINUX_NAME_PATTERN,
  validateLinuxName,
  validatePassword,
  type LinuxGroup,
  type LinuxUser,
} from "@sunset-linux/shared";
import { requirePerm } from "./auth.js";
import { auditLog, paginate, parseBody, parsePagination, type AppContext } from "./context.js";
import { badRequest } from "./errors.js";

const nameRef = z.string().regex(LINUX_NAME_PATTERN, "이름 형식이 올바르지 않습니다.");

const linuxPasswordField = z
  .string()
  .max(256)
  .refine((value) => validatePassword(value) === null, {
    message: "비밀번호 정책에 맞지 않습니다(8자 이상, 제어문자 불가, UTF-8 72바이트 이하).",
  });

const createUserSchema = z.object({
  username: z.string(),
  password: linuxPasswordField.optional(),
  shell: z.enum(ALLOWED_SHELLS).default("/bin/bash"),
  groups: z.array(nameRef).max(64).default([]),
});
const patchUserSchema = z.object({
  shell: z.enum(ALLOWED_SHELLS).optional(),
  groups: z.array(nameRef).max(64).optional(),
  locked: z.boolean().optional(),
});
const passwordSchema = z.object({
  password: linuxPasswordField,
});
const createGroupSchema = z.object({ name: z.string() });
const memberSchema = z.object({ username: nameRef });

function assertCreatableName(name: string): void {
  const problem = validateLinuxName(name);
  if (problem) throw badRequest(problem);
}

function assertNameRef(name: string): void {
  if (!LINUX_NAME_PATTERN.test(name)) throw badRequest("이름 형식이 올바르지 않습니다.");
}

/** 기존 사용자 대상 작업은 시스템/예약 계정(root 등)을 건드릴 수 없다. */
function assertManageableUserRef(name: string): void {
  assertNameRef(name);
  if (isReservedName(name)) throw badRequest("시스템 계정은 관리 대상이 아닙니다.");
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
      assertManageableUserRef(name);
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
      assertManageableUserRef(name);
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
      assertManageableUserRef(name);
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
      assertManageableUserRef(body.username);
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
      assertManageableUserRef(username);
      const result = await ctx.agent.call<{ group: LinuxGroup }>(
        "DELETE",
        `/groups/${encodeURIComponent(name)}/members/${encodeURIComponent(username)}`,
      );
      auditLog(ctx, req, "linux_groups.member_remove", name, `username=${username}`);
      return result;
    },
  );
}
