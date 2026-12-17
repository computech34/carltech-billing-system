"use strict";

const crypto = require("node:crypto");
const { newId, durationToSeconds, computeExpiryIso, getSetting, getJsonSetting } = require("./db");
const { logAudit } = require("./auth");
const { provisionRouterUser, disconnectRouterUser } = require("./mikrotik");
const { generateSimulatedReceipt } = require("./mpesa");

function makeVoucherCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(6);
  let code = "CT-";
  for (let i = 0; i < bytes.length; i++) {
    code += alphabet.charAt(bytes[i] % alphabet.length);
  }
  return code;
}

function makeInvoiceNumber(db) {
  const prefix = getSetting(db, "invoice_prefix", "CT-INV") || "CT-INV";
  const ym = new Date().toISOString().slice(0, 7).replace("-", "");
  const countRow = db.prepare("SELECT COUNT(*) AS count FROM invoices").get();
  const seq = String((countRow?.count || 0) + 1).padStart(4, "0");
  const suffix = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `${prefix}-${ym}-${seq}-${suffix}`;
}

function makeTxnReference() {
  return `CTX-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

function createVoucherBatch(db, { packageId, quantity, batchName, staffId, routerId = null }) {
  const pkg = db.prepare("SELECT * FROM packages WHERE id = ?").get(packageId);
  if (!pkg) throw new Error("Selected package was not found.");
  const qty = Number(quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > 100) {
    throw new Error("Quantity must be between 1 and 100.");
  }

  const now = new Date().toISOString();
  const batchId = newId("bat");
  const durationSeconds = durationToSeconds(pkg.duration_value, pkg.duration_unit);
  const label = String(batchName || `${pkg.name} Batch`).trim().slice(0, 80);

  const created = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT INTO voucher_batches (id, name, package_id, package_name, quantity, unit_price, created_by_staff_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(batchId, label, pkg.id, pkg.name, qty, pkg.price, staffId || null, now);

    const insertVoucher = db.prepare(
      `INSERT INTO vouchers (id, code, batch_id, package_id, package_name, price, duration_seconds, data_limit_mb, status, router_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?)`
    );
    const checkCode = db.prepare("SELECT id FROM vouchers WHERE code = ?");

    for (let i = 0; i < qty; i++) {
      let code;
      do {
        code = makeVoucherCode();
      } while (checkCode.get(code));
      const vid = newId("vch");
      insertVoucher.run(vid, code, batchId, pkg.id, pkg.name, pkg.price, durationSeconds, pkg.data_limit_mb, routerId, now);
      created.push({
        id: vid,
        code,
        batch_id: batchId,
        package_id: pkg.id,
        package_name: pkg.name,
        price: pkg.price,
        duration_seconds: durationSeconds,
        data_limit_mb: pkg.data_limit_mb,
        status: "available",
        created_at: now
      });
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return { batchId, batchName: label, vouchers: created };
}

function sellVoucher(db, { code, provider = "cash", phone = "", staffId = null }) {
  const voucher = db.prepare("SELECT * FROM vouchers WHERE code = ?").get(String(code || "").trim().toUpperCase());
  if (!voucher) throw new Error("Voucher not found.");
  if (voucher.status !== "available") {
    throw new Error(`Voucher ${voucher.code} is already ${voucher.status}.`);
  }
  const now = new Date().toISOString();
  const currency = getSetting(db, "currency", "KES");
  const txnId = newId("txn");
  const reference = makeTxnReference();

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE vouchers SET status = 'sold', sold_by_staff_id = ?, sold_at = ? WHERE id = ?").run(
      staffId || null,
      now,
      voucher.id
    );
    db.prepare(
      `INSERT INTO transactions (id, reference, provider, purpose, voucher_id, package_id, phone, amount, currency, status, result_desc, staff_id, created_at, completed_at)
       VALUES (?, ?, ?, 'voucher_sale', ?, ?, ?, ?, ?, 'completed', 'Direct voucher sale', ?, ?, ?)`
    ).run(txnId, reference, provider, voucher.id, voucher.package_id, String(phone || ""), voucher.price, currency, staffId || null, now, now);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return {
    voucher: db.prepare("SELECT * FROM vouchers WHERE id = ?").get(voucher.id),
    transaction: db.prepare("SELECT * FROM transactions WHERE id = ?").get(txnId)
  };
}

async function activateCustomerPackage(db, masterKey, { customerId, packageId, extendFromCurrent = true }) {
  const customer = db.prepare("SELECT * FROM customers WHERE id = ?").get(customerId);
  if (!customer) throw new Error("Customer not found.");
  const pkg = db.prepare("SELECT * FROM packages WHERE id = ?").get(packageId || customer.package_id);
  if (!pkg) throw new Error("Package not found.");

  const now = new Date();
  const currentExp = customer.expires_at ? new Date(customer.expires_at) : null;
  const baseDate = extendFromCurrent && currentExp && currentExp > now ? currentExp : now;
  const nextExpiresAt = computeExpiryIso(baseDate, pkg.duration_value, pkg.duration_unit);
  const nextDataLimit = pkg.data_limit_mb != null ? pkg.data_limit_mb : null;

  db.prepare(
    `UPDATE customers
     SET package_id = ?, service_type = ?, status = 'active', expires_at = ?, data_limit_mb = ?, data_used_mb = 0, updated_at = ?
     WHERE id = ?`
  ).run(pkg.id, pkg.service_type, nextExpiresAt, nextDataLimit, now.toISOString(), customer.id);

  if (customer.router_id) {
    const router = db.prepare("SELECT * FROM routers WHERE id = ?").get(customer.router_id);
    if (router) {
      await provisionRouterUser(router, masterKey, {
        serviceType: pkg.service_type,
        username: customer.username,
        password: crypto.randomBytes(6).toString("hex"), // Router secret/sync placeholder when password isn't stored in plaintext
        profile: pkg.router_profile || (pkg.service_type === "pppoe" ? router.pppoe_profile : router.hotspot_profile),
        limitUptime: `${durationToSeconds(pkg.duration_value, pkg.duration_unit)}s`,
        limitBytesTotal: pkg.data_limit_mb ? pkg.data_limit_mb * 1024 * 1024 : 0,
        comment: `Carltech: ${customer.full_name}`,
        disabled: false
      }).catch(() => {});
    }
  }

  return db.prepare("SELECT * FROM customers WHERE id = ?").get(customer.id);
}

async function redeemVoucherForCustomer(db, masterKey, { code, customerId }) {
  const normalized = String(code || "").trim().toUpperCase();
  const voucher = db.prepare("SELECT * FROM vouchers WHERE code = ?").get(normalized);
  if (!voucher) throw new Error("Voucher code not found.");
  if (!["available", "sold"].includes(voucher.status)) {
    throw new Error(`Voucher ${voucher.code} cannot be redeemed (status: ${voucher.status}).`);
  }

  const customer = db.prepare("SELECT * FROM customers WHERE id = ?").get(customerId);
  if (!customer) throw new Error("Customer account not found.");

  const now = new Date();
  const currentExp = customer.expires_at ? new Date(customer.expires_at) : null;
  const baseDate = currentExp && currentExp > now ? currentExp : now;
  const nextExpiresAt = new Date(baseDate.getTime() + Number(voucher.duration_seconds || 3600) * 1000).toISOString();
  const currency = getSetting(db, "currency", "KES");

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `UPDATE vouchers
       SET status = 'redeemed', redeemed_by_customer_id = ?, redeemed_at = ?, expires_at = ?
       WHERE id = ?`
    ).run(customer.id, now.toISOString(), nextExpiresAt, voucher.id);

    db.prepare(
      `UPDATE customers
       SET package_id = COALESCE(?, package_id), status = 'active', expires_at = ?, data_limit_mb = ?, data_used_mb = 0, updated_at = ?
       WHERE id = ?`
    ).run(voucher.package_id, nextExpiresAt, voucher.data_limit_mb, now.toISOString(), customer.id);

    if (voucher.status === "available") {
      db.prepare(
        `INSERT INTO transactions (id, reference, provider, purpose, customer_id, voucher_id, package_id, phone, amount, currency, status, result_desc, created_at, completed_at)
         VALUES (?, ?, 'voucher', 'topup', ?, ?, ?, ?, ?, ?, 'completed', 'Voucher redeemed by customer', ?, ?)`
      ).run(
        newId("txn"),
        makeTxnReference(),
        customer.id,
        voucher.id,
        voucher.package_id,
        customer.phone,
        voucher.price,
        currency,
        now.toISOString(),
        now.toISOString()
      );
    }

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  if (customer.router_id) {
    const router = db.prepare("SELECT * FROM routers WHERE id = ?").get(customer.router_id);
    if (router) {
      await provisionRouterUser(router, masterKey, {
        serviceType: customer.service_type,
        username: customer.username,
        password: voucher.code,
        profile: router.hotspot_profile,
        limitUptime: `${voucher.duration_seconds}s`,
        limitBytesTotal: voucher.data_limit_mb ? voucher.data_limit_mb * 1024 * 1024 : 0,
        disabled: false
      }).catch(() => {});
    }
  }

  return {
    voucher: db.prepare("SELECT * FROM vouchers WHERE id = ?").get(voucher.id),
    customer: db.prepare("SELECT * FROM customers WHERE id = ?").get(customer.id)
  };
}

function createInvoiceForCustomer(db, { customerId, packageId, description, dueAt, periodStart, periodEnd, staffId = null }) {
  const customer = db.prepare("SELECT * FROM customers WHERE id = ?").get(customerId);
  if (!customer) throw new Error("Customer not found.");
  const pkg = db.prepare("SELECT * FROM packages WHERE id = ?").get(packageId || customer.package_id);
  if (!pkg) throw new Error("Package not found for invoice.");

  const taxRate = Number(getSetting(db, "tax_rate_percent", "0") || 0);
  const subtotal = Number(pkg.price || 0);
  const taxAmount = Math.round(subtotal * (taxRate / 100) * 100) / 100;
  const totalAmount = Math.round((subtotal + taxAmount) * 100) / 100;
  const now = new Date().toISOString();
  const invId = newId("inv");
  const invNumber = makeInvoiceNumber(db);
  const due = dueAt || new Date(Date.now() + 7 * 86400 * 1000).toISOString();

  db.prepare(
    `INSERT INTO invoices
     (id, invoice_number, customer_id, package_id, description, subtotal, tax_amount, total_amount, amount_paid, status, due_at, period_start, period_end, created_by_staff_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'unpaid', ?, ?, ?, ?, ?)`
  ).run(
    invId,
    invNumber,
    customer.id,
    pkg.id,
    description || `${pkg.name} (${pkg.service_type.toUpperCase()}) subscription`,
    subtotal,
    taxAmount,
    totalAmount,
    due,
    periodStart || now,
    periodEnd || computeExpiryIso(now, pkg.duration_value, pkg.duration_unit),
    staffId,
    now
  );

  return db.prepare("SELECT * FROM invoices WHERE id = ?").get(invId);
}

async function applyPaymentToInvoice(db, masterKey, { invoiceId, amount, provider = "cash", phone = "", mpesaReceipt = "", staffId = null }) {
  const invoice = db.prepare("SELECT * FROM invoices WHERE id = ?").get(invoiceId);
  if (!invoice) throw new Error("Invoice not found.");
  if (invoice.status === "paid" || invoice.status === "void") {
    throw new Error(`Invoice ${invoice.invoice_number} is already ${invoice.status}.`);
  }

  const payAmount = Number(amount);
  if (!Number.isFinite(payAmount) || payAmount <= 0) {
    throw new Error("Payment amount must be greater than zero.");
  }

  const now = new Date().toISOString();
  const currency = getSetting(db, "currency", "KES");
  const newPaid = Math.min(invoice.total_amount, Math.round((Number(invoice.amount_paid || 0) + payAmount) * 100) / 100);
  const newStatus = newPaid >= invoice.total_amount ? "paid" : "partial";
  const txnId = newId("txn");

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE invoices SET amount_paid = ?, status = ?, paid_at = ? WHERE id = ?").run(
      newPaid,
      newStatus,
      newStatus === "paid" ? now : invoice.paid_at,
      invoice.id
    );
    db.prepare(
      `INSERT INTO transactions
       (id, reference, provider, purpose, customer_id, invoice_id, package_id, phone, amount, currency, status, mpesa_receipt, result_desc, staff_id, created_at, completed_at)
       VALUES (?, ?, ?, 'invoice_payment', ?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)`
    ).run(
      txnId,
      makeTxnReference(),
      provider,
      invoice.customer_id,
      invoice.id,
      invoice.package_id,
      phone,
      payAmount,
      currency,
      mpesaReceipt || null,
      `Payment for ${invoice.invoice_number}`,
      staffId,
      now,
      now
    );
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  if (newStatus === "paid" && invoice.package_id) {
    await activateCustomerPackage(db, masterKey, {
      customerId: invoice.customer_id,
      packageId: invoice.package_id,
      extendFromCurrent: true
    });
  }

  return {
    invoice: db.prepare("SELECT * FROM invoices WHERE id = ?").get(invoice.id),
    transaction: db.prepare("SELECT * FROM transactions WHERE id = ?").get(txnId)
  };
}

async function completeMpesaTransaction(db, masterKey, { checkoutRequestId, resultCode, resultDesc = "", mpesaReceipt = "" }) {
  const txn = db.prepare("SELECT * FROM transactions WHERE checkout_request_id = ?").get(checkoutRequestId);
  if (!txn) return null;
  if (txn.status === "completed") return { transaction: txn, alreadyProcessed: true };

  const now = new Date().toISOString();
  if (Number(resultCode) !== 0) {
    db.prepare(
      "UPDATE transactions SET status = 'failed', result_desc = ?, completed_at = ? WHERE id = ?"
    ).run(resultDesc || "M-PESA payment cancelled or failed.", now, txn.id);
    return { transaction: db.prepare("SELECT * FROM transactions WHERE id = ?").get(txn.id), alreadyProcessed: false };
  }

  const receipt = mpesaReceipt || generateSimulatedReceipt();
  let metadata = {};
  try {
    metadata = JSON.parse(txn.metadata_json || "{}");
  } catch {
    metadata = {};
  }

  let issuedVoucherCode = null;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (txn.purpose === "voucher_sale" && txn.package_id && !txn.voucher_id) {
      const batch = createVoucherBatchInternal(db, txn.package_id);
      issuedVoucherCode = batch.code;
      metadata.voucherCode = batch.code;
      db.prepare("UPDATE vouchers SET status = 'sold', sold_at = ? WHERE id = ?").run(now, batch.id);
      db.prepare(
        "UPDATE transactions SET voucher_id = ?, metadata_json = ? WHERE id = ?"
      ).run(batch.id, JSON.stringify(metadata), txn.id);
    }

    if (txn.purpose === "invoice_payment" && txn.invoice_id) {
      const inv = db.prepare("SELECT * FROM invoices WHERE id = ?").get(txn.invoice_id);
      if (inv) {
        const nextPaid = Math.min(inv.total_amount, Number(inv.amount_paid || 0) + Number(txn.amount || 0));
        const nextStatus = nextPaid >= inv.total_amount ? "paid" : "partial";
        db.prepare("UPDATE invoices SET amount_paid = ?, status = ?, paid_at = ? WHERE id = ?").run(
          nextPaid,
          nextStatus,
          nextStatus === "paid" ? now : inv.paid_at,
          inv.id
        );
      }
    }

    db.prepare(
      `UPDATE transactions
       SET status = 'completed', mpesa_receipt = ?, result_desc = ?, completed_at = ?
       WHERE id = ?`
    ).run(receipt, resultDesc || "Payment confirmed via M-PESA", now, txn.id);

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  if ((txn.purpose === "topup" || txn.purpose === "invoice_payment") && txn.customer_id) {
    await activateCustomerPackage(db, masterKey, {
      customerId: txn.customer_id,
      packageId: txn.package_id,
      extendFromCurrent: true
    });
    if (txn.purpose === "topup" && txn.package_id) {
      const inv = createInvoiceForCustomer(db, {
        customerId: txn.customer_id,
        packageId: txn.package_id,
        description: `M-PESA Top-up (${receipt})`
      });
      db.prepare("UPDATE invoices SET amount_paid = total_amount, status = 'paid', paid_at = ? WHERE id = ?").run(
        now,
        inv.id
      );
      db.prepare("UPDATE transactions SET invoice_id = ? WHERE id = ?").run(inv.id, txn.id);
    }
  }

  const finalTxn = db.prepare("SELECT * FROM transactions WHERE id = ?").get(txn.id);
  logAudit(db, {
    actorType: "system",
    actorName: "M-PESA",
    action: "mpesa.payment_completed",
    targetType: "transaction",
    targetId: finalTxn.id,
    details: { receipt, amount: finalTxn.amount, voucherCode: issuedVoucherCode }
  });

  return { transaction: finalTxn, voucherCode: issuedVoucherCode, alreadyProcessed: false };
}

function createVoucherBatchInternal(db, packageId) {
  const pkg = db.prepare("SELECT * FROM packages WHERE id = ?").get(packageId);
  if (!pkg) throw new Error("Package not found.");
  const checkCode = db.prepare("SELECT id FROM vouchers WHERE code = ?");
  let code;
  do {
    code = makeVoucherCode();
  } while (checkCode.get(code));
  const id = newId("vch");
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO vouchers (id, code, package_id, package_name, price, duration_seconds, data_limit_mb, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'available', ?)`
  ).run(id, code, pkg.id, pkg.name, pkg.price, durationToSeconds(pkg.duration_value, pkg.duration_unit), pkg.data_limit_mb, now);
  return { id, code };
}

