# Bebejaik Consulting Systems - website + backend (monorepo)

```
bebejaikconsultancy/
├── frontend/   Static HTML/CSS/JS site integrated with backend enquiries and invoice payments.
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
# Start or reuse an isolated local database on port 5433.
docker start bebejaik-dev-db 2>/dev/null || docker run --name bebejaik-dev-db -e POSTGRES_USER=bj -e POSTGRES_PASSWORD=bj -e POSTGRES_DB=bj_dev -p 127.0.0.1:5433:5432 -d postgres:16
until docker exec bebejaik-dev-db pg_isready -U bj -d bj_dev; do sleep 1; done
npm install
npx prisma migrate deploy         # applies prisma/migrations
npm run create-admin -- --email you@company.com --name "Your Name"   # prints a one-time set-password link
npm run dev                       # http://localhost:8080  (API docs: http://localhost:8080/docs)
```

Serve `frontend/` with Live Server at `http://localhost:5500`. The mock gateway workflow and E2E results are documented in `docs/INTEGRATION_REPORT.md`.

Tests (need a PostgreSQL; they build their own schema from the migration files and wipe the DB they point at - use a dedicated one):

```bash
docker exec bebejaik-dev-db createdb -U bj bebejaik_test
TEST_DATABASE_URL=postgresql://bj:bj@localhost:5433/bebejaik_test npm test       # 84 tests
npm run typecheck && npm run build && npm run openapi
```

## What YOU still have to provide (nothing else is needed to go live)

| Item                                                                          | Where it goes                                                                |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Zamvi base URL, `zp_test_` key, `whsec_` webhook secret (live ones later)     | `ZAMVI_BASE_URL`, `ZAMVI_API_KEY`, `ZAMVI_WEBHOOK_SECRET`                    |
| Register the webhook URL `https://<api-domain>/webhooks/zamvi` in the gateway | gateway dashboard                                                            |
| Resend API key + verified sending domain                                      | `RESEND_API_KEY`, `EMAIL_FROM`                                               |
| Cloudflare Turnstile secret (+ site key for the frontend)                     | `TURNSTILE_SECRET_KEY`                                                       |
| Domains: site, `api.`, `admin.` and the public pay/return pages               | `FRONTEND_URL`, `ADMIN_APP_URL`, `COOKIE_DOMAIN`, `ZAMVI_PAYMENT_RETURN_URL` |
| Company details, VAT rate                                                     | `COMPANY_*`, `DEFAULT_VAT_BPS` (1600 = 16%)                                  |
| Daraja provider id once approved                                              | `ZAMVI_MOBILE_PROVIDER` (no code change)                                     |

Read `docs/PROGRESS.md` first: it lists exactly what is done, what is assumed, and what is still open.
