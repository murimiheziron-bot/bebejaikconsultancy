# Architecture

**Modular monolith**, one deployable API + PostgreSQL. No queues, caches or microservices: background work runs in-process
(email outbox + payment reconciliation) using database locks, which is enough for this workload and removes Redis/Rabbit from the ops surface.

```
backend/src
├── config/env.ts          zod-validated environment; fails fast listing every bad variable
├── app.ts / server.ts     Fastify wiring, security plugins, error handler, graceful shutdown
├── container.ts           explicit dependency wiring (swap gateway/email in tests)
├── lib/                   money (integer minor units), phone, csv, crypto, pagination, dates, turnstile
├── modules/
│   ├── auth/              sessions, RBAC (rbac.ts), guard (cookie + Origin/CSRF), password reset/invite
│   ├── admin-users/       invite/role/deactivate administrators
│   ├── enquiries/         public intake + admin triage (status, notes, follow-up, convert)
│   ├── customers/
│   ├── invoices/          create/edit draft/issue/send/void, offline payments, public token view, balance.ts
│   ├── payments/          gateway.ts (Zamvi client) · service.ts (state machine) · webhook.ts · routes.ts
│   ├── notifications/     email providers (Resend/console), transactional outbox, templates
│   ├── reports/           summary, CSV exports, audit-log API
│   ├── audit/ system/     audit service; health/readiness/status
└── jobs/scheduler.ts      outbox sender, reconciliation sweep, housekeeping
```
Layering: **route (validation + auth) -> service (all business logic) -> Prisma**. Routes never contain business rules; the
payment state machine exists once (`PaymentService.applyIntent`) and is used by the create response, reconciliation and webhooks.

## Core flows
**Invoice -> payment**
1. Admin creates an invoice (draft or "issue now"). Numbers `BJ-YYYY-00001` come from a DB counter.
2. Issuing generates a random single-use-style **payment link token** (only its SHA-256 is stored) and queues the invoice email.
3. The customer opens the link on the website; the page calls `GET /v1/public/invoices/:token` and then
   `POST /v1/public/invoices/:token/payments {channel, phone?}`.
4. Server: locks the invoice row, takes amount/currency **from the invoice balance**, stores a local `Payment` (PENDING) with
   `merchant_reference = payment.id` and a stable `Idempotency-Key`, *then* calls the gateway (outside any DB transaction).
5. Card -> `redirect` next-action (hosted checkout). M-PESA -> STK push + waiting state (3 min, then retry/support).
6. Truth arrives via re-fetch (create response, reconciliation, or webhook hint). Only then: PAID, invoice recomputed, receipts queued.

**Payment states** `PENDING -> PAID | FAILED | CANCELLED | EXPIRED`, plus `ABANDONED` (superseded attempt, still reconciled for 48 h)
and `NEEDS_REVIEW` (anything that does not add up). Unknown/ambiguous never becomes FAILED. A later gateway SUCCEEDED always wins
(and is flagged `LATE_SUCCESS` / `OVERPAYMENT` for a human).

**Invoice states** `DRAFT -> ISSUED -> PARTIALLY_PAID -> PAID`, `VOID`. *Overdue* is computed (`dueDate` in EAT), never stored.
`paidMinor` is always recomputed from the payments ledger (sum of PAID minus recorded refunds) under an invoice row lock.

## Data model (PostgreSQL, see prisma/schema.prisma)
AdminUser, Session, AuthToken · Customer · Enquiry, EnquiryNote · Invoice, InvoiceItem, InvoiceCounter ·
Payment, PaymentEvent (per-payment audit history), WebhookEvent (dedupe by event id) · EmailOutbox · AuditLog.
Integrity: money is `INTEGER` minor units with CHECK constraints (`total = subtotal + tax`, `line = qty * unit`, `refunded <= amount`);
unique `intentId`, `idempotencyKey`, `Invoice.number`, `WebhookEvent.eventId`, `EmailOutbox.dedupeKey`; financial FKs are `RESTRICT`
(nothing with money attached can be deleted); lock order is always invoice -> payment (no deadlocks).
Money limit: single amounts up to KES 20,000,000.00 (PostgreSQL INTEGER). Raise to BIGINT if ever needed.

## Concurrency & failure model
- Double clicks / two tabs: invoice row lock + "one in-flight payment per invoice" rule -> same payment returned, one gateway call.
- Gateway timeout on create: payment stays PENDING; reconciliation **replays the same Idempotency-Key and the exact stored body**
  (for 15 minutes), then escalates to NEEDS_REVIEW. Never a new key, never "failed".
- Webhook lost/duplicated/out of order: dedupe table + idempotent state machine + sweep reconciliation (every 30 s, backing off to 30 min).
- Email provider down: outbox retries with backoff (8 attempts); payments are unaffected (emails are queued in the same transaction).
- Webhook processing error: HTTP 503 so the gateway retries; the event row records `FAILED` for diagnosis.
