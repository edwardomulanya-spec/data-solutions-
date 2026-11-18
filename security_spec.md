# Security Specification: Vidziko Bundles Solutions

## 1. Data Invariants
1. **Bundles**: Only administrators can create, update, or delete telecom bundles and their prices. Public users have read-only access.
2. **Orders**: Anyone (guests or authenticated members) can create a valid purchase order. Order statuses and payment validations can only be altered by authorized administrators.
3. **Users**: Users can create their own account upon registration, but account status MUST default to `pending` with role `user` and no self-assigned referral code. Only administrators can approve accounts, assign roles, and issue referral codes.
4. **Referral Codes**: Generated and managed strictly by administrators. Public read is permitted for checkout verification.
5. **Site Settings & Roles**: Dynamic frontend configuration and RBAC definitions are readable by clients but strictly writable only by administrators.
6. **Administrator Identification**: The primary system administrator is bootstrapped via `omulanyaedward@gmail.com` or documents in `/admins/{adminId}`.
7. **Account Contact & Login Email Changes**: Authenticated users may only create `/account_change_requests/{requestId}` for their own `uid` with initial `status: "pending"`. Only administrators may approve, reject, or directly overwrite `users/{uid}.email`, `users/{uid}.phone`, and synced store owner records.
8. **Hashed Identity Lookup (`/account_lookups/{lookupId}`)**: `list` is globally denied to prevent user enumeration. `get` is permitted by deterministic SHA-256 ID to enforce email/phone uniqueness before request submission and resolve updated login emails cleanly.

## 2. Dirty Dozen Malicious Payloads
1. **Self-Approval Attack**: User registers and attempts to set `status: "approved"` in `/users/{uid}`. Result: REJECTED.
2. **Privilege Escalation Attack**: User attempts to set `role: "admin"` in `/users/{uid}`. Result: REJECTED.
3. **Self-Referral Creation Attack**: User writes directly to `/referral_codes/{code}` to generate their own code. Result: REJECTED.
4. **Bundle Price Tampering**: Malicious visitor attempts to update a 10GB bundle price from 600 to 1. Result: REJECTED.
5. **Order Status Falsification**: Malicious visitor attempts to update order status to `completed` without payment verification. Result: REJECTED.
6. **Cross-User Profile Hijack**: User `A` attempts to write or update user `B`'s profile document or hijack user `B`'s `/account_lookups/{hashId}`. Result: REJECTED.
7. **Ghost Field Injection**: Attempting to inject hidden keys `isSuperUser: true` into a bundle, order, or change request. Result: REJECTED.
8. **Oversized Field / DoS**: Attempting to inject a 500KB string into the `recipientPhone`, `displayName`, or `newEmail` field. Result: REJECTED.
9. **Admin Document Takeover**: Authenticated user attempts to write their UID into `/admins/{uid}`. Result: REJECTED.
10. **Role Definition Hijack**: Authenticated user attempts to add write permissions to `guest` in `/roles/guest`. Result: REJECTED.
11. **Site Configuration Defacement**: Non-admin attempts to overwrite `/site_settings/general` with malicious text. Result: REJECTED.
12. **Unverified Email Impersonation / Self-Approve Contact Change**: Attacker attempts to approve their own `/account_change_requests/{id}` or directly overwrite `/users/{uid}.email` without admin approval. Result: REJECTED.

