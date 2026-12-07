import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Container } from "../../container.js";
import { actorOf, typed } from "../../lib/route.js";
import { dateRangeQuery, pageQuery, paged } from "../../lib/pagination.js";
import { MAX_MINOR } from "../../lib/money.js";

const minor = z.number().int().min(0).max(MAX_MINOR);
const item = z.object({ description: z.string().trim().min(1).max(500), quantity: z.number().int().min(1).max(100000), unitPriceMinor: minor });
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const id = z.object({ id: z.string().uuid() });
const status = z.enum(["DRAFT", "ISSUED", "PARTIALLY_PAID", "PAID", "VOID"]);

export async function invoiceRoutes(app: FastifyInstance, c: Container) {
  const r = typed(app);
  const tags = ["Invoices"];
  const security = [{ cookieAuth: [] }];
  const bool = z.enum(["true", "false"]).transform((v) => v === "true");

  r.get(
    "/v1/admin/invoices",
    { preHandler: c.guard("invoice:read"), schema: { tags, security, summary: "List invoices (money in integer minor units)", querystring: pageQuery.extend(dateRangeQuery.shape).extend({ status: status.optional(), overdue: bool.optional(), customerId: z.string().uuid().optional(), q: z.string().trim().max(100).optional() }) } },
    async (req) => {
      const { data, total } = await c.invoices.list(req.query);
      return paged(data, total, req.query);
    },
  );

  r.get("/v1/admin/invoices/:id", { preHandler: c.guard("invoice:read"), schema: { tags, security, summary: "Invoice detail with items and payments", params: id } }, async (req) => c.invoices.get(req.params.id));

  r.post(
    "/v1/admin/invoices",
    {
      preHandler: c.guard("invoice:write"),
      schema: { tags, security, summary: "Create an invoice (draft, or issue immediately)", body: z.object({ customerId: z.string().uuid(), items: z.array(item).min(1).max(50), dueDate: dateStr.optional(), taxRateBps: z.number().int().min(0).max(10000).optional(), notes: z.string().trim().max(2000).nullish(), issue: z.boolean().default(false) }) },
    },
    async (req, reply) => {
      const { issue, ...input } = req.body;
      const actor = actorOf(req);
      const created = await c.invoices.create(input, actor);
      if (issue) await c.invoices.issue(created.id, actor);
      return reply.code(201).send(await c.invoices.get(created.id));
    },
  );

  r.patch(
    "/v1/admin/invoices/:id",
    { preHandler: c.guard("invoice:write"), schema: { tags, security, summary: "Edit a DRAFT invoice", params: id, body: z.object({ customerId: z.string().uuid().optional(), items: z.array(item).min(1).max(50).optional(), dueDate: dateStr.optional(), taxRateBps: z.number().int().min(0).max(10000).optional(), notes: z.string().trim().max(2000).nullish() }) } },
    async (req) => c.invoices.updateDraft(req.params.id, req.body, actorOf(req)),
  );

  r.post("/v1/admin/invoices/:id/issue", { preHandler: c.guard("invoice:issue"), schema: { tags, security, summary: "Issue a draft and email it to the customer", params: id } }, async (req) => c.invoices.issue(req.params.id, actorOf(req)));
  r.post("/v1/admin/invoices/:id/send", { preHandler: c.guard("invoice:issue"), schema: { tags, security, summary: "Re-send the invoice email (rotates the payment link)", params: id } }, async (req) => c.invoices.send(req.params.id, actorOf(req)));
  r.post("/v1/admin/invoices/:id/void", { preHandler: c.guard("invoice:issue"), schema: { tags, security, summary: "Void an unpaid invoice", params: id, body: z.object({ reason: z.string().trim().min(3).max(500) }) } }, async (req) => c.invoices.void(req.params.id, req.body.reason, actorOf(req)));

  r.post(
    "/v1/admin/invoices/:id/payments",
    { preHandler: c.guard("payment:manage"), schema: { tags, security, summary: "Record an offline payment (bank transfer, cash, manual M-PESA)", params: id, body: z.object({ amountMinor: minor.refine((v) => v > 0, "Must be positive"), channel: z.enum(["BANK_TRANSFER", "CASH", "MOBILE_MONEY", "CARD", "OTHER"]), reference: z.string().trim().min(2).max(120) }) } },
    async (req, reply) => reply.code(201).send(await c.invoices.recordManualPayment(req.params.id, req.body, actorOf(req))),
  );

  // ---- public (token = capability link from the invoice email) ----
  r.get(
    "/v1/public/invoices/:token",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } }, schema: { tags: ["Public payments"], summary: "View an invoice by its emailed payment token", params: z.object({ token: z.string().min(20).max(200) }) } },
    async (req) => ({ ...(await c.invoices.getPublic(req.params.token)), paymentsEnabled: c.config.ZAMVI_PAYMENTS_ENABLED, manualPaymentInstructions: c.config.ZAMVI_PAYMENTS_ENABLED ? null : c.config.MANUAL_PAYMENT_INSTRUCTIONS }),
  );
}
