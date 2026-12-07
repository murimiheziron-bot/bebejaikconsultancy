(function () {
  "use strict";

  var config = window.BJ_CONFIG || {};
  var apiBase = String(config.API_BASE || "http://localhost:8080").replace(/\/$/, "");
  var turnstileToken = "";
  var turnstileWidget = null;

  function waUrl(text) {
    var number = "254724850225";
    var defaultText = "Hello Bebejaik Consulting Systems, I would like to enquire about your services.";
    return "https://wa.me/" + number + "?text=" + encodeURIComponent(text || defaultText);
  }

  document.querySelectorAll("[data-wa]").forEach(function (link) {
    link.href = waUrl();
  });

  var toggle = document.querySelector(".menu-toggle");
  var nav = document.querySelector(".nav");
  if (toggle && nav) {
    toggle.addEventListener("click", function () {
      var open = nav.classList.toggle("open");
      toggle.setAttribute("aria-expanded", String(open));
    });
    nav.querySelectorAll("a").forEach(function (link) {
      link.addEventListener("click", function () { nav.classList.remove("open"); });
    });
  }

  var year = document.querySelector("#yr");
  if (year) year.textContent = new Date().getFullYear();
  var toTop = document.querySelector("#toTop");
  if (toTop) {
    window.addEventListener("scroll", function () {
      toTop.classList.toggle("show", window.scrollY > 600);
    }, { passive: true });
    toTop.addEventListener("click", function () {
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
  }

  var track = document.querySelector("#mqTrack");
  if (track) track.innerHTML += track.innerHTML;

  function mountTurnstile(target, onToken) {
    if (!target || !config.TURNSTILE_SITE_KEY) return;
    function render() {
      if (!window.turnstile || target.dataset.widgetId) return;
      var widgetId = window.turnstile.render(target, {
        sitekey: config.TURNSTILE_SITE_KEY,
        callback: onToken,
        "expired-callback": function () { onToken(""); },
        "error-callback": function () { onToken(""); }
      });
      target.dataset.widgetId = widgetId;
    }
    if (window.turnstile) {
      render();
      return;
    }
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

  mountTurnstile(document.querySelector("#turnstileContact"), function (token) {
    turnstileToken = token;
  });

  var form = document.querySelector("#contactForm");
  if (!form) return;

  var message = document.querySelector("#errContact");
  var submit = document.querySelector("#submitEnquiry");
  var whatsapp = document.querySelector("#whatsappEnquiry");
  var whatsappLinks = [whatsapp, document.querySelector("#whatsappFallback")].filter(Boolean);

  function personalizeWhatsApp(event) {
    var name = document.querySelector("#cName").value.trim();
    if (!name) return;
    var lines = [
      "Hello Bebejaik Consulting Systems,",
      "Name: " + name,
      document.querySelector("#cCompany").value.trim() && "Company: " + document.querySelector("#cCompany").value.trim(),
      document.querySelector("#cEmail").value.trim() && "Email: " + document.querySelector("#cEmail").value.trim(),
      document.querySelector("#cPhone").value.trim() && "Phone: " + document.querySelector("#cPhone").value.trim(),
      "Service: " + document.querySelector("#cNeed").value,
      document.querySelector("#cMsg").value.trim() && "Message: " + document.querySelector("#cMsg").value.trim()
    ].filter(Boolean);
    event.currentTarget.href = waUrl(lines.join("\n"));
  }
  whatsappLinks.forEach(function (link) { link.addEventListener("click", personalizeWhatsApp); });

  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    if (!form.reportValidity()) return;
    message.textContent = "Sending your enquiry...";
    submit.disabled = true;
    var body = {
      name: document.querySelector("#cName").value.trim(),
      email: document.querySelector("#cEmail").value.trim(),
      phone: document.querySelector("#cPhone").value.trim(),
      company: document.querySelector("#cCompany").value.trim(),
      service: document.querySelector("#cNeed").value,
      message: document.querySelector("#cMsg").value.trim(),
      consent: document.querySelector("#cConsent").checked,
      website: document.querySelector("#cWebsite").value,
      ...(turnstileToken ? { turnstileToken: turnstileToken } : {})
    };

    try {
      var response = await fetch(apiBase + "/v1/enquiries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      var result = await response.json().catch(function () { return {}; });
      if (!response.ok) {
        var apiError = result.error || {};
        var error = new Error(apiError.message || "We could not send your enquiry. Please try again.");
        error.code = apiError.code;
        throw error;
      }
      form.reset();
      turnstileToken = "";
      var widgetId = document.querySelector("#turnstileContact").dataset.widgetId;
      if (widgetId && window.turnstile) window.turnstile.reset(widgetId);
      message.textContent = "Thank you. Your enquiry has been received.";
    } catch (error) {
      var fallback = document.querySelector("#whatsappFallback");
      if (error instanceof TypeError) {
        message.textContent = "We could not reach the enquiry service. Send your enquiry through WhatsApp instead.";
        if (fallback) fallback.hidden = false;
      } else if (error.code === "VALIDATION_ERROR") {
        message.textContent = "Please check the information you entered and try again.";
      } else if (error.code === "RATE_LIMITED") {
        message.textContent = "Too many enquiries were sent from this connection. Please wait before trying again.";
      } else if (error.code && error.code.indexOf("CAPTCHA_") === 0) {
        message.textContent = "Verification did not complete. Please try again or contact us on WhatsApp.";
      } else {
        message.textContent = error.message;
      }
    } finally {
      submit.disabled = false;
    }
  });
})();
