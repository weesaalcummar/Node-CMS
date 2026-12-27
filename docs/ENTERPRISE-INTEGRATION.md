# BasketHunt Enterprise CMS — Core Module Integration Guide (v1.1.5)

This guide documents how future BasketHunt websites and applications integrate with the three hardened enterprise core modules.

## 1. Accounts & OIDC Identity

- **Role of CMS**: The CMS acts as an **OIDC Relying Party (Client)** authenticating users against an external Identity Provider (Okta, Microsoft Entra ID, Auth0, Keycloak, or a central BasketHunt IdP) using Authorization Code + PKCE + State + Nonce.
- **External Identity Binding**: Accounts are matched strictly by `(issuer/preset, sub)`. Automatic email-only account linking is **disabled by default** (`allowTrustedEmailLinking: false`) and requires `email_verified: true` when explicitly enabled.
- **Privilege & Tenant Safety**:
  - `super_admin` claim escalation is blocked by default (`allowSuperAdminMapping: false`).
  - UserInfo `sub` must match the verified ID token `sub`.
  - New JIT-provisioned accounts are **not** automatically added to the primary tenant unless `defaultTenantId` is explicitly configured.
  - Role changes and account suspensions immediately revoke all active sessions.

## 2. Communication Center (`/api/v1/communication/send`)

- **Authentication**: Bearer scoped API key (`Authorization: Bearer <api_key>`) with `tenant:app:write` permission.
- **Headers**: `Idempotency-Key: <unique-request-id>` (prevents duplicate sends on retries).
- **Body**:
  ```json
  {
    "channel": "sms",
    "recipient": "+15551234567",
    "body": "Your BasketHunt verification code is 482910."
  }
  ```
- **Gateway Verification**: `POST /super-admin/modules/communication/subchannel/:channelKey/test` performs an authenticated `GET` with `Bearer` token and accepts only `2xx` responses (`401`/`403` sets status `authentication_failed`; other non-`2xx` sets `degraded`).
- **Delivery Statuses**: `queued` → `submitted` / `delivered` (only when confirmed by provider) / `retrying` / `failed`.

## 3. Storage Management (`/api/v1/storage/*`)

- **Signed Expiring Downloads**:
  - `POST /api/v1/storage/signed-url` with `{ "file_id": "fil_...", "ttl_seconds": 300 }` returns `/media/signed/:fileId?token=...` (HMAC-SHA256 signed, tenant-confined, max 3600s).
- **Integrity-Verified Cloud Migration**:
  - `migrateLocalTenantFilesToCloud()` verifies SHA-256 checksums on downloaded cloud objects before marking `storage_files.provider` as migrated, while preserving local originals.
- **Storage Reconciliation**:
  - `POST /api/v1/storage/reconcile` audits all tenant objects and reports `{ total, verified, missing, mismatches }`.
