# Frontend integration guide (for the frontend developer)

Contract = `docs/openapi.json` (generated: `npm run openapi`; CI fails if it is stale). Errors are always
`{ "error": { "code": "...", "message": "...", "details"?: ... } }`. Money is **integer minor units** (KES 200.00 = `20000`).

## 1. Main site wiring

The pages load `frontend/config.js` before their clients. It defines `window.BJ_CONFIG = { API_BASE, TURNSTILE_SITE_KEY }`. Local `localhost` and `127.0.0.1` hosts use `http://localhost:8080`; other hosts use the clearly marked `PRODUCTION_API_BASE` placeholder. Set the public Cloudflare site key in `TURNSTILE_SITE_KEY`. The backend must allow the site origin through `FRONTEND_URL` or `EXTRA_CORS_ORIGINS`.

## 2. Contact form -> `POST /v1/enquiries`

The main page submits enquiries to the API after browser validation. WhatsApp remains available as an optional secondary contact path.

```js
await fetch(`${API}/v1/enquiries`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    name,
    email,
    phone,
    company,
    service,
    message,
    consent: true, // checkbox "I agree to the privacy notice" - REQUIRED (Kenya DPA)
    website: "", // honeypot: hidden input, must stay empty
    turnstileToken,
  }),
}); // Cloudflare Turnstile widget token
// 201 {received:true} | 400 VALIDATION_ERROR | 429 RATE_LIMITED
```

The form includes the consent checkbox, honeypot, and privacy link (`frontend/privacy.html`). Turnstile renders when `TURNSTILE_SITE_KEY` is set in `frontend/config.js`. The client maps validation, rate-limit, CAPTCHA, and network failures to user-facing messages and offers WhatsApp when the API cannot be reached.

## 3. Pay Online section -> invoice payment page

The homepage links to `/pay.html`; invoice emails direct customers there with `?token=<token>` (configure `PUBLIC_PAY_URL=<FRONTEND_URL>/pay.html`). The return URL must be `<FRONTEND_URL>/public-payment-return.html`. Explicit file paths are required because static hosts do not rewrite directories.

1. `GET /v1/public/invoices/{token}` -> show invoice (`items`, `subtotalMinor`, `taxMinor`, `totalMinor`, `paidMinor`, `balanceMinor`, `dueDate`, `company`).
   If `payable=false` show status; if `paymentsEnabled=false` show `manualPaymentInstructions`.
2. Buttons: **Pay by card** and **Pay with M-PESA** (phone input; accepts `07..`, `01..`, `+2547..`, and `+2541..`).
   `POST /v1/public/invoices/{token}/payments {channel:"card"|"mobile_money", phone?, turnstileToken?}`.
3. Handle `nextAction`:

- `kind:"redirect"` -> navigate to the provider-hosted checkout. The frontend has no raw card number/CVV inputs; card data must never touch our pages.
- `kind:"await_customer_confirmation"` -> show `nextAction.message` + spinner; poll step 4 every `pollAfterMs`.
  After `waitingUntil` (3 min) and `canRetry=true`, show "Try again / contact support".
- `409 PAYMENT_IN_PROGRESS`, `409 INVOICE_NOT_PAYABLE`, `503 PAYMENTS_DISABLED` (`error.details.manualPaymentInstructions`), `429`, `400 INVALID_PHONE`.

4. Poll `GET /v1/public/payments/{paymentId}` -> `status`: `pending | paid | failed | cancelled | expired | needs_review`.
   **Only this value counts.** Never read `status/success/paid` or gateway ids from the URL.

## 4. Return page (`ZAMVI_PAYMENT_RETURN_URL`, e.g. `/public-payment-return.html`)

The gateway/browser returns here with `?p=<paymentId>` (our own local id, plus anything the provider appends - ignore the rest).
The return page reads **only `p`**, then polls `GET /v1/public/payments/{p}` and renders pending / paid (receipt: `invoiceNumber`, `amountMinor`, `paidAt`) /
needs_review ("we are confirming your payment, you do not need to pay again") / failed-cancelled-expired (direct the customer to retry from the invoice link).

## 5. Config the site needs

Set `API_BASE` and the Turnstile **site** key in `frontend/config.js`. CORS is restricted to `FRONTEND_URL` / `ADMIN_APP_URL` (+ `EXTRA_CORS_ORIGINS`). A Turnstile site key is needed when `TURNSTILE_SECRET_KEY` is enabled on the backend.

---

# React admin dashboard notes

- Auth: `POST /v1/auth/login` sets an **httpOnly cookie**; call everything with `fetch(url,{credentials:"include"})`. The browser adds the
  `Origin` header that the API checks on non-GET requests (must equal `ADMIN_APP_URL`). Do not store tokens in JS.
- `GET /v1/auth/me` returns `permissions[]` - use it to hide UI the user cannot use (the API enforces regardless).
- Invite flow: link in email -> `/set-password?token=...` page -> `POST /v1/auth/set-password`. Forgot password: `POST /v1/auth/forgot-password`.
- Lists are paginated: `?page=1&pageSize=25` -> `{data,total,page,pageSize}`; filters are in the OpenAPI spec.
- Overview screen: `GET /v1/admin/reports/summary?from&to`; "needs attention" counters are included.
- Exports: open `/v1/admin/exports/{payments|invoices|enquiries}.csv?from&to` (cookie auth) in a new tab / download link.
- Format money client-side from minor units; when sending prices convert shillings -> integer minor units with string maths
  (`"1234.50"` -> `123450`), never `Math.round(x*100)` on floats.
- Suggested screens: Overview, Enquiries (+ notes/follow-up), Customers, Invoices (create/issue/send/void/record payment), Payments
  (filters, detail timeline, reconcile, resolve review items), Reports/Exports, Administrators, Audit log, System status.
