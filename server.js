"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");

const {
  initDatabase,
  newId,
  durationToSeconds,
  computeExpiryIso,
  getSetting,
  setSetting,
  getJsonSetting,
  allSettings
} = require("./src/db");
const {
  sha256Hex,
  hashPassword,
  verifyPassword,
  loadMasterKey,
  encryptSecret,
  buildCookieHeader,
  createStaffSession,
  getStaffSession,
  createCustomerSession,
  getCustomerSession,
  hasPermission,
  createRateLimiter,
  logAudit,
  clientIp
} = require("./src/auth");
const { renderQrSvg } = require("./src/qr");
const {
  getMpesaConfig,
  saveMpesaConfig,
  initiateStkPush,
  parseStkCallback
} = require("./src/mpesa");
const {
  testRouterConnection,
  provisionRouterUser,
  fetchActiveRouterSessions,
  disconnectRouterUser,
  generateRouterOsScript
} = require("./src/mikrotik");
const {
  createVoucherBatch,
  sellVoucher,
  activateCustomerPackage,
  redeemVoucherForCustomer,
  createInvoiceForCustomer,
  applyPaymentToInvoice,
  completeMpesaTransaction,
  runBillingCycle,
  getAnalyticsSummary,
  makeTxnReference
} = require("./src/billing");

const MAX_BODY_BYTES = 1024 * 1024;

function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(JSON.stringify(value));
}

function sendText(response, status, value, contentType = "text/plain; charset=utf-8") {
  response.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store"
  });
  response.end(value);
}

function safeHeaders(response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
  );
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        reject(new Error("Request body is too large."));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("Request body must be valid JSON."));
      }
    });
    request.on("error", reject);
  });
}

function serveStaticFile(root, relativePath, response) {
  const resolved = path.resolve(root, relativePath);
  if (!resolved.startsWith(path.resolve(root) + path.sep) && resolved !== path.resolve(root)) {
    return sendText(response, 403, "Forbidden");
  }
  const ext = path.extname(resolved).toLowerCase();
  const contentTypes = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml"
  };
  const contentType = contentTypes[ext] || "application/octet-stream";
  fs.readFile(resolved, (error, contents) => {
    if (error) return sendText(response, 404, "Not found");
    response.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=3600"
    });
    response.end(contents);
  });
}

