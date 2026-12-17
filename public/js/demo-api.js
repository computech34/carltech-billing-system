(function () {
  "use strict";

  var STORAGE_KEY = "carltech-hotspot-demo-v3";
  var isStaticHost =
    window.location.protocol === "file:" ||
    /\.github\.io$/i.test(window.location.hostname);

  function randCode(prefix, len) {
    var chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    var out = prefix || "";
    for (var i = 0; i < (len || 6); i++) {
      out += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return out;
  }

  function defaultStore() {
    var now = new Date();
    var iso = now.toISOString();
    var series = [];
    var sampleRevs = [640, 890, 760, 1180, 1050, 1620, 1340];
    var sampleUsers = [14, 19, 16, 25, 22, 34, 28];
    for (var i = 6; i >= 0; i--) {
      var d = new Date(now.getTime() - i * 86400000);
      series.push({
        date: d.toISOString().slice(0, 10),
        label: d.toLocaleDateString("en-US", { weekday: "short" }),
        revenue: sampleRevs[6 - i],
        customers: sampleUsers[6 - i]
      });
    }
    return {
      settings: {
        currency: "KES",
        companyName: "CarlTech",
        productName: "CarlTech Wi-Fi Hotspot",
        supportWhatsapp: "254700000000",
        invoicePrefix: "CT-REC",
        taxRatePercent: 0,
        reminderConfig: {
          daysBeforeExpiry: 2,
          autoSuspendOverdue: true,
          whatsappTemplate: "Hi {name}, your CarlTech {package} Wi-Fi pass expires on {expires_at}. Dial M-PESA or open the hotspot page to renew ({amount})."
        },
        mpesaConfig: {
          mode: "simulator",
          shortcode: "174379",
          transactionType: "CustomerBuyGoodsOnline",
          consumerKey: "",
          callbackUrl: ""
        }
      },
      packages: [
        { id: "pkg-hour", name: "1 Hour", service_type: "hotspot", duration_value: 60, duration_unit: "minute", data_limit_mb: null, download_kbps: 10240, shared_devices: 1, price: 10, active: 1 },
        { id: "pkg-3hour", name: "3 Hours", service_type: "hotspot", duration_value: 3, duration_unit: "hour", data_limit_mb: null, download_kbps: 10240, shared_devices: 1, price: 20, active: 1 },
        { id: "pkg-12hour", name: "12 Hours", service_type: "hotspot", duration_value: 12, duration_unit: "hour", data_limit_mb: null, download_kbps: 15360, shared_devices: 1, price: 35, active: 1 },
        { id: "pkg-day", name: "24 Hours", service_type: "hotspot", duration_value: 24, duration_unit: "hour", data_limit_mb: null, download_kbps: 15360, shared_devices: 2, price: 50, active: 1 },
        { id: "pkg-week", name: "7 Days", service_type: "hotspot", duration_value: 7, duration_unit: "day", data_limit_mb: null, download_kbps: 20480, shared_devices: 2, price: 250, active: 1 },
        { id: "pkg-month", name: "30 Days", service_type: "hotspot", duration_value: 30, duration_unit: "day", data_limit_mb: null, download_kbps: 25600, shared_devices: 3, price: 800, active: 1 }
      ],
      routers: [
        { id: "router-sim-1", name: "Main Hotspot MikroTik (Demo)", host: "192.168.88.1", port: 443, api_type: "mock", status: "online", location: "Main Zone" }
      ],
      vouchers: [
        { id: "v1", code: "CT-7K4P2A", package_id: "pkg-day", package_name: "24 Hours", duration_seconds: 86400, price: 50, status: "available", created_at: iso },
        { id: "v2", code: "CT-9M3Q8B", package_id: "pkg-3hour", package_name: "3 Hours", duration_seconds: 10800, price: 20, status: "available", created_at: iso },
        { id: "v3", code: "CT-2D6R5C", package_id: "pkg-week", package_name: "7 Days", duration_seconds: 604800, price: 250, status: "sold", created_at: iso },
        { id: "v4", code: "CT-5W8N1D", package_id: "pkg-hour", package_name: "1 Hour", duration_seconds: 3600, price: 10, status: "redeemed", created_at: iso }
      ],
      customers: [
        { id: "c1", full_name: "Brian Kamau", phone: "254712345601", username: "room_b4", service_type: "hotspot", package_id: "pkg-month", package_name: "30 Days", router_name: "Main Hotspot MikroTik", status: "active", expires_at: new Date(now.getTime() + 22 * 86400000).toISOString(), devices: [{ device_type: "Smart TV", device_name: "Samsung TV" }, { device_type: "Phone", device_name: "Phone" }] },
        { id: "c2", full_name: "Hotspot CT-5W8N1D", phone: "254723456712", username: "v_ct5w8n1d", service_type: "hotspot", package_id: "pkg-day", package_name: "24 Hours", router_name: "Main Hotspot MikroTik", status: "active", expires_at: new Date(now.getTime() + 18 * 3600000).toISOString(), devices: [{ device_type: "Phone", device_name: "Android" }] }
      ],
      transactions: [
        { id: "t1", reference: "CTX-DEMO-01", provider: "mpesa_stk", purpose: "voucher_sale", customer_name: "Hotspot CT-5W8N1D", phone: "254723456712", amount: 50, mpesa_receipt: "SJK99XYZ", status: "completed", created_at: iso },
        { id: "t2", reference: "CTX-DEMO-02", provider: "mpesa_stk", purpose: "topup", customer_name: "Brian Kamau", phone: "254712345601", amount: 800, mpesa_receipt: "SJK42MNB", status: "completed", created_at: iso },
        { id: "t3", reference: "CTX-DEMO-03", provider: "cash", purpose: "voucher_sale", voucher_code: "CT-2D6R5C", phone: "Walk-in", amount: 250, mpesa_receipt: "", status: "completed", created_at: iso }
      ],
      sessions: [
        { id: "s1", customer_name: "Brian Kamau", username: "room_b4", router_name: "Main Hotspot MikroTik", ip_address: "192.168.88.21", mac_address: "AA:BB:CC:11:22:33", bytes_in: 894000000, bytes_out: 142000000, started_at: iso },
        { id: "s2", customer_name: "Hotspot CT-5W8N1D", username: "v_ct5w8n1d", router_name: "Main Hotspot MikroTik", ip_address: "192.168.88.34", mac_address: "DC:A6:32:88:44:10", bytes_in: 312000000, bytes_out: 48000000, started_at: iso }
      ],
      invoices: [],
      reminders: [],
      shifts: [],
      staff: [{ id: "stf-1", username: "admin", full_name: "CarlTech Admin", role: "admin", active: 1, last_login_at: iso }],
      auditLogs: [{ created_at: iso, actor_name: "admin", action: "demo.initialized", target_type: "system", target_id: "gh-pages", details_json: '{"mode":"GitHub Pages Interactive Preview"}' }],
      dailySeries: series,
      portalCustomer: null,
      pendingStk: {}
    };
  }

  function loadStore() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) { }
    var fresh = defaultStore();
    saveStore(fresh);
    return fresh;
  }

  function saveStore(store) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(store)); } catch (e) { }
  }

  function durationSecs(p) {
    var v = Number(p.duration_value || 1);
    var u = p.duration_unit;
    if (u === "minute") return v * 60;
    if (u === "hour") return v * 3600;
    if (u === "day") return v * 86400;
    if (u === "week") return v * 7 * 86400;
    return v * 30 * 86400;
  }

  function simpleQrSvg(label) {
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29" width="110" height="110" shape-rendering="crispEdges"><rect width="29" height="29" fill="#fff"/><path fill="#0f172a" d="M2,2h7v7h-7zM3,3v5h5v-5zM4,4h3v3h-3zM20,2h7v7h-7zM21,3v5h5v-5zM22,4h3v3h-3zM2,20h7v7h-7zM3,21v5h5v-5zM4,22h3v3h-3zM11,4h2v2h-2zM15,4h3v1h-3zM11,8h4v2h-4zM4,12h5v2h-5zM12,12h5v5h-5zM20,12h5v2h-5zM11,20h3v5h-3zM17,19h4v3h-4zM22,22h5v5h-5z"/><title>' + label + "</title></svg>";
  }

  function handle(rawPath, opts) {
    var method = ((opts && opts.method) || "GET").toUpperCase();
    var body = opts && opts.body ? (typeof opts.body === "string" ? JSON.parse(opts.body) : opts.body) : {};
    var url = new URL(rawPath.replace(/^\//, ""), "http://demo.local/");
    var p = "/" + url.pathname.replace(/^\//, "");
    var store = loadStore();
    var nowIso = new Date().toISOString();

    if (p === "/api/admin/bootstrap") {
      var mpesaRev = store.transactions.filter(function (t) { return t.status === "completed" && t.provider.indexOf("mpesa") === 0; }).reduce(function (s, t) { return s + Number(t.amount || 0); }, 0);
      var cashRev = store.transactions.filter(function (t) { return t.status === "completed" && t.provider === "cash"; }).reduce(function (s, t) { return s + Number(t.amount || 0); }, 0);
      var totalRev = mpesaRev + cashRev + 6380;
      return Promise.resolve({
        staff: { id: "stf-1", username: "admin", fullName: "CarlTech Admin", role: "admin" },
        settings: store.settings,
        analytics: {
          totalRevenue: totalRev,
          todayRevenue: mpesaRev + cashRev,
          monthRevenue: totalRev,
          mpesaRevenue: mpesaRev + 5180,
          cashRevenue: cashRev + 1200,
          activeSessions: store.sessions.length,
          totalCustomers: store.customers.length,
          activeCustomers: store.customers.filter(function (c) { return c.status === "active"; }).length,
          availableVouchers: store.vouchers.filter(function (v) { return v.status === "available"; }).length,
          totalVouchers: store.vouchers.length,
          dailySeries: store.dailySeries
        },
        packages: store.packages,
        routers: store.routers,
        openShift: store.shifts.find(function (s) { return s.status === "open"; }) || null
      });
    }

    if (p === "/api/admin/transactions") return Promise.resolve({ transactions: store.transactions });
    if (p === "/api/admin/invoices") return Promise.resolve({ invoices: store.invoices });
    if (p === "/api/admin/reminders") return Promise.resolve({ reminders: store.reminders });
    if (p === "/api/admin/routers" && method === "GET") return Promise.resolve({ routers: store.routers });
    if (p === "/api/admin/sessions") return Promise.resolve({ sessions: store.sessions });
    if (p === "/api/admin/shifts") return Promise.resolve({ shifts: store.shifts });
    if (p === "/api/admin/staff" && method === "GET") return Promise.resolve({ staff: store.staff });
    if (p === "/api/admin/audit-logs") return Promise.resolve({ logs: store.auditLogs });

    if (p === "/api/admin/vouchers" && method === "GET") {
      var st = url.searchParams.get("status") || "";
      var q = (url.searchParams.get("q") || "").toLowerCase();
      var list = store.vouchers.filter(function (v) {
        return (!st || v.status === st) && (!q || (v.code + " " + v.package_name).toLowerCase().indexOf(q) !== -1);
      });
      return Promise.resolve({ vouchers: list, batches: [] });
    }

    if (p === "/api/admin/vouchers/batch" && method === "POST") {
      var pkg = store.packages.find(function (x) { return x.id === body.packageId; }) || store.packages[0];
      var qty = Math.min(100, Math.max(1, Number(body.quantity || 5)));
      var created = [];
      for (var i = 0; i < qty; i++) {
        var v = { id: randCode("v-", 6), code: randCode("CT-", 6), package_id: pkg.id, package_name: pkg.name, duration_seconds: durationSecs(pkg), price: pkg.price, status: "available", created_at: nowIso };
        store.vouchers.unshift(v);
        created.push(v);
      }
      saveStore(store);
      return Promise.resolve({ batchId: "demo-batch", vouchers: created });
    }

    if (p === "/api/admin/vouchers/print") {
      var avail = store.vouchers.filter(function (v) { return v.status === "available"; }).slice(0, 24);
      return Promise.resolve({
        companyName: store.settings.companyName,
        currency: store.settings.currency,
        cards: avail.map(function (v) { return { code: v.code, package_name: v.package_name, price: v.price, qrSvg: simpleQrSvg(v.code) }; })
      });
    }

    var sellMatch = p.match(/^\/api\/admin\/vouchers\/([^/]+)\/sell$/);
    if (sellMatch && method === "POST") {
      var vch = store.vouchers.find(function (x) { return x.code === decodeURIComponent(sellMatch[1]); });
      if (vch) {
        vch.status = "sold";
        store.transactions.unshift({ id: randCode("t-", 5), reference: randCode("CTX-", 6), provider: "cash", purpose: "voucher_sale", voucher_code: vch.code, amount: vch.price, status: "completed", created_at: nowIso });
        saveStore(store);
      }
      return Promise.resolve({ voucher: vch });
    }

    if (p === "/api/admin/customers" && method === "GET") {
      return Promise.resolve({ customers: store.customers });
    }

    if (p === "/api/admin/customers" && method === "POST") {
      var cPkg = store.packages.find(function (x) { return x.id === body.packageId; }) || store.packages[0];
      var nc = {
        id: randCode("c-", 6),
        full_name: body.name,
        phone: body.phone,
        username: body.username,
        service_type: "hotspot",
        package_id: cPkg.id,
        package_name: cPkg.name,
        router_name: "Main Hotspot MikroTik",
        status: "active",
        expires_at: new Date(Date.now() + durationSecs(cPkg) * 1000).toISOString(),
        devices: []
      };
      store.customers.unshift(nc);
      saveStore(store);
      return Promise.resolve({ customer: nc });
    }

    if (p === "/api/admin/packages" && method === "POST") {
      var np = {
        id: randCode("pkg-", 5),
        name: body.name,
        service_type: "hotspot",
        duration_value: body.durationValue,
        duration_unit: body.durationUnit,
        data_limit_mb: body.dataLimitGb ? body.dataLimitGb * 1024 : null,
        download_kbps: (body.downloadMbps || 10) * 1024,
        shared_devices: body.sharedDevices || 1,
        price: body.price,
        active: 1
      };
      store.packages.push(np);
      saveStore(store);
      return Promise.resolve({ package: np });
    }

    if ((p === "/api/admin/mpesa/stk" || p === "/api/portal/mpesa/stk") && method === "POST") {
      var sPkg = store.packages.find(function (x) { return x.id === body.packageId; }) || store.packages[0];
      var chk = randCode("ws_CO_DEMO_", 8);
      var amt = body.amount || sPkg.price;
      store.pendingStk[chk] = { pkg: sPkg, phone: body.phone, amount: amt };
      saveStore(store);
      return Promise.resolve({
        ok: true,
        simulated: true,
        checkoutRequestId: chk,
        amount: amt,
        phone: body.phone,
        customerMessage: "Demo M-PESA STK prompt sent to " + body.phone + " for KES " + amt + "."
      });
    }

    if (p === "/api/mpesa/simulate-callback" && method === "POST") {
      var pend = store.pendingStk[body.checkoutRequestId] || { pkg: store.packages[0], phone: "0712345678", amount: 50 };
      var receipt = randCode("SJK", 6);
      var vCode = randCode("CT-", 6);
      store.vouchers.unshift({ id: randCode("v-", 6), code: vCode, package_id: pend.pkg.id, package_name: pend.pkg.name, duration_seconds: durationSecs(pend.pkg), price: pend.amount, status: "sold", created_at: nowIso });
      var txn = { id: randCode("t-", 6), reference: randCode("CTX-", 6), provider: "mpesa_stk", purpose: "voucher_sale", voucher_code: vCode, phone: pend.phone, amount: pend.amount, mpesa_receipt: receipt, status: "completed", created_at: nowIso };
      store.transactions.unshift(txn);
      saveStore(store);
      return Promise.resolve({ transaction: txn, voucherCode: vCode });
    }

    if (p === "/api/portal/config") {
      return Promise.resolve({
        currency: store.settings.currency,
        companyName: store.settings.companyName,
        supportWhatsapp: store.settings.supportWhatsapp,
        mpesaMode: "simulator",
        packages: store.packages,
        authenticated: Boolean(store.portalCustomer),
        customer: store.portalCustomer
      });
    }

    if (p === "/api/portal/me") {
      return Promise.resolve({ customer: store.portalCustomer, transactions: store.transactions.slice(0, 3), invoices: [] });
    }

    if (p === "/api/portal/redeem-voucher" && method === "POST") {
      var code = String(body.code || "").trim().toUpperCase();
      var foundV = store.vouchers.find(function (v) { return v.code === code; });
      var foundT = store.transactions.find(function (t) { return (t.mpesa_receipt || "").toUpperCase() === code; });
      var pkgName = foundV ? foundV.package_name : "24 Hours";
      var secs = foundV ? foundV.duration_seconds : 86400;
      if (!foundV && !foundT && code.indexOf("CT-") !== 0 && code.indexOf("SJK") !== 0) {
        return Promise.reject(new Error("Code not found. Try CT-7K4P2A or SJK99XYZ (or buy any plan above)."));
      }
      if (foundV) foundV.status = "redeemed";
      store.portalCustomer = {
        id: "demo-guest",
        full_name: "Hotspot Device",
        username: code.toLowerCase().replace(/[^a-z0-9]/g, ""),
        package_name: pkgName,
        service_type: "hotspot",
        status: "active",
        expires_at: new Date(Date.now() + secs * 1000).toISOString()
      };
      saveStore(store);
      return Promise.resolve({ ok: true, authenticated: true, message: "Connected! Pass " + code + " is active.", customer: store.portalCustomer });
    }

    if (p === "/api/portal/login" && method === "POST") {
      var u = String(body.username || "").trim().toLowerCase();
      var cust = store.customers.find(function (c) { return c.username.toLowerCase() === u; }) || store.customers[0];
      store.portalCustomer = cust;
      saveStore(store);
      return Promise.resolve({ authenticated: true, customer: cust });
    }

    if (p === "/api/portal/logout") {
      store.portalCustomer = null;
      saveStore(store);
      return Promise.resolve({ ok: true });
    }

    if (p === "/api/portal/qr-generate") {
      var pin = String(Math.floor(100000 + Math.random() * 900000));
      return Promise.resolve({ pinCode: pin, svg: simpleQrSvg("TV-" + pin) });
    }

    if (p === "/api/portal/qr-redeem") {
      store.portalCustomer = store.customers[0];
      saveStore(store);
      return Promise.resolve({ authenticated: true, customer: store.portalCustomer });
    }

    if (p.indexOf("/script") !== -1) {
      return Promise.resolve({ script: "# CarlTech MikroTik Hotspot Walled Garden & API Setup\n/ip hotspot walled-garden add dst-host=*.safaricom.co.ke action=accept\n/ip service set www-ssl disabled=no" });
    }
    if (p.indexOf("/test") !== -1) {
      return Promise.resolve({ ok: true, version: "RouterOS v7.16 (Demo)", boardName: "MikroTik hAP ax3" });
    }
    if (p.indexOf("/sync") !== -1) {
      return Promise.resolve({ ok: true, synced: store.sessions.length });
    }
    if (p === "/api/admin/billing/run-cycle") {
      return Promise.resolve({ invoicesCreated: 0, remindersQueued: 1, customersSuspended: 0 });
    }

    return Promise.resolve({ ok: true });
  }

  window.CarltechDemoApi = {
    isStaticHost: isStaticHost,
    handle: handle
  };
}());

