import { AppError } from "./errors.js";

/** Cloudflare Turnstile verification. Fails closed. A no-op when no secret is configured (dev). */
export async function verifyTurnstile(secret: string | undefined, token: string | undefined, ip: string | undefined) {
  if (!secret) return;
  if (!token) throw new AppError(400, "CAPTCHA_REQUIRED", "Please complete the verification challenge");
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set("remoteip", ip);
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body, signal: AbortSignal.timeout(8000) });
    const json = (await res.json()) as { success?: boolean };
    if (json.success === true) return;
  } catch {
    throw new AppError(503, "CAPTCHA_UNAVAILABLE", "Verification is temporarily unavailable, please try again");
  }
  throw new AppError(400, "CAPTCHA_FAILED", "Verification failed, please try again");
}
