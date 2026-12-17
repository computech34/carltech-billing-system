"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { newId } = require("./db");

const SESSION_LIFETIME_MS = 8 * 60 * 60 * 1000;
const PORTAL_SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000;

const ROLE_PERMISSIONS = {
  admin: new Set(["*"]),
  cashier: new Set([
    "overview:read",
    "packages:read",
    "vouchers:read",
    "vouchers:write",
    "customers:read",
    "customers:write",
    "customers:devices",
    "billing:read",
    "billing:write",
    "shifts:own",
    "reports:read",
    "reminders:write"
  ]),
  technician: new Set([
    "overview:read",
    "packages:read",
    "routers:read",
    "routers:write",
    "sessions:read",
    "sessions:write",
    "customers:read",
    "customers:devices",
    "audit:read"
  ])
};

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const passwordHash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return { salt, passwordHash };
}

function verifyPassword(password, salt, expectedHashHex) {
  if (!salt || !expectedHashHex) return false;
  const candidate = crypto.scryptSync(String(password), salt, 64);
  const stored = Buffer.from(expectedHashHex, "hex");
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}

function loadMasterKey(dataDir) {
  if (process.env.CARLTECH_MASTER_KEY) {
    return crypto.createHash("sha256").update(process.env.CARLTECH_MASTER_KEY).digest();
  }
  const keyFile = path.join(dataDir, ".secret.key");
  try {
    if (fs.existsSync(keyFile)) {
      const hex = fs.readFileSync(keyFile, "utf8").trim();
      if (/^[a-f0-9]{64}$/i.test(hex)) {
        return Buffer.from(hex, "hex");
      }
    }
  } catch {
    // Fall through and regenerate
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, key.toString("hex"), { mode: 0o600 });
  return key;
}

function encryptSecret(plaintext, masterKey) {
  if (!plaintext) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", masterKey, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

function decryptSecret(ciphertext, masterKey) {
  if (!ciphertext) return "";
  const parts = String(ciphertext).split(":");
  if (parts.length !== 3) return "";
  try {
    const iv = Buffer.from(parts[0], "hex");
    const tag = Buffer.from(parts[1], "hex");
    const data = Buffer.from(parts[2], "hex");
    const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return "";
  }
}

function parseCookies(header) {
  const cookies = {};
  String(header || "")
    .split(";")
    .forEach((part) => {
      const separator = part.indexOf("=");
      if (separator > 0) {
        const name = part.slice(0, separator).trim();
        const value = part.slice(separator + 1).trim();
        try {
          cookies[name] = decodeURIComponent(value);
        } catch {
          // Ignore malformed cookie
        }
      }
    });
  return cookies;
}

function buildCookieHeader(name, token, maxAgeMs, hasTls, clear = false) {
  const parts = [
    `${name}=${clear ? "" : token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict"
  ];
  if (hasTls) parts.push("Secure");
  parts.push(`Max-Age=${clear ? 0 : Math.floor(maxAgeMs / 1000)}`);
  return parts.join("; ");
}

function createStaffSession(db, staffId) {
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = Date.now() + SESSION_LIFETIME_MS;
  db.prepare(
    "INSERT INTO staff_sessions (token_hash, staff_id, expires_at, created_at) VALUES (?, ?, ?, ?)"
  ).run(sha256Hex(token), staffId, expiresAt, new Date().toISOString());
  return { token, expiresAt };
}

function getStaffSession(db, request) {
  const token = parseCookies(request.headers.cookie).ct_session;
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const tokenHash = sha256Hex(token);
  const row = db
    .prepare(
      `SELECT s.token_hash, s.expires_at, u.id, u.username, u.full_name, u.role, u.active
       FROM staff_sessions s
       JOIN staff_users u ON u.id = s.staff_id
       WHERE s.token_hash = ?`
    )
    .get(tokenHash);
  if (!row) return null;
  if (row.expires_at <= Date.now() || !row.active) {
    db.prepare("DELETE FROM staff_sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  return {
    tokenHash: row.token_hash,
    staff: {
      id: row.id,
      username: row.username,
      fullName: row.full_name,
      role: row.role
    }
  };
}

function createCustomerSession(db, customerId) {
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = Date.now() + PORTAL_SESSION_LIFETIME_MS;
  db.prepare(
    "INSERT INTO customer_sessions (token_hash, customer_id, expires_at, created_at) VALUES (?, ?, ?, ?)"
  ).run(sha256Hex(token), customerId, expiresAt, new Date().toISOString());
  return { token, expiresAt };
}

function getCustomerSession(db, request) {
  const token = parseCookies(request.headers.cookie).ct_portal_session;
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const tokenHash = sha256Hex(token);
  const row = db
    .prepare(
      `SELECT s.token_hash, s.expires_at, c.*
       FROM customer_sessions s
       JOIN customers c ON c.id = s.customer_id
       WHERE s.token_hash = ?`
    )
    .get(tokenHash);
  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    db.prepare("DELETE FROM customer_sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  return { tokenHash: row.token_hash, customer: row };
}

function hasPermission(staff, permission) {
  if (!staff || !staff.role) return false;
  const perms = ROLE_PERMISSIONS[staff.role];
  if (!perms) return false;
  return perms.has("*") || perms.has(permission);
}

function createRateLimiter(maxAttempts = 10, windowMs = 5 * 60 * 1000) {
  const attempts = new Map();
  return function check(key) {
    const now = Date.now();
    const recent = (attempts.get(key) || []).filter((t) => now - t < windowMs);
    if (recent.length >= maxAttempts) {
      attempts.set(key, recent);
      return false;
    }
    recent.push(now);
    attempts.set(key, recent);
    return true;
  };
}

function logAudit(db, { actorType = "system", actorId = "", actorName = "", action, targetType = "", targetId = "", details = {}, ipAddress = "" }) {
  db.prepare(
    `INSERT INTO audit_logs (id, actor_type, actor_id, actor_name, action, target_type, target_id, details_json, ip_address, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    newId("aud"),
    actorType,
    String(actorId || ""),
    String(actorName || ""),
    String(action || ""),
    String(targetType || ""),
    String(targetId || ""),
    JSON.stringify(details || {}),
    String(ipAddress || ""),
    new Date().toISOString()
  );
}

function clientIp(request) {
  return request.socket?.remoteAddress || "unknown";
}

module.exports = {
  SESSION_LIFETIME_MS,
  PORTAL_SESSION_LIFETIME_MS,
  ROLE_PERMISSIONS,
  sha256Hex,
  hashPassword,
  verifyPassword,
  loadMasterKey,
  encryptSecret,
  decryptSecret,
  parseCookies,
  buildCookieHeader,
  createStaffSession,
  getStaffSession,
  createCustomerSession,
  getCustomerSession,
  hasPermission,
  createRateLimiter,
  logAudit,
  clientIp
};

