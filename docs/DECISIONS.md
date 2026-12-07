# Architecture decisions (ADR log)

| # | Decision | Why / trade-off |
|---|---|---|
| 1 | Modular monolith, Fastify + TypeScript + Prisma 7 (pg adapter) + PostgreSQL + zod | Your preferred stack fits: small API, strong typing, relational integrity for money. Prisma 7 needs no Rust query engine at runtime. |
| 2 | **No pg-boss/Redis**: in-process jobs with DB locks | Two jobs only (email outbox, reconciliation). Fewer moving parts. Revisit if job volume grows. |
| 3 | One gateway adapter (`ZamviClient`), not `PaystackProvider` + `DarajaProvider` in the app | Your gateway already abstracts Paystack and Daraja. Duplicating providers here would duplicate payment logic. Switching = `ZAMVI_*_PROVIDER` env. A second `GatewayClient` implementation can be added without touching business code if ever needed. |
| 4 | Money = `INTEGER` minor units, KES only | Matches the gateway contract; CHECK constraints; max KES 20M per amount. |
| 5 | Payments require an invoice (your decision); online payment always pays the **full outstanding balance** | Amount can never come from the browser. Part-payments are recorded by staff (bank/cash/manual M-PESA) or by recording the invoice as partially paid. |
| 6 | Invoice payment link = random token, hashed at rest, rotated on re-send | Customers need no login; stolen DB cannot be turned into valid links. |
| 7 | Server-side cookie sessions (not JWT) | Instant revocation, logout, idle timeout; fits a same-site admin SPA. |
| 8 | Outbox for all email | Notifications can never fail or roll back a financial transaction. |
| 9 | Overdue is derived, EAT calendar dates | No cron needed to flip statuses; no stale data. |
| 10 | Hand-written initial SQL migration | The build sandbox could not download Prisma's migration engine. The migration follows Prisma's naming conventions and is exercised by the whole test-suite, but run `npx prisma migrate dev` once locally; if Prisma proposes a tiny follow-up migration, commit it. |
| 11 | Default VAT = 0 (`DEFAULT_VAT_BPS`), per-invoice override | Depends on whether the company is VAT-registered: **confirm with the client** (16% = `1600`). |
| 12 | Refunds are recorded, not executed | Gateway refund contract not provided (see PAYMENTS.md). |
| 13 | Admin dashboard UI not built here | Backend + OpenAPI contract delivered; React app is the next module. |
