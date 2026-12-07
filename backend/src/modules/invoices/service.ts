import type { Config } from "../../config/env.js";
import type { Db, Tx } from "../../lib/db.js";
import { inTx, Prisma } from "../../lib/db.js";
import { AppError, conflict, notFound } from "../../lib/errors.js";
import { randomToken, sha256Hex } from "../../lib/crypto.js";
import { addDaysEat, dateOnly, parseDateOnly, todayEat } from "../../lib/dates.js";
import { calcTotals, CURRENCY, type ItemInput } from "../../lib/money.js";
import type { Actor, AuditService } from "../audit/audit.js";
import type { Outbox } from "../notifications/outbox.js";
import type { Templates } from "../notifications/templates.js";
import { lockInvoice, recomputeInvoice } from "./balance.js";
import { invoiceDto, isOverdue } from "./dto.js";

export interface InvoiceInput {
  customerId: string;
  items: ItemInput[];
  dueDate?: string | undefined;
  taxRateBps?: number | undefined;
  notes?: string | null | undefined;
}

export class InvoiceService {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly audit: AuditService,
    private readonly outbox: Outbox,
    private readonly templates: Templates,
  ) {}

  private async nextNumber(tx: Tx): Promise<string> {
    const year = Number(todayEat().slice(0, 4));
    const rows = await tx.$queryRaw<{ last: number }[]>`INSERT INTO "InvoiceCounter" ("year","last") VALUES (${year},1)
      ON CONFLICT ("year") DO UPDATE SET "last" = "InvoiceCounter"."last" + 1 RETURNING "last"`;
    return `BJ-${year}-${String(rows[0]!.last).padStart(5, "0")}`;
  }

  async create(input: InvoiceInput, actor: Actor) {
    const customer = await this.db.customer.findUnique({ where: { id: input.customerId } });
    if (!customer || customer.archivedAt) throw new AppError(400, "INVALID_CUSTOMER", "Customer not found or archived");
    const rate = input.taxRateBps ?? this.config.DEFAULT_VAT_BPS;
    const t = calcTotals(input.items, rate);
    const inv = await inTx(this.db, async (tx) => {
      const number = await this.nextNumber(tx);
      const created = await tx.invoice.create({
        data: {
          number,
          customerId: customer.id,
          currency: CURRENCY,
          dueDate: parseDateOnly(input.dueDate ?? addDaysEat(this.config.INVOICE_DUE_DAYS)),
          subtotalMinor: t.subtotalMinor,
          taxRateBps: rate,
          taxMinor: t.taxMinor,
          totalMinor: t.totalMinor,
          notes: input.notes ?? null,
          createdById: actor.id ?? null,
          items: { create: t.lines.map((l, idx) => ({ position: idx + 1, description: l.description, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, lineTotalMinor: l.lineTotalMinor })) },
        },
        include: { items: true },
      });
      await this.audit.record(actor, "invoice.created", "Invoice", created.id, { number, totalMinor: t.totalMinor }, tx);
      return created;
    });
    return invoiceDto(inv);
  }

  async get(id: string) {
    const inv = await this.db.invoice.findUnique({ where: { id }, include: { items: true, customer: true, payments: { orderBy: { createdAt: "desc" } } } });
    if (!inv) throw notFound("Invoice");
    const { payments, customer, ...rest } = inv;
    return { ...invoiceDto(rest), customer, payments: payments.map(({ requestBody: _r, idempotencyKey: _k, ...p }) => p) };
  }

  async updateDraft(id: string, input: Partial<InvoiceInput>, actor: Actor) {
    const existing = await this.db.invoice.findUnique({ where: { id }, include: { items: true } });
    if (!existing) throw notFound("Invoice");
    if (existing.status !== "DRAFT") throw conflict("NOT_DRAFT", "Only draft invoices can be edited. Void it and create a new one instead.");
    const rate = input.taxRateBps ?? existing.taxRateBps;
    const items = input.items ?? existing.items.map((i) => ({ description: i.description, quantity: i.quantity, unitPriceMinor: i.unitPriceMinor }));
    const t = calcTotals(items, rate);
    const updated = await inTx(this.db, async (tx) => {
      if (input.items) {
        await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
        await tx.invoiceItem.createMany({ data: t.lines.map((l, idx) => ({ invoiceId: id, position: idx + 1, description: l.description, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, lineTotalMinor: l.lineTotalMinor })) });
      }
      const u = await tx.invoice.update({
        where: { id },
        data: { subtotalMinor: t.subtotalMinor, taxRateBps: rate, taxMinor: t.taxMinor, totalMinor: t.totalMinor, ...(input.dueDate ? { dueDate: parseDateOnly(input.dueDate) } : {}), ...(input.notes !== undefined ? { notes: input.notes } : {}), ...(input.customerId ? { customerId: input.customerId } : {}) },
        include: { items: true },
      });
      await this.audit.record(actor, "invoice.updated", "Invoice", id, { totalMinor: t.totalMinor }, tx);
      return u;
    });
    return invoiceDto(updated);
  }

  /** DRAFT -> ISSUED, then emails the customer a payment link. */
  async issue(id: string, actor: Actor) {
    const inv = await this.db.invoice.findUnique({ where: { id } });
    if (!inv) throw notFound("Invoice");
    if (inv.status !== "DRAFT") throw conflict("NOT_DRAFT", "Invoice is already issued");
    await this.db.invoice.update({ where: { id }, data: { status: "ISSUED", issuedAt: new Date() } });
    await this.audit.record(actor, "invoice.issued", "Invoice", id);
    return this.send(id, actor);
  }

  /** (Re)generates the customer payment link (invalidating older links) and emails it. */
  async send(id: string, actor: Actor) {
    const inv = await this.db.invoice.findUnique({ where: { id }, include: { customer: true } });
    if (!inv) throw notFound("Invoice");
    if (inv.status !== "ISSUED" && inv.status !== "PARTIALLY_PAID") throw conflict("NOT_PAYABLE", "Only issued, unpaid invoices can be sent");
    const raw = randomToken();
    const payLink = `${this.config.payUrl}${this.config.payUrl.includes("?") ? "&" : "?"}token=${encodeURIComponent(raw)}`;
    const t = this.templates.invoiceIssued({ number: inv.number, customerName: inv.customer.name, totalMinor: inv.totalMinor, balanceMinor: inv.totalMinor - inv.paidMinor, currency: inv.currency, dueDate: dateOnly(inv.dueDate) }, payLink);
    await inTx(this.db, async (tx) => {
      await tx.invoice.update({ where: { id }, data: { publicTokenHash: sha256Hex(raw), sentAt: new Date() } });
      await this.outbox.enqueue(tx, { dedupeKey: `invoice-sent:${id}:${Date.now()}`, to: inv.customer.email, ...t });
      await this.audit.record(actor, "invoice.sent", "Invoice", id, undefined, tx);
    });
    return { id, payLink };
  }

  async void(id: string, reason: string, actor: Actor) {
    await inTx(this.db, async (tx) => {
      await lockInvoice(tx, id);
      const inv = await tx.invoice.findUnique({ where: { id } });
      if (!inv) throw notFound("Invoice");
      if (inv.status === "VOID") throw conflict("ALREADY_VOID", "Invoice is already void");
      const blocking = await tx.payment.count({ where: { invoiceId: id, OR: [{ status: "PAID" }, { status: "PENDING" }, { status: "ABANDONED" }] } });
      if (blocking > 0) throw conflict("HAS_PAYMENTS", "Invoice has paid or in-flight payments. Resolve them (refund/review) before voiding.");
      await tx.invoice.update({ where: { id }, data: { status: "VOID", voidedAt: new Date(), publicTokenHash: null } });
      await this.audit.record(actor, "invoice.voided", "Invoice", id, { reason }, tx);
    });
    return this.get(id);
  }

  /** Record money received outside the gateway (bank transfer, cash, manual M-PESA...). */
  async recordManualPayment(id: string, input: { amountMinor: number; channel: "CARD" | "MOBILE_MONEY" | "BANK_TRANSFER" | "CASH" | "OTHER"; reference: string }, actor: Actor) {
    const result = await inTx(this.db, async (tx) => {
      await lockInvoice(tx, id);
      const inv = await tx.invoice.findUnique({ where: { id }, include: { customer: true } });
      if (!inv) throw notFound("Invoice");
      if (inv.status !== "ISSUED" && inv.status !== "PARTIALLY_PAID") throw conflict("NOT_PAYABLE", "Invoice is not payable");
      if (input.amountMinor > inv.totalMinor - inv.paidMinor) throw new AppError(400, "OVERPAYMENT", "Amount exceeds the outstanding balance");
      const payment = await tx.payment.create({
        data: { id: crypto.randomUUID(), invoiceId: id, source: "MANUAL", channel: input.channel, status: "PAID", amountMinor: input.amountMinor, currency: inv.currency, paidAt: new Date(), manualReference: input.reference, recordedById: actor.id ?? null, events: { create: { type: "manual_recorded", toStatus: "PAID", detail: `recorded by ${actor.email ?? "admin"}` } } },
      });
      const { invoice } = await recomputeInvoice(tx, id);
      const receipt = this.templates.paymentReceipt({ number: inv.number, customerName: inv.customer.name, amountMinor: input.amountMinor, currency: inv.currency, channel: input.channel, paidAt: payment.paidAt!, fullyPaid: invoice.status === "PAID" });
      await this.outbox.enqueue(tx, { dedupeKey: `payment-receipt:${payment.id}`, to: inv.customer.email, ...receipt });
      await this.audit.record(actor, "payment.manual_recorded", "Payment", payment.id, { invoiceId: id, amountMinor: input.amountMinor, channel: input.channel }, tx);
      return payment;
    });
    return result;
  }

  async list(q: { status?: string | undefined; overdue?: boolean | undefined; customerId?: string | undefined; q?: string | undefined; from?: Date | undefined; to?: Date | undefined; page: number; pageSize: number }) {
    const where: Prisma.InvoiceWhereInput = {
      ...(q.status ? { status: q.status as never } : {}),
      ...(q.customerId ? { customerId: q.customerId } : {}),
      ...(q.overdue ? { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, dueDate: { lt: parseDateOnly(todayEat()) } } : {}),
      ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } } : {}),
      ...(q.q ? { OR: [{ number: { contains: q.q, mode: "insensitive" } }, { customer: { name: { contains: q.q, mode: "insensitive" } } }, { customer: { email: { contains: q.q, mode: "insensitive" } } }] } : {}),
    };
    const [rows, total] = await Promise.all([
      this.db.invoice.findMany({ where, orderBy: { createdAt: "desc" }, skip: (q.page - 1) * q.pageSize, take: q.pageSize, include: { customer: { select: { id: true, name: true, email: true } } } }),
      this.db.invoice.count({ where }),
    ]);
    return { data: rows.map((r) => ({ ...invoiceDto(r), customer: r.customer })), total };
  }

  /** Public, token-addressed view. Returns only what the payer needs. */
  async getPublic(token: string) {
    const inv = await this.db.invoice.findUnique({ where: { publicTokenHash: sha256Hex(token) }, include: { items: true, customer: { select: { name: true } } } });
    if (!inv || inv.status === "DRAFT") throw notFound("Invoice");
    const balanceMinor = Math.max(inv.totalMinor - inv.paidMinor, 0);
    return {
      number: inv.number,
      status: inv.status,
      customerName: inv.customer.name,
      currency: inv.currency,
      dueDate: dateOnly(inv.dueDate),
      overdue: isOverdue(inv),
      items: inv.items.sort((a, b) => a.position - b.position).map((i) => ({ description: i.description, quantity: i.quantity, unitPriceMinor: i.unitPriceMinor, lineTotalMinor: i.lineTotalMinor })),
      subtotalMinor: inv.subtotalMinor,
      taxMinor: inv.taxMinor,
      totalMinor: inv.totalMinor,
      paidMinor: inv.paidMinor,
      balanceMinor,
      payable: (inv.status === "ISSUED" || inv.status === "PARTIALLY_PAID") && balanceMinor > 0,
      notes: inv.notes,
      company: { name: this.config.COMPANY_NAME, email: this.config.COMPANY_EMAIL, phone: this.config.COMPANY_PHONE, address: this.config.COMPANY_ADDRESS },
    };
  }
}
