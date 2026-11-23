# Vidziko Bundles Solutions — Full-Stack Telecom Storefront & Multi-Store Platform

A production-ready full-stack web application using **React + TypeScript + Vite**, **Node.js + Express**, **SQLite (`better-sqlite3`)** as the primary persistent database, and **Firebase Authentication** exclusively for user identity (Google Sign-In & Email/Password).

---

## Architecture Overview

- **Frontend (`src/`)**: Preserves the full storefront UI, multi-store routing (`?store=slug`), member dashboard, admin console, M-Pesa Till/Paybill STK Push checkout, manual payment instructions, and airtime purchase flow.
- **Backend (`server.ts`, `src/server/`)**: Node.js + Express server (`port 3000`) serving the API (`/api/*` & `/api/v1/*`) and Vite SPA.
- **Authentication (`src/lib/firebase.ts`, `src/server/authVerifier.ts`)**:
  - Client uses **Firebase Authentication** (`firebase/auth`) for Google Sign-In, Email/Password sign-up/login, email verification, password reset, and credential updates.
  - Backend verifies Firebase ID tokens via **Firebase Admin SDK** (`verifyIdToken`) before permitting protected operations.
  - Plaintext passwords are never stored in SQLite.
- **Primary Database (`src/server/sqliteDb.ts`, `src/server/sqliteGateway.ts`)**:
  - **SQLite** via `better-sqlite3` (`SQLITE_DB_PATH` or `data/vidziko.db`) with `WAL` journal mode and `PRAGMA foreign_keys = ON`.
  - **Zero Firestore usage** — all application data is permanently stored in SQLite across restarts.

---

## SQLite Database Schema

Managed automatically with versioned migrations (`schema_migrations`) on server startup:

- `users` — Internal user ID (`USR-...`), Firebase UID, profile info, auth provider, phone, role, status, timestamps.
- `admins` — Authorized administrator/super-admin identities.
- `deleted_accounts` — Registry blocking re-entry of deleted accounts.
- `stores` — Storefront records created by store owners (`slug`, `owner_uid`, `store_number`, subscription, sales counters).
- `offers` — Telecom products (Safaricom, Airtel, Telkom; Data, SMS, Minutes, Airtime), pricing, validity, featured/active flags, and optional `store_id`.
- `orders` — Customer & guest orders with authoritative server-calculated prices, product snapshot, recipient/payer phone numbers, `payment_status`, and `fulfilment_status`.
- `payments` — M-Pesa STK Push, Manual Paybill, and Manual Till transactions with receipt numbers, CheckoutRequestID, MerchantRequestID, callback payload, and verification timestamps.
- `payment_callbacks` — Idempotent Safaricom Daraja callback log preventing duplicate confirmations.
- `order_status_history` — Audit trail of every order status change.
- `admin_activity_logs` — Audit trail of administrative actions.
- `referral_codes`, `reviews`, `subscription_plans`, `roles`, `site_settings`, `account_lookups`, `account_change_requests`, `api_keys`, `notifications`, `voucher_codes`, `kv_docs`.

---

## Environment Configuration

Copy `.env.example` to `.env` and configure:

- `SQLITE_DB_PATH="data/vidziko.db"` — File path for persistent SQLite storage.
- `FIREBASE_PROJECT_ID` — Firebase project ID used for Auth token verification (defaults to `firebase-applet-config.json`).
- **M-Pesa Till (`CustomerBuyGoodsOnline`)**: `till_consumer_key`, `till_consumer_secret_key`, `till_pass_key`, `till_short_code`, `till_store_number`.
- **M-Pesa Paybill (`CustomerPayBillOnline`)**: `consumer_key`, `consumer_secret_key`, `pass_key`, `short_code`.
- **Daraja Callback**: `MPESA_ENV` (`sandbox` or `production`), `MPESA_CALLBACK_URL`.
- **Instalipa Airtime (Optional)**: `INSTALIPA_API_KEY`, `INSTALIPA_SECRET_KEY`, `INSTALIPA_ACCOUNT_ID`, `INSTALIPA_AIRTIME_URL`, `INSTALIPA_ENV`.

> **Security**: Never place Daraja credentials, Instalipa secrets, or Firebase Admin private keys in `VITE_*` variables or frontend files.

---

## REST API Endpoints

All endpoints are accessible under both `/api/...` and `/api/v1/...`:

### Health & Config
- `GET /api/health` — System health, SQLite connectivity check, supported networks, payment channel status.
- `GET /api/mpesa/config` — Public safe Till/Paybill numbers (admins also receive masked env key status).

### Users & Profiles (Protected — Bearer Firebase ID Token)
- `GET / POST /api/users/me` — Sync/create or fetch the authenticated user's SQLite profile.
- `PUT / PATCH /api/users/me` — Update display name, phone number, or photo URL.
- `GET /api/users/me/orders` — List orders belonging to the authenticated user (and their owned store).
- `GET /api/users/me/payments` — List payment transactions belonging to the authenticated user.

### Offers & Stores
- `GET /api/offers` — Filter offers dynamically by `network`, `category`, `storeId`, `includeInactive`, and `search`.
- `GET /api/offers/:id` — Retrieve a single offer from SQLite.
- `POST /api/admin/offers` — Create an offer (Admin / Store Owner scoped).
- `PUT / PATCH /api/admin/offers/:id` — Update an offer.
- `DELETE /api/admin/offers/:id` — Delete an offer.
- `POST /api/stores/verify` — Verify/activate a store via owner or verification token.

### Orders & Payments
- `POST /api/orders` — Create an order; backend calculates price/discount strictly from SQLite.
- `GET /api/orders` — List orders (admin gets all; user/store owner gets scoped records).
- `GET /api/orders/:id` — Retrieve order status.
- `POST /api/payments/stk-push` — Initiate Daraja STK Push for an order using server-stored amount.
- `POST /api/payments/manual` — Generate unique Paybill/Till instructions (`PENDING` until verified).
- `POST /api/payments/callback` — Idempotent Daraja callback webhook updating payment, order, metrics, and fulfilment inside a SQLite transaction.
- `GET /api/payments/:id` — Retrieve payment status (owner or admin only).

### Administration (Protected — Admin / Super Admin)
- `GET /api/admin/dashboard` — Aggregated counts and revenue metrics from SQLite.
- `GET / POST /api/admin/users` & `PATCH / DELETE /api/admin/users/:uid` — User management & role assignment.
- `GET /api/admin/stores` — Manage registered stores.
- `GET /api/admin/orders` — Search and filter all orders.
- `GET /api/admin/payments` — Inspect all payment transactions & callback logs.
- `POST /api/admin/payments/:id/reconcile` — Admin-verified reconciliation of pending manual payments.
- `GET /api/admin/activities` — View administrative audit trail.

---

## Running Locally & Deploying

### Local Development
```bash
npm install
cp .env.example .env
npm run dev
```
The Express + Vite server runs on `http://localhost:3000`.

### Production Build & Start
```bash
npm run build
npm start
```
Ensure `SQLITE_DB_PATH` points to persistent disk storage in production and `MPESA_CALLBACK_URL` points to your public HTTPS domain (`https://your-domain.com/api/v1/payments/callback`).
