import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { Container } from "../../container.js";
import { hmacSha256Hex, safeEqualHex } from "../../lib/crypto.js";
import { Prisma } from "../../lib/db.js";
import { GatewayAmbiguousError } from "./gateway.js";

export const SIGNATURE_TOLERANCE_SECONDS = 300;

/**
 * Zamvi-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + exact_raw_body)>
 * - verified over the EXACT raw bytes (never re-serialised)
 * - 300 s timestamp tolerance (replay protection)
 * - every configured secret is tried (rotation overlap); every v1 in the header is tried
 * - constant-time comparison, upper/lower-case hex accepted
 */
export function verifyZamviSignature(header: string | undefined, raw: Buffer, secrets: string[], nowMs = Date.now()): boolean {
  if (!header || secrets.length === 0) return false;
  let t: string | undefined;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t" && t === undefined) t = v;
    else if (k === "v1" && /^[0-9a-fA-F]{64}$/.test(v)) v1.push(v);
  }
  if (!t || !/^\d{1,12}$/.test(t) || v1.length === 0) return false;
  if (Math.abs(nowMs / 1000 - Number(t)) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const signed = Buffer.concat([Buffer.from(`${t}.`, "utf8"), raw]);
  let ok = false;
  for (const secret of secrets) {
    const expected = hmacSha256Hex(secret, signed);
    for (const candidate of v1) if (safeEqualHex(expected, candidate)) ok = true; // no early exit: constant work
  }
  return ok;
}

const eventSchema = z
  .object({
    id: z.string().min(1).max(200),
    type: z.string().min(1).max(200),
    data: z.object({ object: z.object({ id: z.string().max(200).optional() }).passthrough() }).passthrough(),
  })
  .passthrough();

export async function webhookRoutes(app: FastifyInstance, c: Container) {
  // Encapsulated scope: ONLY this route receives the raw Buffer instead of parsed JSON.
  await app.register(async (scope) => {
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: 1_000_000 }, (_req, body, done) => done(null, body));

    scope.post("/webhooks/zamvi", { config: { rateLimit: { max: 600, timeWindow: "1 minute" } }, schema: { hide: true } }, async (req, reply) => {
      const raw = req.body as Buffer;
      const secrets = [c.config.ZAMVI_WEBHOOK_SECRET, ...(c.config.ZAMVI_WEBHOOK_SECRET_PREVIOUS ? [c.config.ZAMVI_WEBHOOK_SECRET_PREVIOUS] : [])];
      const sig = req.headers["zamvi-signature"];
      if (!Buffer.isBuffer(raw) || !verifyZamviSignature(typeof sig === "string" ? sig : undefined, raw, secrets)) {
        req.log.warn("webhook rejected: invalid signature"); // never log the body or the header value
        return reply.code(401).send({ error: { code: "INVALID_SIGNATURE", message: "Invalid signature" } });
      }

      // Parse ONLY after the signature has been verified.
      const parsed = eventSchema.safeParse(safeJson(raw));
      if (!parsed.success) return reply.code(400).send({ error: { code: "INVALID_EVENT", message: "Malformed event" } });
      const event = parsed.data;
      const deliveryHeader = c.config.ZAMVI_DELIVERY_ID_HEADER?.toLowerCase();
      const deliveryId = deliveryHeader && typeof req.headers[deliveryHeader] === "string" ? (req.headers[deliveryHeader] as string).slice(0, 200) : null;
      const intentId = event.data.object.id ?? null;

      // Persist + deduplicate by event id.
      try {
        await c.db.webhookEvent.create({ data: { eventId: event.id, type: event.type.slice(0, 200), deliveryId, intentId } });
      } catch (err) {
        if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
        const existing = await c.db.webhookEvent.findUniqueOrThrow({ where: { eventId: event.id } });
        if (existing.status === "PROCESSED" || existing.status === "IGNORED") return reply.code(200).send({ received: true, duplicate: true });
        await c.db.webhookEvent.update({ where: { eventId: event.id }, data: { attempts: { increment: 1 }, deliveryId: deliveryId ?? existing.deliveryId } });
      }

      if (!event.type.startsWith("payment_intent.") || !intentId) {
        await c.db.webhookEvent.update({ where: { eventId: event.id }, data: { status: "IGNORED", processedAt: new Date() } });
        return reply.code(200).send({ received: true });
      }

      try {
        // The payload is only a hint: re-fetch the intent from the gateway and verify against our database.
        const outcome = await c.payments.reconcileByIntentId(intentId);
        await c.db.webhookEvent.update({ where: { eventId: event.id }, data: { status: outcome === "unknown" ? "IGNORED" : "PROCESSED", processedAt: new Date(), error: outcome === "unknown" ? "unknown_reference" : null } });
        return reply.code(200).send({ received: true });
      } catch (err) {
        const message = err instanceof GatewayAmbiguousError ? "gateway_unavailable" : "processing_error";
        req.log.error({ eventId: event.id, type: event.type, err: err instanceof Error ? err.message : "error" }, "webhook processing failed");
        await c.db.webhookEvent.update({ where: { eventId: event.id }, data: { status: "FAILED", error: message } });
        return reply.code(503).send({ error: { code: "PROCESSING_FAILED", message: "Temporary failure, please retry" } }); // gateway retries
      }
    });
  });
}

function safeJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    return undefined;
  }
}
