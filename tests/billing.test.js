"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const { createApp } = require("../server");
const { initDatabase } = require("../src/db");
const { renderQrSvg, encodeQrMatrix } = require("../src/qr");
const { normalizeKenyanPhone, parseStkCallback } = require("../src/mpesa");

function startTestServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "carltech-test-"));
  const dbPath = path.join(tmpDir, "test.sqlite");
  const app = createApp({ dbPath, hasTls: false, silent: true, bootstrapCode: "TEST-SETUP-1234" });

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      app.handle(req, res).catch((err) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve({
        tmpDir,
        dbPath,
        app,
        server,
        baseUrl,
        async close() {
          await new Promise((r) => server.close(r));
          app.close();
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      });
    });
  });
}

function makeClient(baseUrl) {
  let cookieJar = {};

  function storeCookies(res) {
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const [pair] = c.split(";");
      const eq = pair.indexOf("=");
      if (eq > 0) {
        const name = pair.slice(0, eq).trim();
        const val = pair.slice(eq + 1).trim();
        if (!val) delete cookieJar[name];
        else cookieJar[name] = val;
      }
    }
  }

  function cookieHeader() {
    return Object.entries(cookieJar)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  async function req(method, urlPath, body) {
    const headers = { Origin: baseUrl };
    const cookie = cookieHeader();
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(baseUrl + urlPath, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    storeCookies(res);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { }
    return { status: res.status, json, text, headers: res.headers };
  }

  return {
    get: (p) => req("GET", p),
    post: (p, b) => req("POST", p, b),
    put: (p, b) => req("PUT", p, b),
    patch: (p, b) => req("PATCH", p, b),
    del: (p) => req("DELETE", p),
    clearCookies: () => { cookieJar = {}; }
  };
}

describe("Pure-JS QR & M-PESA Helpers", () => {
  it("generates valid ISO QR matrix and SVG", () => {
    const matrix = encodeQrMatrix("http://127.0.0.1:3000/connect.html?qr=abc123");
    assert.ok(matrix.size >= 25);
    // Top-left finder pattern center 3x3 dark check
    assert.equal(matrix.modules[3][3], 1);
    assert.equal(matrix.modules[0][0], 1);
    assert.equal(matrix.modules[1][1], 0);

    const svg = renderQrSvg("CT-ABCD12");
    assert.match(svg, /^<svg /);
    assert.match(svg, /<path d="M/);
  });

  it("normalizes Kenyan phone numbers and parses STK callback", () => {
    assert.equal(normalizeKenyanPhone("0712345678"), "254712345678");
    assert.equal(normalizeKenyanPhone("+254712345678"), "254712345678");
    assert.equal(normalizeKenyanPhone("0112345678"), "254112345678");
    assert.equal(normalizeKenyanPhone("12345"), null);

    const parsed = parseStkCallback({
      Body: {
        stkCallback: {
          MerchantRequestID: "MR1",
          CheckoutRequestID: "CR1",
          ResultCode: 0,
          ResultDesc: "Success",
          CallbackMetadata: {
            Item: [
              { Name: "Amount", Value: 50 },
              { Name: "MpesaReceiptNumber", Value: "SJK99XYZ" },
              { Name: "PhoneNumber", Value: 254712345678 }
            ]
          }
        }
      }
    });
    assert.equal(parsed.checkoutRequestId, "CR1");
    assert.equal(parsed.amount, 50);
    assert.equal(parsed.mpesaReceipt, "SJK99XYZ");
  });
});

describe("Legacy SQLite Migration", () => {
  it("migrates legacy app_state, administrators, and customer_accounts into normalized tables", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "carltech-mig-"));
    const dbPath = path.join(tmpDir, "legacy.sqlite");
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE app_state (id INTEGER PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE administrators (id INTEGER PRIMARY KEY, username TEXT NOT NULL, salt TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE TABLE customer_accounts (customer_id TEXT PRIMARY KEY, username TEXT NOT NULL, salt TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = crypto.scryptSync("AdminPass12345", salt, 64).toString("hex");
    legacyDb.prepare("INSERT INTO administrators VALUES (1, 'legacyadmin', ?, ?, ?)").run(salt, hash, new Date().toISOString());
    legacyDb.prepare("INSERT INTO customer_accounts VALUES ('customer-1', 'jdoe', ?, ?, ?)").run(salt, hash, new Date().toISOString());
    legacyDb.prepare("INSERT INTO app_state VALUES (1, ?, ?)").run(
      JSON.stringify({
        currency: "KES",
        supportWhatsapp: "254700000001",
        packages: [{ id: "hour", name: "1 Hour", durationValue: 60, durationUnit: "minute", dataLimitGb: null, price: 15 }],
        vouchers: [{ code: "CT-LEG11", package: "1 Hour", price: 15, status: "Available", created: "Today" }],
        customers: [{ id: "customer-1", name: "John Doe", phone: "254700111222", plan: "1 Hour", status: "Active", devices: [{ type: "Smart TV", name: "LG TV" }] }],
        sessions: []
      }),
      new Date().toISOString()
    );
    legacyDb.close();

    const db = initDatabase(dbPath);
    const admin = db.prepare("SELECT * FROM staff_users WHERE username = 'legacyadmin'").get();
    assert.equal(admin.role, "admin");
    const cust = db.prepare("SELECT * FROM customers WHERE username = 'jdoe'").get();
    assert.equal(cust.full_name, "John Doe");
    const v = db.prepare("SELECT * FROM vouchers WHERE code = 'CT-LEG11'").get();
    assert.equal(v.status, "available");
    const dev = db.prepare("SELECT * FROM customer_devices WHERE customer_id = 'customer-1'").get();
    assert.equal(dev.device_type, "Smart TV");
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe("Carltech Wi-Fi & ISP Billing End-to-End", () => {
  let env;
  let adminClient;
  let cashierClient;
  let techClient;
  let portalClient;

  before(async () => {
    env = await startTestServer();
    adminClient = makeClient(env.baseUrl);
    cashierClient = makeClient(env.baseUrl);
    techClient = makeClient(env.baseUrl);
    portalClient = makeClient(env.baseUrl);
  });

  after(async () => {
    await env.close();
  });

  it("completes initial setup, creates staff roles, and enforces RBAC", async () => {
    const status0 = await adminClient.get("/api/auth/status");
    assert.equal(status0.json.setupRequired, true);

    const setup = await adminClient.post("/api/auth/setup", {
      username: "admin",
      fullName: "Super Admin",
      password: "SuperSecurePassword123",
      setupCode: "TEST-SETUP-1234"
    });
    assert.equal(setup.status, 201);

    const createCashier = await adminClient.post("/api/admin/staff", {
      username: "cashier1",
      fullName: "Jane Cashier",
      role: "cashier",
      password: "CashierPass123"
    });
    assert.equal(createCashier.status, 201);

    const createTech = await adminClient.post("/api/admin/staff", {
      username: "tech1",
      fullName: "Mike Tech",
      role: "technician",
      password: "TechPassword123"
    });
    assert.equal(createTech.status, 201);

    await cashierClient.post("/api/auth/login", { username: "cashier1", password: "CashierPass123" });
    await techClient.post("/api/auth/login", { username: "tech1", password: "TechPassword123" });

    // Cashier cannot modify system settings, tech cannot create staff
    const deniedSettings = await cashierClient.put("/api/admin/settings", { currency: "USD" });
    assert.equal(deniedSettings.status, 403);
    const deniedStaff = await techClient.post("/api/admin/staff", { username: "bad", fullName: "Bad", role: "admin", password: "Password1234" });
    assert.equal(deniedStaff.status, 403);
  });

  it("generates voucher batch, prints QR cards, sells via cash, and reconciles shift", async () => {
    const shiftOpen = await cashierClient.post("/api/admin/shifts/open", { openingCash: 500 });
    assert.equal(shiftOpen.status, 201);
    const shiftId = shiftOpen.json.shift.id;

    const batchRes = await cashierClient.post("/api/admin/vouchers/batch", {
      packageId: "pkg-day",
      quantity: 5,
      batchName: "Morning Batch"
    });
    assert.equal(batchRes.status, 201);
    assert.equal(batchRes.json.vouchers.length, 5);

    const printRes = await cashierClient.get(`/api/admin/vouchers/print?batchId=${encodeURIComponent(batchRes.json.batchId)}`);
    assert.equal(printRes.status, 200);
    assert.equal(printRes.json.cards.length, 5);
    assert.match(printRes.json.cards[0].qrSvg, /^<svg /);

    const firstCode = batchRes.json.vouchers[0].code;
    const sellRes = await cashierClient.post(`/api/admin/vouchers/${encodeURIComponent(firstCode)}/sell`, { provider: "cash" });
    assert.equal(sellRes.status, 200);
    assert.equal(sellRes.json.voucher.status, "sold");

    // Close shift: opening 500 + 50 cash sale = 550 expected
    const closeRes = await cashierClient.post(`/api/admin/shifts/${encodeURIComponent(shiftId)}/close`, { countedCash: 550 });
    assert.equal(closeRes.status, 200);
    assert.equal(closeRes.json.shift.expected_cash, 550);
    assert.equal(closeRes.json.shift.voucher_count, 1);
  });

  it("creates Hotspot accounts, handles 1-tap M-PESA STK Push, M-PESA receipt reconnect, and TV QR login", async () => {
    // 1. Create 30-Day Hotspot customer account
    const custRes = await adminClient.post("/api/admin/customers", {
      name: "Alice Room B4",
      phone: "254712345678",
      username: "alice_b4",
      password: "AlicePassword123",
      packageId: "pkg-month",
      paymentMode: "cash"
    });
    assert.equal(custRes.status, 201);
    const alice = custRes.json.customer;
    assert.equal(alice.service_type, "hotspot");
    assert.equal(alice.package_name, "30 Days");

    // 2. Customer signs into portal
    const loginRes = await portalClient.post("/api/portal/login", { username: "alice_b4", password: "AlicePassword123" });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.json.authenticated, true);

    // 3. Customer generates Smart TV QR code and another device redeems it
    const qrGen = await portalClient.post("/api/portal/qr-generate", {});
    assert.equal(qrGen.status, 200);
    assert.match(qrGen.json.svg, /^<svg /);
    assert.match(qrGen.json.pinCode, /^\d{6}$/);

    const tvClient = makeClient(env.baseUrl);
    const tvRedeem = await tvClient.post("/api/portal/qr-redeem", { pinCode: qrGen.json.pinCode });
    assert.equal(tvRedeem.status, 200);
    assert.equal(tvRedeem.json.customer.username, "alice_b4");

    // 4. Guest buys a Wi-Fi pass via 1-tap M-PESA STK Push simulator
    const guestClient = makeClient(env.baseUrl);
    const stkRes = await guestClient.post("/api/portal/mpesa/stk", {
      packageId: "pkg-3hour",
      phone: "0722000111"
    });
    assert.equal(stkRes.status, 200);
    assert.equal(stkRes.json.simulated, true);

    const simConfirm = await guestClient.post("/api/mpesa/simulate-callback", {
      checkoutRequestId: stkRes.json.checkoutRequestId,
      success: true
    });
    assert.equal(simConfirm.status, 200);
    assert.ok(simConfirm.json.voucherCode);
    assert.ok(simConfirm.json.transaction.mpesa_receipt);

    // Guest auto-connects using the issued voucher
    const redeemRes = await guestClient.post("/api/portal/redeem-voucher", { code: simConfirm.json.voucherCode });
    assert.equal(redeemRes.status, 200);
    assert.equal(redeemRes.json.authenticated, true);

    // Guest clears cookies / opens laptop and reconnects using ONLY their M-PESA SMS receipt code!
    const laptopClient = makeClient(env.baseUrl);
    const reconnectRes = await laptopClient.post("/api/portal/redeem-voucher", {
      code: simConfirm.json.transaction.mpesa_receipt
    });
    assert.equal(reconnectRes.status, 200);
    assert.equal(reconnectRes.json.reconnected, true);
    assert.equal(reconnectRes.json.authenticated, true);

    // 5. Technician tests router & checks live sessions
    const rtrTest = await techClient.post("/api/admin/routers/router-sim-1/test", {});
    assert.equal(rtrTest.status, 200);
    assert.equal(rtrTest.json.ok, true);

    const sessions = await techClient.get("/api/admin/sessions");
    assert.equal(sessions.status, 200);
    assert.ok(sessions.json.sessions.length >= 1);

    // 6. Verify analytics & CSV export & audit logs
    const boot = await adminClient.get("/api/admin/bootstrap");
    assert.equal(boot.status, 200);
    assert.ok(boot.json.analytics.totalRevenue >= 60);

    const csv = await adminClient.get("/api/admin/reports/export?type=transactions");
    assert.equal(csv.status, 200);
    assert.match(csv.text, /"Reference","Provider","Purpose"/);

    const cycle = await adminClient.post("/api/admin/billing/run-cycle", {});
    assert.equal(cycle.status, 200);
  });
});
