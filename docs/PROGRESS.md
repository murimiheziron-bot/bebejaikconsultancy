# Progress, open items and risks  (keep this file current)

## Completed (backend v1.0.0) - 84 automated tests passing against real PostgreSQL
- [x] Config validation, error handling, logging with redaction, security headers, CORS, rate limiting, OpenAPI (`/docs`, `docs/openapi.json`)
- [x] Auth: login/logout/me, sessions, lockout, invite + reset by email, change password, RBAC (4 roles), CSRF origin check, audit logs
- [x] Administrators management
- [x] Enquiries: public intake (consent, honeypot, Turnstile, rate limit), admin triage, notes, follow-ups, convert to customer, email alert
- [x] Customers (CRUD/archive/search)
- [x] Invoices: numbering, VAT maths, draft/edit/issue/send/void, offline payments, public token view, overdue, emails
- [x] Payments: Zamvi client, card redirect + M-PESA STK flow, state machine, idempotency, reconciliation (on-demand, on-poll, scheduled), signed webhooks, kill switch, admin resolve/record-refund, event history
- [x] Notifications via Resend with outbox (enquiry, invoice, receipt, payment alerts, invites, resets)
- [x] Reports (summary, daily revenue, outstanding/overdue, attention counters), CSV exports, audit-log API, system status
- [x] Docker, Render blueprint, VPS compose + Caddy + nightly backups, GitHub Actions CI

## Pending (next modules)
- [ ] **React admin dashboard** (contract ready: `docs/openapi.json`)
- [ ] **Frontend changes** (docs/FRONTEND_INTEGRATION.md): fix `scripts.js`, enquiry form, invoice pay page, return page, remove raw card inputs, privacy notice
- [ ] Gateway refunds (needs the refund contract) - bookkeeping version exists
- [ ] Admin 2FA (TOTP), invoice PDF generation, overdue reminder emails, data-subject export/erasure tooling
- [ ] Load/penetration testing; automated restore drill

## Assumptions to verify against the real gateway on day one (all isolated in `payments/gateway.ts` and `payments/webhook.ts`)
1. Webhook JSON has `id`, `type`, `data.object.id` (the brief says `event.data.object.id`; event id and `type` field names assumed).
2. The gateway's delivery-id header name is unknown: set `ZAMVI_DELIVERY_ID_HEADER` to store it.
3. `payment_intent.*` events are treated as hints (always re-fetched); only `SUCCEEDED/CANCELED/EXPIRED` change state.
4. `provider` id for Daraja (set `ZAMVI_MOBILE_PROVIDER` when approved).
5. HTTP semantics: 400/401/403/404 = definite rejection; 409/429/5xx/timeout = ambiguous; 422 = idempotency conflict -> manual review.
6. `return_url` may carry our `?p=<paymentId>` query parameter.

## Business decisions still needed
VAT registration and rate - invoice due-days default (14) - who receives alerts (`ADMIN_NOTIFY_EMAILS`) - data retention period -
who may issue/void invoices and record refunds (current: ACCOUNTANT/ADMIN/SUPER_ADMIN) - invoice branding/bank details on invoices -
whether customers may part-pay online (currently: staff record part-payments).

## Known limitations
- Per-phone M-PESA throttle is in-memory (per instance). Single amounts capped at KES 20M. KES only.
- Hand-written migration (ADR 10). Not load-tested. Only exercised against a simulated gateway, **never the live Zamvi service**.
