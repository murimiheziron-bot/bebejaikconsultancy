# Frontend/Backend Integration Report

Date: 2026-12-07
Branch: `feat/connect-frontend-backend`

## Changes

- `frontend/index.html`: corrected script loading, connected the enquiry form, added consent/privacy links and WhatsApp fallback, and replaced free-form demo payment inputs with invoice-link guidance.
- `frontend/script.js` and `frontend/config.js`: public API configuration, enquiry submission, optional Turnstile, accessible feedback, and local/production API-base selection.
- `frontend/pay.html` and `frontend/pay.js`: token-addressed invoice details, integer-minor-unit formatting, mobile prompts, hosted card redirects, payment polling, and retry handling. The browser sends no payment amount or currency and collects no card data.
- `frontend/public-payment-return.html` and `frontend/public-payment-return.js`: UUID-validated `p` lookup, status-only receipt rendering, pending refresh and terminal-state guidance.
- Removed the obsolete `frontend/payments.js` demo and rewrite-dependent `/pay/` and `/public-payment-return/` pages; restored the expected `frontend/script.js` filename.
- `frontend/privacy.html`, `frontend/payments.css`, and `frontend/style.css`: Kenya Data Protection Act notice, shared responsive styles, spinner/reduced-motion support, and launch TODOs for company details.
- `backend/dev/mock-zamvi.mjs`: dependency-free development mock for idempotent intents, hosted card checkout, M-PESA test controls, and signed webhook delivery.
- `backend/.dockerignore`: excludes the development mock from the production build context; the production Dockerfile copies only the application source/build artifacts.
- `backend/.env.example`, `docs/FRONTEND_INTEGRATION.md`, `docs/PROGRESS.md`, and `README.md`: explicit static `.html` URLs, updated frontend contract, completion status, and local run guidance.

No API contract changed; `docs/openapi.json` did not need regeneration. No backend runtime code was changed.

## Run Locally

1. Start the development database using the Docker command in the root README, then in `backend/` run `npm install` and `npx prisma migrate deploy`.
2. In a separate terminal, start the mock: `cd backend && ZAMVI_WEBHOOK_SECRET="$LOCAL_WEBHOOK_SECRET" node dev/mock-zamvi.mjs`. The value is local-only and must not be saved in the repository.
3. Run the backend from `backend/`, overriding the local environment with `FRONTEND_URL=http://localhost:5500`, `ADMIN_APP_URL=http://localhost:5173`, `PUBLIC_PAY_URL=http://localhost:5500/pay.html`, `ZAMVI_PAYMENT_RETURN_URL=http://localhost:5500/public-payment-return.html`, `ZAMVI_BASE_URL=http://localhost:4010`, a local test API key, a local webhook secret, and `ZAMVI_PAYMENTS_ENABLED=true`. Set `RESEND_API_KEY=` to use console email. Supply test credentials only in the terminal environment.
4. Serve `frontend/` through Live Server on `http://localhost:5500`. `frontend/config.js` selects the local API automatically; configure its public Turnstile site key only when the backend secret is enabled.
5. Create a local admin with `npm run create-admin`, follow its one-time link using `POST /v1/auth/set-password`, then log in. Admin state-changing requests require `Origin: http://localhost:5173`.
6. Create a customer, issue an invoice, then call `POST /v1/admin/invoices/{id}/send`; open the returned `payLink`. Use the mock dashboard at `http://localhost:4010/` to approve or cancel M-PESA test intents.
7. For tests, create and use a separate empty `bebejaik_test` database. Never point `TEST_DATABASE_URL` at the development database.

## Scenario Results

| Scenario                                                                                      | Result | Evidence                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Website enquiry is stored and visible to admin; console notification is processed             | PASS   | Real browser submission appeared in `GET /v1/admin/enquiries`; matching `EmailOutbox` item was `SENT` with console provider configured.                                                    |
| Missing consent rejected; filled honeypot not stored                                          | PASS   | Missing consent returned `400 VALIDATION_ERROR`; honeypot returned the generic accepted response and created no row.                                                                       |
| Card hosted checkout, signed approval, pending then paid return, invoice paid and one receipt | PASS   | Mock checkout redirected without card fields; return page showed pending before approval and paid afterward. Invoice transitioned to `PAID`; receipt outbox dedupe key had one `SENT` row. |
| M-PESA waiting, approval, cancellation, retry                                                 | PASS   | `01` and `07` mobile formats reached waiting state; approval became paid; cancellation displayed cancelled plus retry/support, and retry then approved successfully.                       |
| Forged `status=paid&success=true` query                                                       | PASS   | Return page without a valid `p` displayed unavailable and no receipt; it reads only the validated payment ID and API status.                                                               |
| Kill switch disabled                                                                          | PASS   | After restart with payments disabled, the invoice page showed manual instructions and hid both pay buttons. Backend was restored to mock-enabled mode afterward.                           |
| Invalid and duplicate webhooks                                                                | PASS   | Invalid HMAC returned `401`; two replays of a processed event returned `200` with `duplicate: true`; paid state and receipt dedupe remained unchanged.                                     |
| CORS allowed and disallowed browser origins                                                   | PASS   | Browser enquiry from `http://localhost:5500` reached the API; a clean request from `http://127.0.0.1:5500` was blocked, showed the WhatsApp fallback, and was not stored.                  |

## Quality Gates

- `npm run typecheck`: PASS.
- `TEST_DATABASE_URL=postgresql://bj:bj@localhost:5433/bebejaik_test npm test`: PASS, 84 tests across 4 files. This is separate from the development database.
- `npm run build`: PASS.
- All four frontend pages loaded in the integrated browser with no page or console errors; script sources were checked to exist with `config.js` first.
- Raw card fields and payment demo/tokenization code are absent from the frontend. The OpenAPI contract was unchanged.

## Not Verified

- A real Zamvi sandbox or live gateway; the local mock validates only the documented contract.
- Real Resend delivery; local email uses the console provider.
- A live Turnstile challenge; no site key or secret was supplied.
- Production domains, TLS, CORS allowlist, and cross-site cookie behavior.
- The full three-minute M-PESA timeout in wall-clock time; approval and cancellation/retry paths were exercised, and the timeout UI is driven by the API's `waitingUntil`/`canRetry` values.

## Deployment Checklist

- Replace `PRODUCTION_API_BASE` in `frontend/config.js` and configure the production Turnstile site key; keep all private keys server-side.
- Set exact production `FRONTEND_URL`, `ADMIN_APP_URL`, and any required `EXTRA_CORS_ORIGINS`.
- Set `PUBLIC_PAY_URL` to the deployed `/pay.html` and `ZAMVI_PAYMENT_RETURN_URL` to `/public-payment-return.html`.
- Add real gateway API/webhook credentials to the deployment secret store, register the webhook URL, verify sandbox behavior, and enable payments only when ready.
- Configure Resend and verify the sender domain; confirm enquiry, invoice, and receipt delivery.
- Complete the TODOs in `frontend/privacy.html` for controller contact, retention, providers, and any Data Protection Officer details.
- Run migrations, typecheck, tests against a dedicated test database, build, and the production-origin CORS/payment smoke tests.
- Confirm `backend/dev/` is excluded from production images and do not deploy local `.env`, test credentials, cookie jars, or mock data.
