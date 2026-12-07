import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GatewayRejectedError, GatewayIdempotencyError } from "../src/modules/payments/gateway.js";
import { resetDb, seedPayableInvoice, setup, teardown, timeout, type TestCtx } from "./helpers.js";

let t: TestCtx;
beforeAll(async () => void (t = await setup()));
afterAll(() => teardown(t));
beforeEach(async () => {
  await resetDb(t.db);
  t.gw = Object.assign(t.gw, { intents: new Map(), byKey: new Map(), creates: [], gets: [], createBehavior: null, getBehavior: null });
  t.email.sent = [];
});

const start = (token: string, payload: Record<string, unknown>) => t.app.inject({ method: "POST", url: `/v1/public/invoices/${token}/payments`, payload });
const status = (id: string, qs = "") => t.app.inject({ method: "GET", url: `/v1/public/payments/${id}${qs}` });
let phoneSeq = 0;
const phone = () => `07${String(10000000 + ++phoneSeq)}`; // unique per call: the per-phone throttle is process-wide
const pay = async (channel: "card" | "mobile_money" = "card", amount = 20000) => {
  const inv = await seedPayableInvoice(t, amount);
  const res = await start(inv.token, channel === "card" ? { channel } : { channel, phone: phone() });
  return { inv, res, body: res.json() };
};

describe("payment creation", () => {
  it("reads amount/currency from the DB, in integer minor units, with a stable idempotency key", async () => {
    const inv = await seedPayableInvoice(t, 20000);
    const res = await start(inv.token, { channel: "card", amount_minor: 1, amount: 1, currency: "USD", status: "paid" }); // browser-supplied values must be ignored
    expect(res.statusCode).toBe(201);
    const call = t.gw.creates[0]!;
    expect(call.body.amount_minor).toBe(20000);
    expect(Number.isInteger(call.body.amount_minor)).toBe(true);
    expect(call.body.currency).toBe("KES");
    expect(call.body).toMatchObject({ provider: "paystack", channel: "card", confirm: true });
    const p = await t.db.payment.findFirstOrThrow();
    expect(call.body.merchant_reference).toBe(p.id);
    expect(call.key).toBe(`bj-pay-${p.id}`);
    expect(p.requestBody).toBe(call.raw); // exact bytes stored for safe replay
    expect(new URL(call.body.return_url).searchParams.get("p")).toBe(p.id);
  });

  it("stores the local record BEFORE contacting the gateway", async () => {
    const inv = await seedPayableInvoice(t);
    let seenInDb = false;
    t.gw.createBehavior = async (body) => {
      seenInDb = !!(await t.db.payment.findUnique({ where: { id: body.merchant_reference } }));
      return t.gw.make(body);
    };
    await start(inv.token, { channel: "card" });
    expect(seenInDb).toBe(true);
  });

  it("card: returns the redirect but is NOT paid", async () => {
    const { body } = await pay("card");
    expect(body.status).toBe("pending");
    expect(body.nextAction).toMatchObject({ kind: "redirect", url: "https://checkout.test/pay/abc" });
    expect((await t.db.invoice.findFirstOrThrow()).status).toBe("ISSUED");
  });

  it("M-PESA: sends E.164 phone and shows a waiting state", async () => {
    const inv = await seedPayableInvoice(t);
    const body = (await start(inv.token, { channel: "mobile_money", phone: "0712 345 678" })).json();
    expect(t.gw.creates[0]!.body.customer).toEqual({ phone: "+254712345678" });
    expect(body.nextAction.kind).toBe("await_customer_confirmation");
    expect(body.waitingUntil).toBeTruthy();
    expect(body.canRetry).toBe(false);
  });

  it("M-PESA requires a valid phone", async () => {
    const inv = await seedPayableInvoice(t);
    expect((await start(inv.token, { channel: "mobile_money", phone: "123" })).statusCode).toBe(400);
    expect(t.gw.creates).toHaveLength(0);
  });

  it("double click / two tabs create ONE payment and ONE gateway call", async () => {
    const inv = await seedPayableInvoice(t);
    const [a, b] = await Promise.all([start(inv.token, { channel: "card" }), start(inv.token, { channel: "card" })]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 201]);
    expect(a.json().paymentId).toBe(b.json().paymentId);
    expect(await t.db.payment.count()).toBe(1);
    expect(t.gw.creates).toHaveLength(1);
  });

  it("refuses a different channel while one is in progress", async () => {
    const inv = await seedPayableInvoice(t);
    await start(inv.token, { channel: "card" });
    const res = await start(inv.token, { channel: "mobile_money", phone: phone() });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("PAYMENT_IN_PROGRESS");
  });

  it("refuses unknown tokens, drafts and already-paid invoices", async () => {
    expect((await start("x".repeat(43), { channel: "card" })).statusCode).toBe(404);
    const inv = await seedPayableInvoice(t);
    await t.c.invoices.recordManualPayment(inv.invoiceId, { amountMinor: 20000, channel: "CASH", reference: "cash-1" }, { email: "t" });
    expect((await start(inv.token, { channel: "card" })).statusCode).toBe(409);
  });
});

