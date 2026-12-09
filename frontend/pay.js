(function () {
  "use strict";

  var config = window.BJ_CONFIG || {};
  var apiBase = String(config.API_BASE || "http://localhost:8080").replace(/\/$/, "");
  var token = new URLSearchParams(window.location.search).get("token");
  var turnstileToken = "";
  var lastChannel = "";
  var moneyCurrency = "KES";
  var byId = function (id) { return document.getElementById(id); };

  function setMessage(id, text, type) {
    var target = byId(id);
    var textTarget = byId(id + "Text") || target;
    textTarget.textContent = text || "";
    target.className = "status" + (text ? " show " + (type || "info") : "");
  }

  function formatMoney(minor, currency) {
    return new Intl.NumberFormat("en-KE", {
      style: "currency",
      currency: currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(minor / 100);
  }

  async function request(path, options) {
    var response = await fetch(apiBase + path, options || {});
    var body = await response.json().catch(function () { return {}; });
    if (!response.ok) {
      var details = body.error || {};
      var error = new Error(details.message || "The request could not be completed.");
      error.code = details.code;
      error.details = details.details;
      error.status = response.status;
      throw error;
    }
    return body;
  }

  function mountTurnstile(target) {
    if (!target || !config.TURNSTILE_SITE_KEY) return;
    function render() {
      if (!window.turnstile || target.dataset.widgetId) return;
      target.dataset.widgetId = window.turnstile.render(target, {
        sitekey: config.TURNSTILE_SITE_KEY,
        callback: function (value) { turnstileToken = value; },
        "expired-callback": function () { turnstileToken = ""; },
        "error-callback": function () { turnstileToken = ""; }
      });
    }
    if (window.turnstile) return render();
    var loader = document.querySelector("script[data-turnstile-loader]");
    if (!loader) {
      loader = document.createElement("script");
      loader.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      loader.async = true;
      loader.defer = true;
      loader.dataset.turnstileLoader = "true";
      loader.addEventListener("load", render, { once: true });
      document.head.appendChild(loader);
    } else {
      loader.addEventListener("load", render, { once: true });
    }
  }

  function mapError(error) {
    if (error.code === "PAYMENT_IN_PROGRESS") return "A payment is already in progress for this invoice. Wait for it to finish before trying again.";
    if (error.code === "INVOICE_NOT_PAYABLE") return "This invoice can no longer be paid online.";
    if (error.code === "PAYMENTS_DISABLED") return error.details && error.details.manualPaymentInstructions || error.message;
    if (error.code === "INVALID_PHONE") return "Enter a valid Kenyan mobile number, such as 0712 345 678 or +254712345678.";
    if (error.code === "TOO_MANY_ATTEMPTS" || error.code === "RATE_LIMITED") return "Too many attempts. Please wait a few minutes and try again.";
    if (error.code && error.code.indexOf("CAPTCHA_") === 0) return "Verification did not complete. Please try again.";
    return error.message;
  }

  function renderInvoice(view) {
    moneyCurrency = view.currency;
    byId("invoiceHeading").textContent = "Invoice " + view.number;
    byId("invoiceNumber").textContent = view.number;
    byId("invoiceCustomer").textContent = view.customerName;
    byId("invoiceDueDate").textContent = view.dueDate || "Not specified";
    byId("invoiceStatus").textContent = view.status.replaceAll("_", " ");
    byId("invoiceSubtotal").textContent = formatMoney(view.subtotalMinor, moneyCurrency);
    byId("invoiceTax").textContent = formatMoney(view.taxMinor, moneyCurrency);
    byId("invoiceTotal").textContent = formatMoney(view.totalMinor, moneyCurrency);
    byId("invoicePaid").textContent = formatMoney(view.paidMinor, moneyCurrency);
    byId("invoiceBalance").textContent = formatMoney(view.balanceMinor, moneyCurrency);

    var items = byId("invoiceItems");
    view.items.forEach(function (item) {
      var row = document.createElement("li");
      var description = document.createElement("span");
      var amount = document.createElement("span");
      description.className = "invoice-item-name";
      amount.className = "invoice-item-amount";
      description.textContent = item.description + " × " + item.quantity;
      amount.textContent = formatMoney(item.lineTotalMinor, moneyCurrency);
      row.append(description, amount);
      items.appendChild(row);
    });

    if (view.notes) {
      byId("invoiceNotes").textContent = view.notes;
      byId("invoiceNotes").hidden = false;
    }
    var company = view.company || {};
    byId("companyName").textContent = company.name || "";
    byId("companyAddress").textContent = company.address || "";
    if (company.email) {
      byId("companyEmail").textContent = company.email;
      byId("companyEmail").href = "mailto:" + encodeURIComponent(company.email);
      byId("companyEmail").hidden = false;
    }
    if (company.phone) {
      byId("companyPhone").textContent = company.phone;
      byId("companyPhone").href = "tel:" + company.phone.replace(/[^+\d]/g, "");
      byId("companyPhone").hidden = false;
    }
    byId("invoiceView").hidden = false;
    byId("invoiceMessage").hidden = true;

    if (!view.payable) {
      setMessage("paymentStatus", "This invoice is not payable online (" + view.status.toLowerCase().replaceAll("_", " ") + ").", "info");
    } else if (!view.paymentsEnabled) {
      byId("manualInstructions").textContent = view.manualPaymentInstructions || "Online payments are unavailable. Contact us with your invoice number to arrange payment.";
      byId("manualInstructions").hidden = false;
    } else {
      byId("paymentControls").hidden = false;
    }
  }

  function paymentText(payment) {
    if (payment.status === "paid") return "Payment received. Thank you.";
    if (payment.status === "needs_review") return payment.message || "We are confirming your payment. You do not need to pay again.";
    if (["failed", "cancelled", "expired"].includes(payment.status)) return "This payment was " + payment.status + ". Use the invoice link to try again, or contact support.";
    return payment.nextAction && payment.nextAction.message || "Waiting for payment confirmation...";
  }

  function showPayment(payment) {
    var isPending = payment.status === "pending";
    var canRetry = payment.canRetry === true;
    var type = payment.status === "paid" ? "ok" : ["failed", "cancelled", "expired"].includes(payment.status) ? "err" : "info";
    setMessage("paymentStatus", paymentText(payment), type);
    byId("paymentSpinner").hidden = !isPending || canRetry;
    byId("retryPayment").hidden = !canRetry;
    byId("supportAfterWait").hidden = !canRetry;
    return !isPending || canRetry;
  }

  async function pollStatus(paymentId) {
    while (true) {
      var payment = await request("/v1/public/payments/" + encodeURIComponent(paymentId));
      if (showPayment(payment)) return;
      await new Promise(function (resolve) { window.setTimeout(resolve, payment.pollAfterMs || 3000); });
    }
  }

  async function startPayment(channel) {
    lastChannel = channel;
    var phone = byId("mobilePhone").value.trim();
    if (channel === "mobile_money" && !phone) {
      byId("mobilePhone").setCustomValidity("Enter a 07, 01, or +254 mobile number.");
      byId("mobilePhone").reportValidity();
      return;
    }
    byId("mobilePhone").setCustomValidity("");
    if (channel === "mobile_money" && config.TURNSTILE_SITE_KEY && !turnstileToken) {
      setMessage("paymentStatus", "Complete the verification challenge before requesting a payment prompt.", "err");
      return;
    }
    byId("payByCard").disabled = true;
    byId("payByMobile").disabled = true;
    byId("retryPayment").hidden = true;
    setMessage("paymentStatus", "Starting your payment...", "info");
    try {
      var payload = { channel: channel };
      if (channel === "mobile_money") payload.phone = phone;
      if (channel === "mobile_money" && turnstileToken) payload.turnstileToken = turnstileToken;
      var result = await request("/v1/public/invoices/" + encodeURIComponent(token) + "/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      turnstileToken = "";
      var widgetId = byId("turnstilePayment").dataset.widgetId;
      if (widgetId && window.turnstile) window.turnstile.reset(widgetId);
      if (result.nextAction && result.nextAction.kind === "redirect") {
        window.location.href = result.nextAction.url;
        return;
      }
      if (result.nextAction && result.nextAction.kind === "await_customer_confirmation") {
        setMessage("paymentStatus", result.nextAction.message || "Approve the payment prompt on your phone.", "info");
        byId("paymentSpinner").hidden = false;
      }
      await pollStatus(result.paymentId);
    } catch (error) {
      setMessage("paymentStatus", mapError(error), "err");
      byId("paymentSpinner").hidden = true;
    } finally {
      byId("payByCard").disabled = false;
      byId("payByMobile").disabled = false;
    }
  }

  byId("payByCard").addEventListener("click", function () { startPayment("card"); });
  byId("payByMobile").addEventListener("click", function () { startPayment("mobile_money"); });
  byId("retryPayment").addEventListener("click", function () { if (lastChannel) startPayment(lastChannel); });
  mountTurnstile(byId("turnstilePayment"));

  if (!token) {
    setMessage("invoiceMessage", "No invoice was selected. Payment links are available after an invoice has been created and issued. Please contact us or open the link in your invoice email.", "err");
  } else {
    request("/v1/public/invoices/" + encodeURIComponent(token))
      .then(renderInvoice)
      .catch(function (error) {
        if (error.status === 404) {
          setMessage("invoiceMessage", "This payment link is invalid or has been replaced. Please contact us.", "err");
        } else {
          setMessage("invoiceMessage", error.message || "We could not load this invoice. Please contact us.", "err");
        }
      });
  }
})();
