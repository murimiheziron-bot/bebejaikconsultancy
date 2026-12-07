import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig, type Config } from "../src/config/env.js";
import type { Container } from "../src/container.js";
import { createDb, type Db } from "../src/lib/db.js";
import { hashPassword } from "../src/modules/auth/passwords.js";
import type { EmailMessage, EmailProvider } from "../src/modules/notifications/email.js";
import { GatewayAmbiguousError, GatewayRejectedError, type GatewayClient, type Intent } from "../src/modules/payments/gateway.js";
import { TEST_DB_URL } from "./global-setup.js";

export const ADMIN_ORIGIN = "http://localhost:5173";
export const WEBHOOK_SECRET = "whsec_test_current_secret";
export const OLD_WEBHOOK_SECRET = "whsec_test_previous_secret";
export const PASSWORD = "correct horse battery staple";

export function testConfig(over: Record<string, string | undefined> = {}): Config {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: TEST_DB_URL,
    FRONTEND_URL: "http://localhost:5500",
    ADMIN_APP_URL: ADMIN_ORIGIN,
    ZAMVI_BASE_URL: "https://zamvi.test",
    ZAMVI_API_KEY: "zp_test_abc123",
    ZAMVI_WEBHOOK_SECRET: WEBHOOK_SECRET,
    ZAMVI_PAYMENTS_ENABLED: "true",
    ZAMVI_PAYMENT_RETURN_URL: "http://localhost:5500/public-payment-return",
    EMAIL_FROM: "Test <billing@test.local>",
    ADMIN_NOTIFY_EMAILS: "ops@test.local",
    DEFAULT_VAT_BPS: "0",
    ...over,
  } as NodeJS.ProcessEnv);
}

export class FakeEmail implements EmailProvider {
  readonly name = "fake";
  sent: EmailMessage[] = [];
  failNext = 0;
  async send(m: EmailMessage) {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("smtp down");
    }
    this.sent.push(m);
    return {};
  }
}

/** Scriptable stand-in for the Zamvi gateway. Idempotent on Idempotency-Key like the real thing. */
export class FakeGateway implements GatewayClient {
  intents = new Map<string, Intent>();
  byKey = new Map<string, Intent>();
  creates: { raw: string; body: Record<string, any>; key: string }[] = [];
  gets: string[] = [];
  createBehavior: ((body: Record<string, any>, key: string) => Intent | Promise<Intent>) | null = null;
  getBehavior: ((id: string) => Intent | Promise<Intent>) | null = null;
  private n = 0;

  async createPaymentIntent(raw: string, key: string): Promise<Intent> {
    const body = JSON.parse(raw);
    this.creates.push({ raw, body, key });
    if (this.createBehavior) return this.createBehavior(body, key);
    const prior = this.byKey.get(key);
    if (prior) return prior;
    const intent = this.make(body);
    this.byKey.set(key, intent);
    return intent;
  }
  async getPaymentIntent(id: string): Promise<Intent> {
    this.gets.push(id);
    if (this.getBehavior) return this.getBehavior(id);
    const i = this.intents.get(id);
    if (!i) throw new GatewayRejectedError(404);
    return i;
  }
  make(body: Record<string, any>): Intent {
    const mobile = body.channel === "mobile_money";
    const intent: Intent = {
      id: `pi_${++this.n}`,
      status: "PROCESSING",
      amount_minor: body.amount_minor,
      currency: body.currency,
      merchant_reference: body.merchant_reference,
      livemode: false,
      next_action: mobile ? { kind: "await_customer_confirmation", message: "Check your phone and enter your M-PESA PIN" } : { kind: "redirect", url: "https://checkout.test/pay/abc" },
    };
    this.intents.set(intent.id, intent);
    return intent;
  }
  /** Simulate the customer completing/failing payment at the provider. */
  setStatus(id: string, status: string, over: Partial<Intent> = {}) {
    const cur = this.intents.get(id)!;
    this.intents.set(id, { ...cur, status, ...over });
  }
}
export const timeout = () => new GatewayAmbiguousError("timeout");

export interface TestCtx {
  app: FastifyInstance;
  c: Container;
  db: Db;
  gw: FakeGateway;
  email: FakeEmail;
  config: Config;
}

export async function setup(over: Record<string, string | undefined> = {}, opts: { rateLimit?: boolean } = {}): Promise<TestCtx> {
  const config = testConfig(over);
  const db = createDb(config.DATABASE_URL);
  const gw = new FakeGateway();
  const email = new FakeEmail();
  const { app, container } = await buildApp({ config, db, gateway: gw, email, rateLimit: opts.rateLimit ?? false });
  await app.ready();
  return { app, c: container, db, gw, email, config };
}
export async function teardown(t: TestCtx) {
  await t.app.close();
  await t.db.$disconnect();
}

export async function resetDb(db: Db) {
  const rows = await db.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`;
  const list = rows.map((r) => `"${r.tablename}"`).join(",");
  await db.$executeRawUnsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}

export async function makeAdmin(t: TestCtx, role: "SUPER_ADMIN" | "ADMIN" | "ACCOUNTANT" | "STAFF" = "SUPER_ADMIN", email = `${role.toLowerCase()}@test.local`) {
  return t.db.adminUser.create({ data: { email, name: `Test ${role}`, role, passwordHash: await hashPassword(PASSWORD) } });
}

export async function login(t: TestCtx, role: "SUPER_ADMIN" | "ADMIN" | "ACCOUNTANT" | "STAFF" = "SUPER_ADMIN") {
  const email = `${role.toLowerCase()}@test.local`;
  if (!(await t.db.adminUser.findUnique({ where: { email } }))) await makeAdmin(t, role);
  const res = await t.app.inject({ method: "POST", url: "/v1/auth/login", payload: { email, password: PASSWORD }, headers: { origin: ADMIN_ORIGIN } });
  if (res.statusCode !== 200) throw new Error(`login failed ${res.statusCode} ${res.body}`);
  const cookie = res.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  return { cookie, headers: { cookie, origin: ADMIN_ORIGIN }, res };
}

export async function seedPayableInvoice(t: TestCtx, totalMinor = 20000) {
  const customer = await t.db.customer.create({ data: { name: "Acme Ltd", email: `acme${Math.random().toString(36).slice(2, 8)}@test.local`, phone: "+254712345678" } });
  const inv = await t.c.invoices.create({ customerId: customer.id, items: [{ description: "Penetration test", quantity: 1, unitPriceMinor: totalMinor }], taxRateBps: 0 }, { email: "test" });
  const { payLink } = await t.c.invoices.issue(inv.id, { email: "test" });
  const token = new URL(payLink).searchParams.get("token")!;
  return { customer, invoiceId: inv.id, number: inv.number, token, totalMinor };
}

export const sign = (secret: string, raw: string | Buffer, t = Math.floor(Date.now() / 1000)) => {
  const buf = typeof raw === "string" ? Buffer.from(raw) : raw;
  const mac = createHmac("sha256", secret).update(`${t}.`).update(buf).digest("hex");
  return `t=${t},v1=${mac}`;
};

export const postWebhook = (t: TestCtx, raw: string, signature: string | undefined) =>
  t.app.inject({ method: "POST", url: "/webhooks/zamvi", payload: raw, headers: { "content-type": "application/json", ...(signature ? { "zamvi-signature": signature } : {}) } });

export const succeededEvent = (eventId: string, intentId: string) => JSON.stringify({ id: eventId, type: "payment_intent.succeeded", data: { object: { id: intentId } } });
