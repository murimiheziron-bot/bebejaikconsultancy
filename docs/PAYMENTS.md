# Payments (Zamvi gateway)

## Contract used (only what the integration brief specifies)
| | |
|---|---|
| Auth | `Authorization: Bearer ZAMVI_API_KEY` (server only; `zp_test_` / `zp_live_`) |
| Create | `POST {ZAMVI_BASE_URL}/v1/payment_intents` + **Idempotency-Key** |
| Body | `amount_minor`, `currency` (`KES`), `merchant_reference` (= local payment id), `provider`, `channel` (`card` \| `mobile_money`), `confirm: true`, `return_url`, `customer.phone` (E.164, M-PESA only) |
| Read | `GET /v1/payment_intents/{id}` -> `status`, `amount_minor`, `currency`, `merchant_reference`, `livemode`, `next_action{kind,url,message}` |
| Statuses handled | `SUCCEEDED` (verified -> PAID), `PROCESSING`/`REQUIRES_RECONCILIATION`/unknown (stay PENDING), `CANCELED`, `EXPIRED` |
| Webhook | `POST /webhooks/zamvi`, header `Zamvi-Signature: t=<unix>,v1=<hex>`, HMAC-SHA256(secret, `t.` + raw bytes), 300 s tolerance |

`provider` is configurable per channel: `ZAMVI_CARD_PROVIDER=paystack`, `ZAMVI_MOBILE_PROVIDER=paystack`. When Daraja is approved, set
`ZAMVI_MOBILE_PROVIDER` to the id your gateway uses for Daraja - **no code change, no frontend change**.

## Non-negotiables and where they are enforced
| Rule | Enforcement (and test) |
|---|---|
| Amount/currency never from the browser | `PaymentService.start` reads the invoice balance; extra body fields are ignored (`payments.test: reads amount/currency from the DB`) |
| Local record before calling Zamvi | Payment row committed first (`stores the local record BEFORE contacting the gateway`) |
| Integer minor units only | `calcTotals`, INTEGER columns + CHECKs, zod `int()` inputs |
| Stable Idempotency-Key, reuse exact body | `bj-pay-<paymentId>`; body stored verbatim in `Payment.requestBody` (`timeout ... replays the SAME key and body`) |
| Redirects are not proof | public status reads DB only; URL params ignored (`a browser redirect ... never mark a payment paid`) |
| Verify amount, currency, reference, livemode | `applyIntent`; mismatches -> NEEDS_REVIEW (4 parametrised tests) |
| Pending/unknown stay pending | `PROCESSING`, `REQUIRES_RECONCILIATION`, unknown status, timeouts, 5xx/409/429 |
| No DB transaction open during gateway calls | gateway is called only outside `inTx` blocks |
| Webhook: raw bytes, verify first, parse after | encapsulated Fastify scope with a `Buffer` parser; `verifyZamviSignature` (11 tests incl. rotation, case, tolerance, re-serialisation) |
| Webhook body is only a hint | handler calls `reconcileByIntentId` -> `GET` re-fetch -> same checks (`the webhook body is only a hint`) |
| Dedupe event ids | `WebhookEvent.eventId` unique; duplicate -> 200 immediately (`duplicate event id`) |
| Processing failure -> retry | HTTP 503 + event marked FAILED; later delivery reprocesses |
| Kill switch | `ZAMVI_PAYMENTS_ENABLED === "true"` exactly; off -> new payments return 503 `PAYMENTS_DISABLED` + manual instructions; reconciliation and webhooks keep working (`kill switch`) |
| Test/live isolation | mode derived from key prefix; payment stores `livemode`; mismatch -> NEEDS_REVIEW; `/admin/system/status` shows the mode |
| No secrets/PII in logs | log redaction of auth/cookie headers; pay tokens stripped from logged URLs; gateway client and webhook never log bodies/headers |
| Refund ambiguity | The gateway refund endpoint is **not called** (see below), so there is nothing to retry |

## Public endpoints the website calls
- `GET  /v1/public/invoices/:token` - invoice summary + `payable`, `paymentsEnabled`, `manualPaymentInstructions`.
- `POST /v1/public/invoices/:token/payments` `{channel: "card"|"mobile_money", phone?, turnstileToken?}` -> `201` with
  `{paymentId, status, nextAction, waitingUntil, canRetry, pollAfterMs, message}`.
- `GET  /v1/public/payments/:id` - **the only thing the return page / poller should read** (`status`: `pending|paid|failed|cancelled|expired|needs_review`).

## Admin operations
List/filter/search payments, detail with event history, **reconcile one**, **reconcile all pending**, resolve `NEEDS_REVIEW`
(FAILED/CANCELLED/ACKNOWLEDGED with a note), record offline payments on an invoice, record an out-of-band refund.

## Deliberately NOT implemented (and why)
- **Gateway refunds** (`POST /v1/refunds`): the brief did not give the request/response shape and says not to invent them. Refunds are
  executed in the gateway/Paystack dashboard and *recorded* here (`record-refund`) so invoices and reports stay correct. Add the call in
  `PaymentService` once the contract is available, with `Idempotency-Key` and **no retry on ambiguous outcome**.
- The brief says to use `docs/api/openapi.yaml` / `sdk-typescript.md` if present; they were not in the repository, so the client is a
  small `fetch` wrapper (`payments/gateway.ts`) limited to the documented fields. Re-check it against the real spec on day one.

## Sandbox test plan (before flipping `ZAMVI_PAYMENTS_ENABLED=true` with a live key)
1. Test key + `ZAMVI_PAYMENTS_ENABLED=true`, register the webhook URL, issue an invoice to yourself.
2. Card: pay with a Paystack test card via the hosted page -> return page shows "pending" then "paid"; check receipt email + payment history.
3. M-PESA: test STK prompt -> approve / cancel / let it time out; confirm 3-minute waiting UI then retry.
4. Kill the API during a payment, restart: confirm the sweep resolves it. Replay a webhook from the gateway dashboard: confirm no duplicate.
5. Rotate the webhook secret using `ZAMVI_WEBHOOK_SECRET_PREVIOUS` for the overlap window.
