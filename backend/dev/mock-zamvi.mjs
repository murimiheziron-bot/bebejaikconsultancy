#!/usr/bin/env node
// DEVELOPMENT ONLY. This mock is not part of the production image.
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";

const host = "127.0.0.1";
const port = Number(process.env.MOCK_ZAMVI_PORT || 4010);
const webhookUrl = process.env.MOCK_ZAMVI_WEBHOOK_URL || "http://localhost:8080/webhooks/zamvi";
const webhookSecret = process.env.ZAMVI_WEBHOOK_SECRET;
if (!webhookSecret) throw new Error("Set ZAMVI_WEBHOOK_SECRET for the local mock gateway");

const intents = new Map();
const idempotency = new Map();

function sendJson(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, function (char) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[char];
  });
}

async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 64 * 1024) throw new Error("request_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function publicIntent(intent) {
  return {
    id: intent.id,
    status: intent.status,
    amount_minor: intent.amount_minor,
    currency: intent.currency,
    merchant_reference: intent.merchant_reference,
    livemode: false,
    next_action: intent.next_action
  };
}

function isAuthorized(req) {
  return /^Bearer zp_test_[A-Za-z0-9._-]+$/.test(req.headers.authorization || "");
}

function actionForm(intent, action, label, query) {
  return `<form method="post" action="/__mock/intent/${encodeURIComponent(intent.id)}/${action}${query || ""}"><button>${label}</button></form>`;
}

function mockPage(title, content) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} | Local Zamvi Mock</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 18px;color:#243247;background:#f2f5f8}main,article{background:#fff;border:1px solid #d5dce5;border-radius:8px;padding:24px;margin:16px 0}h1,h2{color:#203966}button{padding:10px 16px;border:0;border-radius:4px;background:#2f5597;color:#fff;font-weight:700;cursor:pointer}form{display:inline-block;margin:4px 8px 4px 0}.cancel{background:#5b6470}.muted{color:#596779;font-size:.9rem}.intent{border-top:1px solid #d5dce5;padding:16px 0}.amount{font-weight:700}</style></head><body><main><p class="muted">Development only. No real payments are processed.</p><h1>${escapeHtml(title)}</h1>${content}</main></body></html>`;
}

function renderDashboard() {
  const rows = [...intents.values()].slice(-30).reverse().map((intent) => {
    const controls = intent.status === "PROCESSING"
      ? actionForm(intent, "approve", "Approve", "") + actionForm(intent, "approve", "Approve + duplicate webhook", "?duplicate=1") + actionForm(intent, "cancel", "Cancel", "")
      : "<span class=muted>No action available for this state.</span>";
    return `<article class="intent"><h2>${escapeHtml(intent.channel)} · ${escapeHtml(intent.status)}</h2><p>Invoice reference: ${escapeHtml(intent.merchant_reference)}</p><p class="amount">${escapeHtml(intent.currency)} ${(intent.amount_minor / 100).toFixed(2)}</p><p class="muted">Mock intent ${escapeHtml(intent.id)}</p>${controls}</article>`;
  }).join("");
  return mockPage("Mock payment controls", `<p>Use this local dashboard to approve or cancel test M-PESA prompts. Card intents open their own hosted mock checkout.</p>${rows || "<p>No payment intents yet. Start one from the website invoice page.</p>"}`);
}

function renderCheckout(intent) {
  const returnUrl = escapeHtml(intent.return_url);
  const amount = `${escapeHtml(intent.currency)} ${(intent.amount_minor / 100).toFixed(2)}`;
  return mockPage("Mock card checkout", `<h2>Hosted test checkout</h2><p>Invoice reference: ${escapeHtml(intent.merchant_reference)}</p><p class="amount">${amount}</p><p>This page simulates the payment provider. No card details are requested.</p>${actionForm(intent, "approve", "Pay", "")}${actionForm(intent, "cancel", "Cancel", "")}<p class="muted">After either action, you return to the merchant's payment status page.</p><a href="${returnUrl}">Return to merchant</a>`);
}