async function runBillingCycle(db, masterKey) {
  const reminderConfig = getJsonSetting(db, "reminder_config", {
    daysBeforeExpiry: 3,
    autoSuspendOverdue: true,
    whatsappTemplate: "Hello {name}, your Carltech {package} plan expires on {expires_at}. Pay {amount} to stay connected."
  });
  const now = new Date();
  const nowIso = now.toISOString();
  const horizonIso = new Date(now.getTime() + Number(reminderConfig.daysBeforeExpiry || 3) * 86400 * 1000).toISOString();
  const currency = getSetting(db, "currency", "KES");

  let invoicesCreated = 0;
  let remindersQueued = 0;
  let customersSuspended = 0;

  // 1. Mark overdue unpaid invoices
  db.prepare(
    "UPDATE invoices SET status = 'overdue' WHERE status IN ('unpaid', 'partial') AND due_at < ?"
  ).run(nowIso);

  // 2. Generate renewal invoices & expiry reminders for PPPoE customers nearing expiry
  const pppoeCustomers = db
    .prepare(
      `SELECT c.*, p.name AS package_name, p.price AS package_price
       FROM customers c
       LEFT JOIN packages p ON p.id = c.package_id
       WHERE c.service_type = 'pppoe' AND c.status = 'active' AND c.expires_at IS NOT NULL AND c.expires_at <= ?`
    )
    .all(horizonIso);

  for (const cust of pppoeCustomers) {
    const existingOpen = db
      .prepare(
        "SELECT id FROM invoices WHERE customer_id = ? AND status IN ('unpaid', 'partial', 'overdue') LIMIT 1"
      )
      .get(cust.id);
    if (!existingOpen && cust.package_id) {
      const inv = createInvoiceForCustomer(db, {
        customerId: cust.id,
        packageId: cust.package_id,
        dueAt: cust.expires_at
      });
      invoicesCreated++;

      const msg = String(reminderConfig.whatsappTemplate || "")
        .replace("{name}", cust.full_name)
        .replace("{package}", cust.package_name || "Internet")
        .replace("{expires_at}", new Date(cust.expires_at).toLocaleDateString())
        .replace("{amount}", `${currency} ${cust.package_price || 0}`);

      db.prepare(
        `INSERT INTO reminders (id, customer_id, invoice_id, channel, type, message, status, created_at)
         VALUES (?, ?, ?, 'whatsapp', 'invoice_due', ?, 'queued', ?)`
      ).run(newId("rem"), cust.id, inv.id, msg, nowIso);
      remindersQueued++;
    }
  }

  // 3. Auto-expire/suspend customers past expires_at
  if (reminderConfig.autoSuspendOverdue) {
    const expired = db
      .prepare("SELECT * FROM customers WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at < ?")
      .all(nowIso);
    for (const cust of expired) {
      db.prepare("UPDATE customers SET status = 'expired', updated_at = ? WHERE id = ?").run(nowIso, cust.id);
      db.prepare("UPDATE live_sessions SET active = 0 WHERE customer_id = ? AND active = 1").run(cust.id);
      if (cust.router_id) {
        const router = db.prepare("SELECT * FROM routers WHERE id = ?").get(cust.router_id);
        if (router) {
          await disconnectRouterUser(router, masterKey, {
            username: cust.username,
            serviceType: cust.service_type
          }).catch(() => {});
        }
      }
      customersSuspended++;
    }
  }

  return { invoicesCreated, remindersQueued, customersSuspended, ranAt: nowIso };
}

