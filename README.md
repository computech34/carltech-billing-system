# Carltech Wi-Fi & ISP Billing v2.0

A zero-dependency, production-grade Wi-Fi Hotspot & PPPoE/Home Fiber billing system built with Node.js (`>=22.13.0`), SQLite (`node:sqlite`), and modular HTML/CSS/JS.

## Features

- **Normalized SQLite Schema (`src/db.js`)**: Automatically creates and migrates legacy `app_state` / `administrators` / `customer_accounts` records into normalized tables (`staff_users`, `packages`, `customers`, `vouchers`, `voucher_batches`, `invoices`, `transactions`, `routers`, `live_sessions`, `reminders`, `shift_reconciliations`, `audit_logs`).
- **Role-Based Access Control & Audit Logging (`src/auth.js`)**: Supports `admin`, `cashier`, and `technician` accounts, salted `scrypt` password hashes, encrypted gateway/Daraja secrets (`AES-256-GCM`), HTTPOnly `SameSite=Strict` cookies, and immutable audit logs.
- **M-PESA Daraja Integration (`src/mpesa.js`)**: Supports **Simulator mode** (built-in instant testing), **Daraja Sandbox**, and **Daraja Production** for STK Push (`/api/mpesa/callback`) and C2B Paybill/Till (`/api/mpesa/c2b/confirmation`).
- **MikroTik RouterOS Connector (`src/mikrotik.js`)**: Multi-router management supporting RouterOS v7 REST API, classic RouterOS Binary API (TCP 8728 / TLS 8729), and a built-in Simulator, plus a one-click RouterOS setup script generator.
- **Vouchers, PPPoE Invoicing & Shift Reconciliation (`src/billing.js`)**: Batch voucher generation (1–100 codes), printable QR voucher sheets (`src/qr.js`), automated PPPoE monthly invoicing & expiry suspension, WhatsApp reminder queue, and cashier drawer reconciliation.
- **Upgraded Customer Portal (`connect.html`)**: Account login, direct voucher redemption, live countdown timer & data usage bar, M-PESA STK Push top-up/purchase, and scannable Smart TV QR code + 6-digit PIN linking.

## Run locally

Requires Node.js 22.13 or newer. From PowerShell in this folder:

```powershell
npm start
```

On first start, the terminal prints a one-time setup code. Open `http://127.0.0.1:3000`, enter that code, and create the initial administrator account (password ≥ 12 characters).

## Run automated tests

```powershell
npm test
```

## Security notes

- The server binds to `127.0.0.1:3000` by default.
- Non-loopback `HOST` bindings require both `TLS_CERT_FILE` and `TLS_KEY_FILE` so credentials and captive portal sessions are protected over HTTPS.
- Set `CARLTECH_MASTER_KEY` in production environments to control the AES-256-GCM key used to encrypt stored RouterOS and M-PESA Daraja secrets.
