# Bebejaik Consulting Systems - website + backend (monorepo)

```
bebejaikconsultancy/
├── frontend/   Existing static site (HTML/CSS/JS) - unchanged. See docs/FRONTEND_INTEGRATION.md for required edits.
├── backend/    Node.js + TypeScript + Fastify + PostgreSQL (Prisma) modular monolith
├── docs/       Architecture, payments, deployment, security, decisions, progress, openapi.json
├── deploy/vps/ Docker Compose + Caddy for a VPS      render.yaml  Render blueprint
└── .github/    CI (typecheck, tests against Postgres, build, OpenAPI drift check)
```

## What the backend does
Enquiries -> customers -> **invoices (generated here, emailed to the customer)** -> online payment (card + M-PESA through the
Zamvi gateway, verified server-side) -> receipts, reports, CSV exports, audit trail, role-based admin API for the React dashboard.

## Run it locally (5 minutes)
```bash
cd backend
cp .env.example .env              # keep ZAMVI_PAYMENTS_ENABLED=false until you have a zp_test_ key
createdb bebejaik_dev             # or use Docker: docker run -e POSTGRES_PASSWORD=bj -p 5432:5432 postgres:16
# set DATABASE_URL in .env, then:
npm install
npx prisma migrate deploy         # applies prisma/migrations
npm run create-admin -- --email you@company.com --name "Your Name"   # prints a one-time set-password link
npm run dev                       # http://localhost:8080  (API docs: http://localhost:8080/docs)
```
Tests (need a PostgreSQL; they build their own schema from the migration files and wipe the DB they point at - use a dedicated one):
```bash
TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/bebejaik_test npm test     # 84 tests
npm run typecheck && npm run build && npm run openapi
```

## What YOU still have to provide (nothing else is needed to go live)
| Item | Where it goes |
|---|---|
| Zamvi base URL, `zp_test_` key, `whsec_` webhook secret (live ones later) | `ZAMVI_BASE_URL`, `ZAMVI_API_KEY`, `ZAMVI_WEBHOOK_SECRET` |
| Register the webhook URL `https://<api-domain>/webhooks/zamvi` in the gateway | gateway dashboard |
| Resend API key + verified sending domain | `RESEND_API_KEY`, `EMAIL_FROM` |
| Cloudflare Turnstile secret (+ site key for the frontend) | `TURNSTILE_SECRET_KEY` |
| Domains: site, `api.`, `admin.` and the public pay/return pages | `FRONTEND_URL`, `ADMIN_APP_URL`, `COOKIE_DOMAIN`, `ZAMVI_PAYMENT_RETURN_URL` |
| Company details, VAT rate | `COMPANY_*`, `DEFAULT_VAT_BPS` (1600 = 16%) |
| Daraja provider id once approved | `ZAMVI_MOBILE_PROVIDER` (no code change) |

Read `docs/PROGRESS.md` first: it lists exactly what is done, what is assumed, and what is still open.
