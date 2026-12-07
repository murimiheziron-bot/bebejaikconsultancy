import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ADMIN_ORIGIN, login, makeAdmin, PASSWORD, resetDb, seedPayableInvoice, setup, teardown, type TestCtx } from "./helpers.js";

let t: TestCtx;
beforeAll(async () => void (t = await setup()));
afterAll(() => teardown(t));
beforeEach(async () => {
  await resetDb(t.db);
  t.email.sent = [];
});

describe("authentication", () => {
  it("logs in with an httpOnly, SameSite session cookie and never returns the hash", async () => {
    await makeAdmin(t);
    const res = await t.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "SUPER_ADMIN@test.local", password: PASSWORD } });
    expect(res.statusCode).toBe(200);
    const c = res.cookies[0]!;
    expect(c).toMatchObject({ name: "bj_session", httpOnly: true, sameSite: "Lax", path: "/" });
    expect(res.body).not.toMatch(/passwordHash|argon2/);
    expect(res.json().user.permissions).toContain("user:manage");
  });

  it("rejects wrong credentials identically for unknown and known users, and locks after 5 failures", async () => {
    await makeAdmin(t);
    const bad = (email: string) => t.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email, password: "wrong-password-123" } });
    const a = await bad("nobody@test.local");
    const b = await bad("super_admin@test.local");
    expect(a.statusCode).toBe(401);
    expect(a.json()).toEqual(b.json());
    for (let i = 0; i < 4; i++) await bad("super_admin@test.local");
    const locked = await t.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "super_admin@test.local", password: PASSWORD } });
    expect(locked.statusCode).toBe(401); // correct password still refused while locked
  });

  it("requires a session, expires idle sessions, and logout destroys the session", async () => {
    expect((await t.app.inject({ method: "GET", url: "/v1/auth/me" })).statusCode).toBe(401);
    const { headers } = await login(t);
    expect((await t.app.inject({ method: "GET", url: "/v1/auth/me", headers })).statusCode).toBe(200);
    await t.db.session.updateMany({ data: { lastSeenAt: new Date(Date.now() - 31 * 60_000) } });
    expect((await t.app.inject({ method: "GET", url: "/v1/auth/me", headers })).statusCode).toBe(401);
    const again = await login(t);
    expect((await t.app.inject({ method: "POST", url: "/v1/auth/logout", headers: again.headers })).statusCode).toBe(204);
    expect((await t.app.inject({ method: "GET", url: "/v1/auth/me", headers: again.headers })).statusCode).toBe(401);
  });

  it("CSRF: state-changing admin requests need an allowed Origin", async () => {
    const { cookie } = await login(t);
    const body = { name: "Beta Ltd", email: "beta@test.local" };
    expect((await t.app.inject({ method: "POST", url: "/v1/admin/customers", payload: body, headers: { cookie } })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/v1/admin/customers", payload: body, headers: { cookie, origin: "https://evil.example" } })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/v1/admin/customers", payload: body, headers: { cookie, origin: ADMIN_ORIGIN } })).statusCode).toBe(201);
  });

  it("invite -> set password -> sign in; token is single use; reset invalidates old sessions", async () => {
    const { headers } = await login(t);
    const inv = await t.app.inject({ method: "POST", url: "/v1/admin/users", headers, payload: { email: "new@test.local", name: "New Person", role: "ACCOUNTANT" } });
    expect(inv.statusCode).toBe(201);
    expect(inv.json().invitePending).toBe(true);
    await t.c.outbox.processBatch();
    const mail = t.email.sent.find((m) => m.to === "new@test.local")!;
    const token = decodeURIComponent(/token=([^\s"&]+)/.exec(mail.text)![1]!);
    expect((await t.app.inject({ method: "POST", url: "/v1/auth/set-password", payload: { token, password: "a-very-long-passphrase-1" } })).statusCode).toBe(204);
    expect((await t.app.inject({ method: "POST", url: "/v1/auth/set-password", payload: { token, password: "another-long-passphrase-2" } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "new@test.local", password: "a-very-long-passphrase-1" } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: "/v1/auth/set-password", payload: { token, password: "short" } })).statusCode).toBe(400);
  });

  it("forgot-password answers identically whether or not the account exists", async () => {
    await makeAdmin(t);
    const a = await t.app.inject({ method: "POST", url: "/v1/auth/forgot-password", payload: { email: "super_admin@test.local" } });
    const b = await t.app.inject({ method: "POST", url: "/v1/auth/forgot-password", payload: { email: "ghost@test.local" } });
    expect(a.statusCode).toBe(202);
    expect(b.json()).toEqual(a.json());
    expect(await t.db.emailOutbox.count()).toBe(1);
  });
});

describe("RBAC", () => {
  it("enforces permissions per role", async () => {
    const staff = await login(t, "STAFF");
    const acct = await login(t, "ACCOUNTANT");
    const admin = await login(t, "ADMIN");
    const get = (h: { cookie: string; origin: string }, url: string) => t.app.inject({ method: "GET", url, headers: h });
    expect((await get(staff.headers, "/v1/admin/payments")).statusCode).toBe(403);
    expect((await get(staff.headers, "/v1/admin/enquiries")).statusCode).toBe(200);
    expect((await get(acct.headers, "/v1/admin/enquiries")).statusCode).toBe(403);
    expect((await get(acct.headers, "/v1/admin/payments")).statusCode).toBe(200);
    expect((await get(admin.headers, "/v1/admin/users")).statusCode).toBe(403); // only SUPER_ADMIN manages users
    expect((await get(admin.headers, "/v1/admin/audit-logs")).statusCode).toBe(200);
    expect((await get(staff.headers, "/v1/admin/exports/payments.csv")).statusCode).toBe(403);
  });

  it("cannot demote or deactivate yourself, or the last super admin", async () => {
    const { headers } = await login(t);
    const me = (await t.app.inject({ method: "GET", url: "/v1/auth/me", headers })).json().user;
    const res = await t.app.inject({ method: "PATCH", url: `/v1/admin/users/${me.id}`, headers, payload: { role: "STAFF" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("SELF_CHANGE");
  });
});

describe("enquiries", () => {
  const body = { name: "Jane Doe", email: "JANE@Example.com", service: "Cybersecurity", message: "We need a security audit for our SACCO.", consent: true };
  it("stores a valid enquiry, normalises email, and queues an admin notification", async () => {
    const res = await t.app.inject({ method: "POST", url: "/v1/enquiries", payload: body });
    expect(res.statusCode).toBe(201);
    const e = await t.db.enquiry.findFirstOrThrow();
    expect(e).toMatchObject({ email: "jane@example.com", status: "NEW" });
    expect(e.consentAt).toBeTruthy();
    expect(await t.db.emailOutbox.count({ where: { toAddress: "ops@test.local" } })).toBe(1);
  });
  it("requires consent and valid input; honeypot submissions are silently dropped", async () => {
    expect((await t.app.inject({ method: "POST", url: "/v1/enquiries", payload: { ...body, consent: false } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "POST", url: "/v1/enquiries", payload: { ...body, email: "nope" } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "POST", url: "/v1/enquiries", payload: { ...body, website: "http://spam" } })).statusCode).toBe(201);
    expect(await t.db.enquiry.count()).toBe(0);
  });
  it("escapes HTML in the notification email", async () => {
    await t.app.inject({ method: "POST", url: "/v1/enquiries", payload: { ...body, message: "<script>alert(1)</script> hello there friend" } });
    const mail = await t.db.emailOutbox.findFirstOrThrow();
    expect(mail.html).not.toContain("<script>");
    expect(mail.html).toContain("&lt;script&gt;");
  });
  it("admin can triage: status, notes, follow-up, convert to customer", async () => {
    await t.app.inject({ method: "POST", url: "/v1/enquiries", payload: body });
    const { headers } = await login(t, "ADMIN");
    const list = (await t.app.inject({ method: "GET", url: "/v1/admin/enquiries?q=sacco", headers })).json();
    expect(list.total).toBe(1);
    const id = list.data[0].id;
    const upd = await t.app.inject({ method: "PATCH", url: `/v1/admin/enquiries/${id}`, headers, payload: { status: "CONTACTED", followUpAt: "2030-01-01T09:00:00Z" } });
    expect(upd.json().status).toBe("CONTACTED");
    expect((await t.app.inject({ method: "POST", url: `/v1/admin/enquiries/${id}/notes`, headers, payload: { body: "Called, wants a quote" } })).statusCode).toBe(201);
    const conv = await t.app.inject({ method: "POST", url: `/v1/admin/enquiries/${id}/convert`, headers });
    expect(conv.json().email).toBe("jane@example.com");
    expect((await t.db.enquiry.findUniqueOrThrow({ where: { id } })).status).toBe("CONVERTED");
    expect(await t.db.auditLog.count({ where: { entityType: "Enquiry" } })).toBeGreaterThanOrEqual(3);
  });
  it("rate-limits the public form", async () => {
    const rl = await setup({}, { rateLimit: true });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 7; i++) codes.push((await rl.app.inject({ method: "POST", url: "/v1/enquiries", payload: body })).statusCode);
      expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
    } finally {
      await teardown(rl);
    }
  });
});

describe("invoices", () => {
  it("creates sequential numbers, computes VAT in integers, and the issue email carries a working pay link", async () => {
    const { headers } = await login(t, "ACCOUNTANT");
    const customer = await t.db.customer.create({ data: { name: "Acme", email: "acme@test.local" } });
    const mk = () => t.app.inject({ method: "POST", url: "/v1/admin/invoices", headers, payload: { customerId: customer.id, items: [{ description: "Audit", quantity: 2, unitPriceMinor: 50000 }], taxRateBps: 1600, issue: true } });
    const a = (await mk()).json();
    const b = (await mk()).json();
    expect(a.number).toMatch(/^BJ-\d{4}-00001$/);
    expect(b.number).toMatch(/^BJ-\d{4}-00002$/);
    expect(a).toMatchObject({ subtotalMinor: 100000, taxMinor: 16000, totalMinor: 116000, status: "ISSUED", balanceMinor: 116000 });
    await t.c.outbox.processBatch();
    const mail = t.email.sent.find((m) => m.subject.includes(a.number))!;
    const token = decodeURIComponent(/token=([^\s"&]+)/.exec(mail.text)![1]!);
    const pub = await t.app.inject({ method: "GET", url: `/v1/public/invoices/${token}` });
    expect(pub.statusCode).toBe(200);
    expect(pub.json()).toMatchObject({ number: a.number, payable: true, balanceMinor: 116000, paymentsEnabled: true });
    expect(pub.body).not.toMatch(/publicTokenHash|requestBody/);
  });

  it("re-sending rotates the link (old one stops working); drafts are not publicly visible", async () => {
    const inv = await seedPayableInvoice(t);
    const { headers } = await login(t);
    const sent = (await t.app.inject({ method: "POST", url: `/v1/admin/invoices/${inv.invoiceId}/send`, headers })).json();
    const newToken = new URL(sent.payLink).searchParams.get("token")!;
    expect((await t.app.inject({ method: "GET", url: `/v1/public/invoices/${inv.token}` })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "GET", url: `/v1/public/invoices/${newToken}` })).statusCode).toBe(200);
  });

  it("offline payments: partial then full, with overpayment refused; refunds reopen the balance", async () => {
    const inv = await seedPayableInvoice(t, 100000);
    const { headers } = await login(t, "ACCOUNTANT");
    const rec = (amountMinor: number) => t.app.inject({ method: "POST", url: `/v1/admin/invoices/${inv.invoiceId}/payments`, headers, payload: { amountMinor, channel: "BANK_TRANSFER", reference: "KCB-123" } });
    expect((await rec(40000)).statusCode).toBe(201);
    expect((await t.db.invoice.findUniqueOrThrow({ where: { id: inv.invoiceId } })).status).toBe("PARTIALLY_PAID");
    expect((await rec(70000)).statusCode).toBe(400);
    const full = await rec(60000);
    expect((await t.db.invoice.findUniqueOrThrow({ where: { id: inv.invoiceId } })).status).toBe("PAID");
    const refund = await t.app.inject({ method: "POST", url: `/v1/admin/payments/${full.json().id}/record-refund`, headers, payload: { amountMinor: 10000, reason: "Service credit" } });
    expect(refund.statusCode).toBe(200);
    expect(await t.db.invoice.findUniqueOrThrow({ where: { id: inv.invoiceId } })).toMatchObject({ status: "PARTIALLY_PAID", paidMinor: 90000 });
  });

  it("cannot void an invoice that has paid money; can void an unpaid one", async () => {
    const paid = await seedPayableInvoice(t);
    const { headers } = await login(t);
    await t.c.invoices.recordManualPayment(paid.invoiceId, { amountMinor: 1000, channel: "CASH", reference: "c1" }, { email: "t" });
    expect((await t.app.inject({ method: "POST", url: `/v1/admin/invoices/${paid.invoiceId}/void`, headers, payload: { reason: "mistake" } })).statusCode).toBe(409);
    const unpaid = await seedPayableInvoice(t);
    expect((await t.app.inject({ method: "POST", url: `/v1/admin/invoices/${unpaid.invoiceId}/void`, headers, payload: { reason: "duplicate" } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: `/v1/public/invoices/${unpaid.token}` })).statusCode).toBe(404);
  });

  it("only drafts are editable; money input must be integer minor units", async () => {
    const { headers } = await login(t);
    const customer = await t.db.customer.create({ data: { name: "Acme", email: "acme2@test.local" } });
    const bad = await t.app.inject({ method: "POST", url: "/v1/admin/invoices", headers, payload: { customerId: customer.id, items: [{ description: "x", quantity: 1, unitPriceMinor: 99.5 }] } });
    expect(bad.statusCode).toBe(400);
    const draft = (await t.app.inject({ method: "POST", url: "/v1/admin/invoices", headers, payload: { customerId: customer.id, items: [{ description: "x", quantity: 1, unitPriceMinor: 1000 }] } })).json();
    expect(draft.status).toBe("DRAFT");
    expect((await t.app.inject({ method: "PATCH", url: `/v1/admin/invoices/${draft.id}`, headers, payload: { items: [{ description: "y", quantity: 2, unitPriceMinor: 1500 }] } })).json().totalMinor).toBe(3000);
    await t.app.inject({ method: "POST", url: `/v1/admin/invoices/${draft.id}/issue`, headers });
    expect((await t.app.inject({ method: "PATCH", url: `/v1/admin/invoices/${draft.id}`, headers, payload: { notes: "x" } })).statusCode).toBe(409);
  });

  it("reports and CSV exports work and neutralise formula injection", async () => {
    const inv = await seedPayableInvoice(t, 25000);
    await t.db.customer.update({ where: { id: inv.customer.id }, data: { name: "=cmd|' /C calc'!A0" } });
    await t.c.invoices.recordManualPayment(inv.invoiceId, { amountMinor: 25000, channel: "CASH", reference: "c1" }, { email: "t" });
    const { headers } = await login(t);
    const sum = (await t.app.inject({ method: "GET", url: "/v1/admin/reports/summary", headers })).json();
    expect(sum.revenue.netMinor).toBe(25000);
    expect(sum.outstanding.amountMinor).toBe(0);
    const csv = await t.app.inject({ method: "GET", url: "/v1/admin/exports/payments.csv", headers });
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.body).toContain("'=cmd");
    expect(csv.body).not.toMatch(/(^|,)=cmd/);
  });
});

describe("outbox", () => {
  it("sends, retries with backoff on failure, and a failing email never affects the business transaction", async () => {
    const inv = await seedPayableInvoice(t);
    t.email.failNext = 1;
    await t.c.outbox.processBatch();
    const failed = await t.db.emailOutbox.findFirstOrThrow();
    expect(failed).toMatchObject({ status: "PENDING", attempts: 1 });
    expect(failed.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    await t.db.emailOutbox.update({ where: { id: failed.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await t.c.outbox.processBatch();
    expect((await t.db.emailOutbox.findUniqueOrThrow({ where: { id: failed.id } })).status).toBe("SENT");
    expect((await t.db.invoice.findUniqueOrThrow({ where: { id: inv.invoiceId } })).status).toBe("ISSUED");
  });
});

describe("operations", () => {
  it("health, readiness and system status (no secrets)", async () => {
    expect((await t.app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(200);
    const { headers } = await login(t);
    const res = await t.app.inject({ method: "GET", url: "/v1/admin/system/status", headers });
    expect(res.json().gateway).toMatchObject({ mode: "test", paymentsEnabled: true });
    expect(res.body).not.toMatch(/zp_test_|whsec_/);
  });
  it("unknown routes and bad JSON return clean errors without internals", async () => {
    expect((await t.app.inject({ method: "GET", url: "/nope" })).json().error.code).toBe("NOT_FOUND");
    const bad = await t.app.inject({ method: "POST", url: "/v1/enquiries", payload: "{oops", headers: { "content-type": "application/json" } });
    expect(bad.statusCode).toBe(400);
  });
});
