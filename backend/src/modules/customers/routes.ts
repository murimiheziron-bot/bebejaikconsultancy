import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Container } from "../../container.js";
import { conflict, notFound } from "../../lib/errors.js";
import { actorOf, typed } from "../../lib/route.js";
import { pageQuery, paged, skipTake } from "../../lib/pagination.js";
import { Prisma } from "../../lib/db.js";

const body = z.object({
  name: z.string().trim().min(2).max(160),
  email: z.string().trim().email().max(254),
  phone: z.string().trim().max(30).nullish(),
  company: z.string().trim().max(160).nullish(),
  address: z.string().trim().max(400).nullish(),
  notes: z.string().trim().max(4000).nullish(),
});

export async function customerRoutes(app: FastifyInstance, c: Container) {
  const r = typed(app);
  const tags = ["Customers"];
  const security = [{ cookieAuth: [] }];
  const id = z.object({ id: z.string().uuid() });

  r.get(
    "/v1/admin/customers",
    { preHandler: c.guard("customer:read"), schema: { tags, security, summary: "List customers", querystring: pageQuery.extend({ q: z.string().trim().max(100).optional(), includeArchived: z.enum(["true", "false"]).transform((v) => v === "true").optional() }) } },
    async (req) => {
      const { q, includeArchived } = req.query;
      const where: Prisma.CustomerWhereInput = {
        ...(includeArchived ? {} : { archivedAt: null }),
        ...(q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { email: { contains: q, mode: "insensitive" } }, { company: { contains: q, mode: "insensitive" } }] } : {}),
      };
      const [data, total] = await Promise.all([c.db.customer.findMany({ where, orderBy: { createdAt: "desc" }, ...skipTake(req.query) }), c.db.customer.count({ where })]);
      return paged(data, total, req.query);
    },
  );

  r.get("/v1/admin/customers/:id", { preHandler: c.guard("customer:read"), schema: { tags, security, summary: "Customer with invoices", params: id } }, async (req) => {
    const cust = await c.db.customer.findUnique({ where: { id: req.params.id }, include: { invoices: { orderBy: { createdAt: "desc" }, select: { id: true, number: true, status: true, totalMinor: true, paidMinor: true, dueDate: true } }, enquiries: { select: { id: true, service: true, status: true, createdAt: true } } } });
    if (!cust) throw notFound("Customer");
    return cust;
  });

  r.post("/v1/admin/customers", { preHandler: c.guard("customer:write"), schema: { tags, security, summary: "Create customer", body } }, async (req, reply) => {
    const email = req.body.email.toLowerCase();
    if (await c.db.customer.findUnique({ where: { email } })) throw conflict("EMAIL_TAKEN", "A customer with this email already exists");
    const created = await c.db.customer.create({ data: { ...req.body, email } });
    await c.audit.record(actorOf(req), "customer.created", "Customer", created.id);
    return reply.code(201).send(created);
  });

  r.patch(
    "/v1/admin/customers/:id",
    { preHandler: c.guard("customer:write"), schema: { tags, security, summary: "Update or archive/restore a customer", params: id, body: body.partial().extend({ archived: z.boolean().optional() }) } },
    async (req) => {
      const { archived, ...rest } = req.body;
      if (!(await c.db.customer.findUnique({ where: { id: req.params.id } }))) throw notFound("Customer");
      const data: Prisma.CustomerUpdateInput = { ...rest, ...(rest.email ? { email: rest.email.toLowerCase() } : {}), ...(archived === undefined ? {} : { archivedAt: archived ? new Date() : null }) };
      try {
        const updated = await c.db.customer.update({ where: { id: req.params.id }, data });
        await c.audit.record(actorOf(req), "customer.updated", "Customer", req.params.id, { archived });
        return updated;
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw conflict("EMAIL_TAKEN", "A customer with this email already exists");
        throw e;
      }
    },
  );
}
