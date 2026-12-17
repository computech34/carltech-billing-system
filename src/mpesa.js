"use strict";

const crypto = require("node:crypto");
const { getJsonSetting, setSetting } = require("./db");
const { encryptSecret, decryptSecret } = require("./auth");

const DEFAULT_MPESA_CONFIG = {
  mode: "simulator", // 'simulator' | 'sandbox' | 'production'
  environment: "sandbox",
  shortcode: "174379",
  transactionType: "CustomerPayBillOnline",
  accountReference: "CARLTECH",
  consumerKey: "",
  consumerSecret: "",
  passkey: "",
  callbackUrl: "",
  autoApproveDelayMs: 2500
};

function normalizeKenyanPhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (/^254[17]\d{8}$/.test(digits)) return digits;
  if (/^0[17]\d{8}$/.test(digits)) return "254" + digits.slice(1);
  if (/^[17]\d{8}$/.test(digits)) return "254" + digits;
  return null;
}

function formatDarajaTimestamp(date = new Date()) {
  // Daraja uses EAT (UTC+3) YYYYMMDDHHmmss
  const eat = new Date(date.getTime() + 3 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    eat.getUTCFullYear() +
    pad(eat.getUTCMonth() + 1) +
    pad(eat.getUTCDate()) +
    pad(eat.getUTCHours()) +
    pad(eat.getUTCMinutes()) +
    pad(eat.getUTCSeconds())
  );
}

function getMpesaConfig(db, masterKey, includeSecrets = false) {
  const stored = getJsonSetting(db, "mpesa_config", DEFAULT_MPESA_CONFIG);
  const merged = Object.assign({}, DEFAULT_MPESA_CONFIG, stored);
  const decryptedSecret = merged.consumerSecret ? decryptSecret(merged.consumerSecret, masterKey) || merged.consumerSecret : "";
  const decryptedPasskey = merged.passkey ? decryptSecret(merged.passkey, masterKey) || merged.passkey : "";

  if (includeSecrets) {
    return Object.assign({}, merged, {
      consumerSecret: decryptedSecret,
      passkey: decryptedPasskey
    });
  }

  return {
    mode: merged.mode,
    environment: merged.environment,
    shortcode: merged.shortcode,
    transactionType: merged.transactionType,
    accountReference: merged.accountReference,
    consumerKey: merged.consumerKey,
    hasConsumerSecret: Boolean(decryptedSecret),
    hasPasskey: Boolean(decryptedPasskey),
    callbackUrl: merged.callbackUrl,
    autoApproveDelayMs: Number(merged.autoApproveDelayMs || 2500)
  };
}

function saveMpesaConfig(db, input, masterKey) {
  const current = getJsonSetting(db, "mpesa_config", DEFAULT_MPESA_CONFIG);
  const mode = ["simulator", "sandbox", "production"].includes(input.mode) ? input.mode : current.mode;
  const environment = mode === "production" ? "production" : "sandbox";
  const transactionType = ["CustomerPayBillOnline", "CustomerBuyGoodsOnline"].includes(input.transactionType)
    ? input.transactionType
    : current.transactionType;

  const updated = {
    mode,
    environment,
    shortcode: String(input.shortcode ?? current.shortcode).trim() || "174379",
    transactionType,
    accountReference: String(input.accountReference ?? current.accountReference).trim().slice(0, 20) || "CARLTECH",
    consumerKey: String(input.consumerKey ?? current.consumerKey).trim(),
    consumerSecret: input.consumerSecret
      ? encryptSecret(String(input.consumerSecret).trim(), masterKey)
      : current.consumerSecret,
    passkey: input.passkey
      ? encryptSecret(String(input.passkey).trim(), masterKey)
      : current.passkey,
    callbackUrl: String(input.callbackUrl ?? current.callbackUrl).trim(),
    autoApproveDelayMs: Math.max(500, Math.min(15000, Number(input.autoApproveDelayMs ?? current.autoApproveDelayMs ?? 2500)))
  };

  setSetting(db, "mpesa_config", JSON.stringify(updated));
  return getMpesaConfig(db, masterKey, false);
}

function darajaBaseUrl(mode) {
  return mode === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke";
}