function getAnalyticsSummary(db) {
  const now = new Date();
  const todayPrefix = now.toISOString().slice(0, 10);
  const sevenDaysAgo = new Date(now.getTime() - 6 * 86400 * 1000).toISOString().slice(0, 10);
  const thirtyDaysAgo = new Date(now.getTime() - 29 * 86400 * 1000).toISOString().slice(0, 10);

  const totalRevenue = db
    .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE status = 'completed'")
    .get().total;
  const todayRevenue = db
    .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE status = 'completed' AND substr(created_at, 1, 10) = ?")
    .get(todayPrefix).total;
  const monthRevenue = db
    .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE status = 'completed' AND substr(created_at, 1, 10) >= ?")
    .get(thirtyDaysAgo).total;
  const mpesaRevenue = db
    .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE status = 'completed' AND provider IN ('mpesa_stk', 'mpesa_c2b')")
    .get().total;
  const cashRevenue = db
    .prepare("SELECT COALESCE(SUM(amount), 0) AS total FROM transactions WHERE status = 'completed' AND provider = 'cash'")
    .get().total;

  const activeSessions = db.prepare("SELECT COUNT(*) AS count FROM live_sessions WHERE active = 1").get().count;
  const totalCustomers = db.prepare("SELECT COUNT(*) AS count FROM customers").get().count;
  const activeCustomers = db.prepare("SELECT COUNT(*) AS count FROM customers WHERE status = 'active'").get().count;
  const pppoeCustomers = db.prepare("SELECT COUNT(*) AS count FROM customers WHERE service_type = 'pppoe'").get().count;
  const availableVouchers = db.prepare("SELECT COUNT(*) AS count FROM vouchers WHERE status = 'available'").get().count;
  const totalVouchers = db.prepare("SELECT COUNT(*) AS count FROM vouchers").get().count;
  const unpaidInvoices = db
    .prepare("SELECT COUNT(*) AS count, COALESCE(SUM(total_amount - amount_paid), 0) AS balance FROM invoices WHERE status IN ('unpaid', 'partial', 'overdue')")
    .get();
  const overdueInvoices = db.prepare("SELECT COUNT(*) AS count FROM invoices WHERE status = 'overdue'").get().count;

  // 7-day chart series
  const dailyMap = new Map();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400 * 1000);
    const key = d.toISOString().slice(0, 10);
    const label = d.toLocaleDateString("en-US", { weekday: "short" });
    dailyMap.set(key, { date: key, label, revenue: 0, customers: 0 });
  }
  const txnRows = db
    .prepare("SELECT substr(created_at, 1, 10) AS day, SUM(amount) AS total FROM transactions WHERE status = 'completed' AND substr(created_at, 1, 10) >= ? GROUP BY day")
    .all(sevenDaysAgo);
  for (const row of txnRows) {
    if (dailyMap.has(row.day)) dailyMap.get(row.day).revenue = Number(row.total || 0);
  }
  const custRows = db
    .prepare("SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS count FROM customers WHERE substr(created_at, 1, 10) >= ? GROUP BY day")
    .all(sevenDaysAgo);
  for (const row of custRows) {
    if (dailyMap.has(row.day)) dailyMap.get(row.day).customers = Number(row.count || 0);
  }

  return {
    totalRevenue: Number(totalRevenue || 0),
    todayRevenue: Number(todayRevenue || 0),
    monthRevenue: Number(monthRevenue || 0),
    mpesaRevenue: Number(mpesaRevenue || 0),
    cashRevenue: Number(cashRevenue || 0),
    activeSessions,
    totalCustomers,
    activeCustomers,
    pppoeCustomers,
    availableVouchers,
    totalVouchers,
    unpaidInvoiceCount: unpaidInvoices.count,
    unpaidInvoiceBalance: Number(unpaidInvoices.balance || 0),
    overdueInvoices,
    dailySeries: Array.from(dailyMap.values())
  };
}

module.exports = {
  makeVoucherCode,
  makeInvoiceNumber,
  makeTxnReference,
  createVoucherBatch,
  sellVoucher,
  activateCustomerPackage,
  redeemVoucherForCustomer,
  createInvoiceForCustomer,
  applyPaymentToInvoice,
  completeMpesaTransaction,
  runBillingCycle,
  getAnalyticsSummary
};

