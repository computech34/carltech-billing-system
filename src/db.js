"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const DEFAULT_PACKAGES = [
  {
    id: "pkg-hour",
    name: "1 Hour",
    service_type: "hotspot",
    duration_value: 60,
    duration_unit: "minute",
    data_limit_mb: null,
    upload_kbps: 5120,
    download_kbps: 10240,
    shared_devices: 1,
    price: 10,
    router_profile: "ct-1hour",
    active: 1
  },
  {
    id: "pkg-3hour",
    name: "3 Hours",
    service_type: "hotspot",
    duration_value: 3,
    duration_unit: "hour",
    data_limit_mb: null,
    upload_kbps: 5120,
    download_kbps: 10240,
    shared_devices: 1,
    price: 20,
    router_profile: "ct-3hours",
    active: 1
  },
  {
    id: "pkg-12hour",
    name: "12 Hours",
    service_type: "hotspot",
    duration_value: 12,
    duration_unit: "hour",
    data_limit_mb: null,
    upload_kbps: 8192,
    download_kbps: 15360,
    shared_devices: 1,
    price: 35,
    router_profile: "ct-12hours",
    active: 1
  },
  {
    id: "pkg-day",
    name: "24 Hours",
    service_type: "hotspot",
    duration_value: 24,
    duration_unit: "hour",
    data_limit_mb: null,
    upload_kbps: 8192,
    download_kbps: 15360,
    shared_devices: 2,
    price: 50,
    router_profile: "ct-24hours",
    active: 1
  },
  {
    id: "pkg-week",
    name: "7 Days",
    service_type: "hotspot",
    duration_value: 7,
    duration_unit: "day",
    data_limit_mb: null,
    upload_kbps: 10240,
    download_kbps: 20480,
    shared_devices: 2,
    price: 250,
    router_profile: "ct-7days",
    active: 1
  },
  {
    id: "pkg-month",
    name: "30 Days",
    service_type: "hotspot",
    duration_value: 30,
    duration_unit: "day",
    data_limit_mb: null,
    upload_kbps: 12288,
    download_kbps: 25600,
    shared_devices: 3,
    price: 800,
    router_profile: "ct-30days",
    active: 1
  }
];

const DEFAULT_SETTINGS = {
  currency: "KES",
  company_name: "Carltech Software Company",
  product_name: "Carltech Wi-Fi Billing",
  support_whatsapp: "",
  invoice_prefix: "CT-INV",
  tax_rate_percent: "0",
  mpesa_config: JSON.stringify({
    mode: "simulator",
    environment: "sandbox",
    shortcode: "174379",
    transactionType: "CustomerPayBillOnline",
    accountReference: "CARLTECH",
    consumerKey: "",
    consumerSecret: "",
    passkey: "",
    callbackUrl: "",
    autoApproveDelayMs: 2500
  }),
  reminder_config: JSON.stringify({
    daysBeforeExpiry: 3,
    autoSuspendOverdue: true,
    whatsappTemplate: "Hello {name}, your Carltech {package} plan expires on {expires_at}. Pay {amount} via M-PESA to stay connected.",
    smsWebhookUrl: ""
  })
};

function newId(prefix) {
  return `${prefix}-${crypto.randomBytes(8).toString("hex")}`;
}

function durationToSeconds(value, unit) {
  const numeric = Number(value || 0);
  if (!Number.isFinite(numeric) || numeric <= 0) return 3600;
  switch (unit) {
    case "minute":
      return Math.round(numeric * 60);
    case "hour":
      return Math.round(numeric * 3600);
    case "day":
      return Math.round(numeric * 86400);
    case "week":
      return Math.round(numeric * 7 * 86400);
    case "month":
      return Math.round(numeric * 30 * 86400);
    default:
      return Math.round(numeric * 3600);
  }
}

function computeExpiryIso(baseDate, value, unit) {
  const date = baseDate ? new Date(baseDate) : new Date();
  if (unit === "month") {
    const next = new Date(date.getTime());
    next.setMonth(next.getMonth() + Number(value || 1));
    return next.toISOString();
  }
  return new Date(date.getTime() + durationToSeconds(value, unit) * 1000).toISOString();
}

function createSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS staff_users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'cashier', 'technician')),
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );

    CREATE TABLE IF NOT EXISTS staff_sessions (
      token_hash TEXT PRIMARY KEY,
      staff_id TEXT NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS routers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 443,
      api_type TEXT NOT NULL CHECK (api_type IN ('rest', 'api', 'mock')),
      use_tls INTEGER NOT NULL DEFAULT 1,
      username TEXT NOT NULL,
      secret_enc TEXT NOT NULL DEFAULT '',
      hotspot_profile TEXT NOT NULL DEFAULT 'default',
      pppoe_profile TEXT NOT NULL DEFAULT 'default',
      location TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'unknown',
      last_sync_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS packages (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      service_type TEXT NOT NULL CHECK (service_type IN ('hotspot', 'pppoe')) DEFAULT 'hotspot',
      duration_value INTEGER NOT NULL,
      duration_unit TEXT NOT NULL CHECK (duration_unit IN ('minute', 'hour', 'day', 'week', 'month')),
      data_limit_mb INTEGER,
      upload_kbps INTEGER,
      download_kbps INTEGER,
      shared_devices INTEGER NOT NULL DEFAULT 1,
      price REAL NOT NULL,
      router_profile TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      service_type TEXT NOT NULL CHECK (service_type IN ('hotspot', 'pppoe')) DEFAULT 'hotspot',
      package_id TEXT REFERENCES packages(id) ON DELETE SET NULL,
      router_id TEXT REFERENCES routers(id) ON DELETE SET NULL,
      pppoe_ip TEXT NOT NULL DEFAULT '',
      mac_address TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'expired')) DEFAULT 'active',
      expires_at TEXT,
      data_used_mb REAL NOT NULL DEFAULT 0,
      data_limit_mb INTEGER,
      auto_renew INTEGER NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customer_devices (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      device_type TEXT NOT NULL,
      device_name TEXT NOT NULL,
      mac_address TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customer_sessions (
      token_hash TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS voucher_batches (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      package_id TEXT REFERENCES packages(id) ON DELETE SET NULL,
      package_name TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price REAL NOT NULL,
      created_by_staff_id TEXT REFERENCES staff_users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS vouchers (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      batch_id TEXT REFERENCES voucher_batches(id) ON DELETE SET NULL,
      package_id TEXT REFERENCES packages(id) ON DELETE SET NULL,
      package_name TEXT NOT NULL,
      price REAL NOT NULL,
      duration_seconds INTEGER NOT NULL,
      data_limit_mb INTEGER,
      status TEXT NOT NULL CHECK (status IN ('available', 'sold', 'redeemed', 'expired', 'void')) DEFAULT 'available',
      sold_by_staff_id TEXT REFERENCES staff_users(id) ON DELETE SET NULL,
      sold_at TEXT,
      redeemed_by_customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      redeemed_at TEXT,
      expires_at TEXT,
      router_id TEXT REFERENCES routers(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS invoices (
      id TEXT PRIMARY KEY,
      invoice_number TEXT NOT NULL UNIQUE,
      customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      package_id TEXT REFERENCES packages(id) ON DELETE SET NULL,
      description TEXT NOT NULL,
      subtotal REAL NOT NULL,
      tax_amount REAL NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL,
      amount_paid REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('draft', 'unpaid', 'partial', 'paid', 'overdue', 'void')) DEFAULT 'unpaid',
      due_at TEXT NOT NULL,
      paid_at TEXT,
      period_start TEXT,
      period_end TEXT,
      created_by_staff_id TEXT REFERENCES staff_users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      reference TEXT NOT NULL UNIQUE,
      provider TEXT NOT NULL CHECK (provider IN ('mpesa_stk', 'mpesa_c2b', 'cash', 'voucher', 'bank')),
      purpose TEXT NOT NULL CHECK (purpose IN ('voucher_sale', 'topup', 'invoice_payment')),
      customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      voucher_id TEXT REFERENCES vouchers(id) ON DELETE SET NULL,
      invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
      package_id TEXT REFERENCES packages(id) ON DELETE SET NULL,
      phone TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'KES',
      status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'cancelled')) DEFAULT 'completed',
      checkout_request_id TEXT,
      merchant_request_id TEXT,
      mpesa_receipt TEXT,
      result_desc TEXT NOT NULL DEFAULT '',
      staff_id TEXT REFERENCES staff_users(id) ON DELETE SET NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS live_sessions (
      id TEXT PRIMARY KEY,
      router_id TEXT REFERENCES routers(id) ON DELETE CASCADE,
      customer_id TEXT REFERENCES customers(id) ON DELETE SET NULL,
      voucher_id TEXT REFERENCES vouchers(id) ON DELETE SET NULL,
      username TEXT NOT NULL,
      service_type TEXT NOT NULL DEFAULT 'hotspot',
      ip_address TEXT NOT NULL DEFAULT '',
      mac_address TEXT NOT NULL DEFAULT '',
      uptime_seconds INTEGER NOT NULL DEFAULT 0,
      bytes_in INTEGER NOT NULL DEFAULT 0,
      bytes_out INTEGER NOT NULL DEFAULT 0,
      session_source TEXT NOT NULL DEFAULT 'simulated',
      started_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS reminders (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
      channel TEXT NOT NULL CHECK (channel IN ('whatsapp', 'sms', 'system')),
      type TEXT NOT NULL CHECK (type IN ('expiry_soon', 'expired', 'invoice_due', 'payment_receipt')),
      message TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'failed')) DEFAULT 'queued',
      created_at TEXT NOT NULL,
      sent_at TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_type TEXT NOT NULL CHECK (actor_type IN ('staff', 'customer', 'system')),
      actor_id TEXT NOT NULL DEFAULT '',
      actor_name TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      target_type TEXT NOT NULL DEFAULT '',
      target_id TEXT NOT NULL DEFAULT '',
      details_json TEXT NOT NULL DEFAULT '{}',
      ip_address TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS shift_reconciliations (
      id TEXT PRIMARY KEY,
      staff_id TEXT NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      opening_cash REAL NOT NULL DEFAULT 0,
      expected_cash REAL NOT NULL DEFAULT 0,
      counted_cash REAL,
      mpesa_total REAL NOT NULL DEFAULT 0,
      voucher_count INTEGER NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('open', 'closed')) DEFAULT 'open'
    );

    CREATE TABLE IF NOT EXISTS qr_login_tokens (
      token TEXT PRIMARY KEY,
      customer_id TEXT REFERENCES customers(id) ON DELETE CASCADE,
      voucher_code TEXT,
      pin_code TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_vouchers_status ON vouchers(status);
    CREATE INDEX IF NOT EXISTS idx_vouchers_code ON vouchers(code);
    CREATE INDEX IF NOT EXISTS idx_customers_status ON customers(status);
    CREATE INDEX IF NOT EXISTS idx_transactions_created ON transactions(created_at);
    CREATE INDEX IF NOT EXISTS idx_transactions_checkout ON transactions(checkout_request_id);
    CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
    CREATE INDEX IF NOT EXISTS idx_live_sessions_active ON live_sessions(active);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at);
  `);
}

function tableExists(db, name) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return Boolean(row);
}

function seedDefaults(db) {
  const now = new Date().toISOString();
  const insertSetting = db.prepare("INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)");
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    insertSetting.run(key, value, now);
  }

  const pkgCount = db.prepare("SELECT COUNT(*) AS count FROM packages").get().count;
  const hotspotUpgraded = db.prepare("SELECT value FROM schema_meta WHERE key = 'hotspot_plans_v3'").get();
  if (pkgCount === 0 || !hotspotUpgraded) {
    // Clean up unused legacy fiber defaults if unreferenced
    db.prepare(`
      DELETE FROM packages
      WHERE id IN ('pkg-fiber-10', 'pkg-fiber-20')
        AND id NOT IN (SELECT COALESCE(package_id, '') FROM customers)
        AND id NOT IN (SELECT COALESCE(package_id, '') FROM vouchers)
    `).run();

    const insertPkg = db.prepare(`
      INSERT OR IGNORE INTO packages
      (id, name, service_type, duration_value, duration_unit, data_limit_mb, upload_kbps, download_kbps, shared_devices, price, router_profile, active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const pkg of DEFAULT_PACKAGES) {
      insertPkg.run(
        pkg.id,
        pkg.name,
        pkg.service_type,
        pkg.duration_value,
        pkg.duration_unit,
        pkg.data_limit_mb,
        pkg.upload_kbps,
        pkg.download_kbps,
        pkg.shared_devices,
        pkg.price,
        pkg.router_profile,
        pkg.active,
        now
      );
    }
    db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('hotspot_plans_v3', ?)").run(now);
  }

  const routerCount = db.prepare("SELECT COUNT(*) AS count FROM routers").get().count;
  if (routerCount === 0) {
    db.prepare(`
      INSERT INTO routers (id, name, host, port, api_type, use_tls, username, secret_enc, hotspot_profile, pppoe_profile, location, status, last_sync_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "router-sim-1",
      "Main Hotspot Gateway (Simulator)",
      "192.168.88.1",
      443,
      "mock",
      0,
      "admin",
      "",
      "ct-hotspot",
      "ct-pppoe",
      "Headquarters",
      "online",
      now,
      now
    );
  }
}

function migrateLegacyData(db) {
  const alreadyMigrated = db.prepare("SELECT value FROM schema_meta WHERE key = 'legacy_migrated_v2'").get();
  if (alreadyMigrated) return;

  const now = new Date().toISOString();

  // 1. Migrate legacy administrators -> staff_users
  if (tableExists(db, "administrators")) {
    const admins = db.prepare("SELECT id, username, salt, password_hash, created_at FROM administrators").all();
    for (const admin of admins) {
      const staffId = `staff-legacy-${admin.id}`;
      db.prepare(`
        INSERT OR IGNORE INTO staff_users (id, username, full_name, role, salt, password_hash, active, created_at)
        VALUES (?, ?, ?, 'admin', ?, ?, 1, ?)
      `).run(staffId, admin.username, "Carltech Admin", admin.salt, admin.password_hash, admin.created_at || now);

      if (tableExists(db, "sessions")) {
        const legacySessions = db.prepare("SELECT token_hash, expires_at FROM sessions").all();
        for (const sess of legacySessions) {
          db.prepare(`
            INSERT OR IGNORE INTO staff_sessions (token_hash, staff_id, expires_at, created_at)
            VALUES (?, ?, ?, ?)
          `).run(sess.token_hash, staffId, sess.expires_at, now);
        }
      }
    }
  }

  // 2. Migrate legacy app_state & customer_accounts
  let legacyState = null;
  if (tableExists(db, "app_state")) {
    const row = db.prepare("SELECT payload FROM app_state WHERE id = 1").get();
    if (row && row.payload) {
      try {
        legacyState = JSON.parse(row.payload);
      } catch {
        legacyState = null;
      }
    }
  }

  if (legacyState) {
    if (legacyState.currency) {
      db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('currency', ?, ?)").run(
        String(legacyState.currency),
        now
      );
    }
    if (typeof legacyState.supportWhatsapp === "string") {
      db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('support_whatsapp', ?, ?)").run(
        legacyState.supportWhatsapp,
        now
      );
    }

    if (Array.isArray(legacyState.packages)) {
      const insertPkg = db.prepare(`
        INSERT OR IGNORE INTO packages
        (id, name, service_type, duration_value, duration_unit, data_limit_mb, upload_kbps, download_kbps, shared_devices, price, router_profile, active, created_at)
        VALUES (?, ?, 'hotspot', ?, ?, ?, 5120, 10240, 1, ?, ?, 1, ?)
      `);
      for (const pkg of legacyState.packages) {
        const unit = ["minute", "hour", "day", "week", "month"].includes(pkg.durationUnit) ? pkg.durationUnit : "hour";
        const dataMb = Number(pkg.dataLimitGb) > 0 ? Math.round(Number(pkg.dataLimitGb) * 1024) : null;
        insertPkg.run(
          String(pkg.id || newId("pkg")),
          String(pkg.name || "Custom Plan"),
          Math.max(1, Number(pkg.durationValue || 1)),
          unit,
          dataMb,
          Number(pkg.price || 0),
          `ct-${String(pkg.id || "plan").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          now
        );
      }
    }

    if (Array.isArray(legacyState.vouchers)) {
      for (const v of legacyState.vouchers) {
        const pkg = db.prepare("SELECT id, duration_value, duration_unit, data_limit_mb FROM packages WHERE name = ?").get(
          String(v.package || "")
        );
        const rawStatus = String(v.status || "Available").toLowerCase();
        const status = ["available", "sold", "redeemed", "expired", "void"].includes(rawStatus)
          ? rawStatus
          : rawStatus === "used"
            ? "redeemed"
            : "available";
        const durationSeconds = pkg ? durationToSeconds(pkg.duration_value, pkg.duration_unit) : 3600;
        const vid = newId("vch");
        db.prepare(`
          INSERT OR IGNORE INTO vouchers
          (id, code, package_id, package_name, price, duration_seconds, data_limit_mb, status, sold_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          vid,
          String(v.code || newId("CT").toUpperCase()),
          pkg ? pkg.id : null,
          String(v.package || "1 Hour"),
          Number(v.price || 0),
          durationSeconds,
          pkg ? pkg.data_limit_mb : null,
          status,
          status === "sold" || status === "redeemed" ? now : null,
          now
        );
        if (status === "sold" || status === "redeemed") {
          db.prepare(`
            INSERT OR IGNORE INTO transactions
            (id, reference, provider, purpose, voucher_id, package_id, amount, currency, status, result_desc, created_at, completed_at)
            VALUES (?, ?, 'cash', 'voucher_sale', ?, ?, ?, ?, 'completed', 'Migrated voucher sale', ?, ?)
          `).run(
            newId("txn"),
            `MIG-${vid}`,
            vid,
            pkg ? pkg.id : null,
            Number(v.price || 0),
            legacyState.currency || "KES",
            now,
            now
          );
        }
      }
    }

    if (Array.isArray(legacyState.customers)) {
      const legacyAccounts = tableExists(db, "customer_accounts")
        ? db.prepare("SELECT customer_id, username, salt, password_hash, created_at FROM customer_accounts").all()
        : [];
      const accountMap = new Map(legacyAccounts.map((acc) => [acc.customer_id, acc]));

      for (const c of legacyState.customers) {
        const acc = accountMap.get(c.id);
        if (!acc) continue; // Only migrate real operator-created accounts with credentials
        const pkg = db.prepare("SELECT id, duration_value, duration_unit, data_limit_mb FROM packages WHERE name = ?").get(
          String(c.plan || "")
        );
        const expiresAt = pkg ? computeExpiryIso(new Date(), pkg.duration_value, pkg.duration_unit) : null;
        db.prepare(`
          INSERT OR IGNORE INTO customers
          (id, full_name, phone, username, salt, password_hash, service_type, package_id, status, expires_at, data_limit_mb, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'hotspot', ?, ?, ?, ?, ?, ?)
        `).run(
          c.id,
          String(c.name || acc.username),
          String(c.phone || ""),
          acc.username,
          acc.salt,
          acc.password_hash,
          pkg ? pkg.id : null,
          String(c.status || "Active").toLowerCase() === "active" ? "active" : "suspended",
          expiresAt,
          pkg ? pkg.data_limit_mb : null,
          acc.created_at || now,
          now
        );

        if (Array.isArray(c.devices)) {
          for (const d of c.devices) {
            db.prepare(`
              INSERT OR IGNORE INTO customer_devices (id, customer_id, device_type, device_name, created_at)
              VALUES (?, ?, ?, ?, ?)
            `).run(newId("dev"), c.id, String(d.type || "Device"), String(d.name || d.type || "Device"), now);
          }
        }
      }
    }
  }

  db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('legacy_migrated_v2', ?)").run(now);
}

function getSetting(db, key, fallback = null) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? row.value : fallback;
}

function setSetting(db, key, value) {
  db.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run(
    key,
    typeof value === "string" ? value : JSON.stringify(value),
    new Date().toISOString()
  );
}

function getJsonSetting(db, key, fallback) {
  const raw = getSetting(db, key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function allSettings(db) {
  const rows = db.prepare("SELECT key, value FROM settings").all();
  const out = {};
  for (const row of rows) {
    out[row.key] = row.value;
  }
  return out;
}

function initDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  createSchema(db);
  migrateLegacyData(db);
  seedDefaults(db);
  db.prepare("DELETE FROM staff_sessions WHERE expires_at <= ?").run(Date.now());
  db.prepare("DELETE FROM customer_sessions WHERE expires_at <= ?").run(Date.now());
  db.prepare("DELETE FROM qr_login_tokens WHERE expires_at <= ?").run(Date.now());
  return db;
}

module.exports = {
  DEFAULT_PACKAGES,
  DEFAULT_SETTINGS,
  initDatabase,
  newId,
  durationToSeconds,
  computeExpiryIso,
  getSetting,
  setSetting,
  getJsonSetting,
  allSettings
};

