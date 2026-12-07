import type { FastifyBaseLogger } from "fastify";
import type { Db, Tx } from "../../lib/db.js";
import type { EmailProvider } from "./email.js";

export interface OutboxMessage {
  dedupeKey?: string;
  to: string;
  subject: string;
  html: string;
  text: string;
}

const MAX_ATTEMPTS = 8;
const LEASE_MS = 5 * 60 * 1000;

/**
 * Transactional outbox: emails are written in the same DB transaction as the business
 * change and sent later by a worker. A failed email can never roll back or block a payment.
 */
export class Outbox {
  constructor(
    private readonly db: Db,
    private readonly email: EmailProvider,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** Enqueue inside the caller's transaction. Duplicate dedupeKeys are silently ignored. */
  async enqueue(tx: Tx | Db, msgs: OutboxMessage | OutboxMessage[]) {
    const list = Array.isArray(msgs) ? msgs : [msgs];
    if (list.length === 0) return;
    await tx.emailOutbox.createMany({
      data: list.map((m) => ({ dedupeKey: m.dedupeKey ?? null, toAddress: m.to, subject: m.subject, html: m.html, text: m.text })),
      skipDuplicates: true,
    });
  }

  async processBatch(limit = 10): Promise<number> {
    const now = new Date();
    const claimed = await this.db.$queryRaw<
      { id: string; toAddress: string; subject: string; html: string; text: string; attempts: number }[]
    >`UPDATE "EmailOutbox" SET "nextAttemptAt" = ${new Date(now.getTime() + LEASE_MS)}, "attempts" = "attempts" + 1
      WHERE "id" IN (
        SELECT "id" FROM "EmailOutbox"
        WHERE "status" = 'PENDING' AND "nextAttemptAt" <= ${now}
        ORDER BY "createdAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING "id", "toAddress", "subject", "html", "text", "attempts"`;
    for (const m of claimed) {
      try {
        await this.email.send({ to: m.toAddress, subject: m.subject, html: m.html, text: m.text });
        await this.db.emailOutbox.update({ where: { id: m.id }, data: { status: "SENT", sentAt: new Date(), lastError: null } });
      } catch (err) {
        const message = err instanceof Error ? err.message.slice(0, 300) : "send failed";
        const failed = m.attempts >= MAX_ATTEMPTS;
        const backoffMin = Math.min(2 ** m.attempts, 60);
        this.log.warn({ outboxId: m.id, attempts: m.attempts, err: message }, "email send failed");
        await this.db.emailOutbox.update({
          where: { id: m.id },
          data: { status: failed ? "FAILED" : "PENDING", lastError: message, nextAttemptAt: new Date(Date.now() + backoffMin * 60_000) },
        });
      }
    }
    return claimed.length;
  }
}
