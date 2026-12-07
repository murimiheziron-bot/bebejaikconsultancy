import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../../config/env.js";
import type { Db, Tx } from "../../lib/db.js";
import { inTx, Prisma } from "../../lib/db.js";
import { AppError, conflict, notFound } from "../../lib/errors.js";
import { sha256Hex } from "../../lib/crypto.js";
import { normalizeKenyanPhone } from "../../lib/phone.js";
import type { Payment } from "../../generated/prisma/client.js";
import type { PaymentStatus } from "../../generated/prisma/enums.js";
import { SYSTEM_ACTOR, type Actor, type AuditService } from "../audit/audit.js";
import { lockInvoice, recomputeInvoice } from "../invoices/balance.js";
import type { Outbox } from "../notifications/outbox.js";
import type { Templates } from "../notifications/templates.js";
import { GatewayAmbiguousError, GatewayIdempotencyError, GatewayRejectedError, type GatewayClient, type Intent } from "./gateway.js";
import { adminPayment, CARD_WINDOW_MS, MOBILE_WAIT_MS, publicPayment } from "./dto.js";

const REPLAY_WINDOW_MS = 15 * 60_000; // re-submit an unconfirmed creation (same key + body) for up to 15 min
const STALE_PENDING_MS = 24 * 3600_000; // unresolved this long -> a human reviews it (never auto-"failed")
const OPEN: PaymentStatus[] = ["PENDING", "ABANDONED"];

type Channel = "card" | "mobile_money";

