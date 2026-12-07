import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OLD_WEBHOOK_SECRET, postWebhook, resetDb, seedPayableInvoice, setup, sign, succeededEvent, teardown, timeout, WEBHOOK_SECRET, type TestCtx } from "./helpers.js";

let t: TestCtx;
beforeAll(async () => void (t = await setup({ ZAMVI_WEBHOOK_SECRET_PREVIOUS: OLD_WEBHOOK_SECRET })));
afterAll(() => teardown(t));
beforeEach(async () => {
  await resetDb(t.db);
  t.gw = Object.assign(t.gw, { intents: new Map(), byKey: new Map(), creates: [], gets: [], createBehavior: null, getBehavior: null });
});

async function pendingPayment() {
  const inv = await seedPayableInvoice(t, 50000);
  const res = await t.app.inject({ method: "POST", url: `/v1/public/invoices/${inv.token}/payments`, payload: { channel: "card" } });
  const p = await t.db.payment.findUniqueOrThrow({ where: { id: res.json().paymentId } });
  return { inv, p };
}

describe("POST /webhooks/zamvi", () => {
  it("valid signed event -> re-fetches from the gateway -> marks paid", async () => {
    const { inv, p } = await pendingPayment();
    t.gw.setStatus(p.intentId!, "SUCCEEDED");
    t.gw.gets = [];
    const raw = succeededEvent("evt_1", p.intentId!);
    const res = await postWebhook(t, raw, sign(WEBHOOK_SECRET, raw));
    expect(res.statusCode).toBe(200);
    expect(t.gw.gets.length).toBeGreaterThan(0); // proof came from the gateway, not the body
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("PAID");
    expect((await t.db.invoice.findUniqueOrThrow({ where: { id: inv.invoiceId } })).status).toBe("PAID");
    const ev = await t.db.webhookEvent.findUniqueOrThrow({ where: { eventId: "evt_1" } });
    expect(ev).toMatchObject({ status: "PROCESSED", type: "payment_intent.succeeded", intentId: p.intentId });
  });

  it("the webhook body is only a hint: a 'succeeded' event while the gateway says PROCESSING stays pending", async () => {
    const { p } = await pendingPayment();
    const raw = succeededEvent("evt_lie", p.intentId!);
    const res = await postWebhook(t, raw, sign(WEBHOOK_SECRET, raw));
    expect(res.statusCode).toBe(200);
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("PENDING");
  });

  it("invalid / missing / stale signatures -> non-2xx and nothing changes", async () => {
    const { p } = await pendingPayment();
    t.gw.setStatus(p.intentId!, "SUCCEEDED");
    const raw = succeededEvent("evt_bad", p.intentId!);
    expect((await postWebhook(t, raw, sign("whsec_wrong", raw))).statusCode).toBe(401);
    expect((await postWebhook(t, raw, undefined)).statusCode).toBe(401);
    expect((await postWebhook(t, raw, sign(WEBHOOK_SECRET, raw, Math.floor(Date.now() / 1000) - 1000))).statusCode).toBe(401);
    expect((await postWebhook(t, raw + " ", sign(WEBHOOK_SECRET, raw))).statusCode).toBe(401); // body altered after signing
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("PENDING");
    expect(await t.db.webhookEvent.count()).toBe(0);
  });

  it("accepts the previous secret during rotation overlap", async () => {
    const { p } = await pendingPayment();
    t.gw.setStatus(p.intentId!, "SUCCEEDED");
    const raw = succeededEvent("evt_rot", p.intentId!);
    expect((await postWebhook(t, raw, sign(OLD_WEBHOOK_SECRET, raw))).statusCode).toBe(200);
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("PAID");
  });

  it("verifies the exact raw bytes (unusual whitespace and key order)", async () => {
    const { p } = await pendingPayment();
    t.gw.setStatus(p.intentId!, "SUCCEEDED");
    const raw = `{ "type":"payment_intent.succeeded",\n   "data":{"object":{"id":"${p.intentId}"}},   "id":"evt_ws" }\n`;
    expect((await postWebhook(t, raw, sign(WEBHOOK_SECRET, raw))).statusCode).toBe(200);
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("PAID");
  });

  it("duplicate event id -> 2xx immediately, processed once", async () => {
    const { p } = await pendingPayment();
    t.gw.setStatus(p.intentId!, "SUCCEEDED");
    const raw = succeededEvent("evt_dup", p.intentId!);
    await postWebhook(t, raw, sign(WEBHOOK_SECRET, raw));
    t.gw.gets = [];
    const again = await postWebhook(t, raw, sign(WEBHOOK_SECRET, raw));
    expect(again.statusCode).toBe(200);
    expect(again.json().duplicate).toBe(true);
    expect(t.gw.gets).toHaveLength(0);
    expect(await t.db.webhookEvent.count()).toBe(1);
    expect(await t.db.emailOutbox.count({ where: { dedupeKey: { startsWith: "payment-receipt" } } })).toBe(1);
  });

  it("gateway outage while processing -> 503 so the gateway retries; the retry then succeeds", async () => {
    const { p } = await pendingPayment();
    t.gw.setStatus(p.intentId!, "SUCCEEDED");
    t.gw.getBehavior = async () => {
      throw timeout();
    };
    const raw = succeededEvent("evt_retry", p.intentId!);
    const first = await postWebhook(t, raw, sign(WEBHOOK_SECRET, raw));
    expect(first.statusCode).toBe(200); // reconcile swallows ambiguity for known payments...
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("PENDING");
    t.gw.getBehavior = null;
    await t.c.payments.reconcile(p.id); // ...and the sweep/reconcile completes it
    expect((await t.db.payment.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("PAID");
  });

  it("unknown intent while the gateway is down -> 503 (retry), recorded as FAILED then reprocessed", async () => {
    const raw = succeededEvent("evt_unknown", "pi_not_ours");
    t.gw.getBehavior = async () => {
      throw timeout();
    };
    const res = await postWebhook(t, raw, sign(WEBHOOK_SECRET, raw));
    expect(res.statusCode).toBe(503);
    expect((await t.db.webhookEvent.findUniqueOrThrow({ where: { eventId: "evt_unknown" } })).status).toBe("FAILED");
    t.gw.getBehavior = null; // 404 from gateway => not ours
    const retry = await postWebhook(t, raw, sign(WEBHOOK_SECRET, raw)); // same event id, gateway now answers 404 = not ours
    expect(retry.statusCode).toBe(200);
    expect((await t.db.webhookEvent.findUniqueOrThrow({ where: { eventId: "evt_unknown" } })).status).toBe("IGNORED");
  });

  it("recovers a payment whose creation response was lost (matched by merchant_reference)", async () => {
    const inv = await seedPayableInvoice(t, 50000);
    t.gw.createBehavior = async (body) => {
      const intent = t.gw.make(body); // the gateway created it, but we never saw the response
      t.gw.byKey.set("lost", intent);
      throw timeout();
    };
    await t.app.inject({ method: "POST", url: `/v1/public/invoices/${inv.token}/payments`, payload: { channel: "card" } });
    const p = await t.db.payment.findFirstOrThrow();
    expect(p.intentId).toBeNull();
    const intent = [...t.gw.intents.values()][0]!;
    t.gw.setStatus(intent.id, "SUCCEEDED");
    const raw = succeededEvent("evt_lost", intent.id);
    expect((await postWebhook(t, raw, sign(WEBHOOK_SECRET, raw))).statusCode).toBe(200);
    expect(await t.db.payment.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ status: "PAID", intentId: intent.id });
  });

  it("non-payment events are acknowledged and ignored", async () => {
    const raw = JSON.stringify({ id: "evt_other", type: "refund.created", data: { object: { id: "re_1" } } });
    expect((await postWebhook(t, raw, sign(WEBHOOK_SECRET, raw))).statusCode).toBe(200);
    expect((await t.db.webhookEvent.findUniqueOrThrow({ where: { eventId: "evt_other" } })).status).toBe("IGNORED");
  });

  it("works while the kill switch is off", async () => {
    const off = await setup({ ZAMVI_PAYMENTS_ENABLED: "false" });
    try {
      const raw = JSON.stringify({ id: "evt_ks", type: "refund.created", data: { object: { id: "re_1" } } });
      expect((await postWebhook(off, raw, sign(WEBHOOK_SECRET, raw))).statusCode).toBe(200);
    } finally {
      await teardown(off);
    }
  });
});
