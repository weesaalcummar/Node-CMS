# BasketHunt Enterprise CMS — Core Module Integration Guide (v1.1.5)

This guide documents how future BasketHunt websites and applications integrate with the three hardened enterprise core modules, plus the OIDC Identity Provider gap analysis.

## 1. Accounts & OIDC Identity

- **Current Role of CMS**: BasketHunt CMS currently functions exclusively as an **OIDC Client / Relying Party (RP)** authenticating users against external Identity Providers (Okta, Microsoft Entra ID, Auth0, Keycloak, or a central OIDC IdP) using Authorization Code + PKCE + State + Nonce. It does **not** currently function as an OIDC Identity Provider (IdP / Authorization Server).
- **External Identity Binding**: Accounts are matched strictly by `(issuer/preset, sub)`. Automatic email-only account linking is **disabled by default** (`allowTrustedEmailLinking: false`) and requires `email_verified: true` when explicitly enabled.
- **Privilege & Tenant Safety**:
  - `super_admin` claim escalation is blocked by default (`allowSuperAdminMapping: false`).
  - UserInfo `sub` must match the verified ID token `sub`.
  - New JIT-provisioned accounts are **not** automatically added to the primary tenant unless `defaultTenantId` is explicitly configured.
  - Role changes and account suspensions immediately revoke all active sessions, and the last active Super Administrator is protected against suspension/deletion.
- **Central Account Directory Readiness & Architecture Gap Analysis**:
  To evolve BasketHunt CMS into BasketHunt's own centralized Accounts Directory (Identity Provider) for external BasketHunt websites without introducing custom authentication protocols, the following OIDC Authorization Server components are required in a future release:
  1. **OIDC Discovery & JWKS**: `GET /.well-known/openid-configuration` and `GET /.well-known/jwks.json` backed by rotating RS256/EdDSA signing keys in `SecretsVaultService`.
  2. **OAuth2 / OIDC Endpoints**: `/oauth2/authorize` (PKCE S256, `state`, `nonce`, consent), `/oauth2/token` (authorization code + refresh token rotation), `/oauth2/userinfo`, `/oauth2/revoke`, and `/oauth2/logout` (RP-initiated / back-channel logout).
  3. **Client Registry & Tenant/App Claims**: Persisted OAuth2 client table (`client_id`, `redirect_uris`, allowed scopes, tenant/app audience) emitting standard `sub`, `email`, `email_verified`, `tenant_id`, and `roles` claims per application.
  4. **Existing Reusable Foundation**: Account directory, scrypt password hashing, TOTP MFA + recovery codes, session revocation, RBAC permissions, and audit logging are already implemented and ready to back an OIDC IdP engine (such as `oidc-provider`).

## 2. Communication Center (`/api/v1/communication/*`)

- **Outbox & Worker Dispatch**: `enqueueCommMessage()` enforces recipient opt-out suppression (`setCommPreference`), tenant sending quotas (`quota_policies`), and `idempotency_key` deduplication, then queues a `comm_dispatch` job processed via `JobsAndCacheService` with atomic row locking (`status = 'processing'`), exponential backoff (`retrying`), and dead-letter queueing (`dead_letter`).
- **Templates**: `saveCommTemplate()` and `renderCommTemplate()` support safe `{{variable}}` interpolation.
- **API Send Endpoint**: `POST /api/v1/communication/send` (Bearer scoped API key with `tenant:app:write` + `Idempotency-Key` header).
- **Delivery Webhooks**: `POST /api/v1/communication/webhook/:provider` verifies HMAC-SHA256 (`x-comm-signature`, `x-comm-timestamp` within 5-minute window) and rejects replayed `eventId`s before updating delivery statuses (`delivered`, `bounced`, `complained`, `failed`).
- **Gateway Verification**: `POST /super-admin/modules/communication/subchannel/:channelKey/test` performs an authenticated `GET` with `Bearer` token and accepts only `2xx` responses (`401`/`403` → `authentication_failed`; other non-`2xx` → `degraded`).

## 3. Storage Management (`/api/v1/storage/*`)

- **Signed Expiring Downloads**: `POST /api/v1/storage/signed-url` with `{ "file_id": "fil_...", "ttl_seconds": 300 }` returns `/media/signed/:fileId?token=...` (HMAC-SHA256 signed, tenant-confined, max 3600s).
- **Checkpointed Cloud Migration**: `runCheckpointedCloudMigration()` persists checkpoints (`storage_migration:<tenantId>`), verifies SHA-256 checksums on downloaded cloud objects before updating `storage_files.provider`, and supports `pauseCloudMigration()`, `cancelCloudMigration()`, and `rollbackCloudMigration()`.
- **Storage Reconciliation & Orphan Detection**: `reconcileTenantStorage()` (`POST /api/v1/storage/reconcile`) and `detectOrphanedStorageFiles()` verify object integrity and identify unreferenced disk files or missing objects.
