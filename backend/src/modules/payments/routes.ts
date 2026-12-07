import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Container } from "../../container.js";
import { actorOf, typed } from "../../lib/route.js";
import { verifyTurnstile } from "../../lib/turnstile.js";
import { dateRangeQuery, pageQuery, paged } from "../../lib/pagination.js";
import { MAX_MINOR } from "../../lib/money.js";

const id = z.object({ id: z.string().uuid() });

export async function paymentRoutes(app: FastifyInstance, c: Container) {
  const r = typed(app);
  const security = [{ cookieAuth: [] }];
  const bool = z.enum(["true", "false"]).transform((v) => v === "true");

  // ---- public ----
  r.post(
    "/v1/public/invoices/:token/payments",
    {
      config: { rateLimit: { max: 10, timeWindow: "10 minutes" } },
      schema: {
        tags: ["Public payments"],
        summary: "Start paying an invoice (amount is taken from the invoice, never from the request)",
        params: z.object({ token: z.string().min(20).max(200) }),
        body: z.object({ channel: z.enum(["card", "mobile_money"]), phone: z.string().trim().max(20).optional(), turnstileToken: z.string().max(2048).optional() }),
      },
    },
    async (req, reply) => {
      if (req.body.channel === "mobile_money") await verifyTurnstile(c.config.TURNSTILE_SECRET_KEY, req.body.turnstileToken, req.ip);
      const view = await c.payments.start({ token: req.params.token, channel: req.body.channel, phone: req.body.phone });
      return reply.code(201).send(view);
    },
  );

  r.get(
    "/v1/public/payments/:id",
    { config: { rateLimit: { max: 90, timeWindow: "1 minute" } }, schema: { tags: ["Public payments"], summary: "Payment status for the return/poll page (database state only)", params: id } },
    async (req) => c.payments.publicStatus(req.params.id),
  );

  // ---- admin ----
  r.get(
    "/v1/admin/payments",
    {
      preHandler: c.guard("payment:read"),
      schema: {
        tags: ["Payments"],
        security,
        summary: "List payments",
        querystring: pageQuery.extend(dateRangeQuery.shape).extend({
          status: z.enum(["PENDING", "PAID", "FAILED", "CANCELLED", "EXPIRED", "ABANDONED", "NEEDS_REVIEW"]).optional(),
          channel: z.enum(["CARD", "MOBILE_MONEY", "BANK_TRANSFER", "CASH", "OTHER"]).optional(),
          source: z.enum(["ONLINE", "MANUAL"]).optional(),
          invoiceId: z.string().uuid().optional(),
          needsReview: bool.optional(),
          q: z.string().trim().max(100).optional(),
        }),
      },
    },
    async (req) => {
      const { data, total } = await c.payments.list(req.query);
      return paged(data, total, req.query);
    },
  );

  r.get("/v1/admin/payments/:id", { preHandler: c.guard("payment:read"), schema: { tags: ["Payments"], security, summary: "Payment detail with audit history", params: id } }, async (req) => c.payments.get(req.params.id));

  r.post("/v1/admin/payments/:id/reconcile", { preHandler: c.guard("payment:manage"), schema: { tags: ["Payments"], security, summary: "Re-check this payment with the gateway now", params: id } }, async (req) => {
    await c.payments.reconcile(req.params.id);
    await c.audit.record(actorOf(req), "payment.reconcile_requested", "Payment", req.params.id);
    return c.payments.get(req.params.id);
  });

  r.post("/v1/admin/payments/reconcile-pending", { preHandler: c.guard("payment:manage"), schema: { tags: ["Payments"], security, summary: "Run the reconciliation sweep for all pending payments now" } }, async (req) => {
    const checked = await c.payments.reconcileDue(100);
    await c.audit.record(actorOf(req), "payment.reconcile_sweep", "Payment", null, { checked });
    return { checked };
  });

  r.post(
    "/v1/admin/payments/:id/resolve",
    { preHandler: c.guard("payment:manage"), schema: { tags: ["Payments"], security, summary: "Manually close a NEEDS_REVIEW/ABANDONED payment, or acknowledge a review flag on a paid one", params: id, body: z.object({ outcome: z.enum(["FAILED", "CANCELLED", "ACKNOWLEDGED"]), note: z.string().trim().min(3).max(500) }) } },
    async (req) => c.payments.resolve(req.params.id, req.body.outcome, req.body.note, actorOf(req)),
  );

  r.post(
    "/v1/admin/payments/:id/record-refund",
    { preHandler: c.guard("payment:manage"), schema: { tags: ["Payments"], security, summary: "Record a refund made outside this system (bookkeeping only; does not move money)", params: id, body: z.object({ amountMinor: z.number().int().min(1).max(MAX_MINOR), reason: z.string().trim().min(3).max(300) }) } },
    async (req) => c.payments.recordRefund(req.params.id, req.body.amountMinor, req.body.reason, actorOf(req)),
  );
}
