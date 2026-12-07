import "dotenv/config";
import { z } from "zod";

const csv = z
  .string()
  .default("")
  .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean));

const flag = (def: "true" | "false") => z.enum(["true", "false"]).default(def).transform((v) => v === "true");

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  TRUST_PROXY: flag("true"),
  DOCS_ENABLED: z.enum(["true", "false"]).optional(),

  DATABASE_URL: z.string().min(1),

  // Origins. FRONTEND_URL = public marketing site, ADMIN_APP_URL = React admin dashboard.
  FRONTEND_URL: z.string().url(),
  ADMIN_APP_URL: z.string().url(),
  EXTRA_CORS_ORIGINS: csv,
  PUBLIC_PAY_URL: z.string().url().optional(), // page that receives ?token=... from invoice emails
  COOKIE_DOMAIN: z.string().optional(),
  COOKIE_SAMESITE: z.enum(["lax", "strict", "none"]).default("lax"), // use "none" only if admin app is on a different site
  SESSION_COOKIE_NAME: z.string().default("bj_session"),
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).default(30),
  SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).default(12),

  // ---- Zamvi Payments gateway (contract: see docs/PAYMENTS.md) ----
  ZAMVI_BASE_URL: z.string().url(),
  ZAMVI_API_KEY: z.string().regex(/^zp_(test|live)_.+/, "must start with zp_test_ or zp_live_"),
  ZAMVI_WEBHOOK_SECRET: z.string().regex(/^whsec_.+/, "must start with whsec_"),
  ZAMVI_WEBHOOK_SECRET_PREVIOUS: z.string().optional().transform((v) => (v ? v : undefined)),
  ZAMVI_PAYMENTS_ENABLED: z.string().default("false").transform((v) => v === "true"), // exactly "true" enables
  ZAMVI_PAYMENT_RETURN_URL: z.string().url(),
  ZAMVI_CARD_PROVIDER: z.string().default("paystack"),
  ZAMVI_MOBILE_PROVIDER: z.string().default("paystack"), // switch to the Daraja provider id once approved
  ZAMVI_DELIVERY_ID_HEADER: z.string().optional(),
  ZAMVI_TIMEOUT_MS: z.coerce.number().int().min(1000).default(15000),
  MANUAL_PAYMENT_INSTRUCTIONS: z
    .string()
    .default("Online payment is temporarily unavailable. Please contact us to arrange payment and quote your invoice number."),

  // ---- Email ----
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().min(3),
  ADMIN_NOTIFY_EMAILS: csv,

  // ---- Abuse protection ----
  TURNSTILE_SECRET_KEY: z.string().optional(),

  // ---- Business profile (printed on invoices/emails) ----
  COMPANY_NAME: z.string().default("Bebejaik Consulting Systems Limited"),
  COMPANY_EMAIL: z.string().default(""),
  COMPANY_PHONE: z.string().default(""),
  COMPANY_ADDRESS: z.string().default(""),
  DEFAULT_VAT_BPS: z.coerce.number().int().min(0).max(10000).default(0), // 1600 = 16.00%
  INVOICE_DUE_DAYS: z.coerce.number().int().min(0).max(365).default(14),

  JOBS_ENABLED: flag("true"),
  RECONCILE_INTERVAL_SECONDS: z.coerce.number().int().min(5).default(30),
  OUTBOX_INTERVAL_SECONDS: z.coerce.number().int().min(1).default(5),
});

export type Config = z.infer<typeof schema> & {
  gatewayLivemode: boolean;
  docsEnabled: boolean;
  corsOrigins: string[];
  isProd: boolean;
  payUrl: string;
};

export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join("\n")}`);
  }
  const e = parsed.data;
  const isProd = e.NODE_ENV === "production";
  if (isProd && !e.RESEND_API_KEY) throw new Error("RESEND_API_KEY is required in production");
  if (isProd && !e.FRONTEND_URL.startsWith("https://")) throw new Error("FRONTEND_URL must be https in production");
  if (isProd && !e.ADMIN_APP_URL.startsWith("https://")) throw new Error("ADMIN_APP_URL must be https in production");
  const origins = new Set([e.FRONTEND_URL, e.ADMIN_APP_URL, ...e.EXTRA_CORS_ORIGINS].map((o) => new URL(o).origin));
  return {
    ...e,
    isProd,
    gatewayLivemode: e.ZAMVI_API_KEY.startsWith("zp_live_"),
    docsEnabled: e.DOCS_ENABLED ? e.DOCS_ENABLED === "true" : !isProd,
    corsOrigins: [...origins],
    payUrl: e.PUBLIC_PAY_URL ?? `${e.FRONTEND_URL.replace(/\/$/, "")}/pay`,
  };
}