describe("kill switch", () => {
  it("blocks new payments with the manual instructions, but still reconciles existing ones", async () => {
    const { body } = await pay("card");
    const off = await setup({ ZAMVI_PAYMENTS_ENABLED: "false" });
    off.gw.intents = t.gw.intents; // same simulated gateway state
    try {
      const inv = await seedPayableInvoice(t);
      const blocked = await off.app.inject({ method: "POST", url: `/v1/public/invoices/${inv.token}/payments`, payload: { channel: "card" } });
      expect(blocked.statusCode).toBe(503);
      expect(blocked.json().error.code).toBe("PAYMENTS_DISABLED");
      expect(blocked.json().error.details.manualPaymentInstructions).toBeTruthy();
      expect(off.gw.creates).toHaveLength(0); // no new intent was created

      const intentId = (await t.db.payment.findUniqueOrThrow({ where: { id: body.paymentId } })).intentId!;
      t.gw.setStatus(intentId, "SUCCEEDED");
      await off.c.payments.reconcile(body.paymentId); // reconciliation keeps working
      expect((await t.db.payment.findUniqueOrThrow({ where: { id: body.paymentId } })).status).toBe("PAID");
    } finally {
      await off.app.close();
      await off.db.$disconnect();
    }
  });
});

describe("verification and reconciliation", () => {
  it("a browser redirect / URL parameters never mark a payment paid", async () => {
    const { body } = await pay("card");
    const res = await status(body.paymentId, "?status=paid&success=true&paid=1&intent_id=pi_x");
    expect(res.json().status).toBe("pending");
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: body.paymentId } })).status).toBe("PENDING");
  });

  it("SUCCEEDED from the gateway -> PAID, invoice PAID, receipts queued (once)", async () => {
    const { inv, body } = await pay("card");
    const p = await t.db.payment.findUniqueOrThrow({ where: { id: body.paymentId } });
    t.gw.setStatus(p.intentId!, "SUCCEEDED");
    await t.c.payments.reconcile(p.id);
    await t.c.payments.reconcile(p.id); // idempotent
    const after = await t.db.payment.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.status).toBe("PAID");
    expect(after.paidAt).toBeTruthy();
    const invoice = await t.db.invoice.findUniqueOrThrow({ where: { id: inv.invoiceId } });
    expect(invoice).toMatchObject({ status: "PAID", paidMinor: 20000 });
    const mails = await t.db.emailOutbox.findMany({ where: { dedupeKey: { startsWith: "payment-" } } });
    expect(mails.filter((m) => m.dedupeKey!.startsWith("payment-receipt")).length).toBe(1);
    expect((await status(p.id)).json().status).toBe("paid");
  });

  it.each([
    ["amount", { amount_minor: 100 }],
    ["currency", { currency: "USD" }],
    ["merchant_reference", { merchant_reference: "00000000-0000-4000-8000-000000000000" }],
    ["livemode", { livemode: true }],
  ])("%s mismatch -> NEEDS_REVIEW, never paid", async (_name, over) => {
    const { inv, body } = await pay("card");
    const p = await t.db.payment.findUniqueOrThrow({ where: { id: body.paymentId } });
    t.gw.setStatus(p.intentId!, "SUCCEEDED", over);
    await t.c.payments.reconcile(p.id);
    const after = await t.db.payment.findUniqueOrThrow({ where: { id: p.id } });
    expect(after.status).toBe("NEEDS_REVIEW");
    expect(after.reviewReason).toMatch(/^mismatch:/);
    expect((await t.db.invoice.findUniqueOrThrow({ where: { id: inv.invoiceId } })).status).toBe("ISSUED");
    expect((await status(p.id)).json().status).toBe("needs_review");
  });

  it.each([["PROCESSING", "PENDING"], ["REQUIRES_RECONCILIATION", "PENDING"], ["SOMETHING_NEW", "PENDING"], ["CANCELED", "CANCELLED"], ["EXPIRED", "EXPIRED"]])("gateway %s -> local %s", async (gwStatus, local) => {
    const { body } = await pay("card");
    const p = await t.db.payment.findUniqueOrThrow({ where: { id: body.paymentId } });
    t.gw.setStatus(p.intentId!, gwStatus);
    await t.c.payments.reconcile(p.id);
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe(local);
  });

  it("a late SUCCEEDED after CANCELED is still honoured (gateway is the authority) and flagged", async () => {
    const { body } = await pay("card");
    const p = await t.db.payment.findUniqueOrThrow({ where: { id: body.paymentId } });
    t.gw.setStatus(p.intentId!, "CANCELED");
    await t.c.payments.reconcile(p.id);
    t.gw.setStatus(p.intentId!, "SUCCEEDED");
    await t.c.payments.reconcile(p.id);
    const after = await t.db.payment.findUniqueOrThrow({ where: { id: p.id } });
    expect(after).toMatchObject({ status: "PAID", reviewReason: "LATE_SUCCESS" });
  });

  it("the public status endpoint refreshes from the gateway (throttled) but only reports DB state", async () => {
    const { body } = await pay("card");
    const p = await t.db.payment.findUniqueOrThrow({ where: { id: body.paymentId } });
    t.gw.setStatus(p.intentId!, "SUCCEEDED");
    await t.db.payment.update({ where: { id: p.id }, data: { lastReconciledAt: new Date(Date.now() - 60_000) } });
    expect((await status(p.id)).json().status).toBe("paid");
  });

  it("M-PESA pending > 3 minutes -> offers retry/support, still pending", async () => {
    const { body } = await pay("mobile_money");
    await t.db.payment.update({ where: { id: body.paymentId }, data: { createdAt: new Date(Date.now() - 4 * 60_000), lastReconciledAt: new Date() } });
    const res = (await status(body.paymentId)).json();
    expect(res.status).toBe("pending");
    expect(res.canRetry).toBe(true);
    expect(res.message).toBeTruthy();
  });
});

