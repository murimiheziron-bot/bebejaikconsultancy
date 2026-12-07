import type { FastifyInstance } from "fastify";
import type { Container } from "../../container.js";
import { typed } from "../../lib/route.js";

export async function systemRoutes(app: FastifyInstance, c: Container) {
  const r = typed(app);

  r.get("/healthz", { schema: { hide: true } }, async () => ({ status: "ok" }));
  r.get("/readyz", { schema: { hide: true } }, async (_req, reply) => {
    try {
      await c.db.$queryRaw`SELECT 1`;
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "database_unavailable" });
    }
  });

  r.get("/v1/admin/system/status", { preHandler: c.guard("system:read"), schema: { tags: ["System"], security: [{ cookieAuth: [] }], summary: "Operational status (no secrets)" } }, async () => {
    const since = new Date(Date.now() - 24 * 3600_000);
    const [outboxPending, outboxFailed, webhookFailed, pendingPayments, review, recentFailures] = await Promise.all([
      c.db.emailOutbox.count({ where: { status: "PENDING" } }),
      c.db.emailOutbox.count({ where: { status: "FAILED" } }),
      c.db.webhookEvent.count({ where: { status: "FAILED", receivedAt: { gte: since } } }),
      c.db.payment.count({ where: { status: "PENDING" } }),
      c.db.payment.count({ where: { status: "NEEDS_REVIEW" } }),
      c.db.webhookEvent.findMany({ where: { status: "FAILED" }, orderBy: { receivedAt: "desc" }, take: 10, select: { eventId: true, type: true, attempts: true, error: true, receivedAt: true } }),
    ]);
    return {
      environment: c.config.NODE_ENV,
      gateway: { mode: c.config.gatewayLivemode ? "live" : "test", paymentsEnabled: c.config.ZAMVI_PAYMENTS_ENABLED, host: new URL(c.config.ZAMVI_BASE_URL).host, cardProvider: c.config.ZAMVI_CARD_PROVIDER, mobileProvider: c.config.ZAMVI_MOBILE_PROVIDER },
      email: { provider: c.email.name, pending: outboxPending, failed: outboxFailed },
      captcha: { turnstile: Boolean(c.config.TURNSTILE_SECRET_KEY) },
      payments: { pending: pendingPayments, needsReview: review },
      webhooks: { failedLast24h: webhookFailed, recentFailures },
    };
  });
}
