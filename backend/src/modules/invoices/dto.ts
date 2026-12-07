import type { Invoice, InvoiceItem } from "../../generated/prisma/client.js";
import { dateOnly, todayEat } from "../../lib/dates.js";

export const isOverdue = (i: Pick<Invoice, "status" | "dueDate">) =>
  (i.status === "ISSUED" || i.status === "PARTIALLY_PAID") && dateOnly(i.dueDate) < todayEat();

export function invoiceDto(i: Invoice & { items?: InvoiceItem[] }) {
  const { publicTokenHash: _omit, ...rest } = i;
  return {
    ...rest,
    dueDate: dateOnly(i.dueDate),
    balanceMinor: Math.max(i.totalMinor - i.paidMinor, 0),
    overdue: isOverdue(i),
    items: i.items?.sort((a, b) => a.position - b.position),
  };
}
