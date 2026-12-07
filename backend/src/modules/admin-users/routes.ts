import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Container } from "../../container.js";
import { AppError, conflict, notFound } from "../../lib/errors.js";
import { actorOf, mustAdmin, typed } from "../../lib/route.js";

const role = z.enum(["SUPER_ADMIN", "ADMIN", "ACCOUNTANT", "STAFF"]);
const sel = { id: true, email: true, name: true, role: true, isActive: true, lastLoginAt: true, createdAt: true, passwordHash: true } as const;
const shape = (u: { passwordHash: string | null } & Record<string, unknown>) => {
  const { passwordHash, ...rest } = u;
  return { ...rest, invitePending: passwordHash === null };
};

export async function adminUserRoutes(app: FastifyInstance, c: Container) {
  const r = typed(app);
  const tags = ["Admin users"];
  const security = [{ cookieAuth: [] }];

  r.get("/v1/admin/users", { preHandler: c.guard("user:manage"), schema: { tags, security, summary: "List administrators" } }, async () => ({
    data: (await c.db.adminUser.findMany({ select: sel, orderBy: { createdAt: "asc" } })).map(shape),
  }));

  r.post(
    "/v1/admin/users",
    { preHandler: c.guard("user:manage"), schema: { tags, security, summary: "Invite an administrator (sends a set-password email)", body: z.object({ email: z.string().email().max(254), name: z.string().min(1).max(120), role }) } },
    async (req, reply) => {
      const email = req.body.email.toLowerCase();
      if (await c.db.adminUser.findUnique({ where: { email } })) throw conflict("EMAIL_TAKEN", "An administrator with this email already exists");
      const user = await c.db.adminUser.create({ data: { email, name: req.body.name, role: req.body.role }, select: sel });
      await c.auth.sendInvite({ id: user.id, name: user.name, email: user.email });
      await c.audit.record(actorOf(req), "admin_user.invited", "AdminUser", user.id, { role: user.role });
      return reply.code(201).send(shape(user));
    },
  );

  r.patch(
    "/v1/admin/users/:id",
    {
      preHandler: c.guard("user:manage"),
      schema: { tags, security, summary: "Update name, role or active flag", params: z.object({ id: z.string().uuid() }), body: z.object({ name: z.string().min(1).max(120).optional(), role: role.optional(), isActive: z.boolean().optional() }) },
    },
    async (req) => {
      const me = mustAdmin(req);
      const target = await c.db.adminUser.findUnique({ where: { id: req.params.id } });
      if (!target) throw notFound("Administrator");
      const { name, role: newRole, isActive } = req.body;
      if (target.id === me.id && (isActive === false || (newRole && newRole !== target.role))) {
        throw new AppError(400, "SELF_CHANGE", "You cannot deactivate or change the role of your own account");
      }
      const losesSuper = target.role === "SUPER_ADMIN" && target.isActive && (isActive === false || (newRole && newRole !== "SUPER_ADMIN"));
      if (losesSuper) {
        const others = await c.db.adminUser.count({ where: { role: "SUPER_ADMIN", isActive: true, id: { not: target.id } } });
        if (others === 0) throw new AppError(400, "LAST_SUPER_ADMIN", "At least one active super administrator is required");
      }
      const updated = await c.db.adminUser.update({ where: { id: target.id }, data: { name, role: newRole, isActive }, select: sel });
      if (isActive === false || (newRole && newRole !== target.role)) await c.auth.revokeSessions(target.id);
      await c.audit.record(actorOf(req), "admin_user.updated", "AdminUser", target.id, { role: newRole, isActive });
      return shape(updated);
    },
  );

  r.post(
    "/v1/admin/users/:id/resend-invite",
    { preHandler: c.guard("user:manage"), schema: { tags, security, summary: "Resend the set-password email", params: z.object({ id: z.string().uuid() }) } },
    async (req, reply) => {
      const u = await c.db.adminUser.findUnique({ where: { id: req.params.id } });
      if (!u || !u.isActive) throw notFound("Administrator");
      await c.auth.sendInvite(u);
      await c.audit.record(actorOf(req), "admin_user.invite_resent", "AdminUser", u.id);
      return reply.code(204).send();
    },
  );
}
