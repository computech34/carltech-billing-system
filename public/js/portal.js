(function () {
  "use strict";

  var state = {
    config: null,
    customer: null,
    selectedPkg: null,
    countdownTimer: null,
    pollTimer: null
  };

  function $(id) { return document.getElementById(id); }

  function escapeHtml(val) {
    return String(val == null ? "" : val).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function formatMoney(amount) {
    var currency = (state.config && state.config.currency) || "KES";
    var num = Number(amount || 0);
    if (currency === "KES" && Number.isInteger(num)) {
      return "KES " + num.toLocaleString();
    }
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency: currency }).format(num);
    } catch (e) {
      return currency + " " + num.toFixed(2);
    }
  }

  function api(path, opts) {
    if (window.CarltechDemoApi && window.CarltechDemoApi.isStaticHost) {
      return window.CarltechDemoApi.handle(path, opts);
    }
    var cleanPath = String(path).replace(/^\//, "");
    var fetchOpts = Object.assign({ credentials: "same-origin", headers: {} }, opts || {});
    if (fetchOpts.body && typeof fetchOpts.body !== "string") {
      fetchOpts.headers["Content-Type"] = "application/json";
      fetchOpts.body = JSON.stringify(fetchOpts.body);
    }
    return fetch(cleanPath, fetchOpts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.error || "Request failed.");
        return data;
      });
    });
  }

  function showResult(el, msg, type) {
    if (!el) return;
    el.innerHTML = msg;
    el.className = "result visible" + (type ? " " + type : "");
  }

  function formatRemaining(expiresAt) {
    if (!expiresAt) return "Unlimited";
    var diff = Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000);
    if (diff <= 0) return "Expired";
    var d = Math.floor(diff / 86400);
    var h = Math.floor((diff % 86400) / 3600);
    var m = Math.floor((diff % 3600) / 60);
    var s = diff % 60;
    if (d > 0) return d + "d " + h + "h " + m + "m " + String(s).padStart(2, "0") + "s";
    return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  }

  function selectPackage(pkg) {
    state.selectedPkg = pkg;
    document.querySelectorAll(".plan-tile").forEach(function (tile) {
      tile.classList.toggle("selected", tile.dataset.buyPkg === (pkg && pkg.id));
    });
    if (pkg) {
      $("mpesaCheckoutLabel").innerHTML = "Selected: <strong style='color:var(--ink)'>" + escapeHtml(pkg.name) + "</strong> · <strong style='color:var(--royal)'>" + escapeHtml(formatMoney(pkg.price)) + "</strong>";
      $("mpesaPayBtn").textContent = "Pay " + formatMoney(pkg.price) + " & Connect →";
      if (state.customer && state.customer.phone && !$("mpesaPhoneInput").value) {
        $("mpesaPhoneInput").value = state.customer.phone.indexOf("254") === 0 || state.customer.phone.indexOf("0") === 0 ? state.customer.phone : "";
      }
    }
  }

  function renderPackages() {
    var pkgs = (state.config && state.config.packages) || [];
    if (!pkgs.length) {
      $("planList").innerHTML = '<div class="subcopy">No hotspot packages configured yet.</div>';
      return;
    }

    $("planList").innerHTML = pkgs.map(function (p) {
      var isPopular = /24|day/i.test(p.name);
      var dataLabel = p.data_limit_mb ? (p.data_limit_mb / 1024).toFixed(1) + " GB" : "Unlimited";
      var devCount = Number(p.shared_devices || 1);
      var devLabel = devCount + (devCount === 1 ? " Device" : " Devices") + (devCount >= 3 ? " + TV" : "");
      var speedLabel = p.download_kbps ? Math.round(p.download_kbps / 1024) + " Mbps" : "High Speed";
      return '<button class="plan-tile" type="button" data-buy-pkg="' + escapeHtml(p.id) + '">' +
        '<span class="plan-check" aria-hidden="true">✓</span>' +
        '<span class="plan-tag ' + (isPopular ? "popular" : "") + '">' + (isPopular ? "Most Popular" : escapeHtml(dataLabel)) + "</span>" +
        '<div class="plan-title">' + escapeHtml(p.name) + "</div>" +
        '<div class="plan-price">' + escapeHtml(formatMoney(p.price)) + "</div>" +
        '<div class="plan-meta">' + escapeHtml((isPopular ? dataLabel + " · " : "") + devLabel + " · " + speedLabel) + "</div>" +
        "</button>";
    }).join("");

    var defaultPkg = state.selectedPkg && pkgs.find(function (p) { return p.id === state.selectedPkg.id; })
      || pkgs.find(function (p) { return /24|day/i.test(p.name); })
      || pkgs[0];
    selectPackage(defaultPkg);
  }

  function renderDashboard() {
    var c = state.customer;
    var loggedIn = Boolean(c);
    $("dashboardCard").classList.toggle("hidden", !loggedIn);
    $("authCard").classList.toggle("hidden", loggedIn);

    if (!loggedIn) {
      clearInterval(state.countdownTimer);
      $("qrBox").classList.add("hidden");
      return;
    }

    var isExpired = c.status !== "active" || (c.expires_at && new Date(c.expires_at).getTime() <= Date.now());
    $("dashWelcome").textContent = isExpired ? "Pass Expired — Tap Below to Renew" : "You are Connected!";
    $("dashPlanLabel").textContent = "Active Pass: " + c.package_name + " · Session ID: @" + c.username;
    $("dashStatusChip").textContent = isExpired ? "Expired" : "● Online";
    $("dashStatusChip").className = "chip " + (isExpired ? "warn" : "online");

    if (c.data_limit_mb && Number(c.data_limit_mb) > 0) {
      var remainingMb = Math.max(0, Number(c.data_limit_mb) - Number(c.data_used_mb || 0));
      var pct = Math.min(100, Math.round((Number(c.data_used_mb || 0) / Number(c.data_limit_mb)) * 100));
      $("dashDataLeft").textContent = (remainingMb / 1024).toFixed(2) + " GB";
      $("dataProgressWrap").classList.remove("hidden");
      $("dataProgressFill").style.width = pct + "%";
    } else {
      $("dashDataLeft").textContent = "Unlimited";
      $("dataProgressWrap").classList.add("hidden");
    }

    clearInterval(state.countdownTimer);
    $("dashTimeLeft").textContent = formatRemaining(c.expires_at);
    state.countdownTimer = setInterval(function () {
      $("dashTimeLeft").textContent = formatRemaining(c.expires_at);
    }, 1000);

    loadPortalDetails();
  }

  function loadPortalDetails() {
    api("/api/portal/me").then(function (data) {
      var txns = data.transactions || [];
      $("dashReceipts").innerHTML = txns.length
        ? '<div style="font-size:11px;font-weight:800;color:var(--ink-sec);margin-top:4px">Your Recent Passes &amp; M-PESA Codes (save to reconnect anytime)</div>' +
        txns.slice(0, 3).map(function (t) {
          return '<div class="receipt-row"><span>Code: <strong>' + escapeHtml(t.mpesa_receipt || t.reference) + "</strong></span><strong>" + escapeHtml(formatMoney(t.amount)) + "</strong></div>";
        }).join("")
        : "";
    }).catch(function () { });
  }

  function configureSupport() {
    var phone = state.config && String(state.config.supportWhatsapp || "").replace(/\D/g, "");
    var link = $("whatsappLink");
    if (phone && phone.length >= 8) {
      link.href = "https://wa.me/" + phone + "?text=" + encodeURIComponent("Hi, I need help connecting to the Wi-Fi hotspot.");
      link.classList.remove("hidden");
      $("supportStatus").textContent = "Need help? Tap WhatsApp Support above";
    } else {
      link.classList.add("hidden");
    }
  }

  function finishMpesaSuccess(mpesaReceipt, voucherCode) {
    if (voucherCode && !state.customer) {
      // Automatically activate voucher & connect device immediately!
      api("/api/portal/redeem-voucher", {
        method: "POST",
        body: { code: voucherCode, phone: $("mpesaPhoneInput").value.trim() }
      }).then(function (res) {
        state.customer = res.customer;
        renderDashboard();
        showResult(
          $("dashResult"),
          "<strong>M-PESA Confirmed (" + escapeHtml(mpesaReceipt || "OK") + ")!</strong> Your voucher <code>" +
          escapeHtml(voucherCode) + "</code> is active. Save this code or your M-PESA SMS to reconnect later."
        );
        $("topupResult").className = "result";
        window.scrollTo({ top: 0, behavior: "smooth" });
      }).catch(function () {
        showResult(
          $("topupResult"),
          "<strong>Paid!</strong> Voucher: <code>" + escapeHtml(voucherCode) + "</code> · Receipt: <code>" + escapeHtml(mpesaReceipt || "") + "</code>"
        );
      });
      return;
    }

    showResult($("topupResult"), "<strong>M-PESA Confirmed!</strong> Receipt: " + escapeHtml(mpesaReceipt || "OK") + ". Time added to your Wi-Fi pass!");
    loadConfig();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function startPaymentPolling(checkoutRequestId) {
    clearInterval(state.pollTimer);
    var attempts = 0;
    state.pollTimer = setInterval(function () {
      attempts++;
      if (attempts > 35) {
        clearInterval(state.pollTimer);
        return;
      }
      api("/api/mpesa/status/" + encodeURIComponent(checkoutRequestId)).then(function (st) {
        if (st.status === "completed") {
          clearInterval(state.pollTimer);
          finishMpesaSuccess(st.mpesaReceipt, st.voucherCode);
        } else if (st.status === "failed") {
          clearInterval(state.pollTimer);
          showResult($("topupResult"), escapeHtml(st.resultDesc || "M-PESA prompt cancelled or timed out."), "invalid");
        }
      }).catch(function () { });
    }, 2000);
  }

  function loadConfig() {
    return api("/api/portal/config").then(function (cfg) {
      state.config = cfg;
      state.customer = cfg.authenticated ? cfg.customer : null;
      $("mpesaModeChip").textContent = cfg.mpesaMode === "simulator" ? "M-PESA Test Mode" : "Instant M-PESA";
      if (cfg.companyName) {
        $("hotspotTitle").textContent = cfg.companyName.replace(/Software Company/i, "").trim() + " Wi-Fi Hotspot";
      }
      renderPackages();
      configureSupport();
      renderDashboard();
    }).catch(function () {
      // Fallback sample packages if previewed directly via file://
      state.config = {
        currency: "KES",
        mpesaMode: "simulator",
        packages: [
          { id: "pkg-hour", name: "1 Hour", price: 10, shared_devices: 1, download_kbps: 10240 },
          { id: "pkg-3hour", name: "3 Hours", price: 20, shared_devices: 1, download_kbps: 10240 },
          { id: "pkg-12hour", name: "12 Hours", price: 35, shared_devices: 1, download_kbps: 15360 },
          { id: "pkg-day", name: "24 Hours", price: 50, shared_devices: 2, download_kbps: 15360 },
          { id: "pkg-week", name: "7 Days", price: 250, shared_devices: 2, download_kbps: 20480 },
          { id: "pkg-month", name: "30 Days", price: 800, shared_devices: 3, download_kbps: 25600 }
        ]
      };
      renderPackages();
    });
  }

  // --- Event Listeners ---
  $("planList").addEventListener("click", function (e) {
    var btn = e.target.closest("[data-buy-pkg]");
    if (!btn) return;
    var pkg = (state.config?.packages || []).find(function (p) { return p.id === btn.dataset.buyPkg; });
    if (!pkg) return;
    selectPackage(pkg);
    $("mpesaPhoneInput").focus();
  });

  $("mpesaPayBtn").addEventListener("click", function () {
    if (!state.selectedPkg) {
      showResult($("topupResult"), "Tap a Wi-Fi package above first.", "invalid");
      return;
    }
    var phone = $("mpesaPhoneInput").value.trim();
    if (!phone) {
      $("mpesaPhoneInput").focus();
      showResult($("topupResult"), "Enter your Safaricom M-PESA phone number (e.g. 0712345678).", "invalid");
      return;
    }
    $("mpesaPayBtn").disabled = true;
    api("/api/portal/mpesa/stk", {
      method: "POST",
      body: { packageId: state.selectedPkg.id, phone: phone }
    }).then(function (res) {
      var msg = "📲 " + escapeHtml(res.customerMessage);
      if (res.simulated) {
        msg += '<div style="margin-top:10px"><button type="button" class="btn mpesa" style="min-height:36px;padding:0 14px;font-size:12px" data-sim-confirm="' +
          escapeHtml(res.checkoutRequestId) + '">✓ Enter Simulated M-PESA PIN &amp; Connect</button></div>';
      }
      showResult($("topupResult"), msg, "info");
      startPaymentPolling(res.checkoutRequestId);
    }).catch(function (err) {
      showResult($("topupResult"), escapeHtml(err.message), "invalid");
    }).finally(function () {
      $("mpesaPayBtn").disabled = false;
    });
  });

  $("topupResult").addEventListener("click", function (e) {
    var sim = e.target.closest("[data-sim-confirm]");
    if (sim) {
      sim.disabled = true;
      api("/api/mpesa/simulate-callback", {
        method: "POST",
        body: { checkoutRequestId: sim.dataset.simConfirm, success: true }
      }).then(function (done) {
        clearInterval(state.pollTimer);
        finishMpesaSuccess(done.transaction?.mpesa_receipt, done.voucherCode);
      }).catch(function (err) {
        showResult($("topupResult"), escapeHtml(err.message), "invalid");
      });
    }
  });

  $("voucherForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var code = $("voucherCodeInput").value.trim();
    if (!code) return;
    api("/api/portal/redeem-voucher", {
      method: "POST",
      body: { code: code }
    }).then(function (res) {
      $("voucherCodeInput").value = "";
      state.customer = res.customer;
      renderDashboard();
      showResult($("dashResult"), escapeHtml(res.message));
      window.scrollTo({ top: 0, behavior: "smooth" });
    }).catch(function (err) {
      showResult($("authResult"), escapeHtml(err.message), "invalid");
    });
  });

  $("toggleAccountBtn").addEventListener("click", function () {
    $("connectForm").classList.toggle("hidden");
    $("tvPinForm").classList.add("hidden");
  });

  $("toggleTvBtn").addEventListener("click", function () {
    $("tvPinForm").classList.toggle("hidden");
    $("connectForm").classList.add("hidden");
  });

  $("connectForm").addEventListener("submit", function (e) {
    e.preventDefault();
    api("/api/portal/login", {
      method: "POST",
      body: { username: $("accountUsername").value.trim(), password: $("accountPassword").value }
    }).then(function (res) {
      $("accountPassword").value = "";
      state.customer = res.customer;
      renderDashboard();
      window.scrollTo({ top: 0, behavior: "smooth" });
    }).catch(function (err) {
      showResult($("authResult"), escapeHtml(err.message), "invalid");
    });
  });

  $("tvPinForm").addEventListener("submit", function (e) {
    e.preventDefault();
    api("/api/portal/qr-redeem", {
      method: "POST",
      body: { pinCode: $("tvPinInput").value.trim() }
    }).then(function (res) {
      state.customer = res.customer;
      renderDashboard();
      window.scrollTo({ top: 0, behavior: "smooth" });
    }).catch(function (err) {
      showResult($("authResult"), escapeHtml(err.message), "invalid");
    });
  });

  $("topupVoucherForm").addEventListener("submit", function (e) {
    e.preventDefault();
    var code = $("topupVoucherCode").value.trim();
    if (!code) return;
    api("/api/portal/redeem-voucher", { method: "POST", body: { code: code } }).then(function (res) {
      $("topupVoucherCode").value = "";
      state.customer = res.customer;
      renderDashboard();
      showResult($("dashResult"), escapeHtml(res.message));
    }).catch(function (err) {
      showResult($("dashResult"), escapeHtml(err.message), "invalid");
    });
  });

  $("portalLogoutBtn").addEventListener("click", function () {
    api("/api/portal/logout", { method: "POST", body: {} }).then(function () {
      state.customer = null;
      renderDashboard();
    });
  });

  if ($("portalThemeBtn")) {
    var syncPortalThemeLabel = function () {
      var cur = document.documentElement.getAttribute("data-theme") || "dark";
      $("portalThemeBtn").textContent = cur === "dark" ? "☀ Light" : "☾ Dark";
    };
    syncPortalThemeLabel();
    $("portalThemeBtn").addEventListener("click", function () {
      var cur = document.documentElement.getAttribute("data-theme") || "dark";
      var next = cur === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem("carltech-theme", next); } catch (e) { }
      syncPortalThemeLabel();
    });
  }

  $("generateQrBtn").addEventListener("click", function () {
    var box = $("qrBox");
    box.classList.remove("hidden");
    api("/api/portal/qr-generate", { method: "POST", body: {} }).then(function (res) {
      box.innerHTML = res.svg +
        '<div style="margin-top:10px;color:var(--ink);font-weight:800">Smart TV PIN: <span style="font-family:monospace;font-size:17px;color:var(--royal)">' +
        escapeHtml(res.pinCode) + "</span></div><div style='margin-top:4px'>Open this Wi-Fi page on your Smart TV and enter the 6-digit PIN within 10 minutes.</div>";
    }).catch(function (err) {
      box.textContent = err.message;
    });
  });

  var params = new URLSearchParams(window.location.search);
  var qrParam = params.get("qr");
  var voucherParam = params.get("voucher");

  loadConfig().then(function () {
    if (qrParam) {
      api("/api/portal/qr-redeem", { method: "POST", body: { token: qrParam } }).then(function (res) {
        state.customer = res.customer;
        renderDashboard();
        window.history.replaceState({}, "", "connect.html");
      }).catch(function (err) {
        showResult($("authResult"), escapeHtml(err.message), "invalid");
      });
    } else if (voucherParam && !state.customer) {
      $("voucherCodeInput").value = voucherParam;
      $("voucherForm").dispatchEvent(new Event("submit", { cancelable: true }));
    }
  });
}());
