import type { Container } from "../container.js";

/**
 * In-process background jobs (no extra infrastructure). All jobs are idempotent and safe to run on
 * several instances at once (outbox uses SKIP LOCKED; reconciliation uses row locks + idempotent updates).
 */
export function startJobs(c: Container): () => void {
  const timers: NodeJS.Timeout[] = [];
  const every = (name: string, ms: number, fn: () => Promise<unknown>) => {
    let busy = false;
    const t = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await fn();
      } catch (err) {
        c.log.error({ job: name, err: err instanceof Error ? err.message : "error" }, "job failed");
      } finally {
        busy = false;
      }
    }, ms);
    t.unref();
    timers.push(t);
  };

  every("outbox", c.config.OUTBOX_INTERVAL_SECONDS * 1000, () => c.outbox.processBatch(10));
  every("reconcile", c.config.RECONCILE_INTERVAL_SECONDS * 1000, () => c.payments.reconcileDue(50));
  every("cleanup", 3600_000, async () => {
    const now = new Date();
    await c.db.session.deleteMany({ where: { expiresAt: { lt: now } } });
    await c.db.authToken.deleteMany({ where: { OR: [{ expiresAt: { lt: new Date(now.getTime() - 7 * 86400_000) } }, { usedAt: { lt: new Date(now.getTime() - 7 * 86400_000) } }] } });
    await c.db.webhookEvent.deleteMany({ where: { status: { in: ["PROCESSED", "IGNORED"] }, receivedAt: { lt: new Date(now.getTime() - 90 * 86400_000) } } });
    await c.db.emailOutbox.deleteMany({ where: { status: "SENT", sentAt: { lt: new Date(now.getTime() - 90 * 86400_000) } } });
  });
  return () => timers.forEach(clearInterval);
}
