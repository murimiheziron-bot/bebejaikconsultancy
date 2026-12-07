import type { FastifyBaseLogger } from "fastify";
import type { Config } from "./config/env.js";
import type { Db } from "./lib/db.js";
import { AuditService } from "./modules/audit/audit.js";
import { AuthService } from "./modules/auth/service.js";
import { createGuard, type Guard } from "./modules/auth/guard.js";
import { EnquiryService } from "./modules/enquiries/service.js";
import { InvoiceService } from "./modules/invoices/service.js";
import { ConsoleProvider, ResendProvider, type EmailProvider } from "./modules/notifications/email.js";
import { Outbox } from "./modules/notifications/outbox.js";
import { createTemplates, type Templates } from "./modules/notifications/templates.js";
import { ZamviClient, type GatewayClient } from "./modules/payments/gateway.js";
import { PaymentService } from "./modules/payments/service.js";

/** Manual dependency wiring: small, explicit, and trivially replaceable in tests. */
export interface Container {
  config: Config;
  db: Db;
  log: FastifyBaseLogger;
  email: EmailProvider;
  gateway: GatewayClient;
  templates: Templates;
  audit: AuditService;
  outbox: Outbox;
  auth: AuthService;
  guard: Guard;
  enquiries: EnquiryService;
  invoices: InvoiceService;
  payments: PaymentService;
}

export function createContainer(opts: { config: Config; db: Db; log: FastifyBaseLogger; email?: EmailProvider; gateway?: GatewayClient }): Container {
  const { config, db, log } = opts;
  const email = opts.email ?? (config.RESEND_API_KEY ? new ResendProvider(config.RESEND_API_KEY, config.EMAIL_FROM) : new ConsoleProvider(log));
  const gateway = opts.gateway ?? new ZamviClient(config);
  const templates = createTemplates(config);
  const audit = new AuditService(db);
  const outbox = new Outbox(db, email, log);
  const auth = new AuthService(db, config, audit, outbox, templates);
  return {
    config, db, log, email, gateway, templates, audit, outbox, auth,
    guard: createGuard(config, auth),
    enquiries: new EnquiryService(db, config, audit, outbox, templates),
    invoices: new InvoiceService(db, config, audit, outbox, templates),
    payments: new PaymentService(db, config, gateway, audit, outbox, templates, log),
  };
}