async function fetchDarajaToken(config) {
  if (!config.consumerKey || !config.consumerSecret) {
    throw new Error("Daraja Consumer Key and Consumer Secret are required for live/sandbox mode.");
  }
  const credentials = Buffer.from(`${config.consumerKey}:${config.consumerSecret}`).toString("base64");
  const response = await fetch(`${darajaBaseUrl(config.mode)}/oauth/v1/generate?grant_type=client_credentials`, {
    method: "GET",
    headers: { Authorization: `Basic ${credentials}` }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) {
    throw new Error(data.errorMessage || "Failed to authenticate with Safaricom Daraja API.");
  }
  return data.access_token;
}

async function initiateStkPush({ db, masterKey, phone, amount, accountReference, description }) {
  const normalizedPhone = normalizeKenyanPhone(phone);
  if (!normalizedPhone) {
    throw new Error("Enter a valid Kenyan M-PESA phone number (e.g. 0712345678 or 254712345678).");
  }
  const roundedAmount = Math.ceil(Number(amount || 0));
  if (!Number.isFinite(roundedAmount) || roundedAmount < 1) {
    throw new Error("Payment amount must be at least 1 KES.");
  }

  const config = getMpesaConfig(db, masterKey, true);
  if (config.mode === "simulator") {
    const suffix = crypto.randomBytes(6).toString("hex").toUpperCase();
    return {
      ok: true,
      simulated: true,
      phone: normalizedPhone,
      amount: roundedAmount,
      merchantRequestId: `SIM-MR-${suffix}`,
      checkoutRequestId: `ws_CO_SIM_${suffix}`,
      customerMessage: `Simulated M-PESA prompt sent to ${normalizedPhone} for KES ${roundedAmount}.`,
      autoApproveDelayMs: config.autoApproveDelayMs
    };
  }

  if (!config.passkey || !config.callbackUrl) {
    throw new Error("Daraja Passkey and HTTPS Callback URL are required for sandbox/production STK Push.");
  }

  const token = await fetchDarajaToken(config);
  const timestamp = formatDarajaTimestamp();
  const password = Buffer.from(`${config.shortcode}${config.passkey}${timestamp}`).toString("base64");

  const payload = {
    BusinessShortCode: config.shortcode,
    Password: password,
    Timestamp: timestamp,
    TransactionType: config.transactionType,
    Amount: roundedAmount,
    PartyA: normalizedPhone,
    PartyB: config.shortcode,
    PhoneNumber: normalizedPhone,
    CallBackURL: config.callbackUrl,
    AccountReference: String(accountReference || config.accountReference || "CARLTECH").slice(0, 12),
    TransactionDesc: String(description || "Carltech Wi-Fi").slice(0, 20)
  };

  const response = await fetch(`${darajaBaseUrl(config.mode)}/mpesa/stkpush/v1/processrequest`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || String(data.ResponseCode) !== "0") {
    throw new Error(data.errorMessage || data.ResponseDescription || "Daraja STK Push request failed.");
  }

  return {
    ok: true,
    simulated: false,
    phone: normalizedPhone,
    amount: roundedAmount,
    merchantRequestId: data.MerchantRequestID,
    checkoutRequestId: data.CheckoutRequestID,
    customerMessage: data.CustomerMessage || "Check your phone and enter your M-PESA PIN."
  };
}

function generateSimulatedReceipt() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "CTM";
  const bytes = crypto.randomBytes(7);
  for (let i = 0; i < bytes.length; i++) {
    code += chars[bytes[i] % chars.length];
  }
  return code;
}

function parseStkCallback(payload) {
  const cb = payload?.Body?.stkCallback;
  if (!cb || !cb.CheckoutRequestID) return null;
  const items = Array.isArray(cb.CallbackMetadata?.Item) ? cb.CallbackMetadata.Item : [];
  const lookup = (name) => items.find((i) => i.Name === name)?.Value;
  return {
    merchantRequestId: String(cb.MerchantRequestID || ""),
    checkoutRequestId: String(cb.CheckoutRequestID || ""),
    resultCode: Number(cb.ResultCode),
    resultDesc: String(cb.ResultDesc || ""),
    amount: lookup("Amount") != null ? Number(lookup("Amount")) : null,
    mpesaReceipt: lookup("MpesaReceiptNumber") ? String(lookup("MpesaReceiptNumber")) : "",
    phone: lookup("PhoneNumber") ? String(lookup("PhoneNumber")) : "",
    transactionDate: lookup("TransactionDate") ? String(lookup("TransactionDate")) : ""
  };
}

module.exports = {
  DEFAULT_MPESA_CONFIG,
  normalizeKenyanPhone,
  formatDarajaTimestamp,
  getMpesaConfig,
  saveMpesaConfig,
  initiateStkPush,
  generateSimulatedReceipt,
  parseStkCallback
};

