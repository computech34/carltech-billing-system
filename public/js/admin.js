(function () {
  "use strict";

  var state = {
    staff: null,
    settings: null,
    analytics: null,
    packages: [],
    routers: [],
    openShift: null,
    vouchers: [],
    customers: [],
    customerServiceFilter: "",
    invoices: [],
    transactions: [],
    reminders: [],
    sessions: [],
    shifts: [],
    staffList: [],
    auditLogs: [],
    currentPage: "overview",
    billingTab: "invoices"
  };

  var toastTimer = null;

  function $(id) { return document.getElementById(id); }

  function escapeHtml(val) {
    return String(val == null ? "" : val).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function showToast(msg) {
    var el = $("toast");
    el.textContent = msg;
    el.classList.add("visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove("visible"); }, 3200);
  }

  function money(amount) {
    var currency = (state.settings && state.settings.currency) || "KES";
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency: currency }).format(Number(amount || 0));
    } catch (e) {
      return currency + " " + Number(amount || 0).toFixed(2);
    }
  }

  function fmtDate(iso) {
    if (!iso) return "—";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  function fmtDuration(seconds) {
    var s = Number(seconds || 0);
    if (s >= 2592000) return Math.round(s / 2592000) + " mo";
    if (s >= 86400) return Math.round(s / 86400) + " day(s)";
    if (s >= 3600) return Math.round(s / 3600) + " hr(s)";
    return Math.round(s / 60) + " min";
  }

  function fmtBytes(bytes) {
    var b = Number(bytes || 0);
    if (b >= 1073741824) return (b / 1073741824).toFixed(2) + " GB";
    return (b / 1048576).toFixed(1) + " MB";
  }

  function statusBadge(status) {
    var cls = String(status || "unknown").toLowerCase().replace(/[^a-z]+/g, "-");
    return '<span class="status ' + escapeHtml(cls) + '">' + escapeHtml(status) + "</span>";
  }

  function initials(name) {
    return String(name || "?").trim().split(/\s+/).slice(0, 2).map(function (p) { return p.charAt(0).toUpperCase(); }).join("");
  }

  function api(path, opts) {
    if (window.CarltechDemoApi && window.CarltechDemoApi.isStaticHost) {
      $("serverStatus").textContent = "Demo Preview";
      return window.CarltechDemoApi.handle(path, opts);
    }
    var cleanPath = String(path).replace(/^\//, "");
    var fetchOpts = Object.assign({ credentials: "same-origin", headers: {} }, opts || {});
    if (fetchOpts.body && typeof fetchOpts.body !== "string") {
      fetchOpts.headers["Content-Type"] = "application/json";
      fetchOpts.body = JSON.stringify(fetchOpts.body);
    }
    return fetch(cleanPath, fetchOpts).then(function (res) {
      if (res.status === 401) {
        window.location.replace("login.html");
        throw new Error("Session expired.");
      }
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.error || "Request failed.");
        return data;
      });
    });
  }

  function hasPerm(perm) {
    if (!state.staff) return false;
    if (state.staff.role === "admin") return true;
    var map = {
      cashier: ["overview:read", "packages:read", "vouchers:read", "vouchers:write", "customers:read", "customers:write", "customers:devices", "billing:read", "billing:write", "shifts:own", "reports:read", "reminders:write"],
      technician: ["overview:read", "packages:read", "routers:read", "routers:write", "sessions:read", "sessions:write", "customers:read", "customers:devices", "audit:read"]
    };
    return (map[state.staff.role] || []).indexOf(perm) !== -1;
  }

  function openModal(title, html, wide) {
    $("modalTitle").textContent = title;
    $("modalBody").innerHTML = html;
    $("modalBox").classList.toggle("wide", Boolean(wide));
    $("modalBackdrop").classList.add("open");
  }

  function closeModal() {
    $("modalBackdrop").classList.remove("open");
    $("modalBody").innerHTML = "";
  }

  function navigate(page) {
    if (!$("page-" + page)) return;
    state.currentPage = page;
    document.querySelectorAll(".page").forEach(function (el) { el.classList.toggle("active", el.id === "page-" + page); });
    document.querySelectorAll(".nav-button").forEach(function (btn) { btn.classList.toggle("active", btn.dataset.page === page); });
    $("breadcrumb").textContent = page.charAt(0).toUpperCase() + page.slice(1);
    loadPageData(page);
  }

  function loadBootstrap() {
    return api("/api/admin/bootstrap").then(function (data) {
      state.staff = data.staff;
      state.settings = data.settings;
      state.analytics = data.analytics;
      state.packages = data.packages || [];
      state.routers = data.routers || [];
      state.openShift = data.openShift || null;

      $("staffName").textContent = state.staff.fullName || state.staff.username;
      $("staffRole").textContent = state.staff.role;
      $("staffAvatar").textContent = initials(state.staff.fullName || state.staff.username);
      $("welcomeTitle").textContent = "Good day, " + (state.staff.fullName || state.staff.username);

      document.querySelectorAll("[data-perm]").forEach(function (el) {
        el.hidden = !hasPerm(el.dataset.perm);
      });

      var badge = $("shiftBadge");
      if (hasPerm("shifts:own")) {
        badge.hidden = false;
        if (state.openShift) {
          badge.textContent = "Shift Open";
          badge.className = "status";
        } else {
          badge.textContent = "Shift Closed";
          badge.className = "status pending";
        }
      } else {
        badge.hidden = true;
      }

      var onlineCount = state.routers.filter(function (r) { return r.status === "online"; }).length;
      $("sidebarRouterDot").className = "online-dot" + (onlineCount ? "" : " warn");
      $("sidebarRouterCopy").innerHTML = state.routers.length
        ? escapeHtml(onlineCount + " / " + state.routers.length + " routers online")
        : "No routers configured";

      renderOverview();
      fillSettingsForm();
    });
  }

  function loadPageData(page) {
    if (page === "overview") {
      loadBootstrap();
      if (hasPerm("billing:read")) {
        api("/api/admin/transactions").then(function (d) {
          state.transactions = d.transactions || [];
          renderOverviewTxns();
        }).catch(function () { });
      }
    } else if (page === "vouchers") {
      renderVoucherPackages();
      loadVouchers();
    } else if (page === "customers") {
      loadCustomers();
    } else if (page === "billing") {
      loadBillingData();
    } else if (page === "routers") {
      loadRoutersAndSessions();
    } else if (page === "staff") {
      loadStaffAndShifts();
    } else if (page === "reports") {
      loadBootstrap().then(renderReports);
    } else if (page === "settings") {
      loadBootstrap().then(renderPackageSettings);
    }
  }

  // --- OVERVIEW ---
  function renderOverview() {
    var a = state.analytics || {};
    $("kpiTotalRev").textContent = money(a.totalRevenue);
    $("kpiTodayRev").textContent = "Today: " + money(a.todayRevenue);
    $("kpiActiveSessions").textContent = String(a.activeSessions || 0);
    $("kpiCustomersSplit").textContent = (a.activeCustomers || 0) + " active Wi-Fi passes";
    $("kpiAvailVouchers").textContent = String(a.availableVouchers || 0);
    $("kpiMpesaSplit").textContent = (a.totalVouchers || 0) + " total generated";
    $("kpiUnpaidBalance").textContent = money(a.mpesaRevenue);
    $("kpiOverdueCount").textContent = "Cash POS: " + money(a.cashRevenue);

    var mode = state.settings && state.settings.mpesaConfig ? state.settings.mpesaConfig.mode : "simulator";
    $("mpesaModeBadge").textContent = "M-PESA: " + mode.toUpperCase();
    $("mpesaModeBadge").className = "status" + (mode === "simulator" ? " pending" : "");

    renderChart("salesChart", a.dailySeries || []);
  }

  function buildSmoothPath(pts) {
    if (!pts.length) return "";
    if (pts.length === 1) return "M " + pts[0].x + " " + pts[0].y;
    var d = "M " + pts[0].x.toFixed(1) + " " + pts[0].y.toFixed(1);
    for (var i = 0; i < pts.length - 1; i++) {
      var p0 = pts[i];
      var p1 = pts[i + 1];
      var cx = ((p0.x + p1.x) / 2).toFixed(1);
      d += " C " + cx + " " + p0.y.toFixed(1) + ", " + cx + " " + p1.y.toFixed(1) + ", " + p1.x.toFixed(1) + " " + p1.y.toFixed(1);
    }
    return d;
  }

  function renderChart(containerId, series) {
    var el = $(containerId);
    if (!el) return;
    var items = series && series.length ? series : [
      { label: "Mon", revenue: 0, customers: 0 },
      { label: "Tue", revenue: 0, customers: 0 },
      { label: "Wed", revenue: 0, customers: 0 },
      { label: "Thu", revenue: 0, customers: 0 },
      { label: "Fri", revenue: 0, customers: 0 },
      { label: "Sat", revenue: 0, customers: 0 },
      { label: "Sun", revenue: 0, customers: 0 }
    ];
    var w = 640;
    var h = 155;
    var padX = 24;
    var topY = 16;
    var botY = 142;
    var spanY = botY - topY;
    var maxRev = Math.max(1, Math.max.apply(null, items.map(function (s) { return Number(s.revenue || 0); }).concat([1])));
    var maxCust = Math.max(1, Math.max.apply(null, items.map(function (s) { return Number(s.customers || 0); }).concat([1])));
    var stepX = items.length > 1 ? (w - padX * 2) / (items.length - 1) : 0;

    var revPts = items.map(function (item, idx) {
      return {
        x: padX + idx * stepX,
        y: botY - (Number(item.revenue || 0) / maxRev) * spanY,
        label: item.label,
        val: money(item.revenue)
      };
    });
    var custPts = items.map(function (item, idx) {
      return {
        x: padX + idx * stepX,
        y: botY - (Number(item.customers || 0) / maxCust) * (spanY * 0.78),
        label: item.label,
        val: item.customers + " subscriber(s)"
      };
    });

    var revLine = buildSmoothPath(revPts);
    var revArea = revLine + " L " + revPts[revPts.length - 1].x.toFixed(1) + " " + botY + " L " + revPts[0].x.toFixed(1) + " " + botY + " Z";
    var custLine = buildSmoothPath(custPts);
    var gradId = "grad-" + containerId;

    var gridLines = [0.25, 0.5, 0.75].map(function (f) {
      var gy = (topY + spanY * f).toFixed(1);
      return '<line x1="' + padX + '" y1="' + gy + '" x2="' + (w - padX) + '" y2="' + gy + '" stroke="currentColor" stroke-opacity="0.1" stroke-dasharray="4 4"/>';
    }).join("");

    var dots = revPts.map(function (p, i) {
      var cp = custPts[i];
      return '<circle class="chart-point" cx="' + cp.x.toFixed(1) + '" cy="' + cp.y.toFixed(1) + '" r="3.5" fill="#10b981"><title>' + escapeHtml(cp.label + ": " + cp.val) + "</title></circle>" +
        '<circle class="chart-point" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="4.5" fill="#3b82f6" stroke="#fff" stroke-width="1.5"><title>' + escapeHtml(p.label + ": " + p.val) + "</title></circle>";
    }).join("");

    var labels = items.map(function (item) {
      return "<span>" + escapeHtml(item.label) + "</span>";
    }).join("");

    el.innerHTML =
      '<div class="svg-chart-box">' +
      '<svg viewBox="0 0 ' + w + " " + h + '" preserveAspectRatio="none">' +
      "<defs>" +
      '<linearGradient id="' + gradId + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="#3b82f6" stop-opacity="0.38"/>' +
      '<stop offset="100%" stop-color="#3b82f6" stop-opacity="0.0"/>' +
      "</linearGradient>" +
      "</defs>" +
      gridLines +
      '<path d="' + revArea + '" fill="url(#' + gradId + ')"/>' +
      '<path d="' + custLine + '" fill="none" stroke="#10b981" stroke-width="2" stroke-dasharray="5 3" stroke-linecap="round"/>' +
      '<path d="' + revLine + '" fill="none" stroke="#3b82f6" stroke-width="2.8" stroke-linecap="round"/>' +
      dots +
      "</svg></div>" +
      '<div class="chart-labels" style="grid-template-columns:repeat(' + items.length + ',1fr)">' + labels + "</div>";
  }

  function renderOverviewTxns() {
    var rows = state.transactions.slice(0, 6);
    $("overviewTxns").innerHTML = rows.length ? rows.map(function (t) {
      return "<tr><td><span class='code'>" + escapeHtml(t.reference) + "</span></td><td>" + escapeHtml(t.provider) + "</td><td>" +
        escapeHtml(t.customer_name || t.voucher_code || t.package_name || "—") + "</td><td>" + escapeHtml(t.phone || "—") + "</td><td>" +
        money(t.amount) + "</td><td><span class='code'>" + escapeHtml(t.mpesa_receipt || "—") + "</span></td><td>" +
        statusBadge(t.status) + "</td><td>" + fmtDate(t.created_at) + "</td></tr>";
    }).join("") : '<tr><td colspan="8" class="empty">No transactions yet. Generate a voucher or trigger M-PESA STK Push to get started.</td></tr>';
  }

  // --- VOUCHERS ---
  function renderVoucherPackages() {
    var hotspotPkgs = state.packages.filter(function (p) { return p.service_type === "hotspot"; });
    $("voucherPackagesGrid").innerHTML = hotspotPkgs.map(function (p) {
      var dataLabel = p.data_limit_mb ? (p.data_limit_mb / 1024).toFixed(1) + " GB" : "Unlimited data";
      return '<article class="card package"><div class="package-top"><div class="package-name">' + escapeHtml(p.name) +
        '</div><span class="package-badge">Hotspot</span></div><div class="package-price">' + money(p.price) +
        '</div><div class="package-detail">' + escapeHtml(p.duration_value + " " + p.duration_unit + "(s) · " + dataLabel) +
        '</div><button class="button small" data-gen-pkg="' + escapeHtml(p.id) + '">Generate vouchers</button></article>';
    }).join("");
  }

  function loadVouchers() {
    var status = $("voucherStatusFilter").value;
    var q = $("voucherSearch").value.trim();
    api("/api/admin/vouchers?status=" + encodeURIComponent(status) + "&q=" + encodeURIComponent(q)).then(function (d) {
      state.vouchers = d.vouchers || [];
      $("vouchersTableBody").innerHTML = state.vouchers.length ? state.vouchers.map(function (v) {
        var actions = v.status === "available"
          ? '<button class="button small success" data-sell-cash="' + escapeHtml(v.code) + '">Sell Cash</button>' +
          '<button class="button small" data-sell-mpesa="' + escapeHtml(v.package_id || "") + '" data-vcode="' + escapeHtml(v.code) + '">M-PESA</button>' +
          (hasPerm("*") ? '<button class="button small danger" data-void-voucher="' + escapeHtml(v.code) + '">Void</button>' : "")
          : "—";
        return "<tr><td><span class='code'>" + escapeHtml(v.code) + "</span></td><td>" + escapeHtml(v.package_name) +
          "</td><td>" + fmtDuration(v.duration_seconds) + "</td><td>" + money(v.price) + "</td><td>" + statusBadge(v.status) +
          "</td><td>" + fmtDate(v.created_at) + "</td><td><div class='row-actions'>" + actions + "</div></td></tr>";
      }).join("") : '<tr><td colspan="7" class="empty">No matching vouchers found.</td></tr>';
    }).catch(function (e) { showToast(e.message); });
  }

  function openGenerateBatchModal(defaultPkgId) {
    var hotspotPkgs = state.packages.filter(function (p) { return p.service_type === "hotspot"; });
    var opts = hotspotPkgs.map(function (p) {
      return '<option value="' + escapeHtml(p.id) + '"' + (p.id === defaultPkgId ? " selected" : "") + ">" +
        escapeHtml(p.name) + " (" + money(p.price) + ")</option>";
    }).join("");
    openModal("Generate Voucher Batch",
      '<form id="batchForm">' +
      '<div class="field"><label>Package</label><select name="packageId">' + opts + "</select></div>" +
      '<div class="field-row">' +
      '<div class="field"><label>Quantity (1–100)</label><input name="quantity" type="number" min="1" max="100" value="10" required></div>' +
      '<div class="field"><label>Batch label</label><input name="batchName" placeholder="e.g. Weekend Promo"></div>' +
      "</div>" +
      '<div class="modal-actions"><button type="button" class="button" id="mCancel">Cancel</button><button type="submit" class="button primary">Generate Codes</button></div>' +
      "</form>"
    );
    $("mCancel").onclick = closeModal;
    $("batchForm").onsubmit = function (e) {
      e.preventDefault();
      var fd = new FormData(e.target);
      api("/api/admin/vouchers/batch", {
        method: "POST",
        body: { packageId: fd.get("packageId"), quantity: Number(fd.get("quantity")), batchName: fd.get("batchName") }
      }).then(function (res) {
        closeModal();
        showToast("Generated " + res.vouchers.length + " vouchers.");
        loadVouchers();
        loadBootstrap();
      }).catch(function (err) { showToast(err.message); });
    };
  }

  function openPrintVouchersModal() {
    api("/api/admin/vouchers/print?limit=24").then(function (res) {
      if (!res.cards || !res.cards.length) {
        showToast("No available vouchers to print.");
        return;
      }
      var cardsHtml = res.cards.map(function (c) {
        return '<div class="voucher-card-print"><div style="font-size:10px;font-weight:700">' + escapeHtml(res.companyName) +
          '</div><div>' + c.qrSvg + '</div><div class="v-code">' + escapeHtml(c.code) +
          '</div><div class="v-meta">' + escapeHtml(c.package_name) + " · " + money(c.price) + "</div></div>";
      }).join("");
      openModal("Printable QR Voucher Cards (" + res.cards.length + ")",
        '<div class="print-grid">' + cardsHtml + "</div>" +
        '<div class="modal-actions"><button type="button" class="button" id="mCancel">Close</button><button type="button" class="button primary" id="mDoPrint">⎙ Print Sheet</button></div>',
        true
      );
      $("mCancel").onclick = closeModal;
      $("mDoPrint").onclick = function () { window.print(); };
    }).catch(function (err) { showToast(err.message); });
  }

  // --- HOTSPOT USERS ---
  function loadCustomers() {
    var status = $("customerStatusFilter").value;
    var q = $("customerSearch").value.trim();
    api("/api/admin/customers?serviceType=hotspot&status=" + encodeURIComponent(status) + "&q=" + encodeURIComponent(q))
      .then(function (d) {
        state.customers = d.customers || [];
        $("customersTableBody").innerHTML = state.customers.length ? state.customers.map(function (c) {
          var devs = (c.devices || []).map(function (dev) {
            return '<span class="device-chip">' + escapeHtml(dev.device_type + (dev.device_name !== dev.device_type ? " · " + dev.device_name : "")) + "</span>";
          }).join("") || '<span class="hint">1 Device</span>';
          var waUrl = c.phone && /\d{8,}/.test(String(c.phone).replace(/\D/g, ""))
            ? "https://wa.me/" + encodeURIComponent(String(c.phone).replace(/\D/g, "")) + "?text=" +
            encodeURIComponent("Hi " + c.full_name + ", your Carltech Wi-Fi pass (" + c.package_name + ") expires on " + fmtDate(c.expires_at) + ".")
            : "";
          return "<tr><td><div class='person'><span class='avatar'>" + escapeHtml(initials(c.full_name)) +
            "</span><div><div class='person-name'>" + escapeHtml(c.full_name) + "</div><div class='hint'>" +
            escapeHtml(c.phone + " · @" + c.username) + "</div></div></div></td><td>" +
            '<span class="package-badge">Wi-Fi</span> ' +
            escapeHtml(c.package_name) + "</td><td>" + escapeHtml(c.router_name) + "</td><td><div class='device-list'>" + devs +
            "</div></td><td>" + fmtDate(c.expires_at) +
            "</td><td>" + statusBadge(c.status) + "</td><td><div class='row-actions'>" +
            '<button class="button small" data-renew-cust="' + escapeHtml(c.id) + '">+Time</button>' +
            '<button class="button small" data-dev-cust="' + escapeHtml(c.id) + '">+TV/Device</button>' +
            (c.status === "active"
              ? '<button class="button small danger" data-toggle-cust="' + escapeHtml(c.id) + '" data-next="suspended">Block</button>'
              : '<button class="button small success" data-toggle-cust="' + escapeHtml(c.id) + '" data-next="active">Unblock</button>') +
            (waUrl ? '<a class="button small" href="' + waUrl + '" target="_blank" rel="noopener">WA</a>' : "") +
            "</div></td></tr>";
        }).join("") : '<tr><td colspan="7" class="empty">No hotspot users or redeemed passes yet.</td></tr>';
      }).catch(function (e) { showToast(e.message); });
  }

  function openNewCustomerModal() {
    var hotspotPkgs = state.packages.filter(function (p) { return p.service_type === "hotspot"; });
    var pkgOpts = hotspotPkgs.map(function (p) {
      return '<option value="' + escapeHtml(p.id) + '">' + escapeHtml(p.name + " (" + money(p.price) + ")") + "</option>";
    }).join("");
    var rtrOpts = state.routers.map(function (r) {
      return '<option value="' + escapeHtml(r.id) + '">' + escapeHtml(r.name) + "</option>";
    }).join("");
    openModal("Create Hotspot Login Account",
      '<form id="custForm">' +
      '<p class="hint" style="margin:0 0 12px">Great for weekly/monthly hostel rooms, shops, or Smart TV owners who prefer a fixed username &amp; password.</p>' +
      '<div class="field-row"><div class="field"><label>Customer / Room Name</label><input name="name" required placeholder="e.g. Room B4 · Brian"></div>' +
      '<div class="field"><label>Phone Number</label><input name="phone" required placeholder="0712345678"></div></div>' +
      '<div class="field-row"><div class="field"><label>Hotspot Username</label><input name="username" required pattern="[a-zA-Z0-9._-]{3,32}" placeholder="room_b4"></div>' +
      '<div class="field"><label>Password (min 8 chars)</label><input name="password" type="password" minlength="8" required></div></div>' +
      '<div class="field-row"><div class="field"><label>Wi-Fi Hotspot Package</label><select name="packageId">' + pkgOpts + "</select></div>" +
      '<div class="field"><label>Hotspot Router</label><select name="routerId">' + rtrOpts + "</select></div></div>" +
      '<div class="field"><label>Payment Status</label><select name="paymentMode"><option value="cash">Paid Cash Now (Record Sale)</option><option value="none">Complimentary / Already Paid</option></select></div>' +
      '<div class="modal-actions"><button type="button" class="button" id="mCancel">Cancel</button><button type="submit" class="button primary">Create Hotspot Account</button></div>' +
      "</form>"
    );
    $("mCancel").onclick = closeModal;
    $("custForm").onsubmit = function (e) {
      e.preventDefault();
      var fd = new FormData(e.target);
      api("/api/admin/customers", {
        method: "POST",
        body: {
          name: fd.get("name"),
          phone: fd.get("phone"),
          username: fd.get("username"),
          password: fd.get("password"),
          serviceType: "hotspot",
          packageId: fd.get("packageId"),
          routerId: fd.get("routerId"),
          paymentMode: fd.get("paymentMode")
        }
      }).then(function () {
        closeModal();
        showToast("Hotspot account created and synced.");
        loadCustomers();
        loadBootstrap();
      }).catch(function (err) { showToast(err.message); });
    };
  }

  function openRenewModal(custId) {
    var cust = state.customers.find(function (c) { return c.id === custId; });
    if (!cust) return;
    var pkgOpts = state.packages.map(function (p) {
      return '<option value="' + escapeHtml(p.id) + '"' + (p.id === cust.package_id ? " selected" : "") + ">" +
        escapeHtml(p.name + " (" + money(p.price) + ")") + "</option>";
    }).join("");
    openModal("Renew Subscriber: " + cust.full_name,
      '<form id="renewForm">' +
      '<div class="field"><label>Package</label><select name="packageId">' + pkgOpts + "</select></div>" +
      '<div class="field"><label>Payment Method</label><select name="provider"><option value="cash">Cash</option><option value="mpesa_c2b">M-PESA Paybill / Manual Receipt</option><option value="bank">Bank Transfer</option></select></div>' +
      '<div class="field"><label>M-PESA / Bank Reference (optional)</label><input name="mpesaReceipt" placeholder="e.g. SJK42X9P"></div>' +
      '<div class="modal-actions"><button type="button" class="button" id="mCancel">Cancel</button><button type="submit" class="button primary">Record Payment &amp; Renew</button></div>' +
      "</form>"
    );
    $("mCancel").onclick = closeModal;
    $("renewForm").onsubmit = function (e) {
      e.preventDefault();
      var fd = new FormData(e.target);
      api("/api/admin/customers/" + encodeURIComponent(custId) + "/renew", {
        method: "POST",
        body: { packageId: fd.get("packageId"), provider: fd.get("provider"), mpesaReceipt: fd.get("mpesaReceipt") }
      }).then(function () {
        closeModal();
        showToast("Subscription renewed!");
        loadCustomers();
        loadBootstrap();
      }).catch(function (err) { showToast(err.message); });
    };
  }

  function openAddDeviceModal(custId) {
    openModal("Add Customer Device",
      '<form id="devForm">' +
      '<div class="field"><label>Device type</label><select name="type"><option>Smart TV</option><option>Phone</option><option>Laptop</option><option>Tablet</option><option>Router</option></select></div>' +
      '<div class="field"><label>Device label</label><input name="name" placeholder="e.g. Living Room Samsung TV"></div>' +
      '<div class="field"><label>MAC Address (optional)</label><input name="macAddress" placeholder="AA:BB:CC:DD:EE:FF"></div>' +
      '<div class="modal-actions"><button type="button" class="button" id="mCancel">Cancel</button><button type="submit" class="button primary">Add Device</button></div>' +
      "</form>"
    );
    $("mCancel").onclick = closeModal;
    $("devForm").onsubmit = function (e) {
      e.preventDefault();
      var fd = new FormData(e.target);
      api("/api/admin/customers/" + encodeURIComponent(custId) + "/devices", {
        method: "POST",
        body: { type: fd.get("type"), name: fd.get("name"), macAddress: fd.get("macAddress") }
      }).then(function () {
        closeModal();
        showToast("Device saved.");
        loadCustomers();
      }).catch(function (err) { showToast(err.message); });
    };
  }

  // --- BILLING & INVOICES ---
  function loadBillingData() {
    var invStatus = $("invoiceStatusFilter").value;
    Promise.all([
      api("/api/admin/invoices?status=" + encodeURIComponent(invStatus)),
      api("/api/admin/transactions"),
      api("/api/admin/reminders")
    ]).then(function (results) {
      state.invoices = results[0].invoices || [];
      state.transactions = results[1].transactions || [];
      state.reminders = results[2].reminders || [];
      renderInvoices();
      renderTransactions();
      renderReminders();
    }).catch(function (e) { showToast(e.message); });
  }

  function renderInvoices() {
    $("invoicesTableBody").innerHTML = state.invoices.length ? state.invoices.map(function (inv) {
      var bal = Math.max(0, Number(inv.total_amount) - Number(inv.amount_paid));
      var actions = bal > 0 && inv.status !== "void"
        ? '<button class="button small success" data-pay-inv="' + escapeHtml(inv.id) + '" data-bal="' + bal + '">Record Pay</button>' +
        '<button class="button small" data-stk-inv="' + escapeHtml(inv.id) + '" data-phone="' + escapeHtml(inv.customer_phone) + '" data-bal="' + bal + '">STK Push</button>'
        : '<button class="button small" data-print-inv="' + escapeHtml(inv.id) + '">Receipt</button>';
      return "<tr><td><span class='code'>" + escapeHtml(inv.invoice_number) + "</span></td><td>" +
        escapeHtml(inv.customer_name) + "<br><span class='hint'>" + escapeHtml(inv.customer_phone) + "</span></td><td>" +
        escapeHtml(inv.description) + "</td><td>" + money(inv.total_amount) + "</td><td>" + money(inv.amount_paid) +
        "</td><td>" + fmtDate(inv.due_at) + "</td><td>" + statusBadge(inv.status) + "</td><td><div class='row-actions'>" + actions + "</div></td></tr>";
    }).join("") : '<tr><td colspan="8" class="empty">No invoices found.</td></tr>';
  }

  function renderTransactions() {
    $("transactionsTableBody").innerHTML = state.transactions.length ? state.transactions.map(function (t) {
      var simBtn = t.status === "pending" && t.checkout_request_id && state.settings?.mpesaConfig?.mode === "simulator"
        ? '<button class="button small success" data-sim-stk="' + escapeHtml(t.checkout_request_id) + '">Simulate PIN OK</button>'
        : "";
      return "<tr><td><span class='code'>" + escapeHtml(t.reference) + "</span></td><td>" + escapeHtml(t.provider) +
        "</td><td>" + escapeHtml(t.purpose) + "</td><td>" + escapeHtml(t.phone || "—") + "</td><td>" + money(t.amount) +
        "</td><td><span class='code'>" + escapeHtml(t.mpesa_receipt || "—") + "</span></td><td>" + statusBadge(t.status) +
        "</td><td>" + fmtDate(t.created_at) + "</td><td>" + simBtn + "</td></tr>";
    }).join("") : '<tr><td colspan="9" class="empty">No transactions recorded yet.</td></tr>';
  }

  function renderReminders() {
    $("remindersTableBody").innerHTML = state.reminders.length ? state.reminders.map(function (r) {
      var waLink = "https://wa.me/" + encodeURIComponent(String(r.customer_phone || "").replace(/\D/g, "")) + "?text=" + encodeURIComponent(r.message);
      return "<tr><td>" + escapeHtml(r.customer_name) + "</td><td>" + escapeHtml(r.customer_phone) + "</td><td>" +
        escapeHtml(r.type) + "</td><td style='white-space:normal;max-width:340px'>" + escapeHtml(r.message) +
        "</td><td>" + statusBadge(r.status) + "</td><td>" + fmtDate(r.created_at) + "</td><td><div class='row-actions'>" +
        '<a class="button small success" href="' + waLink + '" target="_blank" rel="noopener" data-mark-rem="' + escapeHtml(r.id) + '">Send WA</a>' +
        "</div></td></tr>";
    }).join("") : '<tr><td colspan="7" class="empty">No reminders queued yet. Click "Generate Due Invoices" to scan expiring PPPoE accounts.</td></tr>';
  }

  function openStkPushModal(opts) {
    var o = opts || {};
    var pkgOpts = state.packages.map(function (p) {
      return '<option value="' + escapeHtml(p.id) + '" data-price="' + p.price + '">' + escapeHtml(p.name + " (" + money(p.price) + ")") + "</option>";
    }).join("");
    openModal("Send M-PESA STK Push",
      '<form id="stkForm">' +
      '<div class="field"><label>Customer Phone Number</label><input name="phone" required value="' + escapeHtml(o.phone || "") + '" placeholder="0712345678 or 254712345678"></div>' +
      (o.invoiceId ? '<input type="hidden" name="invoiceId" value="' + escapeHtml(o.invoiceId) + '">' : '<div class="field"><label>Package (issues voucher or tops up)</label><select name="packageId" id="stkPkgSelect">' + pkgOpts + "</select></div>") +
      '<div class="field"><label>Amount (' + escapeHtml(state.settings?.currency || "KES") + ')</label><input name="amount" id="stkAmount" type="number" min="1" required value="' + escapeHtml(o.amount || (state.packages[0]?.price || 50)) + '"></div>' +
      '<div id="stkStatusBox" class="notice" style="display:none"></div>' +
      '<div class="modal-actions"><button type="button" class="button" id="mCancel">Cancel</button><button type="submit" class="button primary" id="stkSubmitBtn">Send STK Prompt</button></div>' +
      "</form>"
    );
    $("mCancel").onclick = closeModal;
    var pkgSel = $("stkPkgSelect");
    if (pkgSel) {
      pkgSel.onchange = function () {
        var opt = pkgSel.options[pkgSel.selectedIndex];
        if (opt && opt.dataset.price) $("stkAmount").value = opt.dataset.price;
      };
    }
    $("stkForm").onsubmit = function (e) {
      e.preventDefault();
      var fd = new FormData(e.target);
      var btn = $("stkSubmitBtn");
      btn.disabled = true;
      api("/api/admin/mpesa/stk", {
        method: "POST",
        body: {
          phone: fd.get("phone"),
          packageId: fd.get("packageId") || undefined,
          invoiceId: fd.get("invoiceId") || undefined,
          amount: Number(fd.get("amount"))
        }
      }).then(function (res) {
        var box = $("stkStatusBox");
        box.style.display = "block";
        box.innerHTML = "<strong>Prompt Sent:</strong> " + escapeHtml(res.customerMessage) +
          (res.simulated ? '<br><button type="button" class="button small success" id="btnSimApprove" style="margin-top:8px">Simulate Customer Entering M-PESA PIN</button>' : "");
        if (res.simulated && $("btnSimApprove")) {
          $("btnSimApprove").onclick = function () {
            api("/api/mpesa/simulate-callback", {
              method: "POST",
              body: { checkoutRequestId: res.checkoutRequestId, success: true }
            }).then(function (done) {
              closeModal();
              showToast("M-PESA confirmed! Receipt: " + (done.transaction?.mpesa_receipt || "OK") + (done.voucherCode ? " · Voucher: " + done.voucherCode : ""));
              loadPageData(state.currentPage);
            }).catch(function (err) { showToast(err.message); });
          };
        }
      }).catch(function (err) {
        showToast(err.message);
        btn.disabled = false;
      });
    };
  }

  // --- ROUTERS & SESSIONS ---
  function loadRoutersAndSessions() {
    Promise.all([api("/api/admin/routers"), api("/api/admin/sessions")]).then(function (res) {
      state.routers = res[0].routers || [];
      state.sessions = res[1].sessions || [];
      $("routersGrid").innerHTML = state.routers.map(function (r) {
        return '<article class="card setting-card">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><h2 style="margin:0">' + escapeHtml(r.name) + "</h2>" + statusBadge(r.status) + "</div>" +
          '<p style="margin-top:6px">' + escapeHtml(r.host + ":" + r.port + " · Mode: " + r.api_type.toUpperCase() + (r.location ? " · " + r.location : "")) +
          (r.last_error ? '<br><span style="color:var(--red)">' + escapeHtml(r.last_error) + "</span>" : "") + "</p>" +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:12px">' +
          '<button class="button small" data-test-router="' + escapeHtml(r.id) + '">Test Connection</button>' +
          '<button class="button small" data-sync-router="' + escapeHtml(r.id) + '">Sync Sessions</button>' +
          '<button class="button small" data-script-router="' + escapeHtml(r.id) + '">RouterOS Script</button>' +
          (hasPerm("*") ? '<button class="button small danger" data-del-router="' + escapeHtml(r.id) + '">Remove</button>' : "") +
          "</div></article>";
      }).join("");

      $("sessionsTableBody").innerHTML = state.sessions.length ? state.sessions.map(function (s) {
        return "<tr><td><strong>" + escapeHtml(s.customer_name || s.username) + "</strong><br><span class='hint'>@" + escapeHtml(s.username) +
          "</span></td><td>" + escapeHtml(s.router_name || "Hotspot Gateway") + "</td><td>" +
          escapeHtml((s.ip_address || "—") + (s.mac_address ? " / " + s.mac_address : "")) + "</td><td>" +
          fmtBytes(s.bytes_in) + " / " + fmtBytes(s.bytes_out) + "</td><td>" + fmtDate(s.started_at) + "</td><td>" +
          statusBadge("online") + "</td><td><button class='button small danger' data-kick-session='" + escapeHtml(s.id) + "'>Kick Device</button></td></tr>";
      }).join("") : '<tr><td colspan="7" class="empty">No hotspot devices connected right now.</td></tr>';
    }).catch(function (e) { showToast(e.message); });
  }

  function openAddRouterModal() {
    openModal("Add MikroTik RouterOS Gateway",
      '<form id="routerForm">' +
      '<div class="field"><label>Router Name</label><input name="name" required placeholder="e.g. Westlands Core RB4011"></div>' +
      '<div class="field-row"><div class="field"><label>Host / IP</label><input name="host" required placeholder="192.168.88.1"></div>' +
      '<div class="field"><label>Port</label><input name="port" type="number" value="443" required></div></div>' +
      '<div class="field-row"><div class="field"><label>Connector Mode</label><select name="apiType"><option value="rest">RouterOS v7 REST API (HTTPS)</option><option value="api">RouterOS Binary API (8728/8729)</option><option value="mock">Built-in Simulator</option></select></div>' +
      '<div class="field"><label>Use TLS</label><select name="useTls"><option value="true">Yes (HTTPS / API-SSL)</option><option value="false">No (Plain HTTP / API)</option></select></div></div>' +
      '<div class="field-row"><div class="field"><label>API Username</label><input name="username" value="carltech-billing" required></div>' +
      '<div class="field"><label>API Password</label><input name="password" type="password"></div></div>' +
      '<div class="field"><label>Location</label><input name="location" placeholder="e.g. Building A"></div>' +
      '<div class="modal-actions"><button type="button" class="button" id="mCancel">Cancel</button><button type="submit" class="button primary">Save Router</button></div>' +
      "</form>"
    );
    $("mCancel").onclick = closeModal;
    $("routerForm").onsubmit = function (e) {
      e.preventDefault();
      var fd = new FormData(e.target);
      api("/api/admin/routers", {
        method: "POST",
        body: {
          name: fd.get("name"),
          host: fd.get("host"),
          port: Number(fd.get("port")),
          apiType: fd.get("apiType"),
          useTls: fd.get("useTls") === "true",
          username: fd.get("username"),
          password: fd.get("password"),
          location: fd.get("location")
        }
      }).then(function () {
        closeModal();
        showToast("Router saved.");
        loadRoutersAndSessions();
      }).catch(function (err) { showToast(err.message); });
    };
  }

  // --- STAFF & SHIFTS ---
  function loadStaffAndShifts() {
    api("/api/admin/shifts").then(function (d) {
      state.shifts = d.shifts || [];
      var open = state.shifts.find(function (s) { return s.status === "open" && s.staff_id === state.staff.id; });
      state.openShift = open || null;
      $("btnShiftAction").textContent = open ? "Close Current Shift" : "Open Shift";
      $("shiftsTableBody").innerHTML = state.shifts.length ? state.shifts.map(function (s) {
        return "<tr><td>" + escapeHtml(s.full_name || s.username) + "</td><td>" + fmtDate(s.opened_at) + "</td><td>" +
          money(s.opening_cash) + "</td><td>" + money(s.expected_cash) + "</td><td>" +
          (s.counted_cash != null ? money(s.counted_cash) : "—") + "</td><td>" + money(s.mpesa_total) + "</td><td>" +
          Number(s.voucher_count || 0) + "</td><td>" + statusBadge(s.status) + "</td></tr>";
      }).join("") : '<tr><td colspan="8" class="empty">No shifts recorded yet.</td></tr>';
    }).catch(function () { });

    if (hasPerm("*")) {
      $("staffUsersPanel").hidden = false;
      api("/api/admin/staff").then(function (d) {
        state.staffList = d.staff || [];
        $("staffTableBody").innerHTML = state.staffList.map(function (u) {
          return "<tr><td><strong>" + escapeHtml(u.full_name) + "</strong></td><td>@" + escapeHtml(u.username) +
            "</td><td><span class='code'>" + escapeHtml(u.role) + "</span></td><td>" + fmtDate(u.last_login_at) +
            "</td><td>" + statusBadge(u.active ? "active" : "suspended") + "</td><td>" +
            (u.id !== state.staff.id
              ? '<button class="button small" data-toggle-staff="' + escapeHtml(u.id) + '" data-active="' + (u.active ? "0" : "1") + '">' + (u.active ? "Disable" : "Enable") + "</button>"
              : "You") + "</td></tr>";
        }).join("");
      }).catch(function () { });
    } else {
      $("staffUsersPanel").hidden = true;
    }

    if (hasPerm("audit:read")) {
      $("auditPanel").hidden = false;
      api("/api/admin/audit-logs").then(function (d) {
        state.auditLogs = d.logs || [];
        $("auditTableBody").innerHTML = state.auditLogs.slice(0, 40).map(function (l) {
          return "<tr><td>" + fmtDate(l.created_at) + "</td><td>" + escapeHtml(l.actor_name || l.actor_type) +
            "</td><td><span class='code'>" + escapeHtml(l.action) + "</span></td><td>" +
            escapeHtml((l.target_type || "") + " " + (l.target_id || "")) + "</td><td class='hint'>" + escapeHtml(l.details_json) + "</td></tr>";
        }).join("");
      }).catch(function () { });
    } else {
      $("auditPanel").hidden = true;
    }
  }

  // --- REPORTS & SETTINGS ---
  function renderReports() {
    var a = state.analytics || {};
    $("repMonthRev").textContent = money(a.monthRevenue);
    $("repMpesaRev").textContent = money(a.mpesaRevenue);
    $("repCashRev").textContent = money(a.cashRevenue);
    $("repPppoeCount").textContent = String(a.totalVouchers || 0);
    renderChart("reportChart", a.dailySeries || []);
  }

  function fillSettingsForm() {
    if (!state.settings) return;
    $("setCompanyName").value = state.settings.companyName || "";
    $("setCurrency").value = state.settings.currency || "KES";
    $("setInvoicePrefix").value = state.settings.invoicePrefix || "CT-INV";
    $("setTaxRate").value = state.settings.taxRatePercent || 0;
    $("setWhatsapp").value = state.settings.supportWhatsapp || "";

    var mc = state.settings.mpesaConfig || {};
    $("mpesaMode").value = mc.mode || "simulator";
    $("mpesaShortcode").value = mc.shortcode || "174379";
    $("mpesaType").value = mc.transactionType || "CustomerPayBillOnline";
    $("mpesaKey").value = mc.consumerKey || "";
    $("mpesaCallback").value = mc.callbackUrl || "";

    var rc = state.settings.reminderConfig || {};
    $("remDays").value = rc.daysBeforeExpiry != null ? rc.daysBeforeExpiry : 3;
    $("remAutoSuspend").value = rc.autoSuspendOverdue !== false ? "true" : "false";
    $("remTemplate").value = rc.whatsappTemplate || "";
  }

  function renderPackageSettings() {
    var hotspotPkgs = state.packages.filter(function (p) { return p.service_type === "hotspot"; });
    $("packageSettingsList").innerHTML = hotspotPkgs.map(function (p) {
      return '<div class="package-setting-row"><div class="package-setting-copy"><div class="package-setting-name">' +
        escapeHtml(p.name) + ' <span class="package-badge">' + escapeHtml((p.shared_devices || 1) + " Device(s)") +
        '</span></div><div class="package-setting-detail">' +
        escapeHtml(p.duration_value + " " + p.duration_unit + "(s) · " + (p.data_limit_mb ? (p.data_limit_mb / 1024).toFixed(1) + " GB" : "Unlimited Data") +
          (p.download_kbps ? " · " + Math.round(p.download_kbps / 1024) + " Mbps" : "")) +
        '</div></div><div class="package-setting-price">' + money(p.price) +
        '</div><button class="button small danger" data-del-pkg="' + escapeHtml(p.id) + '">Remove</button></div>';
    }).join("");
  }

  function openAddPackageModal() {
    openModal("Add Wi-Fi Hotspot Package",
      '<form id="pkgForm">' +
      '<div class="field"><label>Package Name (shown on Hotspot splash screen)</label><input name="name" required placeholder="e.g. 6 Hours Unlimited"></div>' +
      '<div class="field-row"><div class="field"><label>Duration</label><input name="durationValue" type="number" min="1" value="6" required></div>' +
      '<div class="field"><label>Unit</label><select name="durationUnit"><option value="minute">Minutes</option><option value="hour" selected>Hours</option><option value="day">Days</option><option value="week">Weeks</option><option value="month">Months</option></select></div></div>' +
      '<div class="field-row"><div class="field"><label>Speed Limit (Mbps)</label><input name="downloadMbps" type="number" min="1" value="15"></div>' +
      '<div class="field"><label>Data Cap GB (blank = Unlimited)</label><input name="dataLimitGb" type="number" step="0.5" min="0.5" placeholder="Unlimited"></div></div>' +
      '<div class="field-row"><div class="field"><label>Price (' + escapeHtml(state.settings?.currency || "KES") + ')</label><input name="price" type="number" min="0" step="1" required placeholder="30"></div>' +
      '<div class="field"><label>Allowed Devices (Phones / TV)</label><input name="sharedDevices" type="number" min="1" max="20" value="1"></div></div>' +
      '<div class="modal-actions"><button type="button" class="button" id="mCancel">Cancel</button><button type="submit" class="button primary">Save Wi-Fi Package</button></div>' +
      "</form>"
    );
    $("mCancel").onclick = closeModal;
    $("pkgForm").onsubmit = function (e) {
      e.preventDefault();
      var fd = new FormData(e.target);
      api("/api/admin/packages", {
        method: "POST",
        body: {
          name: fd.get("name"),
          serviceType: "hotspot",
          durationValue: Number(fd.get("durationValue")),
          durationUnit: fd.get("durationUnit"),
          downloadMbps: fd.get("downloadMbps") ? Number(fd.get("downloadMbps")) : null,
          uploadMbps: fd.get("downloadMbps") ? Number(fd.get("downloadMbps")) : null,
          dataLimitGb: fd.get("dataLimitGb") ? Number(fd.get("dataLimitGb")) : null,
          price: Number(fd.get("price")),
          sharedDevices: Number(fd.get("sharedDevices"))
        }
      }).then(function () {
        closeModal();
        showToast("Wi-Fi Hotspot package added.");
        loadBootstrap().then(renderPackageSettings);
      }).catch(function (err) { showToast(err.message); });
    };
  }

  // --- EVENT WIRING ---
  document.querySelectorAll(".nav-button").forEach(function (btn) {
    btn.addEventListener("click", function () { navigate(btn.dataset.page); });
  });

  document.addEventListener("click", function (e) {
    var go = e.target.closest("[data-go]");
    if (go) { navigate(go.dataset.go); return; }

    var genPkg = e.target.closest("[data-gen-pkg]");
    if (genPkg) { openGenerateBatchModal(genPkg.dataset.genPkg); return; }

    var sellCash = e.target.closest("[data-sell-cash]");
    if (sellCash) {
      api("/api/admin/vouchers/" + encodeURIComponent(sellCash.dataset.sellCash) + "/sell", {
        method: "POST",
        body: { provider: "cash" }
      }).then(function () {
        showToast("Voucher sold (Cash).");
        loadVouchers();
        loadBootstrap();
      }).catch(function (err) { showToast(err.message); });
      return;
    }

    var sellMpesa = e.target.closest("[data-sell-mpesa]");
    if (sellMpesa) {
      openStkPushModal({ packageId: sellMpesa.dataset.sellMpesa });
      return;
    }

    var voidV = e.target.closest("[data-void-voucher]");
    if (voidV) {
      api("/api/admin/vouchers/" + encodeURIComponent(voidV.dataset.voidVoucher) + "/void", { method: "POST", body: {} })
        .then(function () { showToast("Voucher voided."); loadVouchers(); })
        .catch(function (err) { showToast(err.message); });
      return;
    }

    var custFilter = e.target.closest("[data-cust-filter]");
    if (custFilter) {
      document.querySelectorAll("[data-cust-filter]").forEach(function (b) { b.classList.remove("active"); });
      custFilter.classList.add("active");
      state.customerServiceFilter = custFilter.dataset.custFilter;
      loadCustomers();
      return;
    }

    var renewCust = e.target.closest("[data-renew-cust]");
    if (renewCust) { openRenewModal(renewCust.dataset.renewCust); return; }

    var devCust = e.target.closest("[data-dev-cust]");
    if (devCust) { openAddDeviceModal(devCust.dataset.devCust); return; }

    var toggleCust = e.target.closest("[data-toggle-cust]");
    if (toggleCust) {
      api("/api/admin/customers/" + encodeURIComponent(toggleCust.dataset.toggleCust), {
        method: "PATCH",
        body: { status: toggleCust.dataset.next }
      }).then(function () { showToast("Customer status updated."); loadCustomers(); })
        .catch(function (err) { showToast(err.message); });
      return;
    }

    var bTab = e.target.closest("[data-billing-tab]");
    if (bTab) {
      document.querySelectorAll("[data-billing-tab]").forEach(function (b) { b.classList.remove("active"); });
      bTab.classList.add("active");
      var tab = bTab.dataset.billingTab;
      $("panelInvoices").hidden = tab !== "invoices";
      $("panelTransactions").hidden = tab !== "transactions";
      $("panelReminders").hidden = tab !== "reminders";
      return;
    }

    var payInv = e.target.closest("[data-pay-inv]");
    if (payInv) {
      var invId = payInv.dataset.payInv;
      var bal = Number(payInv.dataset.bal || 0);
      openModal("Record Invoice Payment",
        '<form id="payInvForm">' +
        '<div class="field"><label>Amount</label><input name="amount" type="number" step="0.01" min="1" value="' + bal + '" required></div>' +
        '<div class="field"><label>Method</label><select name="provider"><option value="cash">Cash</option><option value="mpesa_c2b">M-PESA Paybill</option><option value="bank">Bank</option></select></div>' +
        '<div class="field"><label>Reference / Receipt</label><input name="mpesaReceipt" placeholder="Optional"></div>' +
        '<div class="modal-actions"><button type="button" class="button" id="mCancel">Cancel</button><button type="submit" class="button primary">Record Payment</button></div>' +
        "</form>"
      );
      $("mCancel").onclick = closeModal;
      $("payInvForm").onsubmit = function (ev) {
        ev.preventDefault();
        var fd = new FormData(ev.target);
        api("/api/admin/invoices/" + encodeURIComponent(invId) + "/pay", {
          method: "POST",
          body: { amount: Number(fd.get("amount")), provider: fd.get("provider"), mpesaReceipt: fd.get("mpesaReceipt") }
        }).then(function () {
          closeModal();
          showToast("Payment recorded.");
          loadBillingData();
          loadBootstrap();
        }).catch(function (err) { showToast(err.message); });
      };
      return;
    }

    var stkInv = e.target.closest("[data-stk-inv]");
    if (stkInv) {
      openStkPushModal({ invoiceId: stkInv.dataset.stkInv, phone: stkInv.dataset.phone, amount: stkInv.dataset.bal });
      return;
    }

    var printInv = e.target.closest("[data-print-inv]");
    if (printInv) {
      var inv = state.invoices.find(function (i) { return i.id === printInv.dataset.printInv; });
      if (inv) {
        openModal("Payment Receipt / Invoice",
          '<div style="border:1px solid var(--line);border-radius:10px;padding:18px">' +
          '<h3 style="margin:0 0 6px">' + escapeHtml(state.settings?.companyName || "Carltech") + "</h3>" +
          '<div class="hint">Invoice #' + escapeHtml(inv.invoice_number) + " · " + fmtDate(inv.created_at) + "</div><hr>" +
          "<p><strong>Customer:</strong> " + escapeHtml(inv.customer_name) + " (" + escapeHtml(inv.customer_phone) + ")</p>" +
          "<p><strong>Item:</strong> " + escapeHtml(inv.description) + "</p>" +
          "<p><strong>Total:</strong> " + money(inv.total_amount) + " · <strong>Paid:</strong> " + money(inv.amount_paid) + "</p>" +
          "<p><strong>Status:</strong> " + statusBadge(inv.status) + "</p></div>" +
          '<div class="modal-actions"><button type="button" class="button" id="mCancel">Close</button><button type="button" class="button primary" id="mPrintRec">⎙ Print</button></div>'
        );
        $("mCancel").onclick = closeModal;
        $("mPrintRec").onclick = function () { window.print(); };
      }
      return;
    }

    var simStk = e.target.closest("[data-sim-stk]");
    if (simStk) {
      api("/api/mpesa/simulate-callback", { method: "POST", body: { checkoutRequestId: simStk.dataset.simStk, success: true } })
        .then(function () { showToast("Simulated M-PESA callback completed."); loadBillingData(); loadBootstrap(); })
        .catch(function (err) { showToast(err.message); });
      return;
    }

    var markRem = e.target.closest("[data-mark-rem]");
    if (markRem) {
      api("/api/admin/reminders/" + encodeURIComponent(markRem.dataset.markRem) + "/mark-sent", { method: "POST", body: {} })
        .then(function () { loadBillingData(); });
      return;
    }

    var testR = e.target.closest("[data-test-router]");
    if (testR) {
      api("/api/admin/routers/" + encodeURIComponent(testR.dataset.testRouter) + "/test", { method: "POST", body: {} })
        .then(function (info) { showToast("Online: " + info.version + " (" + info.boardName + ")"); loadRoutersAndSessions(); })
        .catch(function (err) { showToast("Router check failed: " + err.message); loadRoutersAndSessions(); });
      return;
    }

    var syncR = e.target.closest("[data-sync-router]");
    if (syncR) {
      api("/api/admin/routers/" + encodeURIComponent(syncR.dataset.syncRouter) + "/sync", { method: "POST", body: {} })
        .then(function (res) { showToast("Synced " + res.synced + " session(s)."); loadRoutersAndSessions(); })
        .catch(function (err) { showToast(err.message); });
      return;
    }

    var scriptR = e.target.closest("[data-script-router]");
    if (scriptR) {
      api("/api/admin/routers/" + encodeURIComponent(scriptR.dataset.scriptRouter) + "/script")
        .then(function (res) {
          openModal("MikroTik RouterOS Setup Script",
            '<p class="hint">Paste this into your MikroTik Terminal (WinBox / SSH) to configure API access, Walled Garden, and profiles.</p>' +
            '<div class="code-block">' + escapeHtml(res.script) + "</div>" +
            '<div class="modal-actions"><button type="button" class="button primary" id="mCancel">Done</button></div>',
            true
          );
          $("mCancel").onclick = closeModal;
        }).catch(function (err) { showToast(err.message); });
      return;
    }

    var delR = e.target.closest("[data-del-router]");
    if (delR) {
      api("/api/admin/routers/" + encodeURIComponent(delR.dataset.delRouter), { method: "DELETE" })
        .then(function () { showToast("Router removed."); loadRoutersAndSessions(); })
        .catch(function (err) { showToast(err.message); });
      return;
    }

    var kickS = e.target.closest("[data-kick-session]");
    if (kickS) {
      api("/api/admin/sessions/" + encodeURIComponent(kickS.dataset.kickSession) + "/disconnect", { method: "POST", body: {} })
        .then(function () { showToast("Session disconnected."); loadRoutersAndSessions(); })
        .catch(function (err) { showToast(err.message); });
      return;
    }

    var togStaff = e.target.closest("[data-toggle-staff]");
    if (togStaff) {
      api("/api/admin/staff/" + encodeURIComponent(togStaff.dataset.toggleStaff), {
        method: "PATCH",
        body: { active: togStaff.dataset.active === "1" }
      }).then(function () { showToast("Staff status updated."); loadStaffAndShifts(); })
        .catch(function (err) { showToast(err.message); });
      return;
    }

    var delPkg = e.target.closest("[data-del-pkg]");
    if (delPkg) {
      api("/api/admin/packages/" + encodeURIComponent(delPkg.dataset.delPkg), { method: "DELETE" })
        .then(function () { showToast("Package removed."); loadBootstrap().then(renderPackageSettings); })
        .catch(function (err) { showToast(err.message); });
    }
  });

  $("modalClose").onclick = closeModal;
  $("modalBackdrop").addEventListener("click", function (e) { if (e.target === e.currentTarget) closeModal(); });

  $("logoutButton").onclick = function () {
    api("/api/auth/logout", { method: "POST", body: {} }).then(function () { window.location.replace("login.html"); });
  };

  document.querySelectorAll('a[href^="api/admin/reports/export"]').forEach(function (link) {
    link.addEventListener("click", function (e) {
      if (!window.CarltechDemoApi || !window.CarltechDemoApi.isStaticHost) return;
      e.preventDefault();
      var rows = [["Reference", "Provider", "Amount", "Status"]].concat(
        (state.transactions || []).map(function (t) { return [t.reference, t.provider, t.amount, t.status]; })
      );
      var csv = rows.map(function (r) { return r.join(","); }).join("\r\n");
      var a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      a.download = "carltech-hotspot-report.csv";
      document.body.appendChild(a);
      a.click();
      a.remove();
      showToast("CSV downloaded.");
    });
  });

  $("btnRunCycle").onclick = $("btnBillingCycle").onclick = function () {
    api("/api/admin/billing/run-cycle", { method: "POST", body: {} }).then(function (r) {
      showToast("Cycle complete: " + r.invoicesCreated + " invoices, " + r.remindersQueued + " reminders, " + r.customersSuspended + " expired.");
      loadPageData(state.currentPage);
    }).catch(function (e) { showToast(e.message); });
  };

  $("btnQuickVoucher").onclick = $("quickVoucherBtn").onclick = $("btnNewVoucherBatch").onclick = function () { openGenerateBatchModal(); };
  $("btnPrintVouchers").onclick = openPrintVouchersModal;
  $("btnNewCustomer").onclick = $("quickCustomerBtn").onclick = openNewCustomerModal;
  $("quickStkBtn").onclick = $("btnBillingStk").onclick = function () { openStkPushModal(); };
  $("btnAddRouter").onclick = openAddRouterModal;
  $("btnRefreshSessions").onclick = loadRoutersAndSessions;
  $("btnAddPackage").onclick = openAddPackageModal;

  $("btnNewInvoice").onclick = function () {
    var cOpts = state.customers.length
      ? state.customers.map(function (c) { return '<option value="' + escapeHtml(c.id) + '">' + escapeHtml(c.full_name + " (@" + c.username + ")") + "</option>"; }).join("")
      : "";
    var pOpts = state.packages.map(function (p) { return '<option value="' + escapeHtml(p.id) + '">' + escapeHtml(p.name + " (" + money(p.price) + ")") + "</option>"; }).join("");
    if (!cOpts) {
      api("/api/admin/customers").then(function (d) {
        state.customers = d.customers || [];
        if (!state.customers.length) { showToast("Create a customer first."); return; }
        $("btnNewInvoice").click();
      });
      return;
    }
    openModal("Create Manual Invoice",
      '<form id="invForm">' +
      '<div class="field"><label>Customer</label><select name="customerId">' + cOpts + "</select></div>" +
      '<div class="field"><label>Package</label><select name="packageId">' + pOpts + "</select></div>" +
      '<div class="field"><label>Description</label><input name="description" placeholder="Monthly Fiber Subscription"></div>' +
      '<div class="modal-actions"><button type="button" class="button" id="mCancel">Cancel</button><button type="submit" class="button primary">Create Invoice</button></div>' +
      "</form>"
    );
    $("mCancel").onclick = closeModal;
    $("invForm").onsubmit = function (e) {
      e.preventDefault();
      var fd = new FormData(e.target);
      api("/api/admin/invoices", {
        method: "POST",
        body: { customerId: fd.get("customerId"), packageId: fd.get("packageId"), description: fd.get("description") }
      }).then(function () { closeModal(); showToast("Invoice created."); loadBillingData(); })
        .catch(function (err) { showToast(err.message); });
    };
  };

  $("btnShiftAction").onclick = function () {
    if (state.openShift) {
      openModal("Close Current Shift",
        '<form id="closeShiftForm">' +
        '<div class="field"><label>Counted Cash in Drawer (' + escapeHtml(state.settings?.currency || "KES") + ')</label><input name="countedCash" type="number" min="0" step="0.01" required></div>' +
        '<div class="field"><label>Notes</label><input name="notes" placeholder="Optional handover notes"></div>' +
        '<div class="modal-actions"><button type="button" class="button" id="mCancel">Cancel</button><button type="submit" class="button primary">Close &amp; Reconcile</button></div>' +
        "</form>"
      );
      $("mCancel").onclick = closeModal;
      $("closeShiftForm").onsubmit = function (e) {
        e.preventDefault();
        var fd = new FormData(e.target);
        api("/api/admin/shifts/" + encodeURIComponent(state.openShift.id) + "/close", {
          method: "POST",
          body: { countedCash: Number(fd.get("countedCash")), notes: fd.get("notes") }
        }).then(function (res) {
          closeModal();
          var diff = Number(res.shift.counted_cash) - Number(res.shift.expected_cash);
          showToast("Shift closed. Cash variance: " + money(diff));
          loadStaffAndShifts();
          loadBootstrap();
        }).catch(function (err) { showToast(err.message); });
      };
    } else {
      openModal("Open New Shift",
        '<form id="openShiftForm">' +
        '<div class="field"><label>Opening Cash Float</label><input name="openingCash" type="number" min="0" step="0.01" value="0" required></div>' +
        '<div class="modal-actions"><button type="button" class="button" id="mCancel">Cancel</button><button type="submit" class="button primary">Open Shift</button></div>' +
        "</form>"
      );
      $("mCancel").onclick = closeModal;
      $("openShiftForm").onsubmit = function (e) {
        e.preventDefault();
        var fd = new FormData(e.target);
        api("/api/admin/shifts/open", { method: "POST", body: { openingCash: Number(fd.get("openingCash")) } })
          .then(function () { closeModal(); showToast("Shift opened."); loadStaffAndShifts(); loadBootstrap(); })
          .catch(function (err) { showToast(err.message); });
      };
    }
  };

  $("btnAddStaff").onclick = function () {
    openModal("Add Staff Account",
      '<form id="staffForm">' +
      '<div class="field"><label>Full Name</label><input name="fullName" required></div>' +
      '<div class="field-row"><div class="field"><label>Username</label><input name="username" required pattern="[a-zA-Z0-9._-]{3,32}"></div>' +
      '<div class="field"><label>Role</label><select name="role"><option value="cashier">Cashier (POS &amp; Billing)</option><option value="technician">Technician (Routers &amp; Sessions)</option><option value="admin">Administrator</option></select></div></div>' +
      '<div class="field"><label>Password (min 10 chars)</label><input name="password" type="password" minlength="10" required></div>' +
      '<div class="modal-actions"><button type="button" class="button" id="mCancel">Cancel</button><button type="submit" class="button primary">Create Staff</button></div>' +
      "</form>"
    );
    $("mCancel").onclick = closeModal;
    $("staffForm").onsubmit = function (e) {
      e.preventDefault();
      var fd = new FormData(e.target);
      api("/api/admin/staff", {
        method: "POST",
        body: { fullName: fd.get("fullName"), username: fd.get("username"), role: fd.get("role"), password: fd.get("password") }
      }).then(function () { closeModal(); showToast("Staff user created."); loadStaffAndShifts(); })
        .catch(function (err) { showToast(err.message); });
    };
  };

  $("btnSaveGeneralSettings").onclick = function () {
    api("/api/admin/settings", {
      method: "PUT",
      body: {
        companyName: $("setCompanyName").value,
        currency: $("setCurrency").value,
        invoicePrefix: $("setInvoicePrefix").value,
        taxRatePercent: Number($("setTaxRate").value),
        supportWhatsapp: $("setWhatsapp").value
      }
    }).then(function () { showToast("General settings saved."); loadBootstrap(); })
      .catch(function (e) { showToast(e.message); });
  };

  $("btnSaveMpesa").onclick = function () {
    api("/api/admin/mpesa-config", {
      method: "PUT",
      body: {
        mode: $("mpesaMode").value,
        shortcode: $("mpesaShortcode").value,
        transactionType: $("mpesaType").value,
        consumerKey: $("mpesaKey").value,
        consumerSecret: $("mpesaSecret").value,
        passkey: $("mpesaPasskey").value,
        callbackUrl: $("mpesaCallback").value
      }
    }).then(function () {
      $("mpesaSecret").value = "";
      $("mpesaPasskey").value = "";
      showToast("M-PESA Daraja config saved.");
      loadBootstrap();
    }).catch(function (e) { showToast(e.message); });
  };

  $("btnSaveReminders").onclick = function () {
    api("/api/admin/settings", {
      method: "PUT",
      body: {
        reminderConfig: {
          daysBeforeExpiry: Number($("remDays").value),
          autoSuspendOverdue: $("remAutoSuspend").value === "true",
          whatsappTemplate: $("remTemplate").value
        }
      }
    }).then(function () { showToast("Reminder rules saved."); })
      .catch(function (e) { showToast(e.message); });
  };

  $("voucherStatusFilter").onchange = loadVouchers;
  $("voucherSearch").oninput = loadVouchers;
  $("customerStatusFilter").onchange = loadCustomers;
  $("customerSearch").oninput = loadCustomers;
  $("invoiceStatusFilter").onchange = loadBillingData;

  function syncThemeButton() {
    var current = document.documentElement.getAttribute("data-theme") || "light";
    var label = $("themeLabel");
    var icon = $("themeIcon");
    if (!label || !icon) return;
    if (current === "dark") {
      label.textContent = "Light";
      icon.innerHTML = '<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>';
    } else {
      label.textContent = "Dark";
      icon.innerHTML = '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
    }
  }

  if ($("themeToggle")) {
    syncThemeButton();
    $("themeToggle").onclick = function () {
      var cur = document.documentElement.getAttribute("data-theme") || "light";
      var next = cur === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem("carltech-ui-theme", next); } catch (e) { }
      syncThemeButton();
    };
  }

  $("today").textContent = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" }).format(new Date());

  loadBootstrap().then(function () {
    loadPageData("overview");
  }).catch(function (err) {
    showToast(err.message || "Could not connect to server.");
  });
}());

