import { AppError } from "./errors.js";

export const MAX_MINOR = 2_000_000_000; // stays inside PostgreSQL INTEGER; = KES 20,000,000.00
export const CURRENCY = "KES";

export interface ItemInput {
  description: string;
  quantity: number;
  unitPriceMinor: number;
}

/** Integer-only invoice maths. Tax is rounded half-up to the nearest minor unit. */
export function calcTotals(items: ItemInput[], taxRateBps: number) {
  let subtotal = 0;
  const lines = items.map((it) => {
    if (!Number.isInteger(it.quantity) || !Number.isInteger(it.unitPriceMinor)) {
      throw new AppError(400, "INVALID_AMOUNT", "Quantities and prices must be integers (minor units)");
    }
    const lineTotalMinor = it.quantity * it.unitPriceMinor;
    subtotal += lineTotalMinor;
    return { ...it, lineTotalMinor };
  });
  const taxMinor = Math.floor((subtotal * taxRateBps + 5000) / 10000);
  const totalMinor = subtotal + taxMinor;
  if (totalMinor > MAX_MINOR || totalMinor <= 0) {
    throw new AppError(400, "INVALID_AMOUNT", "Invoice total is out of range");
  }
  return { lines, subtotalMinor: subtotal, taxMinor, totalMinor };
}

export const formatMoney = (minor: number, currency = CURRENCY) =>
  `${currency} ${(minor / 100).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
