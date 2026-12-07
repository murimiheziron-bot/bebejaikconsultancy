import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import type { Config } from "./config/env.js";
import { createContainer, type Container } from "./container.js";
import type { Db } from "./lib/db.js";
import { AppError } from "./lib/errors.js";
import type { EmailProvider } from "./modules/notifications/email.js";
import type { GatewayClient } from "./modules/payments/gateway.js";
import { adminUserRoutes } from "./modules/admin-users/routes.js";
import { authRoutes } from "./modules/auth/routes.js";
import { customerRoutes } from "./modules/customers/routes.js";
import { enquiryRoutes } from "./modules/enquiries/routes.js";
import { invoiceRoutes } from "./modules/invoices/routes.js";
import { paymentRoutes } from "./modules/payments/routes.js";
import { webhookRoutes } from "./modules/payments/webhook.js";
import { reportRoutes } from "./modules/reports/routes.js";
import { systemRoutes } from "./modules/system/routes.js";

/** Capability tokens live in URLs; keep them (and query strings) out of logs. */
const redactUrl = (url: string) => url.split("?")[0]!.replace(/(\/v1\/public\/invoices\/)[^/]+/, "$1[redacted]");

export async function buildApp(opts: { config: Config; db: Db; gateway?: GatewayClient; email?: EmailProvider; rateLimit?: boolean }): Promise<{ app: FastifyInstance; container: Container }> {
  const { config } = opts;
  const app = Fastify({
    trustProxy: config.TRUST_PROXY,
    bodyLimit: 1_000_000,
    logger: {
      level: config.NODE_ENV === "test" ? "silent" : config.LOG_LEVEL,
      redact: { paths: ["req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]'], censor: "[redacted]" },
      serializers: {
        req: (req) => ({ method: req.method, url: redactUrl(req.url), remoteAddress: req.ip }),
      },
    },
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  const container = createContainer({ config, db: opts.db, log: app.log, ...(opts.gateway ? { gateway: opts.gateway } : {}), ...(opts.email ? { email: opts.email } : {}) });

  await app.register(helmet, { crossOriginResourcePolicy: { policy: "cross-origin" } }); // API is called from other origins (CORS-gated)
  await app.register(cors, {
    origin: config.corsOrigins,
    credentials: true,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "X-Requested-With"],
    maxAge: 600,
  });
  await app.register(cookie);
  if (opts.rateLimit !== false) await app.register(rateLimit, { global: true, max: 300, timeWindow: "1 minute" });

  await app.register(swagger, {
    openapi: {
      info: { title: "Bebejaik Consulting Systems API", version: "1.0.0", description: "Money is always integer minor units (KES 200.00 = 20000). Admin endpoints use an httpOnly session cookie and require an allowed Origin header on state-changing requests." },
      components: { securitySchemes: { cookieAuth: { type: "apiKey", in: "cookie", name: config.SESSION_COOKIE_NAME } } },
    },
    transform: jsonSchemaTransform,
  });
  if (config.docsEnabled) await app.register(swaggerUi, { routePrefix: "/docs" });

  app.decorateRequest("admin", null);

  // Tolerate empty bodies sent with Content-Type: application/json (e.g. fetch POST with no body).
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    if (typeof body !== "string" || body.length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse(body));
    } catch {
      done(new AppError(400, "INVALID_JSON", "Request body is not valid JSON"), undefined);
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({ error: { code: "VALIDATION_ERROR", message: "Invalid request", details: err.validation.map((v) => ({ path: (v.instancePath ?? "").replace(/^\//, ""), message: v.message })) } });
    }
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) } });
    }
    const e = err as { statusCode?: number; code?: string; message?: string };
    if (e.statusCode === 429) return reply.code(429).send({ error: { code: "RATE_LIMITED", message: "Too many requests, please slow down" } });
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) return reply.code(e.statusCode).send({ error: { code: e.code ?? "BAD_REQUEST", message: e.message ?? "Bad request" } });
    req.log.error({ err: { message: e.message, code: e.code } }, "unhandled error");
    return reply.code(500).send({ error: { code: "INTERNAL", message: "Something went wrong" } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "Route not found" } }));

  await systemRoutes(app, container);
  await webhookRoutes(app, container);
  await authRoutes(app, container);
  await adminUserRoutes(app, container);
  await enquiryRoutes(app, container);
  await customerRoutes(app, container);
  await invoiceRoutes(app, container);
  await paymentRoutes(app, container);
  await reportRoutes(app, container);

  return { app, container };
}
