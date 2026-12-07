import { describe, expect, it } from "vitest";
import { calcTotals } from "../src/lib/money.js";
import { normalizeKenyanPhone } from "../src/lib/phone.js";
import { csvCell } from "../src/lib/csv.js";
import { loadConfig } from "../src/config/env.js";
import { verifyZamviSignature } from "../src/modules/payments/webhook.js";
import { OLD_WEBHOOK_SECRET, sign, testConfig, WEBHOOK_SECRET } from "./helpers.js";

describe("money", () => {
  it("uses integer minor units and rounds VAT half-up", () => {
    const t = calcTotals([{ description: "x", quantity: 3, unitPriceMinor: 3333 }], 1600);
    expect(t.subtotalMinor).toBe(9999);
    expect(t.taxMinor).toBe(1600); // 9999*0.16 = 1599.84 -> 1600
    expect(t.totalMinor).toBe(11599);
    expect(Number.isInteger(t.totalMinor)).toBe(true);
  });
  it("rejects fractional amounts and out-of-range totals", () => {
    expect(() => calcTotals([{ description: "x", quantity: 1, unitPriceMinor: 10.5 }], 0)).toThrow();
    expect(() => calcTotals([{ description: "x", quantity: 1, unitPriceMinor: 3_000_000_000 }], 0)).toThrow();
  });
});

describe("phone", () => {
  it.each([["0712345678", "+254712345678"], ["254712345678", "+254712345678"], ["+254 712 345 678", "+254712345678"], ["0112345678", "+254112345678"]])("normalises %s", (i, o) => expect(normalizeKenyanPhone(i)).toBe(o));
  it.each(["12345", "0812345678", "+255712345678", ""])("rejects %s", (i) => expect(normalizeKenyanPhone(i)).toBeNull());
});

describe("csv", () => {
  it("neutralises spreadsheet formulas", () => {
    expect(csvCell("=HYPERLINK(\"x\")")).toBe("\"'=HYPERLINK(\"\"x\"\")\"");
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("a,b")).toBe('"a,b"');
  });
});

describe("environment validation", () => {
  const base = { DATABASE_URL: "x", FRONTEND_URL: "http://a.test", ADMIN_APP_URL: "http://b.test", ZAMVI_BASE_URL: "https://z.test", ZAMVI_API_KEY: "zp_test_1", ZAMVI_WEBHOOK_SECRET: "whsec_1", ZAMVI_PAYMENT_RETURN_URL: "http://a.test/r", EMAIL_FROM: "a@b.c" };
  it("fails fast listing every problem", () => {
    expect(() => loadConfig({ NODE_ENV: "test" } as never)).toThrow(/ZAMVI_API_KEY/);
    expect(() => loadConfig({ ...base, ZAMVI_API_KEY: "sk_live_nope" } as never)).toThrow(/zp_test_ or zp_live_/);
  });
  it("kill switch is on only for the exact string 'true'", () => {
    expect(loadConfig({ ...base, ZAMVI_PAYMENTS_ENABLED: "true" } as never).ZAMVI_PAYMENTS_ENABLED).toBe(true);
    for (const v of ["TRUE", "1", "yes", "", undefined]) expect(loadConfig({ ...base, ZAMVI_PAYMENTS_ENABLED: v } as never).ZAMVI_PAYMENTS_ENABLED).toBe(false);
  });
  it("derives test/live mode from the key and refuses prod without email", () => {
    expect(loadConfig({ ...base } as never).gatewayLivemode).toBe(false);
    expect(loadConfig({ ...base, ZAMVI_API_KEY: "zp_live_1" } as never).gatewayLivemode).toBe(true);
    expect(() => loadConfig({ ...base, NODE_ENV: "production" } as never)).toThrow(/RESEND_API_KEY/);
  });
  it("test config is valid", () => expect(testConfig().gatewayLivemode).toBe(false));
});

describe("webhook signature", () => {
  const raw = Buffer.from('{"id":"evt_1",  "type":"payment_intent.succeeded"}\n'); // odd whitespace must survive untouched
  const now = Date.now();
  it("accepts a valid signature over the exact raw bytes", () => expect(verifyZamviSignature(sign(WEBHOOK_SECRET, raw), raw, [WEBHOOK_SECRET])).toBe(true));
  it("accepts upper-case hex", () => {
    const h = sign(WEBHOOK_SECRET, raw);
    const up = h.replace(/v1=([0-9a-f]+)/, (_m, x: string) => `v1=${x.toUpperCase()}`);
    expect(verifyZamviSignature(up, raw, [WEBHOOK_SECRET])).toBe(true);
  });
  it("rejects a re-serialised body", () => expect(verifyZamviSignature(sign(WEBHOOK_SECRET, raw), Buffer.from(JSON.stringify(JSON.parse(raw.toString()))), [WEBHOOK_SECRET])).toBe(false));
  it("rejects wrong secret, missing header, garbage", () => {
    expect(verifyZamviSignature(sign("whsec_other", raw), raw, [WEBHOOK_SECRET])).toBe(false);
    expect(verifyZamviSignature(undefined, raw, [WEBHOOK_SECRET])).toBe(false);
    expect(verifyZamviSignature("v1=abc", raw, [WEBHOOK_SECRET])).toBe(false);
    expect(verifyZamviSignature("t=1,v1=zz", raw, [WEBHOOK_SECRET])).toBe(false);
  });
  it("enforces the 300 second tolerance in both directions", () => {
    const t = Math.floor(now / 1000);
    expect(verifyZamviSignature(sign(WEBHOOK_SECRET, raw, t - 299), raw, [WEBHOOK_SECRET], now)).toBe(true);
    expect(verifyZamviSignature(sign(WEBHOOK_SECRET, raw, t - 301), raw, [WEBHOOK_SECRET], now)).toBe(false);
    expect(verifyZamviSignature(sign(WEBHOOK_SECRET, raw, t + 301), raw, [WEBHOOK_SECRET], now)).toBe(false);
  });
  it("accepts either secret during rotation overlap", () => {
    expect(verifyZamviSignature(sign(OLD_WEBHOOK_SECRET, raw), raw, [WEBHOOK_SECRET, OLD_WEBHOOK_SECRET])).toBe(true);
    expect(verifyZamviSignature(sign(WEBHOOK_SECRET, raw), raw, [WEBHOOK_SECRET, OLD_WEBHOOK_SECRET])).toBe(true);
    expect(verifyZamviSignature(sign(OLD_WEBHOOK_SECRET, raw), raw, [WEBHOOK_SECRET])).toBe(false);
  });
  it("accepts a header carrying several v1 values", () => {
    const good = sign(WEBHOOK_SECRET, raw);
    expect(verifyZamviSignature(`${good},v1=${"0".repeat(64)}`, raw, [WEBHOOK_SECRET])).toBe(true);
  });
});
