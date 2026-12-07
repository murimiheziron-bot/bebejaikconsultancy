import type { Payment } from "../../generated/prisma/client.js";
import type { PaymentStatus } from "../../generated/prisma/enums.js";

export const MOBILE_WAIT_MS = 180_000; // STK push: wait up to 3 minutes, then offer retry/support
export const CARD_WINDOW_MS = 30 * 60_000;

const DISPLAY: Record<PaymentStatus, string> = {
  PENDING: "pending",
  ABANDONED: "pending",
  PAID: "paid",
  FAILED: "failed",
  CANCELLED: "cancelled",
  EXPIRED: "expired",
  NEEDS_REVIEW: "needs_review",
};

/** What the public pay/return page may see. Derived only from OUR database state. */
export function publicPayment(p: Payment & { invoice: { number: string } }, now = Date.now()) {
  const mobile = p.channel === "MOBILE_MONEY";
  const waitingUntil = mobile ? new Date(p.createdAt.getTime() + MOBILE_WAIT_MS) : null;
  const pending = p.status === "PENDING";
  const canRetry = ["FAILED", "CANCELLED", "EXPIRED", "ABANDONED"].includes(p.status) || (pending && mobile && now > waitingUntil!.getTime());
  return {
    paymentId: p.id,
    status: DISPLAY[p.status],
    channel: p.channel === "MOBILE_MONEY" ? "mobile_money" : "card",
    invoiceNumber: p.invoice.number,
    amountMinor: p.amountMinor,
    currency: p.currency,
    paidAt: p.paidAt?.toISOString() ?? null,
    nextAction: pending && p.nextActionKind ? { kind: p.nextActionKind, url: p.nextActionUrl, message: p.nextActionMessage } : null,
    waitingUntil: waitingUntil?.toISOString() ?? null,
    canRetry,
    pollAfterMs: pending ? 3000 : null,
    message:
      p.status === "NEEDS_REVIEW"
        ? "We are confirming this payment. You do not need to pay again; we will email you once it is confirmed."
        : pending && canRetry
          ? "We have not received confirmation yet. If you completed the payment, it will be confirmed shortly; otherwise you can try again or contact support."
          : null,
  };
}

/** Admin view: never exposes the stored gateway request body (contains the payer's phone) or idempotency key. */
export function adminPayment(p: Payment) {
  const { requestBody: _b, idempotencyKey: _k, ...rest } = p;
  return rest;
}
