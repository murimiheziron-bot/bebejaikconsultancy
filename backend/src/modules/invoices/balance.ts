import type { Tx } from "../../lib/db.js";

/** Row-lock the invoice so concurrent payment/webhook/admin operations serialise. */
export async function lockInvoice(tx: Tx, invoiceId: string) {
  await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" = ${invoiceId}::uuid FOR UPDATE`;
}

/**
 * Recompute paidMinor/status from the payments ledger (single source of truth).
 * paid = sum(PAID payments) - sum(refunds). Call inside a transaction holding lockInvoice().
 */
export async function recomputeInvoice(tx: Tx, invoiceId: string) {
  const inv = await tx.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
  const agg = await tx.payment.aggregate({ where: { invoiceId, status: "PAID" }, _sum: { amountMinor: true, refundedMinor: true } });
  const paid = (agg._sum.amountMinor ?? 0) - (agg._sum.refundedMinor ?? 0);
  let status = inv.status;
  let paidAt = inv.paidAt;
  if (inv.status !== "DRAFT" && inv.status !== "VOID") {
    if (paid >= inv.totalMinor) {
      status = "PAID";
      paidAt = paidAt ?? new Date();
    } else if (paid > 0) {
      status = "PARTIALLY_PAID";
      paidAt = null;
    } else {
      status = "ISSUED";
      paidAt = null;
    }
  }
  const updated = await tx.invoice.update({ where: { id: invoiceId }, data: { paidMinor: paid, status, paidAt } });
  return { invoice: updated, overpaid: paid > inv.totalMinor };
}