export class PaymentService {
  private readonly phoneHits = new Map<string, number[]>();

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly gateway: GatewayClient,
    private readonly audit: AuditService,
    private readonly outbox: Outbox,
    private readonly templates: Templates,
    private readonly log: FastifyBaseLogger,
  ) {}

  // ---------------------------------------------------------------- start

  /** Customer clicked "Pay". Amount/currency come from OUR invoice, never from the browser. */
  async start(input: { token: string; channel: Channel; phone?: string | undefined }) {
    if (!this.config.ZAMVI_PAYMENTS_ENABLED) {
      throw new AppError(503, "PAYMENTS_DISABLED", "Online payments are currently unavailable", { manualPaymentInstructions: this.config.MANUAL_PAYMENT_INSTRUCTIONS });
    }
    let phone: string | null = null;
    if (input.channel === "mobile_money") {
      phone = normalizeKenyanPhone(input.phone ?? "");
      if (!phone) throw new AppError(400, "INVALID_PHONE", "Enter a valid Kenyan mobile number, e.g. 0712345678");
      this.throttlePhone(phone);
    }
    const dbChannel = input.channel === "card" ? "CARD" : "MOBILE_MONEY";

    const prepared = await inTx(this.db, async (tx) => {
      const found = await tx.invoice.findUnique({ where: { publicTokenHash: sha256Hex(input.token) }, select: { id: true } });
      if (!found) throw notFound("Invoice");
      await lockInvoice(tx, found.id); // serialises concurrent attempts (double-clicks, two tabs)
      const inv = await tx.invoice.findUniqueOrThrow({ where: { id: found.id } });
      const balance = inv.totalMinor - inv.paidMinor;
      if ((inv.status !== "ISSUED" && inv.status !== "PARTIALLY_PAID") || balance <= 0) {
        throw conflict("INVOICE_NOT_PAYABLE", "This invoice cannot be paid online (already paid, void or not issued)");
      }
      const inflight = await tx.payment.findMany({ where: { invoiceId: inv.id, source: "ONLINE", status: "PENDING" } });
      for (const p of inflight) {
        const windowMs = p.channel === "MOBILE_MONEY" ? MOBILE_WAIT_MS : CARD_WINDOW_MS;
        if (Date.now() - p.createdAt.getTime() <= windowMs) {
          if (p.channel === dbChannel) return { resume: p as Payment, created: undefined };
          throw conflict("PAYMENT_IN_PROGRESS", "Another payment for this invoice is still in progress. Please wait for it to finish.");
        }
        // Stale: stop treating it as current, but keep reconciling it (the customer may still have paid).
        await tx.payment.update({ where: { id: p.id }, data: { status: "ABANDONED" } });
        await this.event(tx, p.id, "abandoned", "PENDING", "ABANDONED", "superseded by a new attempt");
      }
      const id = randomUUID();
      const returnUrl = new URL(this.config.ZAMVI_PAYMENT_RETURN_URL);
      returnUrl.searchParams.set("p", id); // our own local id only; never trusted as proof
      const body: Record<string, unknown> = {
        amount_minor: balance,
        currency: inv.currency,
        merchant_reference: id,
        provider: input.channel === "card" ? this.config.ZAMVI_CARD_PROVIDER : this.config.ZAMVI_MOBILE_PROVIDER,
        channel: input.channel,
        confirm: true,
        return_url: returnUrl.toString(),
        ...(phone ? { customer: { phone } } : {}),
      };
      const created = await tx.payment.create({
        data: {
          id,
          invoiceId: inv.id,
          source: "ONLINE",
          channel: dbChannel,
          status: "PENDING",
          amountMinor: balance,
          currency: inv.currency,
          livemode: this.config.gatewayLivemode,
          gatewayProvider: body.provider as string,
          idempotencyKey: `bj-pay-${id}`, // stable for this local payment, forever
          requestBody: JSON.stringify(body), // exact bytes reused on any retry
          events: { create: { type: "created", toStatus: "PENDING" } },
        },
      });
      return { resume: undefined, created };
    });

    if (prepared.resume) return this.publicView(prepared.resume.id);
    const created = prepared.created!;
    await this.submit(created); // gateway call happens OUTSIDE any DB transaction
    return this.publicView(created.id);
  }

  private throttlePhone(phone: string) {
    const now = Date.now();
    const hits = (this.phoneHits.get(phone) ?? []).filter((t) => now - t < 10 * 60_000);
    if (hits.length >= 3) throw new AppError(429, "TOO_MANY_ATTEMPTS", "Too many payment prompts to this number. Please wait a few minutes.");
    hits.push(now);
    this.phoneHits.set(phone, hits);
    if (this.phoneHits.size > 5000) for (const [k, v] of this.phoneHits) if (v.every((t) => now - t > 10 * 60_000)) this.phoneHits.delete(k);
  }

  /** Send (or replay, with the identical key and body) the creation request. */
  private async submit(p: Payment) {
    try {
      const intent = await this.gateway.createPaymentIntent(p.requestBody!, p.idempotencyKey!);
      await this.applyIntent(p.id, intent, "create");
    } catch (err) {
      if (err instanceof GatewayRejectedError) {
        await this.finish(p.id, "FAILED", `gateway_rejected_${err.httpStatus}`, "create_rejected");
        if (err.httpStatus === 401 || err.httpStatus === 403) this.log.error({ paymentId: p.id }, "gateway credentials rejected - check ZAMVI_API_KEY and its scopes");
      } else if (err instanceof GatewayIdempotencyError) {
        await this.review(p.id, "idempotency_conflict");
      } else if (err instanceof GatewayAmbiguousError) {
        this.log.warn({ paymentId: p.id }, "payment creation outcome unknown; will reconcile");
        await this.db.payment.update({ where: { id: p.id }, data: { lastReconciledAt: new Date() } });
        await this.db.paymentEvent.create({ data: { paymentId: p.id, type: "create_unknown", detail: "no confirmed response from gateway" } });
      } else {
        throw err;
      }
    }
  }

  // ---------------------------------------------------------------- core: verified state transitions

  /**
   * The ONLY place that can mark an online payment PAID. Callers pass gateway state that was obtained
   * server-to-server (create response or GET re-fetch) - never a browser value or a raw webhook body.
   */
  async applyIntent(paymentId: string, intent: Intent, via: string): Promise<void> {
    await inTx(this.db, async (tx) => {
      const pre = await tx.payment.findUnique({ where: { id: paymentId } });
      if (!pre) throw notFound("Payment");
      await lockInvoice(tx, pre.invoiceId); // lock order: invoice -> payment (prevents deadlocks)
      await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${paymentId}::uuid FOR UPDATE`;
      const p = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { invoice: { include: { customer: true } } } });
      if (p.status === "PAID") return; // idempotent: duplicate webhook / repeated reconcile

      const mismatches: string[] = [];
      if (intent.merchant_reference !== p.id) mismatches.push("merchant_reference");
      if (intent.status === "SUCCEEDED") {
        if (intent.amount_minor !== p.amountMinor) mismatches.push("amount");
        if (intent.currency !== p.currency) mismatches.push("currency");
        if (intent.livemode !== this.config.gatewayLivemode || intent.livemode !== p.livemode) mismatches.push("livemode");
      }
      const common = { gatewayStatus: intent.status.slice(0, 60), ...(p.intentId ? {} : { intentId: intent.id }) };

      if (mismatches.length > 0) {
        if (p.status !== "NEEDS_REVIEW") {
          await tx.payment.update({ where: { id: p.id }, data: { ...common, status: "NEEDS_REVIEW", reviewReason: `mismatch:${mismatches.join(",")}` } });
          await this.event(tx, p.id, "mismatch", p.status, "NEEDS_REVIEW", mismatches.join(","));
          await this.notifyAdmins(tx, `payment-attention:${p.id}:mismatch`, this.templates.paymentAttention({ number: p.invoice.number, paymentId: p.id, reason: `Gateway data does not match our records (${mismatches.join(", ")})` }));
        }
        return;
      }

      const next = intent.next_action;
      const actionData = next ? { nextActionKind: next.kind.slice(0, 60), nextActionUrl: next.url ?? null, nextActionMessage: next.message?.slice(0, 500) ?? null } : {};

      if (intent.status === "SUCCEEDED") {
        const late = p.status !== "PENDING";
        const paidAt = new Date();
        await tx.payment.update({ where: { id: p.id }, data: { ...common, ...actionData, status: "PAID", paidAt, reviewReason: late ? "LATE_SUCCESS" : null, failureReason: null } });
        const { invoice, overpaid } = await recomputeInvoice(tx, p.invoiceId);
        if (overpaid) await tx.payment.update({ where: { id: p.id }, data: { reviewReason: "OVERPAYMENT" } });
        await this.event(tx, p.id, "paid", p.status, "PAID", `verified via ${via}`);
        await this.audit.record(SYSTEM_ACTOR, "payment.paid", "Payment", p.id, { invoiceId: p.invoiceId, amountMinor: p.amountMinor, via }, tx);
        await this.outbox.enqueue(tx, {
          dedupeKey: `payment-receipt:${p.id}`,
          to: p.invoice.customer.email,
          ...this.templates.paymentReceipt({ number: p.invoice.number, customerName: p.invoice.customer.name, amountMinor: p.amountMinor, currency: p.currency, channel: p.channel, paidAt, fullyPaid: invoice.status === "PAID" }),
        });
        await this.notifyAdmins(tx, `payment-admin:${p.id}`, this.templates.paymentReceivedAdmin({ number: p.invoice.number, customerName: p.invoice.customer.name, amountMinor: p.amountMinor, currency: p.currency, channel: p.channel, paymentId: p.id }));
        if (late || overpaid) {
          await this.notifyAdmins(tx, `payment-attention:${p.id}:${overpaid ? "overpaid" : "late"}`, this.templates.paymentAttention({ number: p.invoice.number, paymentId: p.id, reason: overpaid ? "Invoice is now overpaid (duplicate payment) - a refund may be needed" : "Payment succeeded after the attempt had been closed" }));
        }
        return;
      }

      if (intent.status === "CANCELED" || intent.status === "EXPIRED") {
        const to: PaymentStatus = intent.status === "CANCELED" ? "CANCELLED" : "EXPIRED";
        if (OPEN.includes(p.status)) {
          await tx.payment.update({ where: { id: p.id }, data: { ...common, ...actionData, status: to } });
          await this.event(tx, p.id, "closed", p.status, to, `gateway: ${intent.status}`);
          await this.outbox.enqueue(tx, { dedupeKey: `payment-not-completed:${p.id}`, to: p.invoice.customer.email, ...this.templates.paymentNotCompleted({ number: p.invoice.number, customerName: p.invoice.customer.name, outcome: to === "CANCELLED" ? "cancelled" : "not completed in time" }) });
        }
        return;
      }

      // PROCESSING, REQUIRES_RECONCILIATION and anything unknown: stay pending. Never guess.
      await tx.payment.update({ where: { id: p.id }, data: { ...common, ...actionData } });
    });
  }

  private async finish(paymentId: string, to: "FAILED", reason: string, eventType: string) {
    await inTx(this.db, async (tx) => {
      const p = await tx.payment.findUnique({ where: { id: paymentId }, include: { invoice: { include: { customer: true } } } });
      if (!p || p.status !== "PENDING") return;
      await tx.payment.update({ where: { id: paymentId }, data: { status: to, failureReason: reason } });
      await this.event(tx, paymentId, eventType, p.status, to, reason);
      await this.outbox.enqueue(tx, { dedupeKey: `payment-not-completed:${p.id}`, to: p.invoice.customer.email, ...this.templates.paymentNotCompleted({ number: p.invoice.number, customerName: p.invoice.customer.name, outcome: "not started" }) });
      await this.notifyAdmins(tx, `payment-attention:${p.id}:failed`, this.templates.paymentAttention({ number: p.invoice.number, paymentId: p.id, reason: `Could not start payment (${reason})` }));
    });
  }

  private async review(paymentId: string, reason: string) {
    await inTx(this.db, async (tx) => {
      const p = await tx.payment.findUnique({ where: { id: paymentId }, include: { invoice: true } });
      if (!p || p.status === "PAID" || p.status === "NEEDS_REVIEW") return;
      await tx.payment.update({ where: { id: paymentId }, data: { status: "NEEDS_REVIEW", reviewReason: reason } });
      await this.event(tx, paymentId, "needs_review", p.status, "NEEDS_REVIEW", reason);
      await this.notifyAdmins(tx, `payment-attention:${p.id}:${reason}`, this.templates.paymentAttention({ number: p.invoice.number, paymentId: p.id, reason }));
    });
  }

  // ---------------------------------------------------------------- reconciliation

  /** Ask the gateway for the truth (GET), or replay an unconfirmed creation. Safe to call any time, any number of times. */
  async reconcile(paymentId: string): Promise<void> {
    const p = await this.db.payment.findUnique({ where: { id: paymentId } });
    if (!p || p.source !== "ONLINE") throw notFound("Payment");
    if (p.status === "PAID") return;
    await this.db.payment.update({ where: { id: p.id }, data: { lastReconciledAt: new Date(), reconcileAttempts: { increment: 1 } } });
    const age = Date.now() - p.createdAt.getTime();

    if (!p.intentId) {
      if (age > REPLAY_WINDOW_MS) {
        if (OPEN.includes(p.status)) await this.review(p.id, "creation_unconfirmed");
        return;
      }
      if (p.status === "PENDING") await this.submit(p); // same Idempotency-Key + exact stored body
      return;
    }
    try {
      const intent = await this.gateway.getPaymentIntent(p.intentId);
      await this.applyIntent(p.id, intent, "reconcile");
    } catch (err) {
      if (err instanceof GatewayAmbiguousError || err instanceof GatewayRejectedError || err instanceof GatewayIdempotencyError) {
        this.log.warn({ paymentId: p.id, err: err.message }, "reconcile could not reach a verdict; payment stays pending");
      } else throw err;
    }
    if (age > STALE_PENDING_MS) {
      const again = await this.db.payment.findUnique({ where: { id: p.id } });
      if (again?.status === "PENDING") await this.review(p.id, "unresolved_24h");
    }
  }

  /** Webhook hint -> look up our payment, then re-fetch from the gateway. The webhook body is never proof. */
  async reconcileByIntentId(intentId: string): Promise<"reconciled" | "unknown"> {
    const p = await this.db.payment.findUnique({ where: { intentId } });
    if (p) {
      await this.reconcile(p.id);
      return "reconciled";
    }
    // We may not have stored the intent id yet (creation response lost). Fetch it and find our payment by reference.
    let intent: Intent;
    try {
      intent = await this.gateway.getPaymentIntent(intentId); // outage -> throws -> webhook returns 503 -> gateway retries
    } catch (err) {
      if (err instanceof GatewayRejectedError && err.httpStatus === 404) return "unknown"; // not an intent of ours
      throw err;
    }
    const ref = intent.merchant_reference;
    if (!ref || !/^[0-9a-f-]{36}$/i.test(ref)) return "unknown";
    const byRef = await this.db.payment.findUnique({ where: { id: ref } });
    if (!byRef || byRef.source !== "ONLINE") return "unknown";
    await this.applyIntent(byRef.id, intent, "webhook");
    return "reconciled";
  }

  /** Scheduled sweep. Runs even when ZAMVI_PAYMENTS_ENABLED=false (the kill switch only stops NEW payments). */
  async reconcileDue(limit = 50): Promise<number> {
    const now = Date.now();
    const candidates = await this.db.payment.findMany({
      where: { source: "ONLINE", OR: [{ status: "PENDING" }, { status: "ABANDONED", createdAt: { gt: new Date(now - 48 * 3600_000) } }] },
      orderBy: [{ lastReconciledAt: { sort: "asc", nulls: "first" } }],
      take: 300,
    });
    const due = candidates.filter((p) => {
      const age = now - p.createdAt.getTime();
      const every = age < 15 * 60_000 ? 30_000 : age < 2 * 3600_000 ? 5 * 60_000 : 30 * 60_000;
      return !p.lastReconciledAt || now - p.lastReconciledAt.getTime() >= every;
    });
    let n = 0;
    for (const p of due.slice(0, limit)) {
      try {
        await this.reconcile(p.id);
        n++;
      } catch (err) {
        this.log.error({ paymentId: p.id, err: err instanceof Error ? err.message : "error" }, "reconcile failed");
      }
    }
    return n;
  }

  // ---------------------------------------------------------------- public views

  private async publicView(id: string) {
    const p = await this.db.payment.findUniqueOrThrow({ where: { id }, include: { invoice: { select: { number: true } } } });
    return publicPayment(p);
  }

  /** Status for the return/poll page. Reads our DB; opportunistically refreshes from the gateway (throttled). */
  async publicStatus(id: string) {
    let p = await this.db.payment.findUnique({ where: { id }, include: { invoice: { select: { number: true } } } });
    if (!p || p.source !== "ONLINE") throw notFound("Payment");
    if (p.status === "PENDING" && (!p.lastReconciledAt || Date.now() - p.lastReconciledAt.getTime() > 5000)) {
      await Promise.race([this.reconcile(id).catch(() => undefined), new Promise((r) => setTimeout(r, 8000))]);
      p = await this.db.payment.findUniqueOrThrow({ where: { id }, include: { invoice: { select: { number: true } } } });
    }
    return publicPayment(p);
  }

  // ---------------------------------------------------------------- admin operations

  async list(q: { status?: string | undefined; channel?: string | undefined; source?: string | undefined; invoiceId?: string | undefined; needsReview?: boolean | undefined; q?: string | undefined; from?: Date | undefined; to?: Date | undefined; page: number; pageSize: number }) {
    const where: Prisma.PaymentWhereInput = {
      ...(q.status ? { status: q.status as never } : {}),
      ...(q.channel ? { channel: q.channel as never } : {}),
      ...(q.source ? { source: q.source as never } : {}),
      ...(q.invoiceId ? { invoiceId: q.invoiceId } : {}),
      ...(q.needsReview ? { OR: [{ status: "NEEDS_REVIEW" }, { reviewReason: { not: null } }] } : {}),
      ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } } : {}),
      ...(q.q ? { AND: [{ OR: [{ invoice: { number: { contains: q.q, mode: "insensitive" } } }, { invoice: { customer: { name: { contains: q.q, mode: "insensitive" } } } }, { manualReference: { contains: q.q, mode: "insensitive" } }, { intentId: q.q }] }] } : {}),
    };
    const [rows, total] = await Promise.all([
      this.db.payment.findMany({ where, orderBy: { createdAt: "desc" }, skip: (q.page - 1) * q.pageSize, take: q.pageSize, include: { invoice: { select: { id: true, number: true, customer: { select: { id: true, name: true } } } } } }),
      this.db.payment.count({ where }),
    ]);
    return { data: rows.map(({ invoice, ...p }) => ({ ...adminPayment(p), invoice })), total };
  }

  async get(id: string) {
    const p = await this.db.payment.findUnique({ where: { id }, include: { events: { orderBy: { createdAt: "asc" } }, invoice: { select: { id: true, number: true, totalMinor: true, paidMinor: true, status: true, customer: { select: { id: true, name: true, email: true } } } } } });
    if (!p) throw notFound("Payment");
    const { events, invoice, ...rest } = p;
    return { ...adminPayment(rest), invoice, events };
  }

  async resolve(id: string, outcome: "FAILED" | "CANCELLED" | "ACKNOWLEDGED", note: string, actor: Actor) {
    await inTx(this.db, async (tx) => {
      const pre = await tx.payment.findUnique({ where: { id } });
      if (!pre) throw notFound("Payment");
      await lockInvoice(tx, pre.invoiceId);
      await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${id}::uuid FOR UPDATE`;
      const p = await tx.payment.findUniqueOrThrow({ where: { id } });
      if (outcome === "ACKNOWLEDGED") {
        if (!p.reviewReason) throw conflict("NOTHING_TO_REVIEW", "This payment has no open review flag");
        await tx.payment.update({ where: { id }, data: { reviewReason: null } });
      } else {
        if (p.status !== "NEEDS_REVIEW" && p.status !== "ABANDONED") throw conflict("NOT_RESOLVABLE", "Only payments needing review or abandoned attempts can be closed manually");
        await tx.payment.update({ where: { id }, data: { status: outcome, reviewReason: null, failureReason: `manual:${outcome.toLowerCase()}` } });
      }
      await this.event(tx, id, "resolved", p.status, outcome === "ACKNOWLEDGED" ? p.status : outcome, note.slice(0, 500));
      await this.audit.record(actor, "payment.resolved", "Payment", id, { outcome }, tx);
    });
    return this.get(id);
  }

  /** Bookkeeping only: records a refund that was executed outside this system (e.g. in the gateway dashboard). */
  async recordRefund(id: string, amountMinor: number, reason: string, actor: Actor) {
    await inTx(this.db, async (tx) => {
      const pre = await tx.payment.findUnique({ where: { id } });
      if (!pre) throw notFound("Payment");
      await lockInvoice(tx, pre.invoiceId);
      await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${id}::uuid FOR UPDATE`;
      const p = await tx.payment.findUniqueOrThrow({ where: { id } });
      if (p.status !== "PAID") throw conflict("NOT_PAID", "Only paid payments can be refunded");
      if (amountMinor > p.amountMinor - p.refundedMinor) throw new AppError(400, "REFUND_TOO_LARGE", "Refund exceeds the refundable amount");
      await tx.payment.update({ where: { id }, data: { refundedMinor: { increment: amountMinor } } });
      await recomputeInvoice(tx, p.invoiceId);
      await this.event(tx, id, "refund_recorded", "PAID", "PAID", `${amountMinor} minor units: ${reason.slice(0, 300)}`);
      await this.audit.record(actor, "payment.refund_recorded", "Payment", id, { amountMinor }, tx);
    });
    return this.get(id);
  }

  // ---------------------------------------------------------------- helpers

  private event(tx: Tx, paymentId: string, type: string, from: string | null, to: string | null, detail?: string) {
    return tx.paymentEvent.create({ data: { paymentId, type, fromStatus: from, toStatus: to, detail: detail?.slice(0, 500) ?? null } });
  }

  private notifyAdmins(tx: Tx, dedupeBase: string, t: { subject: string; html: string; text: string }) {
    return this.outbox.enqueue(
      tx,
      this.config.ADMIN_NOTIFY_EMAILS.map((to) => ({ dedupeKey: `${dedupeBase}:${to}`, to, ...t })),
    );
  }
}
