import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Container } from "../../container.js";
import { actorOf, typed } from "../../lib/route.js";
import { dateRangeQuery, pageQuery, paged, skipTake } from "../../lib/pagination.js";
import { dateOnly, parseDateOnly, todayEat } from "../../lib/dates.js";
import { toCsv } from "../../lib/csv.js";

const num = (v: unknown) => Number(v ?? 0);

export async function reportRoutes(app: FastifyInstance, c: Container) {
  const r = typed(app);
  const security = [{ cookieAuth: [] }];

  r.get(
    "/v1/admin/reports/summary",
    { preHandler: c.guard("report:read"), schema: { tags: ["Reports"], security, summary: "Dashboard overview and financial summary (defaults to the current month)", querystring: dateRangeQuery } },
    async (req) => {
      const today = todayEat();
      const from = req.query.from ?? parseDateOnly(`${today.slice(0, 7)}-01`);
      const to = req.query.to ?? new Date();
      const todayDate = parseDateOnly(today);

      const [byChannel, outstanding, overdue, invoicesByStatus, enquiriesByStatus, paymentsByStatus, daily, needsReview, newEnquiries, followUpsDue, failedEmails] = await Promise.all([
        c.db.$queryRaw<{ channel: string; count: number; gross: bigint; refunded: bigint }[]>`SELECT "channel"::text AS channel, COUNT(*)::int AS count, COALESCE(SUM("amountMinor"),0)::bigint AS gross, COALESCE(SUM("refundedMinor"),0)::bigint AS refunded FROM "Payment" WHERE "status" = 'PAID' AND "paidAt" >= ${from} AND "paidAt" <= ${to} GROUP BY 1 ORDER BY 1`,
        c.db.$queryRaw<{ amount: bigint; count: number }[]>`SELECT COALESCE(SUM("totalMinor" - "paidMinor"),0)::bigint AS amount, COUNT(*)::int AS count FROM "Invoice" WHERE "status" IN ('ISSUED','PARTIALLY_PAID')`,
        c.db.$queryRaw<{ amount: bigint; count: number }[]>`SELECT COALESCE(SUM("totalMinor" - "paidMinor"),0)::bigint AS amount, COUNT(*)::int AS count FROM "Invoice" WHERE "status" IN ('ISSUED','PARTIALLY_PAID') AND "dueDate" < ${todayDate}`,
        c.db.invoice.groupBy({ by: ["status"], _count: { _all: true } }),
        c.db.enquiry.groupBy({ by: ["status"], where: { createdAt: { gte: from, lte: to } }, _count: { _all: true } }),
        c.db.payment.groupBy({ by: ["status"], where: { createdAt: { gte: from, lte: to } }, _count: { _all: true } }),
        c.db.$queryRaw<{ day: Date; net: bigint; count: number }[]>`SELECT date_trunc('day', "paidAt" + interval '3 hours')::date AS day, COALESCE(SUM("amountMinor" - "refundedMinor"),0)::bigint AS net, COUNT(*)::int AS count FROM "Payment" WHERE "status" = 'PAID' AND "paidAt" >= ${from} AND "paidAt" <= ${to} GROUP BY 1 ORDER BY 1`,
        c.db.payment.count({ where: { OR: [{ status: "NEEDS_REVIEW" }, { reviewReason: { not: null } }] } }),
        c.db.enquiry.count({ where: { status: "NEW" } }),
        c.db.enquiry.count({ where: { followUpAt: { lte: new Date() }, status: { in: ["NEW", "CONTACTED", "IN_PROGRESS"] } } }),
        c.db.emailOutbox.count({ where: { status: "FAILED" } }),
      ]);
      const revenueGross = byChannel.reduce((a, x) => a + num(x.gross), 0);
      const refunded = byChannel.reduce((a, x) => a + num(x.refunded), 0);
      return {
        range: { from: from.toISOString(), to: to.toISOString() },
        currency: "KES",
        revenue: { grossMinor: revenueGross, refundedMinor: refunded, netMinor: revenueGross - refunded, byChannel: byChannel.map((x) => ({ channel: x.channel, count: x.count, grossMinor: num(x.gross), refundedMinor: num(x.refunded) })) },
        outstanding: { amountMinor: num(outstanding[0]?.amount), invoices: outstanding[0]?.count ?? 0 },
        overdue: { amountMinor: num(overdue[0]?.amount), invoices: overdue[0]?.count ?? 0 },
        invoicesByStatus: Object.fromEntries(invoicesByStatus.map((x) => [x.status, x._count._all])),
        enquiriesByStatus: Object.fromEntries(enquiriesByStatus.map((x) => [x.status, x._count._all])),
        paymentsByStatus: Object.fromEntries(paymentsByStatus.map((x) => [x.status, x._count._all])),
        dailyRevenue: daily.map((d) => ({ date: dateOnly(d.day), netMinor: num(d.net), payments: d.count })),
        needsAttention: { paymentsNeedingReview: needsReview, newEnquiries, followUpsDue, failedEmails },
      };
    },
  );

  const exportQuery = dateRangeQuery;
  const sendCsv = (reply: import("fastify").FastifyReply, name: string, csv: string) =>
    reply.header("Content-Type", "text/csv; charset=utf-8").header("Content-Disposition", `attachment; filename="${name}-${todayEat()}.csv"`).header("Cache-Control", "no-store").send(csv);
  const range = (q: { from?: Date | undefined; to?: Date | undefined }) => (q.from || q.to ? { gte: q.from, lte: q.to } : undefined);

  r.get("/v1/admin/exports/payments.csv", { preHandler: c.guard("report:export"), schema: { tags: ["Reports"], security, summary: "Export payments as CSV", querystring: exportQuery } }, async (req, reply) => {
    const rows = await c.db.payment.findMany({ where: { createdAt: range(req.query) }, orderBy: { createdAt: "desc" }, take: 50000, include: { invoice: { select: { number: true, customer: { select: { name: true, email: true } } } } } });
    await c.audit.record(actorOf(req), "export.payments", "Payment", null, { rows: rows.length });
    return sendCsv(reply, "payments", toCsv(["id", "created_at", "paid_at", "invoice", "customer", "customer_email", "source", "channel", "status", "currency", "amount_minor", "refunded_minor", "reference", "review_reason"], rows.map((p) => [p.id, p.createdAt, p.paidAt, p.invoice.number, p.invoice.customer.name, p.invoice.customer.email, p.source, p.channel, p.status, p.currency, p.amountMinor, p.refundedMinor, p.manualReference ?? p.intentId, p.reviewReason])));
  });

  r.get("/v1/admin/exports/invoices.csv", { preHandler: c.guard("report:export"), schema: { tags: ["Reports"], security, summary: "Export invoices as CSV", querystring: exportQuery } }, async (req, reply) => {
    const rows = await c.db.invoice.findMany({ where: { createdAt: range(req.query) }, orderBy: { createdAt: "desc" }, take: 50000, include: { customer: { select: { name: true, email: true } } } });
    await c.audit.record(actorOf(req), "export.invoices", "Invoice", null, { rows: rows.length });
    return sendCsv(reply, "invoices", toCsv(["number", "created_at", "customer", "customer_email", "status", "due_date", "currency", "subtotal_minor", "tax_minor", "total_minor", "paid_minor", "balance_minor"], rows.map((i) => [i.number, i.createdAt, i.customer.name, i.customer.email, i.status, dateOnly(i.dueDate), i.currency, i.subtotalMinor, i.taxMinor, i.totalMinor, i.paidMinor, i.totalMinor - i.paidMinor])));
  });

  r.get("/v1/admin/exports/enquiries.csv", { preHandler: c.guard("report:export"), schema: { tags: ["Reports"], security, summary: "Export enquiries as CSV", querystring: exportQuery } }, async (req, reply) => {
    const rows = await c.db.enquiry.findMany({ where: { createdAt: range(req.query) }, orderBy: { createdAt: "desc" }, take: 50000 });
    await c.audit.record(actorOf(req), "export.enquiries", "Enquiry", null, { rows: rows.length });
    return sendCsv(reply, "enquiries", toCsv(["id", "created_at", "name", "email", "phone", "company", "service", "status", "follow_up_at"], rows.map((e) => [e.id, e.createdAt, e.name, e.email, e.phone, e.company, e.service, e.status, e.followUpAt])));
  });

  // ---- audit log ----
  r.get(
    "/v1/admin/audit-logs",
    { preHandler: c.guard("audit:read"), schema: { tags: ["Audit"], security, summary: "Audit trail", querystring: pageQuery.extend(dateRangeQuery.shape).extend({ entityType: z.string().max(50).optional(), entityId: z.string().max(100).optional(), actorId: z.string().uuid().optional(), action: z.string().max(100).optional() }) } },
    async (req) => {
      const q = req.query;
      const where = { ...(q.entityType ? { entityType: q.entityType } : {}), ...(q.entityId ? { entityId: q.entityId } : {}), ...(q.actorId ? { actorId: q.actorId } : {}), ...(q.action ? { action: { contains: q.action } } : {}), ...(q.from || q.to ? { createdAt: range(q) } : {}) };
      const [data, total] = await Promise.all([c.db.auditLog.findMany({ where, orderBy: { createdAt: "desc" }, ...skipTake(q) }), c.db.auditLog.count({ where })]);
      return paged(data, total, q);
    },
  );
}