async function deliverWebhook(intent, duplicate) {
  const succeeded = intent.status === "SUCCEEDED";
  const rawBody = JSON.stringify({
    id: `evt_${intent.id}_${intent.status.toLowerCase()}`,
    type: succeeded ? "payment_intent.succeeded" : "payment_intent.canceled",
    data: { object: { id: intent.id } }
  });
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const digest = createHmac("sha256", webhookSecret).update(`${timestamp}.${rawBody}`).digest("hex");
  const headers = { "content-type": "application/json", "Zamvi-Signature": `t=${timestamp},v1=${digest}` };
  const count = duplicate ? 2 : 1;
  for (let attempt = 0; attempt < count; attempt++) {
    const response = await fetch(webhookUrl, { method: "POST", headers, body: rawBody });
    if (!response.ok) throw new Error(`Webhook delivery returned HTTP ${response.status}`);
    console.log(`Webhook delivery ${attempt + 1}/${count}: HTTP ${response.status}`);
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || `${host}:${port}`}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/healthz") return sendJson(res, 200, { ok: true });
    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(renderDashboard());
    }

    const checkoutMatch = pathname.match(/^\/checkout\/([^/]+)$/);
    if (req.method === "GET" && checkoutMatch) {
      const intent = intents.get(decodeURIComponent(checkoutMatch[1]));
      if (!intent || intent.channel !== "card") return sendJson(res, 404, { error: "intent_not_found" });
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(renderCheckout(intent));
    }

    if (req.method === "POST" && pathname === "/v1/payment_intents") {
      if (!isAuthorized(req)) return sendJson(res, 401, { error: "test_key_required" });
      const key = req.headers["idempotency-key"];
      if (typeof key !== "string" || !key) return sendJson(res, 400, { error: "idempotency_key_required" });
      const rawBody = await readBody(req);
      let payload;
      try { payload = JSON.parse(rawBody); } catch { return sendJson(res, 400, { error: "invalid_json" }); }
      if (!Number.isSafeInteger(payload.amount_minor) || payload.amount_minor < 1 || typeof payload.currency !== "string" || typeof payload.merchant_reference !== "string" || !["card", "mobile_money"].includes(payload.channel) || typeof payload.return_url !== "string") {
        return sendJson(res, 400, { error: "invalid_payment_intent" });
      }
      const previous = idempotency.get(key);
      if (previous) {
        if (previous.rawBody !== rawBody) return sendJson(res, 422, { error: "idempotency_conflict" });
        return sendJson(res, 200, publicIntent(previous.intent));
      }
      const id = `mock_${randomUUID()}`;
      const intent = {
        id,
        status: "PROCESSING",
        amount_minor: payload.amount_minor,
        currency: payload.currency,
        merchant_reference: payload.merchant_reference,
        channel: payload.channel,
        return_url: payload.return_url,
        next_action: payload.channel === "card"
          ? { kind: "redirect", url: `http://${host}:${port}/checkout/${encodeURIComponent(id)}` }
          : { kind: "await_customer_confirmation", message: "A mock M-PESA prompt is ready. Approve or cancel it from the local mock dashboard." }
      };
      intents.set(id, intent);
      idempotency.set(key, { rawBody, intent });
      console.log(`Created ${intent.channel} test intent ${intent.id}`);
      return sendJson(res, 201, publicIntent(intent));
    }

    const getMatch = pathname.match(/^\/v1\/payment_intents\/([^/]+)$/);
    if (req.method === "GET" && getMatch) {
      if (!isAuthorized(req)) return sendJson(res, 401, { error: "test_key_required" });
      const intent = intents.get(decodeURIComponent(getMatch[1]));
      return intent ? sendJson(res, 200, publicIntent(intent)) : sendJson(res, 404, { error: "intent_not_found" });
    }

    const actionMatch = pathname.match(/^\/__mock\/intent\/([^/]+)\/(approve|cancel)$/);
    if (req.method === "POST" && actionMatch) {
      const intent = intents.get(decodeURIComponent(actionMatch[1]));
      if (!intent) return sendJson(res, 404, { error: "intent_not_found" });
      intent.status = actionMatch[2] === "approve" ? "SUCCEEDED" : "CANCELED";
      await deliverWebhook(intent, url.searchParams.get("duplicate") === "1");
      if (intent.channel === "card") {
        res.writeHead(303, { location: intent.return_url, "cache-control": "no-store" });
        return res.end();
      }
      res.writeHead(303, { location: "/", "cache-control": "no-store" });
      return res.end();
    }

    return sendJson(res, 404, { error: "not_found" });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "mock request failed");
    return sendJson(res, 500, { error: "mock_request_failed" });
  }
});

server.listen(port, host, () => console.log(`Development-only Zamvi mock listening on http://${host}:${port}`));
