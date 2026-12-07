(function () {
  "use strict";

  var PRODUCTION_API_BASE = "https://api.REPLACE-ME.co.ke";
  var hostname = window.location.hostname;
  var isLocal = hostname === "localhost" || hostname === "127.0.0.1";

  window.BJ_CONFIG = {
    API_BASE: isLocal ? "http://localhost:8080" : PRODUCTION_API_BASE,
    TURNSTILE_SITE_KEY: ""
  };
})();