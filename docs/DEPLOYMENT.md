# Deployment

## Recommendation
Start with **Render (paid always-on web service) + managed PostgreSQL with backups**, frontend/admin as static sites
(Cloudflare Pages / Render Static). Move to a VPS later only if cost or control matters.

| | Render (recommended) | VPS (Hetzner/DigitalOcean + Docker) |
|---|---|---|
| Ops effort | Lowest: TLS, deploys, restarts, health checks managed | You patch the OS, firewall, TLS renewals, Docker, backups |
| Cost | Higher per month (paid web service + paid DB) - verify current pricing | Cheapest at this scale |
| Reliability | Managed restarts/health checks; free tier **sleeps** (breaks webhooks - never use it) | As good as your discipline; single box = single point of failure |
| Backups | Paid Postgres plans include backups - confirm retention/PITR on your plan | Included nightly dump job (`deploy/vps`); **you must copy dumps off the server** and test restores |
| Security | Isolated service, private DB networking | Harden SSH, UFW (80/443 only), unattended upgrades, fail2ban |
| Verdict | Best for a 2-developer team | Good second step |

Both are supported by the same Docker image.
**Database:** Render Postgres, Supabase, or the compose Postgres. On Supabase use the **pooled** URL (port 6543) in `DATABASE_URL`
and the **direct** URL in `DIRECT_URL` (used by `prisma migrate`); do not use the free tier in production (projects pause); pick the
region deliberately (Kenya DPA cross-border transfer rules).

## Render
1. Push the repo, **New > Blueprint**, select `render.yaml`. Fill every `sync:false` secret in the dashboard.
2. API at `api.<domain>`, admin at `admin.<domain>`, site at `www.<domain>`; set `COOKIE_DOMAIN=.<domain>`.
3. Migrations run automatically on container start (`prisma migrate deploy`).
4. `npm run create-admin:prod -- --email you@co.ke --name "You"` in a Render shell -> open the printed link.
5. Register `https://api.<domain>/webhooks/zamvi` in the gateway.

## VPS
```bash
git clone <repo> && cd bebejaikconsultancy/deploy/vps
cp .env.example .env && nano .env      # secrets, API_DOMAIN, POSTGRES_PASSWORD
docker compose up -d --build           # Caddy gets the TLS certificate automatically (DNS A record -> server first)
docker compose exec api npm run create-admin:prod -- --email you@co.ke --name "You"
```
Firewall: allow 22 (key-only), 80, 443. Postgres is not published. Schedule an off-box copy of `./backups`.

## Environments
`dev` (local, `ZAMVI_PAYMENTS_ENABLED=false` or test key) -> `staging` (test key, own DB) -> `production` (live key last).
Never reuse a database or webhook secret across environments. Go live in this order: test-key production dry-run -> small real payment ->
`ZAMVI_PAYMENTS_ENABLED=true` with the live key.

## Operations
- Health: `/healthz` (liveness), `/readyz` (DB). Admin status page: `GET /v1/admin/system/status`.
- Watch: failed emails, failed webhooks, payments in NEEDS_REVIEW (all shown on the dashboard summary).
- Rotating the webhook secret: set the new value in `ZAMVI_WEBHOOK_SECRET`, put the old one in `ZAMVI_WEBHOOK_SECRET_PREVIOUS`, deploy, switch the gateway, then remove the old one.
- Kill switch: set `ZAMVI_PAYMENTS_ENABLED=false` and redeploy/restart; new payments stop, pending ones still settle.
- Scaling out: safe for the API (outbox uses SKIP LOCKED; reconcile is idempotent). Run migrations as a one-off pre-deploy step and
  note the per-phone M-PESA throttle is per-instance (move to the DB/Redis if you run several).