function createApp(options = {}) {
  const root = options.root || __dirname;
  const databasePath = options.dbPath || process.env.CARLTECH_DB_PATH || path.join(root, "data", "carltech.sqlite");
  const dataDirectory = path.dirname(databasePath);
  const hasTls = Boolean(options.hasTls);

  const db = initDatabase(databasePath);
  const masterKey = loadMasterKey(dataDirectory);

  const checkAdminLoginLimit = createRateLimiter(10, 5 * 60 * 1000);
  const checkPortalLoginLimit = createRateLimiter(12, 5 * 60 * 1000);

  const bootstrapCode = options.bootstrapCode || crypto.randomBytes(12).toString("base64url");
  const bootstrapHash = sha256Hex(bootstrapCode);
  let bootstrapConsumed = false;

  const staffExists = () => Boolean(db.prepare("SELECT id FROM staff_users LIMIT 1").get());

  if (!options.silent && !staffExists()) {
    console.log("");
    console.log("Carltech first-run setup code (use it once on the login page):");
    console.log(bootstrapCode);
    console.log("");
  }

  function requireSameOrigin(request) {
    if (!request.headers.host) return false;
    const protocol = hasTls ? "https" : "http";
    const expected = `${protocol}://${request.headers.host}`;
    return request.headers.origin === expected;
  }

  function requireStaff(request, response, permission = null) {
    const sess = getStaffSession(db, request);
    if (!sess) {
      sendJson(response, 401, { error: "Sign in is required." });
      return null;
    }
    if (permission && !hasPermission(sess.staff, permission)) {
      sendJson(response, 403, { error: "Your role does not have permission for this action." });
      return null;
    }
    return sess;
  }

  function sanitizeRouter(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      host: row.host,
      port: row.port,
      api_type: row.api_type,
      use_tls: Boolean(row.use_tls),
      username: row.username,
      has_secret: Boolean(row.secret_enc),
      hotspot_profile: row.hotspot_profile,
      pppoe_profile: row.pppoe_profile,
      location: row.location,
      status: row.status,
      last_sync_at: row.last_sync_at,
      last_error: row.last_error,
      created_at: row.created_at
    };
  }

  function sanitizeCustomer(row) {
    if (!row) return null;
    const devices = db.prepare("SELECT * FROM customer_devices WHERE customer_id = ? ORDER BY created_at DESC").all(row.id);
    const pkg = row.package_id ? db.prepare("SELECT id, name, service_type, price, duration_value, duration_unit, data_limit_mb FROM packages WHERE id = ?").get(row.package_id) : null;
    const router = row.router_id ? db.prepare("SELECT id, name FROM routers WHERE id = ?").get(row.router_id) : null;
    const openInv = db
      .prepare("SELECT COALESCE(SUM(total_amount - amount_paid), 0) AS balance FROM invoices WHERE customer_id = ? AND status IN ('unpaid', 'partial', 'overdue')")
      .get(row.id);
    return {
      id: row.id,
      full_name: row.full_name,
      phone: row.phone,
      email: row.email,
      username: row.username,
      service_type: row.service_type,
      package_id: row.package_id,
      package_name: pkg ? pkg.name : "Unassigned",
      package_price: pkg ? pkg.price : 0,
      router_id: row.router_id,
      router_name: router ? router.name : "Unassigned",
      pppoe_ip: row.pppoe_ip,
      mac_address: row.mac_address,
      status: row.status,
      expires_at: row.expires_at,
      data_used_mb: Number(row.data_used_mb || 0),
      data_limit_mb: row.data_limit_mb,
      auto_renew: Boolean(row.auto_renew),
      notes: row.notes,
      open_balance: Number(openInv?.balance || 0),
      devices,
      created_at: row.created_at,
      updated_at: row.updated_at
    };
  }

  async function handle(request, response) {
    safeHeaders(response);
    const url = new URL(request.url, "http://localhost");
    const pathname = url.pathname;
    const method = request.method || "GET";

    const isWebhook = pathname === "/api/mpesa/callback" || pathname === "/api/mpesa/c2b/confirmation";
    if (pathname.startsWith("/api/") && ["POST", "PUT", "PATCH", "DELETE"].includes(method) && !isWebhook && !requireSameOrigin(request)) {
      return sendJson(response, 403, { error: "Request origin was not accepted." });
    }

    // --- Health ---
    if (pathname === "/api/health" && method === "GET") {
      return sendJson(response, 200, { status: "ok", version: "2.0.0" });
    }

    // --- Staff Auth ---
    if (pathname === "/api/auth/status" && method === "GET") {
      const sess = getStaffSession(db, request);
      return sendJson(response, 200, {
        setupRequired: !staffExists(),
        authenticated: Boolean(sess),
        staff: sess ? sess.staff : null
      });
    }

    if (pathname === "/api/auth/setup" && method === "POST") {
      if (staffExists() || bootstrapConsumed) {
        return sendJson(response, 409, { error: "Initial setup has already been completed." });
      }
      const body = await readJson(request);
      const username = String(body.username || "").trim().toLowerCase();
      const fullName = String(body.fullName || "Carltech Admin").trim().slice(0, 80);
      const password = String(body.password || "");
      const code = String(body.setupCode || "");

      if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
        return sendJson(response, 400, { error: "Username must be 3–32 letters, numbers, dots, underscores, or hyphens." });
      }
      if (password.length < 12 || password.length > 128) {
        return sendJson(response, 400, { error: "Choose a password between 12 and 128 characters." });
      }
      const codeHashBuf = Buffer.from(sha256Hex(code));
      const expectedBuf = Buffer.from(bootstrapHash);
      if (codeHashBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(codeHashBuf, expectedBuf)) {
        return sendJson(response, 403, { error: "Setup code is invalid. Check the server terminal and try again." });
      }

      const { salt, passwordHash } = hashPassword(password);
      const staffId = newId("stf");
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO staff_users (id, username, full_name, role, salt, password_hash, active, created_at, last_login_at)
         VALUES (?, ?, ?, 'admin', ?, ?, 1, ?, ?)`
      ).run(staffId, username, fullName, salt, passwordHash, now, now);

      bootstrapConsumed = true;
      const { token } = createStaffSession(db, staffId);
      logAudit(db, {
        actorType: "staff",
        actorId: staffId,
        actorName: username,
        action: "auth.bootstrap_setup",
        targetType: "staff",
        targetId: staffId,
        ipAddress: clientIp(request)
      });
      response.setHeader("Set-Cookie", buildCookieHeader("ct_session", token, 8 * 3600 * 1000, hasTls));
      return sendJson(response, 201, { ok: true });
    }

    if (pathname === "/api/auth/login" && method === "POST") {
      const ip = clientIp(request);
      if (!checkAdminLoginLimit(ip)) {
        return sendJson(response, 429, { error: "Too many sign-in attempts. Wait five minutes and try again." });
      }
      const body = await readJson(request);
      const username = String(body.username || "").trim().toLowerCase();
      const password = String(body.password || "");
      const user = db.prepare("SELECT * FROM staff_users WHERE username = ?").get(username);
      if (!user || !user.active || !verifyPassword(password, user.salt, user.password_hash)) {
        if (!user) crypto.scryptSync(password || "x", "carltech-missing-staff", 64);
        return sendJson(response, 401, { error: "Username or password is incorrect." });
      }
      db.prepare("UPDATE staff_users SET last_login_at = ? WHERE id = ?").run(new Date().toISOString(), user.id);
      const { token } = createStaffSession(db, user.id);
      logAudit(db, {
        actorType: "staff",
        actorId: user.id,
        actorName: user.username,
        action: "auth.login",
        ipAddress: ip
      });
      response.setHeader("Set-Cookie", buildCookieHeader("ct_session", token, 8 * 3600 * 1000, hasTls));
      return sendJson(response, 200, {
        ok: true,
        staff: { id: user.id, username: user.username, fullName: user.full_name, role: user.role }
      });
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
      const sess = getStaffSession(db, request);
      if (sess) db.prepare("DELETE FROM staff_sessions WHERE token_hash = ?").run(sess.tokenHash);
      response.setHeader("Set-Cookie", buildCookieHeader("ct_session", "", 0, hasTls, true));
      return sendJson(response, 200, { ok: true });
    }

    // --- Admin Bootstrap & Settings ---
    if (pathname === "/api/admin/bootstrap" && method === "GET") {
      const sess = requireStaff(request, response, "overview:read");
      if (!sess) return;

      const settings = allSettings(db);
      const analytics = getAnalyticsSummary(db);
      const packages = db.prepare("SELECT * FROM packages ORDER BY service_type ASC, price ASC").all();
      const routers = db.prepare("SELECT * FROM routers ORDER BY created_at DESC").all().map(sanitizeRouter);
      const openShift = db
        .prepare("SELECT * FROM shift_reconciliations WHERE staff_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1")
        .get(sess.staff.id);

      return sendJson(response, 200, {
        staff: sess.staff,
        settings: {
          currency: settings.currency || "KES",
          companyName: settings.company_name || "Carltech Software Company",
          productName: settings.product_name || "Carltech Wi-Fi Billing",
          supportWhatsapp: settings.support_whatsapp || "",
          invoicePrefix: settings.invoice_prefix || "CT-INV",
          taxRatePercent: Number(settings.tax_rate_percent || 0),
          reminderConfig: getJsonSetting(db, "reminder_config", {}),
          mpesaConfig: getMpesaConfig(db, masterKey, false)
        },
        analytics,
        packages,
        routers,
        openShift
      });
    }

    if (pathname === "/api/admin/settings" && method === "PUT") {
      const sess = requireStaff(request, response, "*");
      if (!sess) return;
      const body = await readJson(request);
      if (body.currency && /^[A-Z]{3}$/.test(body.currency)) setSetting(db, "currency", body.currency);
      if (body.companyName) setSetting(db, "company_name", String(body.companyName).trim().slice(0, 80));
      if (body.supportWhatsapp != null) {
        const digits = String(body.supportWhatsapp).replace(/\D/g, "");
        if (digits && (digits.length < 8 || digits.length > 15)) {
          return sendJson(response, 400, { error: "WhatsApp number must be 8–15 digits with country code." });
        }
        setSetting(db, "support_whatsapp", digits);
      }
      if (body.invoicePrefix) {
        setSetting(db, "invoice_prefix", String(body.invoicePrefix).trim().toUpperCase().slice(0, 12) || "CT-INV");
      }
      if (body.taxRatePercent != null) {
        const rate = Number(body.taxRatePercent);
        if (!Number.isFinite(rate) || rate < 0 || rate > 50) {
          return sendJson(response, 400, { error: "Tax rate must be between 0% and 50%." });
        }
        setSetting(db, "tax_rate_percent", String(rate));
      }
      if (body.reminderConfig && typeof body.reminderConfig === "object") {
        const current = getJsonSetting(db, "reminder_config", {});
        setSetting(
          db,
          "reminder_config",
          JSON.stringify({
            daysBeforeExpiry: Math.max(0, Math.min(30, Number(body.reminderConfig.daysBeforeExpiry ?? current.daysBeforeExpiry ?? 3))),
            autoSuspendOverdue: Boolean(body.reminderConfig.autoSuspendOverdue ?? current.autoSuspendOverdue ?? true),
            whatsappTemplate: String(body.reminderConfig.whatsappTemplate ?? current.whatsappTemplate ?? "").slice(0, 500),
            smsWebhookUrl: String(body.reminderConfig.smsWebhookUrl ?? current.smsWebhookUrl ?? "").slice(0, 250)
          })
        );
      }
      logAudit(db, {
        actorType: "staff",
        actorId: sess.staff.id,
        actorName: sess.staff.username,
        action: "settings.updated",
        ipAddress: clientIp(request)
      });
      return sendJson(response, 200, { ok: true });
    }

    if (pathname === "/api/admin/mpesa-config" && method === "PUT") {
      const sess = requireStaff(request, response, "*");
      if (!sess) return;
      const body = await readJson(request);
      const saved = saveMpesaConfig(db, body, masterKey);
      logAudit(db, {
        actorType: "staff",
        actorId: sess.staff.id,
        actorName: sess.staff.username,
        action: "mpesa_config.updated",
        details: { mode: saved.mode, shortcode: saved.shortcode },
        ipAddress: clientIp(request)
      });
      return sendJson(response, 200, { ok: true, mpesaConfig: saved });
    }

    // --- Packages ---
    if (pathname === "/api/admin/packages" && method === "GET") {
      const sess = requireStaff(request, response, "packages:read");
      if (!sess) return;
      return sendJson(response, 200, { packages: db.prepare("SELECT * FROM packages ORDER BY service_type ASC, price ASC").all() });
    }

    if (pathname === "/api/admin/packages" && method === "POST") {
      const sess = requireStaff(request, response, "*");
      if (!sess) return;
      const body = await readJson(request);
      const name = String(body.name || "").trim();
      const serviceType = ["hotspot", "pppoe"].includes(body.serviceType) ? body.serviceType : "hotspot";
      const durationValue = Number(body.durationValue);
      const durationUnit = String(body.durationUnit || "hour");
      const dataLimitMb = body.dataLimitGb ? Math.round(Number(body.dataLimitGb) * 1024) : null;
      const uploadKbps = body.uploadMbps ? Math.round(Number(body.uploadMbps) * 1024) : null;
      const downloadKbps = body.downloadMbps ? Math.round(Number(body.downloadMbps) * 1024) : null;
      const sharedDevices = Math.max(1, Math.min(20, Number(body.sharedDevices || 1)));
      const price = Number(body.price);
      const routerProfile = String(body.routerProfile || "").trim().slice(0, 40) || `ct-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;

      if (!name || name.length > 50 || !Number.isInteger(durationValue) || durationValue < 1 || !["minute", "hour", "day", "week", "month"].includes(durationUnit) || !Number.isFinite(price) || price < 0) {
        return sendJson(response, 400, { error: "Invalid package parameters." });
      }
      if (db.prepare("SELECT id FROM packages WHERE name = ?").get(name)) {
        return sendJson(response, 409, { error: "A package with that name already exists." });
      }

      const id = newId("pkg");
      db.prepare(
        `INSERT INTO packages (id, name, service_type, duration_value, duration_unit, data_limit_mb, upload_kbps, download_kbps, shared_devices, price, router_profile, active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
      ).run(id, name, serviceType, durationValue, durationUnit, dataLimitMb, uploadKbps, downloadKbps, sharedDevices, price, routerProfile, new Date().toISOString());

      logAudit(db, { actorType: "staff", actorId: sess.staff.id, actorName: sess.staff.username, action: "package.created", targetType: "package", targetId: id, details: { name, price } });
      return sendJson(response, 201, { package: db.prepare("SELECT * FROM packages WHERE id = ?").get(id) });
    }

    const pkgMatch = pathname.match(/^\/api\/admin\/packages\/([^/]+)$/);
    if (pkgMatch && (method === "PUT" || method === "DELETE")) {
      const sess = requireStaff(request, response, "*");
      if (!sess) return;
      const pkgId = decodeURIComponent(pkgMatch[1]);
      const existing = db.prepare("SELECT * FROM packages WHERE id = ?").get(pkgId);
      if (!existing) return sendJson(response, 404, { error: "Package not found." });

      if (method === "DELETE") {
        db.prepare("DELETE FROM packages WHERE id = ?").run(pkgId);
        logAudit(db, { actorType: "staff", actorId: sess.staff.id, actorName: sess.staff.username, action: "package.deleted", targetType: "package", targetId: pkgId });
        return sendJson(response, 200, { ok: true });
      }

      const body = await readJson(request);
      const name = String(body.name ?? existing.name).trim();
      const serviceType = ["hotspot", "pppoe"].includes(body.serviceType) ? body.serviceType : existing.service_type;
      const durationValue = Number(body.durationValue ?? existing.duration_value);
      const durationUnit = String(body.durationUnit ?? existing.duration_unit);
      const dataLimitMb = body.dataLimitGb === "" || body.dataLimitGb === null ? null : Math.round(Number(body.dataLimitGb) * 1024);
      const uploadKbps = body.uploadMbps ? Math.round(Number(body.uploadMbps) * 1024) : existing.upload_kbps;
      const downloadKbps = body.downloadMbps ? Math.round(Number(body.downloadMbps) * 1024) : existing.download_kbps;
      const sharedDevices = Math.max(1, Math.min(20, Number(body.sharedDevices ?? existing.shared_devices)));
      const price = Number(body.price ?? existing.price);
      const routerProfile = String(body.routerProfile ?? existing.router_profile).trim().slice(0, 40);

      db.prepare(
        `UPDATE packages SET name = ?, service_type = ?, duration_value = ?, duration_unit = ?, data_limit_mb = ?, upload_kbps = ?, download_kbps = ?, shared_devices = ?, price = ?, router_profile = ? WHERE id = ?`
      ).run(name, serviceType, durationValue, durationUnit, dataLimitMb, uploadKbps, downloadKbps, sharedDevices, price, routerProfile, pkgId);
      return sendJson(response, 200, { package: db.prepare("SELECT * FROM packages WHERE id = ?").get(pkgId) });
    }

    // --- Vouchers & Batches ---
    if (pathname === "/api/admin/vouchers" && method === "GET") {
      const sess = requireStaff(request, response, "vouchers:read");
      if (!sess) return;
      const status = url.searchParams.get("status") || "";
      const batchId = url.searchParams.get("batchId") || "";
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();

      let sql = "SELECT * FROM vouchers WHERE 1=1";
      const params = [];
      if (status) {
        sql += " AND status = ?";
        params.push(status);
      }
      if (batchId) {
        sql += " AND batch_id = ?";
        params.push(batchId);
      }
      if (q) {
        sql += " AND (LOWER(code) LIKE ? OR LOWER(package_name) LIKE ?)";
        params.push(`%${q}%`, `%${q}%`);
      }
      sql += " ORDER BY created_at DESC LIMIT 300";

      const vouchers = db.prepare(sql).all(...params);
      const batches = db.prepare("SELECT * FROM voucher_batches ORDER BY created_at DESC LIMIT 30").all();
      return sendJson(response, 200, { vouchers, batches });
    }

    if (pathname === "/api/admin/vouchers/batch" && method === "POST") {
      const sess = requireStaff(request, response, "vouchers:write");
      if (!sess) return;
      const body = await readJson(request);
      try {
        const result = createVoucherBatch(db, {
          packageId: body.packageId,
          quantity: body.quantity || 1,
          batchName: body.batchName,
          staffId: sess.staff.id,
          routerId: body.routerId || null
        });
        logAudit(db, {
          actorType: "staff",
          actorId: sess.staff.id,
          actorName: sess.staff.username,
          action: "voucher.batch_created",
          targetType: "voucher_batch",
          targetId: result.batchId,
          details: { quantity: result.vouchers.length, batchName: result.batchName }
        });
        return sendJson(response, 201, result);
      } catch (err) {
        return sendJson(response, 400, { error: err.message });
      }
    }

    const voucherSellMatch = pathname.match(/^\/api\/admin\/vouchers\/([^/]+)\/sell$/);
    if (voucherSellMatch && method === "POST") {
      const sess = requireStaff(request, response, "vouchers:write");
      if (!sess) return;
      const code = decodeURIComponent(voucherSellMatch[1]);
      const body = await readJson(request);
      try {
        const result = sellVoucher(db, {
          code,
          provider: ["cash", "bank", "mpesa_c2b"].includes(body.provider) ? body.provider : "cash",
          phone: body.phone || "",
          staffId: sess.staff.id
        });
        logAudit(db, {
          actorType: "staff",
          actorId: sess.staff.id,
          actorName: sess.staff.username,
          action: "voucher.sold",
          targetType: "voucher",
          targetId: result.voucher.id,
          details: { code: result.voucher.code, amount: result.voucher.price }
        });
        return sendJson(response, 200, result);
      } catch (err) {
        return sendJson(response, 400, { error: err.message });
      }
    }

    const voucherVoidMatch = pathname.match(/^\/api\/admin\/vouchers\/([^/]+)\/void$/);
    if (voucherVoidMatch && method === "POST") {
      const sess = requireStaff(request, response, "*");
      if (!sess) return;
      const code = decodeURIComponent(voucherVoidMatch[1]).toUpperCase();
      const v = db.prepare("SELECT * FROM vouchers WHERE code = ?").get(code);
      if (!v) return sendJson(response, 404, { error: "Voucher not found." });
      if (v.status !== "available") return sendJson(response, 400, { error: "Only available vouchers can be voided." });
      db.prepare("UPDATE vouchers SET status = 'void' WHERE id = ?").run(v.id);
      return sendJson(response, 200, { ok: true });
    }

    if (pathname === "/api/admin/vouchers/print" && method === "GET") {
      const sess = requireStaff(request, response, "vouchers:read");
      if (!sess) return;
      const batchId = url.searchParams.get("batchId");
      const limit = Math.min(100, Number(url.searchParams.get("limit") || 24));
      const rows = batchId
        ? db.prepare("SELECT * FROM vouchers WHERE batch_id = ? AND status = 'available' ORDER BY created_at ASC").all(batchId)
        : db.prepare("SELECT * FROM vouchers WHERE status = 'available' ORDER BY created_at DESC LIMIT ?").all(limit);

      const portalOrigin = `${hasTls ? "https" : "http"}://${request.headers.host}`;
      const cards = rows.map((v) => ({
        code: v.code,
        package_name: v.package_name,
        price: v.price,
        duration_seconds: v.duration_seconds,
        qrSvg: renderQrSvg(`${portalOrigin}/connect.html?voucher=${encodeURIComponent(v.code)}`, { size: 110, margin: 1 })
      }));
      return sendJson(response, 200, { currency: getSetting(db, "currency", "KES"), companyName: getSetting(db, "company_name", "Carltech"), cards });
    }

    // --- Customers ---
    if (pathname === "/api/admin/customers" && method === "GET") {
      const sess = requireStaff(request, response, "customers:read");
      if (!sess) return;
      const serviceType = url.searchParams.get("serviceType") || "";
      const status = url.searchParams.get("status") || "";
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();

      let sql = "SELECT * FROM customers WHERE 1=1";
      const params = [];
      if (serviceType) {
        sql += " AND service_type = ?";
        params.push(serviceType);
      }
      if (status) {
        sql += " AND status = ?";
        params.push(status);
      }
      if (q) {
        sql += " AND (LOWER(full_name) LIKE ? OR LOWER(phone) LIKE ? OR LOWER(username) LIKE ?)";
        params.push(`%${q}%`, `%${q}%`, `%${q}%`);
      }
      sql += " ORDER BY created_at DESC LIMIT 300";

      const rows = db.prepare(sql).all(...params);
      return sendJson(response, 200, { customers: rows.map(sanitizeCustomer) });
    }

    if (pathname === "/api/admin/customers" && method === "POST") {
      const sess = requireStaff(request, response, "customers:write");
      if (!sess) return;
      const body = await readJson(request);
      const fullName = String(body.name || body.fullName || "").trim();
      const phone = String(body.phone || "").trim();
      const email = String(body.email || "").trim();
      const username = String(body.username || "").trim().toLowerCase();
      const password = String(body.password || "");
      const serviceType = ["hotspot", "pppoe"].includes(body.serviceType) ? body.serviceType : "hotspot";
      const routerId = body.routerId || db.prepare("SELECT id FROM routers LIMIT 1").get()?.id || null;
      const pppoeIp = String(body.pppoeIp || "").trim();
      const macAddress = String(body.macAddress || "").trim();
      const autoRenew = body.autoRenew ? 1 : 0;
      const paymentMode = body.paymentMode || "none"; // 'none' | 'cash' | 'invoice'

      if (!fullName || fullName.length > 80 || !phone || phone.length > 30) {
        return sendJson(response, 400, { error: "Enter a customer name and phone number within the allowed lengths." });
      }
      if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
        return sendJson(response, 400, { error: "Username must be 3–32 letters, numbers, dots, underscores, or hyphens." });
      }
      if (password.length < 8 || password.length > 128) {
        return sendJson(response, 400, { error: "Choose a customer password between 8 and 128 characters." });
      }

      const pkg = body.packageId
        ? db.prepare("SELECT * FROM packages WHERE id = ?").get(body.packageId)
        : db.prepare("SELECT * FROM packages WHERE name = ?").get(String(body.plan || ""));
      if (!pkg) {
        return sendJson(response, 400, { error: "Choose an available Wi-Fi / PPPoE package." });
      }
      if (db.prepare("SELECT id FROM customers WHERE username = ?").get(username)) {
        return sendJson(response, 409, { error: "That username is already in use." });
      }

      const { salt, passwordHash } = hashPassword(password);
      const id = newId("cust");
      const now = new Date();
      const nowIso = now.toISOString();
      const expiresAt = computeExpiryIso(now, pkg.duration_value, pkg.duration_unit);
      const effectiveService = body.serviceType ? serviceType : pkg.service_type;

      db.prepare(
        `INSERT INTO customers
         (id, full_name, phone, email, username, salt, password_hash, service_type, package_id, router_id, pppoe_ip, mac_address, status, expires_at, data_used_mb, data_limit_mb, auto_renew, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, 0, ?, ?, ?, ?)`
      ).run(
        id,
        fullName,
        phone,
        email,
        username,
        salt,
        passwordHash,
        effectiveService,
        pkg.id,
        routerId,
        pppoeIp,
        macAddress,
        expiresAt,
        pkg.data_limit_mb,
        autoRenew,
        nowIso,
        nowIso
      );

      if (routerId) {
        const router = db.prepare("SELECT * FROM routers WHERE id = ?").get(routerId);
        if (router) {
          await provisionRouterUser(router, masterKey, {
            serviceType: effectiveService,
            username,
            password,
            profile: pkg.router_profile,
            limitUptime: `${durationToSeconds(pkg.duration_value, pkg.duration_unit)}s`,
            limitBytesTotal: pkg.data_limit_mb ? pkg.data_limit_mb * 1024 * 1024 : 0,
            comment: `Carltech: ${fullName}`
          }).catch(() => { });
        }
      }

      if (paymentMode === "cash" && pkg.price > 0) {
        const inv = createInvoiceForCustomer(db, {
          customerId: id,
          packageId: pkg.id,
          description: `Initial ${pkg.name} activation`,
          staffId: sess.staff.id
        });
        await applyPaymentToInvoice(db, masterKey, {
          invoiceId: inv.id,
          amount: inv.total_amount,
          provider: "cash",
          phone,
          staffId: sess.staff.id
        });
      } else if (paymentMode === "invoice" && pkg.price > 0) {
        createInvoiceForCustomer(db, {
          customerId: id,
          packageId: pkg.id,
          description: `${pkg.name} subscription`,
          staffId: sess.staff.id
        });
      }

      logAudit(db, {
        actorType: "staff",
        actorId: sess.staff.id,
        actorName: sess.staff.username,
        action: "customer.created",
        targetType: "customer",
        targetId: id,
        details: { username, serviceType: effectiveService, package: pkg.name }
      });

      return sendJson(response, 201, { customer: sanitizeCustomer(db.prepare("SELECT * FROM customers WHERE id = ?").get(id)) });
    }

    const custMatch = pathname.match(/^\/api\/admin\/customers\/([^/]+)$/);
    if (custMatch && method === "PATCH") {
      const sess = requireStaff(request, response, "customers:write");
      if (!sess) return;
      const custId = decodeURIComponent(custMatch[1]);
      const existing = db.prepare("SELECT * FROM customers WHERE id = ?").get(custId);
      if (!existing) return sendJson(response, 404, { error: "Customer not found." });

      const body = await readJson(request);
      const status = ["active", "suspended", "expired"].includes(body.status) ? body.status : existing.status;
      const packageId = body.packageId ?? existing.package_id;
      const routerId = body.routerId !== undefined ? body.routerId : existing.router_id;
      const pppoeIp = body.pppoeIp !== undefined ? String(body.pppoeIp).trim() : existing.pppoe_ip;
      const notes = body.notes !== undefined ? String(body.notes).slice(0, 500) : existing.notes;
      const nowIso = new Date().toISOString();

      let salt = existing.salt;
      let passwordHash = existing.password_hash;
      if (body.password && String(body.password).length >= 8) {
        const hashed = hashPassword(String(body.password));
        salt = hashed.salt;
        passwordHash = hashed.passwordHash;
      }

      db.prepare(
        `UPDATE customers SET status = ?, package_id = ?, router_id = ?, pppoe_ip = ?, notes = ?, salt = ?, password_hash = ?, updated_at = ? WHERE id = ?`
      ).run(status, packageId, routerId || null, pppoeIp, notes, salt, passwordHash, nowIso, custId);

      if (status === "suspended" && existing.router_id) {
        const router = db.prepare("SELECT * FROM routers WHERE id = ?").get(existing.router_id);
        if (router) {
          await disconnectRouterUser(router, masterKey, { username: existing.username, serviceType: existing.service_type }).catch(() => { });
          db.prepare("UPDATE live_sessions SET active = 0 WHERE customer_id = ?").run(custId);
        }
      }

      logAudit(db, { actorType: "staff", actorId: sess.staff.id, actorName: sess.staff.username, action: "customer.updated", targetType: "customer", targetId: custId, details: { status } });
      return sendJson(response, 200, { customer: sanitizeCustomer(db.prepare("SELECT * FROM customers WHERE id = ?").get(custId)) });
    }

    const custRenewMatch = pathname.match(/^\/api\/admin\/customers\/([^/]+)\/renew$/);
    if (custRenewMatch && method === "POST") {
      const sess = requireStaff(request, response, "customers:write");
      if (!sess) return;
      const custId = decodeURIComponent(custRenewMatch[1]);
      const customer = db.prepare("SELECT * FROM customers WHERE id = ?").get(custId);
      if (!customer) return sendJson(response, 404, { error: "Customer not found." });

      const body = await readJson(request);
      const packageId = body.packageId || customer.package_id;
      const pkg = db.prepare("SELECT * FROM packages WHERE id = ?").get(packageId);
      if (!pkg) return sendJson(response, 400, { error: "Package not found." });

      const provider = ["cash", "mpesa_c2b", "bank"].includes(body.provider) ? body.provider : "cash";
      const inv = createInvoiceForCustomer(db, {
        customerId: customer.id,
        packageId: pkg.id,
        description: `Renewal: ${pkg.name}`,
        staffId: sess.staff.id
      });
      const result = await applyPaymentToInvoice(db, masterKey, {
        invoiceId: inv.id,
        amount: inv.total_amount,
        provider,
        phone: customer.phone,
        mpesaReceipt: body.mpesaReceipt || "",
        staffId: sess.staff.id
      });

      logAudit(db, { actorType: "staff", actorId: sess.staff.id, actorName: sess.staff.username, action: "customer.renewed", targetType: "customer", targetId: custId, details: { package: pkg.name, amount: inv.total_amount } });
      return sendJson(response, 200, {
        customer: sanitizeCustomer(db.prepare("SELECT * FROM customers WHERE id = ?").get(custId)),
        invoice: result.invoice,
        transaction: result.transaction
      });
    }

    const custDevMatch = pathname.match(/^\/api\/admin\/customers\/([^/]+)\/devices$/);
    if (custDevMatch && method === "POST") {
      const sess = requireStaff(request, response, "customers:devices");
      if (!sess) return;
      const custId = decodeURIComponent(custDevMatch[1]);
      const customer = db.prepare("SELECT * FROM customers WHERE id = ?").get(custId);
      if (!customer) return sendJson(response, 404, { error: "Customer not found." });

      const body = await readJson(request);
      const deviceType = String(body.type || "Device").slice(0, 30);
      const deviceName = String(body.name || deviceType).trim().slice(0, 50);
      const macAddress = String(body.macAddress || "").trim().slice(0, 32);
      const devId = newId("dev");
      db.prepare(
        "INSERT INTO customer_devices (id, customer_id, device_type, device_name, mac_address, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).run(devId, custId, deviceType, deviceName, macAddress, new Date().toISOString());
      return sendJson(response, 201, { customer: sanitizeCustomer(db.prepare("SELECT * FROM customers WHERE id = ?").get(custId)) });
    }

    const custDevDelMatch = pathname.match(/^\/api\/admin\/customers\/([^/]+)\/devices\/([^/]+)$/);
    if (custDevDelMatch && method === "DELETE") {
      const sess = requireStaff(request, response, "customers:devices");
      if (!sess) return;
      const [, custId, devId] = custDevDelMatch.map(decodeURIComponent);
      db.prepare("DELETE FROM customer_devices WHERE id = ? AND customer_id = ?").run(devId, custId);
      return sendJson(response, 200, { ok: true });
    }

    // --- Invoices & Transactions ---
    if (pathname === "/api/admin/invoices" && method === "GET") {
      const sess = requireStaff(request, response, "billing:read");
      if (!sess) return;
      const status = url.searchParams.get("status") || "";
      let sql = `
        SELECT i.*, c.full_name AS customer_name, c.phone AS customer_phone, c.username AS customer_username
        FROM invoices i
        JOIN customers c ON c.id = i.customer_id
        WHERE 1=1
      `;
      const params = [];
      if (status) {
        sql += " AND i.status = ?";
        params.push(status);
      }
      sql += " ORDER BY i.created_at DESC LIMIT 300";
      return sendJson(response, 200, { invoices: db.prepare(sql).all(...params) });
    }

    if (pathname === "/api/admin/invoices" && method === "POST") {
      const sess = requireStaff(request, response, "billing:write");
      if (!sess) return;
      const body = await readJson(request);
      try {
        const invoice = createInvoiceForCustomer(db, {
          customerId: body.customerId,
          packageId: body.packageId,
          description: body.description,
          dueAt: body.dueAt,
          staffId: sess.staff.id
        });
        logAudit(db, { actorType: "staff", actorId: sess.staff.id, actorName: sess.staff.username, action: "invoice.created", targetType: "invoice", targetId: invoice.id });
        return sendJson(response, 201, { invoice });
      } catch (err) {
        return sendJson(response, 400, { error: err.message });
      }
    }

    const invPayMatch = pathname.match(/^\/api\/admin\/invoices\/([^/]+)\/pay$/);
    if (invPayMatch && method === "POST") {
      const sess = requireStaff(request, response, "billing:write");
      if (!sess) return;
      const invId = decodeURIComponent(invPayMatch[1]);
      const body = await readJson(request);
      try {
        const result = await applyPaymentToInvoice(db, masterKey, {
          invoiceId: invId,
          amount: body.amount,
          provider: ["cash", "mpesa_c2b", "bank"].includes(body.provider) ? body.provider : "cash",
          phone: body.phone || "",
          mpesaReceipt: body.mpesaReceipt || "",
          staffId: sess.staff.id
        });
        logAudit(db, { actorType: "staff", actorId: sess.staff.id, actorName: sess.staff.username, action: "invoice.paid", targetType: "invoice", targetId: invId, details: { amount: body.amount } });
        return sendJson(response, 200, result);
      } catch (err) {
        return sendJson(response, 400, { error: err.message });
      }
    }

    const invVoidMatch = pathname.match(/^\/api\/admin\/invoices\/([^/]+)\/void$/);
    if (invVoidMatch && method === "POST") {
      const sess = requireStaff(request, response, "*");
      if (!sess) return;
      const invId = decodeURIComponent(invVoidMatch[1]);
      db.prepare("UPDATE invoices SET status = 'void' WHERE id = ?").run(invId);
      return sendJson(response, 200, { ok: true });
    }

    if (pathname === "/api/admin/transactions" && method === "GET") {
      const sess = requireStaff(request, response, "billing:read");
      if (!sess) return;
      const rows = db
        .prepare(
          `SELECT t.*, c.full_name AS customer_name, v.code AS voucher_code, p.name AS package_name
           FROM transactions t
           LEFT JOIN customers c ON c.id = t.customer_id
           LEFT JOIN vouchers v ON v.id = t.voucher_id
           LEFT JOIN packages p ON p.id = t.package_id
           ORDER BY t.created_at DESC LIMIT 300`
        )
        .all();
      return sendJson(response, 200, { transactions: rows });
    }

    if (pathname === "/api/admin/billing/run-cycle" && method === "POST") {
      const sess = requireStaff(request, response, "billing:write");
      if (!sess) return;
      const summary = await runBillingCycle(db, masterKey);
      logAudit(db, { actorType: "staff", actorId: sess.staff.id, actorName: sess.staff.username, action: "billing.cycle_run", details: summary });
      return sendJson(response, 200, summary);
    }

    if (pathname === "/api/admin/reminders" && method === "GET") {
      const sess = requireStaff(request, response, "billing:read");
      if (!sess) return;
      const rows = db
        .prepare(
          `SELECT r.*, c.full_name AS customer_name, c.phone AS customer_phone
           FROM reminders r
           JOIN customers c ON c.id = r.customer_id
           ORDER BY r.created_at DESC LIMIT 100`
        )
        .all();
      return sendJson(response, 200, { reminders: rows });
    }

    const remSendMatch = pathname.match(/^\/api\/admin\/reminders\/([^/]+)\/mark-sent$/);
    if (remSendMatch && method === "POST") {
      const sess = requireStaff(request, response, "reminders:write");
      if (!sess) return;
      const remId = decodeURIComponent(remSendMatch[1]);
      db.prepare("UPDATE reminders SET status = 'sent', sent_at = ? WHERE id = ?").run(new Date().toISOString(), remId);
      return sendJson(response, 200, { ok: true });
    }

    // --- Routers & Live Sessions ---
    if (pathname === "/api/admin/routers" && method === "GET") {
      const sess = requireStaff(request, response, "routers:read");
      if (!sess) return;
      return sendJson(response, 200, { routers: db.prepare("SELECT * FROM routers ORDER BY created_at DESC").all().map(sanitizeRouter) });
    }

    if (pathname === "/api/admin/routers" && method === "POST") {
      const sess = requireStaff(request, response, "routers:write");
      if (!sess) return;
      const body = await readJson(request);
      const name = String(body.name || "").trim();
      const host = String(body.host || "").trim();
      const port = Number(body.port || (body.apiType === "api" ? 8728 : 443));
      const apiType = ["rest", "api", "mock"].includes(body.apiType) ? body.apiType : "rest";
      const useTls = body.useTls !== false ? 1 : 0;
      const username = String(body.username || "admin").trim();
      const secretEnc = body.password ? encryptSecret(String(body.password), masterKey) : "";
      const hotspotProfile = String(body.hotspotProfile || "ct-hotspot").trim();
      const pppoeProfile = String(body.pppoeProfile || "ct-pppoe").trim();
      const location = String(body.location || "").trim();

      if (!name || !host) return sendJson(response, 400, { error: "Router name and host/IP are required." });

      const id = newId("rtr");
      db.prepare(
        `INSERT INTO routers (id, name, host, port, api_type, use_tls, username, secret_enc, hotspot_profile, pppoe_profile, location, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?)`
      ).run(id, name, host, port, apiType, useTls, username, secretEnc, hotspotProfile, pppoeProfile, location, new Date().toISOString());
      logAudit(db, { actorType: "staff", actorId: sess.staff.id, actorName: sess.staff.username, action: "router.added", targetType: "router", targetId: id, details: { name, host, apiType } });
      return sendJson(response, 201, { router: sanitizeRouter(db.prepare("SELECT * FROM routers WHERE id = ?").get(id)) });
    }

    const rtrMatch = pathname.match(/^\/api\/admin\/routers\/([^/]+)$/);
    if (rtrMatch && method === "DELETE") {
      const sess = requireStaff(request, response, "*");
      if (!sess) return;
      const id = decodeURIComponent(rtrMatch[1]);
      db.prepare("DELETE FROM routers WHERE id = ?").run(id);
      return sendJson(response, 200, { ok: true });
    }

    const rtrTestMatch = pathname.match(/^\/api\/admin\/routers\/([^/]+)\/test$/);
    if (rtrTestMatch && method === "POST") {
      const sess = requireStaff(request, response, "routers:write");
      if (!sess) return;
      const id = decodeURIComponent(rtrTestMatch[1]);
      const router = db.prepare("SELECT * FROM routers WHERE id = ?").get(id);
      if (!router) return sendJson(response, 404, { error: "Router not found." });
      try {
        const info = await testRouterConnection(router, masterKey);
        db.prepare("UPDATE routers SET status = 'online', last_sync_at = ?, last_error = '' WHERE id = ?").run(new Date().toISOString(), id);
        return sendJson(response, 200, info);
      } catch (err) {
        db.prepare("UPDATE routers SET status = 'offline', last_error = ? WHERE id = ?").run(err.message, id);
        return sendJson(response, 502, { error: err.message });
      }
    }

    const rtrSyncMatch = pathname.match(/^\/api\/admin\/routers\/([^/]+)\/sync$/);
    if (rtrSyncMatch && method === "POST") {
      const sess = requireStaff(request, response, "sessions:write");
      if (!sess) return;
      const id = decodeURIComponent(rtrSyncMatch[1]);
      const router = db.prepare("SELECT * FROM routers WHERE id = ?").get(id);
      if (!router) return sendJson(response, 404, { error: "Router not found." });

      const nowIso = new Date().toISOString();
      if (router.api_type === "mock") {
        // Refresh simulated active sessions for active customers on this router
        const activeCustomers = db.prepare("SELECT * FROM customers WHERE status = 'active' AND (router_id = ? OR router_id IS NULL) LIMIT 10").all(id);
        for (const c of activeCustomers) {
          const existing = db.prepare("SELECT id FROM live_sessions WHERE customer_id = ? AND active = 1").get(c.id);
          if (existing) {
            db.prepare("UPDATE live_sessions SET uptime_seconds = uptime_seconds + 60, bytes_in = bytes_in + 5242880, bytes_out = bytes_out + 1048576, last_seen_at = ? WHERE id = ?").run(nowIso, existing.id);
          }
        }
        db.prepare("UPDATE routers SET status = 'online', last_sync_at = ?, last_error = '' WHERE id = ?").run(nowIso, id);
        return sendJson(response, 200, { ok: true, synced: activeCustomers.length });
      }

      try {
        const activeList = await fetchActiveRouterSessions(router, masterKey);
        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare("UPDATE live_sessions SET active = 0 WHERE router_id = ?").run(id);
          for (const item of activeList || []) {
            const cust = db.prepare("SELECT id FROM customers WHERE username = ?").get(item.username);
            db.prepare(
              `INSERT INTO live_sessions (id, router_id, customer_id, username, service_type, ip_address, mac_address, uptime_seconds, bytes_in, bytes_out, session_source, started_at, last_seen_at, active)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'mikrotik', ?, ?, 1)`
            ).run(newId("ses"), id, cust ? cust.id : null, item.username, item.serviceType, item.ipAddress, item.macAddress, 0, item.bytesIn, item.bytesOut, nowIso, nowIso);
          }
          db.prepare("UPDATE routers SET status = 'online', last_sync_at = ?, last_error = '' WHERE id = ?").run(nowIso, id);
          db.exec("COMMIT");
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
        return sendJson(response, 200, { ok: true, synced: (activeList || []).length });
      } catch (err) {
        db.prepare("UPDATE routers SET status = 'offline', last_error = ? WHERE id = ?").run(err.message, id);
        return sendJson(response, 502, { error: err.message });
      }
    }

    const rtrScriptMatch = pathname.match(/^\/api\/admin\/routers\/([^/]+)\/script$/);
    if (rtrScriptMatch && method === "GET") {
      const sess = requireStaff(request, response, "routers:read");
      if (!sess) return;
      const router = db.prepare("SELECT * FROM routers WHERE id = ?").get(decodeURIComponent(rtrScriptMatch[1]));
      if (!router) return sendJson(response, 404, { error: "Router not found." });
      const origin = `${hasTls ? "https" : "http"}://${request.headers.host || "127.0.0.1:3000"}`;
      return sendJson(response, 200, { script: generateRouterOsScript({ router, billingHost: origin }) });
    }

    if (pathname === "/api/admin/sessions" && method === "GET") {
      const sess = requireStaff(request, response, "sessions:read");
      if (!sess) return;
      const rows = db
        .prepare(
          `SELECT s.*, c.full_name AS customer_name, c.expires_at AS customer_expires_at, r.name AS router_name
           FROM live_sessions s
           LEFT JOIN customers c ON c.id = s.customer_id
           LEFT JOIN routers r ON r.id = s.router_id
           WHERE s.active = 1
           ORDER BY s.started_at DESC`
        )
        .all();
      return sendJson(response, 200, { sessions: rows });
    }

    const sesDiscMatch = pathname.match(/^\/api\/admin\/sessions\/([^/]+)\/disconnect$/);
    if (sesDiscMatch && method === "POST") {
      const sess = requireStaff(request, response, "sessions:write");
      if (!sess) return;
      const sesId = decodeURIComponent(sesDiscMatch[1]);
      const live = db.prepare("SELECT * FROM live_sessions WHERE id = ?").get(sesId);
      if (!live) return sendJson(response, 404, { error: "Session not found." });
      if (live.router_id) {
        const router = db.prepare("SELECT * FROM routers WHERE id = ?").get(live.router_id);
        if (router) {
          await disconnectRouterUser(router, masterKey, { username: live.username, serviceType: live.service_type }).catch(() => { });
        }
      }
      db.prepare("UPDATE live_sessions SET active = 0 WHERE id = ?").run(sesId);
      logAudit(db, { actorType: "staff", actorId: sess.staff.id, actorName: sess.staff.username, action: "session.disconnected", targetType: "session", targetId: sesId, details: { username: live.username } });
      return sendJson(response, 200, { ok: true });
    }

    // --- Staff Management ---
    if (pathname === "/api/admin/staff" && method === "GET") {
      const sess = requireStaff(request, response, "*");
      if (!sess) return;
      const staff = db.prepare("SELECT id, username, full_name, role, active, created_at, last_login_at FROM staff_users ORDER BY created_at ASC").all();
      return sendJson(response, 200, { staff });
    }

    if (pathname === "/api/admin/staff" && method === "POST") {
      const sess = requireStaff(request, response, "*");
      if (!sess) return;
      const body = await readJson(request);
      const username = String(body.username || "").trim().toLowerCase();
      const fullName = String(body.fullName || "").trim().slice(0, 80);
      const role = ["admin", "cashier", "technician"].includes(body.role) ? body.role : "cashier";
      const password = String(body.password || "");
      if (!/^[a-z0-9._-]{3,32}$/.test(username) || !fullName || password.length < 10) {
        return sendJson(response, 400, { error: "Provide a valid username, full name, and password (min 10 chars)." });
      }
      if (db.prepare("SELECT id FROM staff_users WHERE username = ?").get(username)) {
        return sendJson(response, 409, { error: "That staff username already exists." });
      }
      const { salt, passwordHash } = hashPassword(password);
      const id = newId("stf");
      db.prepare(
        "INSERT INTO staff_users (id, username, full_name, role, salt, password_hash, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)"
      ).run(id, username, fullName, role, salt, passwordHash, new Date().toISOString());
      logAudit(db, { actorType: "staff", actorId: sess.staff.id, actorName: sess.staff.username, action: "staff.created", targetType: "staff", targetId: id, details: { username, role } });
      return sendJson(response, 201, { staff: { id, username, full_name: fullName, role, active: 1 } });
    }

    const staffPatchMatch = pathname.match(/^\/api\/admin\/staff\/([^/]+)$/);
    if (staffPatchMatch && method === "PATCH") {
      const sess = requireStaff(request, response, "*");
      if (!sess) return;
      const targetId = decodeURIComponent(staffPatchMatch[1]);
      const existing = db.prepare("SELECT * FROM staff_users WHERE id = ?").get(targetId);
      if (!existing) return sendJson(response, 404, { error: "Staff user not found." });
      const body = await readJson(request);
      const nextActive = body.active !== undefined ? (body.active ? 1 : 0) : existing.active;
      const nextRole = ["admin", "cashier", "technician"].includes(body.role) ? body.role : existing.role;
      if (targetId === sess.staff.id && !nextActive) {
        return sendJson(response, 400, { error: "You cannot deactivate your own active admin account." });
      }
      db.prepare("UPDATE staff_users SET active = ?, role = ? WHERE id = ?").run(nextActive, nextRole, targetId);
      if (!nextActive) db.prepare("DELETE FROM staff_sessions WHERE staff_id = ?").run(targetId);
      return sendJson(response, 200, { ok: true });
    }

    // --- Shift Reconciliation ---
    if (pathname === "/api/admin/shifts" && method === "GET") {
      const sess = requireStaff(request, response, "shifts:own");
      if (!sess) return;
      const shifts = sess.staff.role === "admin"
        ? db.prepare("SELECT s.*, u.username, u.full_name FROM shift_reconciliations s JOIN staff_users u ON u.id = s.staff_id ORDER BY s.opened_at DESC LIMIT 50").all()
        : db.prepare("SELECT s.*, u.username, u.full_name FROM shift_reconciliations s JOIN staff_users u ON u.id = s.staff_id WHERE s.staff_id = ? ORDER BY s.opened_at DESC LIMIT 20").all(sess.staff.id);
      return sendJson(response, 200, { shifts });
    }

    if (pathname === "/api/admin/shifts/open" && method === "POST") {
      const sess = requireStaff(request, response, "shifts:own");
      if (!sess) return;
      const alreadyOpen = db.prepare("SELECT id FROM shift_reconciliations WHERE staff_id = ? AND status = 'open'").get(sess.staff.id);
      if (alreadyOpen) return sendJson(response, 409, { error: "You already have an open shift." });
      const body = await readJson(request);
      const openingCash = Math.max(0, Number(body.openingCash || 0));
      const id = newId("shf");
      db.prepare(
        "INSERT INTO shift_reconciliations (id, staff_id, opened_at, opening_cash, expected_cash, status) VALUES (?, ?, ?, ?, ?, 'open')"
      ).run(id, sess.staff.id, new Date().toISOString(), openingCash, openingCash);
      return sendJson(response, 201, { shift: db.prepare("SELECT * FROM shift_reconciliations WHERE id = ?").get(id) });
    }

    const shiftCloseMatch = pathname.match(/^\/api\/admin\/shifts\/([^/]+)\/close$/);
    if (shiftCloseMatch && method === "POST") {
      const sess = requireStaff(request, response, "shifts:own");
      if (!sess) return;
      const shiftId = decodeURIComponent(shiftCloseMatch[1]);
      const shift = db.prepare("SELECT * FROM shift_reconciliations WHERE id = ?").get(shiftId);
      if (!shift || shift.status !== "open") return sendJson(response, 404, { error: "Open shift not found." });
      if (shift.staff_id !== sess.staff.id && sess.staff.role !== "admin") {
        return sendJson(response, 403, { error: "Forbidden." });
      }
      const body = await readJson(request);
      const countedCash = Math.max(0, Number(body.countedCash || 0));
      const notes = String(body.notes || "").slice(0, 300);

      const cashTotal = db
        .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE staff_id = ? AND provider = 'cash' AND status = 'completed' AND created_at >= ?")
        .get(shift.staff_id, shift.opened_at).total;
      const mpesaTotal = db
        .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE staff_id = ? AND provider IN ('mpesa_stk', 'mpesa_c2b') AND status = 'completed' AND created_at >= ?")
        .get(shift.staff_id, shift.opened_at).total;
      const voucherCount = db
        .prepare("SELECT COUNT(*) AS count FROM vouchers WHERE sold_by_staff_id = ? AND sold_at >= ?")
        .get(shift.staff_id, shift.opened_at).count;

      const expectedCash = Number(shift.opening_cash || 0) + Number(cashTotal || 0);
      const nowIso = new Date().toISOString();
      db.prepare(
        "UPDATE shift_reconciliations SET closed_at = ?, expected_cash = ?, counted_cash = ?, mpesa_total = ?, voucher_count = ?, notes = ?, status = 'closed' WHERE id = ?"
      ).run(nowIso, expectedCash, countedCash, mpesaTotal, voucherCount, notes, shiftId);

      logAudit(db, {
        actorType: "staff",
        actorId: sess.staff.id,
        actorName: sess.staff.username,
        action: "shift.closed",
        targetType: "shift",
        targetId: shiftId,
        details: { expectedCash, countedCash, variance: countedCash - expectedCash }
      });
      return sendJson(response, 200, { shift: db.prepare("SELECT * FROM shift_reconciliations WHERE id = ?").get(shiftId) });
    }

    // --- Audit Logs & CSV Reports ---
    if (pathname === "/api/admin/audit-logs" && method === "GET") {
      const sess = requireStaff(request, response, "audit:read");
      if (!sess) return;
      const logs = db.prepare("SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 150").all();
      return sendJson(response, 200, { logs });
    }

    if (pathname === "/api/admin/reports/export" && method === "GET") {
      const sess = requireStaff(request, response, "reports:read");
      if (!sess) return;
      const type = url.searchParams.get("type") || "transactions";
      let rows = [];
      if (type === "vouchers") {
        rows = [["Code", "Package", "Price", "Status", "Created At", "Sold At", "Redeemed At"]];
        for (const v of db.prepare("SELECT * FROM vouchers ORDER BY created_at DESC").all()) {
          rows.push([v.code, v.package_name, v.price, v.status, v.created_at, v.sold_at || "", v.redeemed_at || ""]);
        }
      } else if (type === "customers") {
        rows = [["Name", "Phone", "Username", "Service Type", "Status", "Expires At", "Created At"]];
        for (const c of db.prepare("SELECT * FROM customers ORDER BY created_at DESC").all()) {
          rows.push([c.full_name, c.phone, c.username, c.service_type, c.status, c.expires_at || "", c.created_at]);
        }
      } else if (type === "/invoices" || type === "invoices") {
        rows = [["Invoice #", "Description", "Total", "Paid", "Status", "Due At", "Created At"]];
        for (const i of db.prepare("SELECT * FROM invoices ORDER BY created_at DESC").all()) {
          rows.push([i.invoice_number, i.description, i.total_amount, i.amount_paid, i.status, i.due_at, i.created_at]);
        }
      } else {
        rows = [["Reference", "Provider", "Purpose", "Phone", "Amount", "Currency", "M-PESA Receipt", "Status", "Created At"]];
        for (const t of db.prepare("SELECT * FROM transactions ORDER BY created_at DESC").all()) {
          rows.push([t.reference, t.provider, t.purpose, t.phone, t.amount, t.currency, t.mpesa_receipt || "", t.status, t.created_at]);
        }
      }
      const csv = rows
        .map((r) => r.map((v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`).join(","))
        .join("\r\n");
      response.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="carltech-${type}-report.csv"`,
        "Cache-Control": "no-store"
      });
      return response.end(csv);
    }

    // --- M-PESA Daraja & Simulator Endpoints ---
    if (pathname === "/api/admin/mpesa/stk" && method === "POST") {
      const sess = requireStaff(request, response, "billing:write");
      if (!sess) return;
      const body = await readJson(request);
      try {
        const pkg = body.packageId ? db.prepare("SELECT * FROM packages WHERE id = ?").get(body.packageId) : null;
        const inv = body.invoiceId ? db.prepare("SELECT * FROM invoices WHERE id = ?").get(body.invoiceId) : null;
        const amount = body.amount || (inv ? inv.total_amount - inv.amount_paid : pkg?.price);
        const stk = await initiateStkPush({
          db,
          masterKey,
          phone: body.phone,
          amount,
          accountReference: inv ? inv.invoice_number : pkg ? pkg.name : "CARLTECH",
          description: body.purpose || "Wi-Fi Billing"
        });
        const txnId = newId("txn");
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO transactions (id, reference, provider, purpose, customer_id, invoice_id, package_id, phone, amount, currency, status, checkout_request_id, merchant_request_id, result_desc, staff_id, created_at)
           VALUES (?, ?, 'mpesa_stk', ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`
        ).run(
          txnId,
          makeTxnReference(),
          inv ? "invoice_payment" : body.customerId ? "topup" : "voucher_sale",
          body.customerId || (inv ? inv.customer_id : null),
          inv ? inv.id : null,
          pkg ? pkg.id : inv ? inv.package_id : null,
          stk.phone,
          stk.amount,
          getSetting(db, "currency", "KES"),
          stk.checkoutRequestId,
          stk.merchantRequestId,
          stk.customerMessage,
          sess.staff.id,
          now
        );
        return sendJson(response, 200, { transactionId: txnId, ...stk });
      } catch (err) {
        return sendJson(response, 400, { error: err.message });
      }
    }

    if (pathname === "/api/mpesa/callback" && method === "POST") {
      const body = await readJson(request);
      const parsed = parseStkCallback(body);
      if (!parsed) return sendJson(response, 400, { ResultCode: 1, ResultDesc: "Invalid callback payload" });
      await completeMpesaTransaction(db, masterKey, parsed);
      return sendJson(response, 200, { ResultCode: 0, ResultDesc: "Accepted" });
    }

    if (pathname === "/api/mpesa/c2b/confirmation" && method === "POST") {
      const body = await readJson(request);
      const transId = String(body.TransID || "").trim();
      const amount = Number(body.TransAmount || 0);
      const phone = String(body.MSISDN || "");
      const billRef = String(body.BillRefNumber || "").trim();
      if (!transId || amount <= 0) return sendJson(response, 400, { ResultCode: 1, ResultDesc: "Invalid C2B payload" });

      const inv = db.prepare("SELECT * FROM invoices WHERE invoice_number = ?").get(billRef);
      if (inv) {
        await applyPaymentToInvoice(db, masterKey, {
          invoiceId: inv.id,
          amount,
          provider: "mpesa_c2b",
          phone,
          mpesaReceipt: transId
        });
      } else {
        const cust = db.prepare("SELECT * FROM customers WHERE username = ? OR phone = ?").get(billRef.toLowerCase(), phone);
        db.prepare(
          `INSERT INTO transactions (id, reference, provider, purpose, customer_id, phone, amount, currency, status, mpesa_receipt, result_desc, created_at, completed_at)
           VALUES (?, ?, 'mpesa_c2b', 'topup', ?, ?, ?, ?, 'completed', ?, ?, ?, ?)`
        ).run(newId("txn"), makeTxnReference(), cust ? cust.id : null, phone, amount, getSetting(db, "currency", "KES"), transId, `C2B Paybill ref: ${billRef}`, new Date().toISOString(), new Date().toISOString());
      }
      return sendJson(response, 200, { ResultCode: 0, ResultDesc: "Accepted" });
    }

    if (pathname === "/api/mpesa/simulate-callback" && method === "POST") {
      const body = await readJson(request);
      const mpesaCfg = getMpesaConfig(db, masterKey, false);
      if (mpesaCfg.mode !== "simulator") {
        return sendJson(response, 403, { error: "Simulated callbacks are only allowed in M-PESA simulator mode." });
      }
      const res = await completeMpesaTransaction(db, masterKey, {
        checkoutRequestId: String(body.checkoutRequestId || ""),
        resultCode: body.success === false ? 1032 : 0,
        resultDesc: body.success === false ? "Request cancelled by user (simulated)" : "The service request is processed successfully (simulated)."
      });
      if (!res) return sendJson(response, 404, { error: "Checkout request not found." });
      return sendJson(response, 200, res);
    }

    const mpesaStatusMatch = pathname.match(/^\/api\/mpesa\/status\/([^/]+)$/);
    if (mpesaStatusMatch && method === "GET") {
      const checkoutId = decodeURIComponent(mpesaStatusMatch[1]);
      const txn = db.prepare("SELECT * FROM transactions WHERE checkout_request_id = ?").get(checkoutId);
      if (!txn) return sendJson(response, 404, { error: "Transaction not found." });
      let metadata = {};
      try { metadata = JSON.parse(txn.metadata_json || "{}"); } catch { }
      return sendJson(response, 200, {
        status: txn.status,
        amount: txn.amount,
        mpesaReceipt: txn.mpesa_receipt,
        resultDesc: txn.result_desc,
        voucherCode: metadata.voucherCode || null
      });
    }

    // --- Customer Portal (/api/portal/*) ---
    if (pathname === "/api/portal/config" && method === "GET") {
      const sess = getCustomerSession(db, request);
      const mpesaCfg = getMpesaConfig(db, masterKey, false);
      const packages = db.prepare("SELECT id, name, service_type, duration_value, duration_unit, data_limit_mb, download_kbps, upload_kbps, shared_devices, price FROM packages WHERE active = 1 AND service_type = 'hotspot' ORDER BY price ASC").all();
      return sendJson(response, 200, {
        currency: getSetting(db, "currency", "KES"),
        companyName: getSetting(db, "company_name", "Carltech Software Company"),
        supportWhatsapp: getSetting(db, "support_whatsapp", ""),
        mpesaMode: mpesaCfg.mode,
        packages,
        authenticated: Boolean(sess),
        customer: sess ? sanitizeCustomer(sess.customer) : null
      });
    }

    if (pathname === "/api/portal/login" && method === "POST") {
      const ip = clientIp(request);
      if (!checkPortalLoginLimit(ip)) {
        return sendJson(response, 429, { error: "Too many sign-in attempts. Wait five minutes and try again." });
      }
      const body = await readJson(request);
      const username = String(body.username || "").trim().toLowerCase();
      const password = String(body.password || "");
      if (!/^[a-z0-9._-]{3,32}$/.test(username) || !password) {
        return sendJson(response, 401, { error: "Username or password is incorrect." });
      }
      const customer = db.prepare("SELECT * FROM customers WHERE username = ?").get(username);
      if (!customer || !verifyPassword(password, customer.salt, customer.password_hash)) {
        if (!customer) crypto.scryptSync(password, "carltech-customer-missing", 64);
        return sendJson(response, 401, { error: "Username or password is incorrect." });
      }
      if (customer.status === "suspended") {
        return sendJson(response, 403, { error: "Your account is suspended. Contact support or settle open invoices." });
      }

      // Record simulated/portal live session if router is mock or present
      const nowIso = new Date().toISOString();
      const router = customer.router_id ? db.prepare("SELECT * FROM routers WHERE id = ?").get(customer.router_id) : db.prepare("SELECT * FROM routers LIMIT 1").get();
      if (customer.status === "active") {
        const existingLive = db.prepare("SELECT id FROM live_sessions WHERE customer_id = ? AND active = 1").get(customer.id);
        if (!existingLive) {
          db.prepare(
            `INSERT INTO live_sessions (id, router_id, customer_id, username, service_type, ip_address, session_source, started_at, last_seen_at, active)
             VALUES (?, ?, ?, ?, ?, ?, 'portal', ?, ?, 1)`
          ).run(newId("ses"), router ? router.id : null, customer.id, customer.username, customer.service_type, ip, nowIso, nowIso);
        }
      }

      const { token } = createCustomerSession(db, customer.id);
      response.setHeader("Set-Cookie", buildCookieHeader("ct_portal_session", token, 24 * 3600 * 1000, hasTls));
      return sendJson(response, 200, {
        authenticated: true,
        wifiConnected: customer.status === "active" && (!customer.expires_at || new Date(customer.expires_at) > new Date()),
        customer: sanitizeCustomer(customer)
      });
    }

    if (pathname === "/api/portal/logout" && method === "POST") {
      const sess = getCustomerSession(db, request);
      if (sess) db.prepare("DELETE FROM customer_sessions WHERE token_hash = ?").run(sess.tokenHash);
      response.setHeader("Set-Cookie", buildCookieHeader("ct_portal_session", "", 0, hasTls, true));
      return sendJson(response, 200, { ok: true });
    }

    if (pathname === "/api/portal/me" && method === "GET") {
      const sess = getCustomerSession(db, request);
      if (!sess) return sendJson(response, 401, { error: "Sign in is required." });
      const cust = sanitizeCustomer(db.prepare("SELECT * FROM customers WHERE id = ?").get(sess.customer.id));
      const transactions = db
        .prepare("SELECT id, reference, provider, purpose, amount, currency, mpesa_receipt, status, created_at FROM transactions WHERE customer_id = ? ORDER BY created_at DESC LIMIT 10")
        .all(cust.id);
      const invoices = db
        .prepare("SELECT id, invoice_number, description, total_amount, amount_paid, status, due_at FROM invoices WHERE customer_id = ? ORDER BY created_at DESC LIMIT 10")
        .all(cust.id);
      return sendJson(response, 200, { customer: cust, transactions, invoices });
    }

    if (pathname === "/api/portal/redeem-voucher" && method === "POST") {
      const body = await readJson(request);
      const rawCode = String(body.code || "").trim().toUpperCase();
      if (!rawCode) return sendJson(response, 400, { error: "Enter a voucher code or M-PESA receipt code." });

      const ip = clientIp(request);
      const ensureLiveHotspotSession = (cust, voucherId = null) => {
        const existingLive = db.prepare("SELECT id FROM live_sessions WHERE customer_id = ? AND active = 1").get(cust.id);
        if (!existingLive) {
          const nowIso = new Date().toISOString();
          const router = cust.router_id
            ? db.prepare("SELECT id FROM routers WHERE id = ?").get(cust.router_id)
            : db.prepare("SELECT id FROM routers LIMIT 1").get();
          db.prepare(
            `INSERT INTO live_sessions (id, router_id, customer_id, voucher_id, username, service_type, ip_address, session_source, started_at, last_seen_at, active)
             VALUES (?, ?, ?, ?, ?, 'hotspot', ?, 'portal', ?, ?, 1)`
          ).run(newId("ses"), router ? router.id : null, cust.id, voucherId, cust.username, ip, nowIso, nowIso);
        }
      };

      // Check if input is an M-PESA SMS receipt number (e.g., SJK99XYZ / CTM...)
      let voucher = db.prepare("SELECT * FROM vouchers WHERE code = ?").get(rawCode);
      if (!voucher) {
        const mpesaTxn = db
          .prepare("SELECT * FROM transactions WHERE UPPER(mpesa_receipt) = ? AND status = 'completed' ORDER BY created_at DESC LIMIT 1")
          .get(rawCode);
        if (mpesaTxn && mpesaTxn.voucher_id) {
          voucher = db.prepare("SELECT * FROM vouchers WHERE id = ?").get(mpesaTxn.voucher_id);
        } else if (mpesaTxn && mpesaTxn.customer_id) {
          const cust = db.prepare("SELECT * FROM customers WHERE id = ?").get(mpesaTxn.customer_id);
          if (cust && cust.status === "active" && (!cust.expires_at || new Date(cust.expires_at) > new Date())) {
            ensureLiveHotspotSession(cust);
            const { token } = createCustomerSession(db, cust.id);
            response.setHeader("Set-Cookie", buildCookieHeader("ct_portal_session", token, 24 * 3600 * 1000, hasTls));
            return sendJson(response, 200, {
              ok: true,
              authenticated: true,
              reconnected: true,
              message: `Reconnected with M-PESA receipt ${rawCode}!`,
              customer: sanitizeCustomer(cust)
            });
          }
        }
      }

      if (!voucher) {
        return sendJson(response, 404, { error: "Voucher or M-PESA receipt code not found. Check the code and try again." });
      }

      let sess = getCustomerSession(db, request);
      try {
        if (sess) {
          const result = await redeemVoucherForCustomer(db, masterKey, { code: voucher.code, customerId: sess.customer.id });
          ensureLiveHotspotSession(result.customer, result.voucher.id);
          return sendJson(response, 200, {
            ok: true,
            message: `Voucher ${result.voucher.code} redeemed! Time extended.`,
            customer: sanitizeCustomer(result.customer)
          });
        }

        // Reconnect an already-redeemed voucher if its session still has time left!
        if (voucher.status === "redeemed" && voucher.redeemed_by_customer_id) {
          const activeCust = db.prepare("SELECT * FROM customers WHERE id = ?").get(voucher.redeemed_by_customer_id);
          if (activeCust && activeCust.status === "active" && (!activeCust.expires_at || new Date(activeCust.expires_at) > new Date())) {
            ensureLiveHotspotSession(activeCust, voucher.id);
            const { token } = createCustomerSession(db, activeCust.id);
            response.setHeader("Set-Cookie", buildCookieHeader("ct_portal_session", token, 24 * 3600 * 1000, hasTls));
            return sendJson(response, 200, {
              ok: true,
              authenticated: true,
              reconnected: true,
              message: `Wi-Fi reconnected! Welcome back.`,
              customer: sanitizeCustomer(activeCust)
            });
          }
          return sendJson(response, 400, { error: "This Wi-Fi pass has expired. Tap a package above to buy a new pass." });
        }

        if (!["available", "sold"].includes(voucher.status)) {
          return sendJson(response, 400, { error: `Voucher ${voucher.code} is ${voucher.status}.` });
        }

        const guestUsername = `v_${voucher.code.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
        let guest = db.prepare("SELECT * FROM customers WHERE username = ?").get(guestUsername);
        if (!guest) {
          const { salt, passwordHash } = hashPassword(crypto.randomBytes(16).toString("hex"));
          const gid = newId("cust");
          const nowIso = new Date().toISOString();
          const router = db.prepare("SELECT id FROM routers LIMIT 1").get();
          db.prepare(
            `INSERT INTO customers (id, full_name, phone, username, salt, password_hash, service_type, package_id, router_id, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'hotspot', ?, ?, 'active', ?, ?)`
          ).run(gid, `Hotspot ${voucher.code}`, String(body.phone || "Hotspot Device"), guestUsername, salt, passwordHash, voucher.package_id, router ? router.id : null, nowIso, nowIso);
          guest = db.prepare("SELECT * FROM customers WHERE id = ?").get(gid);
        }

        const result = await redeemVoucherForCustomer(db, masterKey, { code: voucher.code, customerId: guest.id });
        ensureLiveHotspotSession(result.customer, result.voucher.id);
        const { token } = createCustomerSession(db, guest.id);
        response.setHeader("Set-Cookie", buildCookieHeader("ct_portal_session", token, 24 * 3600 * 1000, hasTls));
        return sendJson(response, 200, {
          ok: true,
          authenticated: true,
          message: `Wi-Fi pass ${voucher.code} activated! You are now online.`,
          customer: sanitizeCustomer(result.customer)
        });
      } catch (err) {
        return sendJson(response, 400, { error: err.message });
      }
    }

    if (pathname === "/api/portal/qr-generate" && method === "POST") {
      const sess = getCustomerSession(db, request);
      if (!sess) return sendJson(response, 401, { error: "Sign in to your customer account first to generate a TV QR code." });
      const token = crypto.randomBytes(16).toString("base64url");
      const pinCode = String(crypto.randomInt(100000, 999999));
      const expiresAt = Date.now() + 10 * 60 * 1000;
      db.prepare(
        "INSERT INTO qr_login_tokens (token, customer_id, pin_code, expires_at, created_at) VALUES (?, ?, ?, ?, ?)"
      ).run(token, sess.customer.id, pinCode, expiresAt, new Date().toISOString());

      const origin = `${hasTls ? "https" : "http"}://${request.headers.host || "127.0.0.1:3000"}`;
      const qrUrl = `${origin}/connect.html?qr=${encodeURIComponent(token)}`;
      const svg = renderQrSvg(qrUrl, { size: 190, margin: 2 });
      return sendJson(response, 200, { token, pinCode, qrUrl, svg, expiresAt });
    }

    if (pathname === "/api/portal/qr-redeem" && method === "POST") {
      const body = await readJson(request);
      const tokenVal = String(body.token || "").trim();
      const pinVal = String(body.pinCode || "").trim();
      const row = tokenVal
        ? db.prepare("SELECT * FROM qr_login_tokens WHERE token = ?").get(tokenVal)
        : db.prepare("SELECT * FROM qr_login_tokens WHERE pin_code = ? ORDER BY created_at DESC LIMIT 1").get(pinVal);

      if (!row || row.used_at || row.expires_at <= Date.now()) {
        return sendJson(response, 400, { error: "QR code or PIN is invalid or expired. Generate a fresh one." });
      }
      db.prepare("UPDATE qr_login_tokens SET used_at = ? WHERE token = ?").run(new Date().toISOString(), row.token);
      const customer = db.prepare("SELECT * FROM customers WHERE id = ?").get(row.customer_id);
      if (!customer) return sendJson(response, 404, { error: "Customer account not found." });

      const { token } = createCustomerSession(db, customer.id);
      response.setHeader("Set-Cookie", buildCookieHeader("ct_portal_session", token, 24 * 3600 * 1000, hasTls));
      return sendJson(response, 200, { authenticated: true, customer: sanitizeCustomer(customer) });
    }

    if (pathname === "/api/portal/mpesa/stk" && method === "POST") {
      const sess = getCustomerSession(db, request);
      const body = await readJson(request);
      const pkg = db.prepare("SELECT * FROM packages WHERE id = ? AND active = 1").get(body.packageId);
      if (!pkg) return sendJson(response, 400, { error: "Selected package is unavailable." });

      try {
        const purpose = sess ? "topup" : "voucher_sale";
        const stk = await initiateStkPush({
          db,
          masterKey,
          phone: body.phone || (sess ? sess.customer.phone : ""),
          amount: pkg.price,
          accountReference: sess ? sess.customer.username : pkg.name,
          description: pkg.name
        });
        const txnId = newId("txn");
        db.prepare(
          `INSERT INTO transactions (id, reference, provider, purpose, customer_id, package_id, phone, amount, currency, status, checkout_request_id, merchant_request_id, result_desc, created_at)
           VALUES (?, ?, 'mpesa_stk', ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
        ).run(
          txnId,
          makeTxnReference(),
          purpose,
          sess ? sess.customer.id : null,
          pkg.id,
          stk.phone,
          stk.amount,
          getSetting(db, "currency", "KES"),
          stk.checkoutRequestId,
          stk.merchantRequestId,
          stk.customerMessage,
          new Date().toISOString()
        );
        return sendJson(response, 200, { transactionId: txnId, ...stk });
      } catch (err) {
        return sendJson(response, 400, { error: err.message });
      }
    }

    if (pathname.startsWith("/api/")) {
      return sendJson(response, 404, { error: "API endpoint not found." });
    }

    // --- Static Files ---
    if (method !== "GET" && method !== "HEAD") {
      return sendText(response, 405, "Method not allowed.");
    }

    if (pathname === "/" || pathname === "/index.html") {
      const target = staffExists() && getStaffSession(db, request) ? "index.html" : "login.html";
      return serveStaticFile(root, target, response);
    }
    if (pathname === "/login.html") return serveStaticFile(root, "login.html", response);
    if (pathname === "/connect.html") return serveStaticFile(root, "connect.html", response);
    if (pathname === "/carltech-logo.jpeg") return serveStaticFile(root, "carltech-logo.jpeg", response);
    if (pathname.startsWith("/public/")) return serveStaticFile(root, pathname.slice(1), response);

    return sendText(response, 404, "Not found");
  }

  return {
    db,
    masterKey,
    bootstrapCode,
    handle,
    runBillingCycle: () => runBillingCycle(db, masterKey),
    close: () => db.close()
  };
}

if (require.main === module) {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || 3000);
  const certPath = process.env.TLS_CERT_FILE;
  const keyPath = process.env.TLS_KEY_FILE;
  const hasTls = Boolean(certPath && keyPath);
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";

  if (Boolean(certPath) !== Boolean(keyPath)) {
    throw new Error("Set both TLS_CERT_FILE and TLS_KEY_FILE, or neither.");
  }
  if (!isLoopback && !hasTls) {
    throw new Error("Network access requires HTTPS. Configure TLS_CERT_FILE and TLS_KEY_FILE first.");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be a valid TCP port.");
  }

  const app = createApp({ hasTls });
  const requestHandler = (req, res) => {
    app.handle(req, res).catch((error) => {
      console.error("Request failed:", error);
      if (!res.headersSent) sendJson(res, 500, { error: "The request could not be completed." });
      else res.destroy();
    });
  };

  const server = hasTls
    ? https.createServer({ cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }, requestHandler)
    : http.createServer(requestHandler);

  // Run automated billing & expiry cycle every 5 minutes
  const cycleTimer = setInterval(() => {
    app.runBillingCycle().catch((err) => console.error("Billing cycle failed:", err.message));
  }, 5 * 60 * 1000);
  cycleTimer.unref();

  server.listen(port, host, () => {
    const protocol = hasTls ? "https" : "http";
    console.log(`Carltech Wi-Fi Billing v2 listening at ${protocol}://${host}:${port}`);
    if (!hasTls) console.log("Local-only HTTP mode. Configure HTTPS before allowing hotspot clients to connect.");
  });

  function shutdown() {
    clearInterval(cycleTimer);
    server.close(() => {
      app.close();
      process.exit(0);
    });
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

module.exports = { createApp };
