# Frontend integration guide (for the frontend developer)

Contract = `docs/openapi.json` (generated: `npm run openapi`; CI fails if it is stale). Errors are always
`{ "error": { "code": "...", "message": "...", "details"?: ... } }`. Money is **integer minor units** (KES 200.00 = `20000`).

## 1. Fix first (bug in the delivered frontend)
`index.html` loads `scripts.js` but the file is `script.js`, so **no JavaScript runs today**. Fix the `<script src>`.

## 2. Contact form -> `POST /v1/enquiries`
Replace the WhatsApp-only submit (keep WhatsApp as an optional secondary button).
```js
await fetch(`${API}/v1/enquiries`, { method: "POST", headers: {"Content-Type":"application/json"},
  body: JSON.stringify({ name, email, phone, company, service, message,
    consent: true,                 // checkbox "I agree to the privacy notice" - REQUIRED (Kenya DPA)
    website: "",                   // honeypot: hidden input, must stay empty
    turnstileToken })});           // Cloudflare Turnstile widget token
// 201 {received:true} | 400 VALIDATION_ERROR | 429 RATE_LIMITED
```
Add a **privacy notice** page/link (also a legal requirement) and a Turnstile widget.

## 3. Pay Online section -> invoice payment page
The free-form amount/reference form must go: **payments are tied to invoices**. Customers arrive from the invoice email at
`PUBLIC_PAY_URL?token=<token>` (default `<FRONTEND_URL>/pay?token=...`). Build that page:
1. `GET /v1/public/invoices/{token}` -> show invoice (`items`, `totalMinor`, `balanceMinor`, `dueDate`, `company`).
   If `payable=false` show status; if `paymentsEnabled=false` show `manualPaymentInstructions`.
2. Buttons: **Pay by card** and **Pay with M-PESA** (phone input; accepts `07..`, `+2547..`).
   `POST /v1/public/invoices/{token}/payments {channel:"card"|"mobile_money", phone?, turnstileToken?}`.
3. Handle `nextAction`:
   - `kind:"redirect"` -> `location.href = nextAction.url` (provider-hosted checkout; **delete the raw card number/CVV inputs and `BebejaikGateway.tokenize` hook** - card data must never touch our pages).
   - `kind:"await_customer_confirmation"` -> show `nextAction.message` + spinner; poll step 4 every `pollAfterMs`.
     After `waitingUntil` (3 min) and `canRetry=true`, show "Try again / contact support".
   - `409 PAYMENT_IN_PROGRESS`, `409 INVOICE_NOT_PAYABLE`, `503 PAYMENTS_DISABLED` (`error.details.manualPaymentInstructions`), `429`, `400 INVALID_PHONE`.
4. Poll `GET /v1/public/payments/{paymentId}` -> `status`: `pending | paid | failed | cancelled | expired | needs_review`.
   **Only this value counts.** Never read `status/success/paid` or gateway ids from the URL.

## 4. Return page (`ZAMVI_PAYMENT_RETURN_URL`, e.g. `/public-payment-return`)
The gateway/browser returns here with `?p=<paymentId>` (our own local id, plus anything the provider appends - ignore the rest).
Read **only `p`**, then poll `GET /v1/public/payments/{p}` and render pending / paid (receipt: `invoiceNumber`, `amountMinor`, `paidAt`) /
needs_review ("we are confirming your payment, you do not need to pay again") / failed-cancelled-expired (offer retry via the invoice link).

## 5. Config the site needs
`API` base URL, Turnstile **site** key. CORS is already restricted to `FRONTEND_URL` / `ADMIN_APP_URL` (+ `EXTRA_CORS_ORIGINS`).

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
