import { z } from "zod";
import type { Config } from "../../config/env.js";

/**
 * Zamvi Payments client. Only endpoints/shapes from the gateway contract are used:
 *   POST /v1/payment_intents       (Idempotency-Key required)
 *   GET  /v1/payment_intents/{id}
 * Anything the contract does not specify is parsed leniently (passthrough) and never trusted.
 * NEVER log headers, keys or bodies from this file.
 */
export const intentSchema = z
  .object({
    id: z.string().min(1),
    status: z.string(),
    amount_minor: z.number().int(),
    currency: z.string(),
    merchant_reference: z.string().nullish(),
    livemode: z.boolean(),
    next_action: z.object({ kind: z.string(), url: z.string().nullish(), message: z.string().nullish() }).passthrough().nullish(),
  })
  .passthrough();
export type Intent = z.infer<typeof intentSchema>;

/** Outcome unknown (timeout, network, 5xx, 409, 429, unparseable 2xx): treat as PENDING, reconcile later. */
export class GatewayAmbiguousError extends Error {}
/** Definite rejection before anything was created (400/401/403/404): safe to mark FAILED. */
export class GatewayRejectedError extends Error {
  constructor(public readonly httpStatus: number) {
    super(`Gateway rejected the request (HTTP ${httpStatus})`);
  }
}
/** 422: idempotency/validation conflict. A human must look at it. */
export class GatewayIdempotencyError extends Error {}

export interface GatewayClient {
  createPaymentIntent(bodyJson: string, idempotencyKey: string): Promise<Intent>;
  getPaymentIntent(id: string): Promise<Intent>;
}

export class ZamviClient implements GatewayClient {
  private readonly base: string;
  constructor(private readonly config: Pick<Config, "ZAMVI_BASE_URL" | "ZAMVI_API_KEY" | "ZAMVI_TIMEOUT_MS">) {
    this.base = config.ZAMVI_BASE_URL.replace(/\/+$/, "");
  }

  private async call(method: "GET" | "POST", path: string, body?: string, idempotencyKey?: string): Promise<Intent> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.config.ZAMVI_API_KEY}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
        body,
        signal: AbortSignal.timeout(this.config.ZAMVI_TIMEOUT_MS),
      });
    } catch {
      throw new GatewayAmbiguousError("Gateway unreachable or timed out"); // a timeout never means "failed"
    }
    if (res.status === 422) throw new GatewayIdempotencyError("Gateway reported a 422 conflict");
    if (res.status >= 500 || res.status === 409 || res.status === 429) throw new GatewayAmbiguousError(`Gateway HTTP ${res.status}`);
    if ([400, 401, 403, 404].includes(res.status)) throw new GatewayRejectedError(res.status);
    if (!res.ok) throw new GatewayAmbiguousError(`Gateway HTTP ${res.status}`);
    try {
      return intentSchema.parse(await res.json());
    } catch {
      throw new GatewayAmbiguousError("Gateway returned an unreadable success response");
    }
  }

  createPaymentIntent(bodyJson: string, idempotencyKey: string) {
    return this.call("POST", "/v1/payment_intents", bodyJson, idempotencyKey);
  }
  getPaymentIntent(id: string) {
    return this.call("GET", `/v1/payment_intents/${encodeURIComponent(id)}`);
  }
}