describe("ambiguity and idempotency", () => {
  it("a timeout on creation leaves the payment PENDING (never failed) and reconcile replays the SAME key and body", async () => {
    const inv = await seedPayableInvoice(t);
    t.gw.createBehavior = async () => {
      throw timeout();
    };
    const res = await start(inv.token, { channel: "card" });
    expect(res.statusCode).toBe(201);
    expect(res.json().status).toBe("pending");
    const p = await t.db.payment.findFirstOrThrow();
    expect(p).toMatchObject({ status: "PENDING", intentId: null });

    t.gw.createBehavior = null; // gateway is back
    await t.c.payments.reconcile(p.id);
    expect(t.gw.creates).toHaveLength(2);
    expect(t.gw.creates[1]!.key).toBe(t.gw.creates[0]!.key);
    expect(t.gw.creates[1]!.raw).toBe(t.gw.creates[0]!.raw);
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: p.id } })).intentId).toBeTruthy();
    expect(t.gw.intents.size).toBe(1); // idempotent: still one intent at the gateway
  });

  it("an unconfirmed creation older than 15 minutes goes to NEEDS_REVIEW, not failed", async () => {
    const inv = await seedPayableInvoice(t);
    t.gw.createBehavior = async () => {
      throw timeout();
    };
    await start(inv.token, { channel: "card" });
    const p = await t.db.payment.findFirstOrThrow();
    await t.db.payment.update({ where: { id: p.id }, data: { createdAt: new Date(Date.now() - 20 * 60_000) } });
    await t.c.payments.reconcile(p.id);
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("NEEDS_REVIEW");
  });

  it("a definite 400 rejection marks FAILED; a 422 idempotency conflict needs human review", async () => {
    const a = await seedPayableInvoice(t);
    t.gw.createBehavior = async () => {
      throw new GatewayRejectedError(400);
    };
    await start(a.token, { channel: "card" });
    expect((await t.db.payment.findFirstOrThrow()).status).toBe("FAILED");

    const b = await seedPayableInvoice(t);
    t.gw.createBehavior = async () => {
      throw new GatewayIdempotencyError("conflict");
    };
    await start(b.token, { channel: "card" });
    expect(await t.db.payment.count({ where: { status: "NEEDS_REVIEW" } })).toBe(1);
  });

  it("a gateway outage during reconcile leaves the payment pending", async () => {
    const { body } = await pay("card");
    t.gw.getBehavior = async () => {
      throw timeout();
    };
    await t.c.payments.reconcile(body.paymentId);
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: body.paymentId } })).status).toBe("PENDING");
  });

  it("the scheduled sweep picks up pending payments", async () => {
    const { body } = await pay("card");
    const p = await t.db.payment.findUniqueOrThrow({ where: { id: body.paymentId } });
    t.gw.setStatus(p.intentId!, "SUCCEEDED");
    await t.db.payment.update({ where: { id: p.id }, data: { lastReconciledAt: new Date(Date.now() - 120_000) } });
    expect(await t.c.payments.reconcileDue()).toBe(1);
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("PAID");
  });

  it("a stale attempt is abandoned (not lost): a late success on it is still recorded and an overpayment is flagged", async () => {
    const inv = await seedPayableInvoice(t);
    const first = (await start(inv.token, { channel: "mobile_money", phone: phone() })).json();
    await t.db.payment.update({ where: { id: first.paymentId }, data: { createdAt: new Date(Date.now() - 5 * 60_000) } });
    const second = (await start(inv.token, { channel: "mobile_money", phone: phone() })).json();
    expect(second.paymentId).not.toBe(first.paymentId);
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: first.paymentId } })).status).toBe("ABANDONED");
    const p1 = await t.db.payment.findUniqueOrThrow({ where: { id: first.paymentId } });
    const p2 = await t.db.payment.findUniqueOrThrow({ where: { id: second.paymentId } });
    t.gw.setStatus(p2.intentId!, "SUCCEEDED");
    await t.c.payments.reconcile(p2.id);
    t.gw.setStatus(p1.intentId!, "SUCCEEDED"); // customer's first prompt was paid after all
    await t.c.payments.reconcile(p1.id);
    const after = await t.db.payment.findUniqueOrThrow({ where: { id: p1.id } });
    expect(after.status).toBe("PAID");
    expect(after.reviewReason).toBe("OVERPAYMENT");
    expect((await t.db.invoice.findUniqueOrThrow({ where: { id: inv.invoiceId } })).paidMinor).toBe(40000);
  });
});
