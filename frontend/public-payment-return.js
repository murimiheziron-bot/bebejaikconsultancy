(function () {
  "use strict";

  var config = window.BJ_CONFIG || {};
  var apiBase = String(config.API_BASE || "http://localhost:8080").replace(/\/$/, "");
  var paymentId = new URLSearchParams(window.location.search).get("p");
  var startedAt = Date.now();
  var byId = function (id) { return document.getElementById(id); };
  var paymentIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  function setMessage(text, type) {
    var target = byId("returnMessage");
    target.textContent = text;
    target.parentElement.className = "status show " + (type || "info");
  }

  function formatMoney(minor, currency) {
    return new Intl.NumberFormat("en-KE", {
      style: "currency",
      currency: currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(minor / 100);
  }

  async function getStatus() {
    var response = await fetch(apiBase + "/v1/public/payments/" + encodeURIComponent(paymentId));
    var body = await response.json().catch(function () { return {}; });
    if (!response.ok) {
      var apiError = body.error || {};
      throw new Error(apiError.message || "We could not retrieve the payment status.");
    }
    return body;
  }

  async function poll() {
    while (true) {
      var payment = await getStatus();
      if (payment.status === "paid") {
        byId("returnHeading").textContent = "Payment received";
        byId("returnReceipt").hidden = false;
        byId("receiptInvoice").textContent = payment.invoiceNumber || "";
        byId("receiptAmount").textContent = formatMoney(payment.amountMinor, payment.currency);
        byId("receiptPaidAt").textContent = payment.paidAt ? new Date(payment.paidAt).toLocaleString() : "Confirmed";
        setMessage("Payment received. Thank you.", "ok");
        byId("returnSpinner").hidden = true;
        return;
      }
      if (payment.status === "needs_review") {
        byId("returnHeading").textContent = "Payment is being confirmed";
        setMessage("We are confirming your payment, you do not need to pay again.", "info");
        byId("returnSpinner").hidden = true;
        byId("returnPendingHelp").hidden = false;
        byId("refreshStatus").hidden = false;
        return;
      }
      if (["failed", "cancelled", "expired"].includes(payment.status)) {
        byId("returnHeading").textContent = "Payment not completed";
        setMessage("This payment was " + payment.status + ". Retry using the invoice link in your email.", "err");
        byId("returnSpinner").hidden = true;
        return;
      }
      if (payment.status !== "pending") {
        byId("returnHeading").textContent = "Payment status unavailable";
        setMessage("The payment status was not recognized. Contact support before trying again.", "err");
        byId("returnSpinner").hidden = true;
        return;
      }

      byId("returnHeading").textContent = "Payment pending";
      setMessage(payment.message || "Waiting for confirmation. You do not need to pay again.", "info");
      if (Date.now() - startedAt >= 180000) {
        byId("returnPendingHelp").hidden = false;
        byId("refreshStatus").hidden = false;
        return;
      }
      await new Promise(function (resolve) { window.setTimeout(resolve, payment.pollAfterMs || 3000); });
    }
  }

  byId("refreshStatus").addEventListener("click", function () {
    byId("refreshStatus").disabled = true;
    byId("returnPendingHelp").hidden = true;
    startedAt = Date.now();
    poll().catch(showError).finally(function () { byId("refreshStatus").disabled = false; });
  });

  function showError(error) {
    byId("returnHeading").textContent = "Payment status unavailable";
    setMessage(error.message || "We could not retrieve the payment status. Contact support before trying again.", "err");
    byId("returnSpinner").hidden = true;
  }

  if (!paymentId || !paymentIdPattern.test(paymentId)) {
    byId("returnHeading").textContent = "Payment status unavailable";
    setMessage("The payment reference is missing or invalid. Contact support.", "err");
    byId("returnSpinner").hidden = true;
  } else {
    poll().catch(showError);
  }
})();
