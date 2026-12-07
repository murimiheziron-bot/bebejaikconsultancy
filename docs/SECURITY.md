# Security assessment and controls

| Risk | Control in this codebase |
|---|---|
| Forged / replayed webhooks | HMAC over raw bytes, 300 s window, constant-time compare, secret rotation, **plus** mandatory re-fetch from the gateway |
| Client tampering with price/currency/status | Server computes amount from the invoice; response/redirect values never trusted |
| Duplicate charges (double click, retries, duplicate webhooks) | Invoice row lock, one in-flight attempt, stable idempotency key, unique `intentId`/`eventId`, idempotent state machine |
| STK-push harassment / card testing | Turnstile on mobile payments + enquiries, per-IP route limits, per-phone throttle (3/10 min), phone validation |
| Payment-link guessing / IDOR | 256-bit random token, only SHA-256 stored, rotated on re-send, voiding clears it, rate-limited lookup, tokens redacted from logs |
| Admin credential attacks | argon2id, constant-time unknown-user path, lockout (5 fails/15 min), login rate limit, 12+ char passwords, generic errors |
| Session theft / CSRF | httpOnly + Secure (prod) + SameSite cookie, server-side sessions (revocable), idle 30 min / absolute 12 h, strict Origin allow-list on every non-GET admin request |
| Privilege abuse | Deny-by-default RBAC per route (`rbac.ts`), last-super-admin and self-demotion guards, everything audited |
| Injection / XSS | Prisma parameterised queries (raw SQL uses tagged params), zod validation at every boundary, HTML-escaped email templates, CSV formula neutralisation |
| Secrets leakage | Env-only config, validated at boot; auth/cookie headers redacted in logs; gateway/webhook code never logs bodies or headers; no secrets in the browser; `.env` git-ignored |
| Card data | Never collected: provider-hosted checkout only (requires the frontend change in FRONTEND_INTEGRATION.md) |
| Email failures harming payments | Transactional outbox; sending is asynchronous and retried |
| Information disclosure | Central error handler (no stack traces), 404 for unknown/void tokens, system status shows no secrets, docs disabled in production by default |
| Transport | HSTS + helmet headers, strict CORS (credentials only for configured origins), TLS terminated by Render/Caddy |

## Residual risks / your responsibilities
- **Frontend must stop collecting raw card details** (current site does) - until then do not enable card payments in production.
- No automatic 2FA for admins yet (recommended next: TOTP). Use strong unique passwords meanwhile.
- **Kenya Data Protection Act 2019**: register with the ODPC as required, publish a privacy notice, keep the consent checkbox, define a
  retention period (the app stores enquiries, customers, invoices and audit logs indefinitely; only tokens/webhook/outbox rows are pruned),
  and add a data-subject export/erasure procedure (not automated here). Financial records usually must be kept for tax purposes.
- Database backups and **restore drills** are yours to schedule; Supabase/Render plan terms differ.
- Dependency updates: enable Dependabot/`npm audit` in the repository.
- Not penetration-tested or load-tested. Treat go-live as: sandbox -> staging -> small real payment -> full.
