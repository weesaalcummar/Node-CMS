# BasketHunt Enterprise CMS v1.1.9 — Database Schema, Index & Query Audit

**Audited Revision:** `feat/ui-refinement-v1.1.8` @ `95b0b0b`  
**Tables Inventoried:** **46** (across `src/database/migrations.ts` + migrations `0001`–`0009`).

## 1. Prioritized Database Findings

| ID | Priority | Feature | Source File | Evidence | Current Behavior | Expected Behavior | Recommended Correction | Regression Risk | Verification Method |
|---|---|---|---|---|---|---|---|---|---|
| DB-01 | P0 | Shared Transaction State | `src/database/mariadb-adapter.ts:30,71,89,399-428`, `src/database/sqlite-adapter.ts:62,355-374`, `src/enterprise/comm-email-service.ts:1565-1600` | `this.txConnection` / `this.inTransaction` stored on singleton adapter | Concurrent requests route into another caller's open transaction and can commit/rollback it prematurely | Isolated per-transaction connection handle | Add `withTransaction(fn)` passing scoped `tx` adapter (or `AsyncLocalStorage`) | Medium | Concurrent outbox + HTTP read/write stress test |
| DB-02 | P0 | Non-Atomic Job Claiming | `src/enterprise/jobs-cache.ts:96-148`, `src/core/app-factory.ts:523-544` | `SELECT * FROM background_jobs WHERE status='queued'...` with no atomic claim | Multi-process/cluster workers execute identical jobs (incl. emails) concurrently | Each job claimed atomically by exactly one worker | Conditional `UPDATE ... SET status='running', locked_by=? WHERE id=? AND status='queued'` or `FOR UPDATE SKIP LOCKED` on MariaDB | Low | Parallel dual-worker claim test |
| DB-03 | P1 | SQLite Index Parity Gap (27+ Missing Indexes) | `migrations/0001_initial_schema.ts:157-279`, `migrations/0002_enterprise_cms_schema.ts:55-993`, `src/database/migrations.ts:171-180` | SQLite creates **zero** secondary indexes across all 33 enterprise tables | Every tenant/status/time query on SQLite performs full table scans | Index parity between MariaDB/MySQL and SQLite | Add additive migration `0010` creating missing SQLite & composite indexes | Low | `EXPLAIN QUERY PLAN` check on SQLite |
| DB-04 | P1 | Missing Hot Composite Indexes (Both Engines) | `src/enterprise/jobs-cache.ts:51-53,101-104`, `src/auth/rate-limiter.ts:17-21`, `src/enterprise/comm-email-service.ts:1555`, `src/enterprise/routes-governance.ts:61,937` | `background_jobs` lacks `(status, scheduled_for, priority, id)` & `(idempotency_key)`; `login_attempts` uses `OR` over `(email, ip_address)`; `comm_messages` lacks `(tenant_id, status)`; `webhook_deliveries` lacks `(tenant_id, id)`; `audit_logs` lacks `(event_type, id)`; `cache_entries` lacks `(expires_at)` | Polling, rate limits, quota counts, and recent-log queries degrade linearly with table size | Indexed range scans | Add targeted indexes in migration `0010` | Low | `EXPLAIN` plan verification on MariaDB 10.11 & SQLite |
| DB-05 | P1 | DDL/MariaDB vs SQLite Divergences | `src/database/migrations.ts:261-277`, `src/database/sqlite-adapter.ts:44-45,88-94`, `src/database/mariadb-adapter.ts:219,249` | MariaDB DDL implicitly commits; SQLite uses `journal_mode = DELETE; synchronous = FULL`; `sqlite-adapter.query()` checks only `startsWith('SELECT'|...)`; `exportSchemaDdl`/`listViews` bypass `txConnection` | Lock contention on SQLite, broken `RETURNING`/commented queries, non-transactional DDL on MariaDB | Documented DDL behavior, WAL mode on SQLite, robust SQL statement detection | Enable `WAL` on SQLite (configurable), strip leading comments before detecting read queries, route helpers through tx | Low | MariaDB + SQLite compatibility test suite |
| DB-06 | P1 | Unbounded `dumpTableRows()` | `src/database/mariadb-adapter.ts:111-115`, `src/database/sqlite-adapter.ts:137-141`, `src/enterprise/migration-service.ts:64`, `src/updater/backup-service.ts:169,359` | `SELECT * FROM table` loads full table into RAM | OOM risk on large `audit_logs`, `analytics_events`, `usage_events`, `sessions`, `comm_messages` | Chunked cursor-paginated streaming exports | Implement chunked `dumpTableRowsPaginated` / async generator | Low | Backup/export test with 50k rows |
| DB-07 | P1 | Unpruned Operational Tables | `src/auth/session.ts:248-254`, `src/auth/rate-limiter.ts:53-57`, `src/enterprise/jobs-cache.ts:224-227` | `SessionService.pruneExpired()` is never called; `login_attempts` & `cache_entries` grow indefinitely | Monotonic table bloat and slower scans | Periodic bounded pruning | Schedule low-frequency cleanup job for expired sessions, old login attempts, expired cache entries | Low | Integration test asserting stale rows pruned |
| DB-08 | P1 | Hardcoded MariaDB Pool Size | `src/database/mariadb-adapter.ts:40-56` | `connectionLimit: 10, queueLimit: 50, connectTimeout: 8000` hardcoded | Concurrent dashboard renders + background workers can saturate pool | Env/config-driven pool parameters | Support `BH_DB_POOL_SIZE` / `DbConfig.connectionLimit` | Low | Connection pool config unit test |
| DB-09 | P2 | Boot-Time N+1 Seeding (~140+ Queries) | `src/enterprise/bootstrap.ts:217-504` | Individual `SELECT ... LIMIT 1` + `INSERT` per setting/role/perm/module/channel/quota/op | Slow cold startup on remote MariaDB | Single batch `INSERT IGNORE` / `ON CONFLICT DO NOTHING` | Refactor bootstrap seeding to batch idempotent inserts | Low | Startup query-count benchmark |
| DB-10 | P2 | Wasteful Queries on Tenant Admin Tabs | `src/enterprise/routes-tenant.ts:51-75,140-185` | `renderTenantSection()` runs all 5 queries on every tab; re-runs `ipPolicy.evaluate()` already run in `preHandler` | 4 unnecessary queries per tab switch | Load only data needed for active tab; rely on `preHandler` IP policy | Switch query dispatch by active tab | Low | Benchmark `/admin/*` SQL count drop |
| DB-11 | P2 | Duplicate `administrators` Lookup per HTML Request | `src/auth/session.ts:103-111`, `src/enterprise/enterprise-context.ts:499-550` | `SessionService.validate()` joins `administrators`; `buildEnterpriseViewDataInternal()` queries it a second time by PK | +1 SQL query on every authenticated page | Single query returning avatar/MFA/OIDC fields | Expand `SessionService.validate()` SELECT columns and reuse | Low | Benchmark SQL count drop (-1/page) |
| DB-12 | P2 | Settings Cache Missing-Key & Invalidation Bugs | `src/enterprise/enterprise-context.ts:154-156`, `src/dashboard/dashboard-routes.ts:258-283`, `src/core/health-service.ts:144-149` | `getSettingValue()` doesn't cache missing keys; `POST /super-admin/settings` never calls `invalidateSettingsCache()`; `probeFullHealth()` bypasses cache | Repeated queries & stale settings after save | Negative caching + immediate invalidation on save | Cache `null` sentinel; call `invalidateSettingsCache()` on update | Low | Unit test for settings update & cache hit |
| DB-13 | P2 | Duplicate `roles` Query on Security Page | `src/enterprise/routes-governance.ts:688,692`, `src/enterprise/rbac-service.ts:34-62` | Queries `roles` directly while `getRolePermissionsMap()` queries `roles` again on cold cache | Duplicate query | Reuse cached role list | Pass/reuse `roles` or extend `rbac-service` | Low | Benchmark `/super-admin/security` |
| DB-14 | P2 | Duplicate `COUNT(*)` / `INSERT`+`UPDATE` | `src/auth/session.ts:56-75`, `src/enterprise/routes-context.ts:291-292`, `src/database/migrations.ts:227-235` | `SessionService.create()` inserts then updates `active_tenant_id`; `operating-mode/transition` runs 2 sequential `COUNT(*)`; `runUp()` calls `ensureMigrationTable()` twice | Extra round-trips | Single `INSERT`, combined query, single DDL check | Inline `active_tenant_id` on INSERT; combine COUNTs; cache table check | Low | Query count assertions |
| DB-15 | P2 | Duplicate Primary Tenant Query on `/` | `src/enterprise/routes-public.ts` (observed in live SQL trace) | `deep-bench-sqlite.json`: `SELECT tenant_id FROM bh_tenants WHERE is_primary = 1 ORDER BY id ASC LIMIT 1` executed **2×** per `GET /` | 1 duplicate SQL query on every public gateway hit | 1 query (request-scoped reuse) | Reuse resolved `tenantId` in `routes-public.ts` | Low | Benchmark `GET /` reports `dupSql = 0` |
| DB-16 | P2 | Unbounded `SELECT` Queries (Missing `LIMIT`) | `routes-governance.ts:58,60,315,688,689,935,936`, `routes-context.ts:337,338`, `routes-tenant.ts:61-68,71`, `routes-modules.ts:173,213,214,274`, `vpn-service.ts:40`, `enterprise-context.ts:192,200`, `session.ts:224`, `update-engine.ts:410` | Unbounded table reads | Memory/latency spikes on large installations | Paginated or bounded retrieval | Add sensible `LIMIT` + pagination | Low | Audit/tenant pagination tests |
| DB-17 | P2 | Unthrottled DB Write on API `GET` | `src/enterprise/routes-api.ts:81` | `UPDATE api_keys SET last_used_at = ?` on every authenticated API request | Write amplification & lock contention on read-heavy API traffic | Throttled updates (e.g., max 1/min matching `sessions.last_seen_at`) | Only update when older than 60s | Low | API load test write count check |
| DB-18 | P3 | Widespread `SELECT *`, Hardcoded Tenant ID & Missing FKs | `dashboard-routes.ts:287`, `routes-governance.ts`, `routes-modules.ts`, `0002_enterprise_cms_schema.ts` | Only `sessions.admin_id` has an explicit SQL FK (1/46 tables); `SELECT *` loads large JSON blobs | Orphan risk & excess payload transfer | Explicit column projection; dynamic `getPrimaryTenantId(db)`; FK plan | Replace `SELECT *` on hot paths; remove hardcoded `tn_primary_001` | Low | Integration tests |

## 2. Complete Table Inventory (46 Tables)

1. `schema_migrations` (`migrations.ts:158`, 7 cols)
2. `installations` (`0001`, 9 cols)
3. `administrators` (`0001`+`0004`/`0005`/`0006`, 20 cols)
4. `sessions` (`0001`+`0004`/`0005`, 12 cols, **only SQL FK**: `admin_id -> administrators(id) ON DELETE CASCADE`)
5. `settings` (`0001`, 4 cols)
6. `backups` (`0001`, 12 cols)
7. `update_jobs` (`0001`, 14 cols)
8. `update_logs` (`0001`, 6 cols)
9. `update_history` (`0001`, 12 cols)
10. `audit_logs` (`0001`+`0003`, 8 cols)
11. `login_attempts` (`0001`, 5 cols)
12. `tenants` (`0002`+`0008`, 21 cols)
13. `applications` (`0002`, 11 cols)
14. `tenant_applications` (`0002`, 5 cols)
15. `tenant_memberships` (`0002`, 6 cols)
16. `roles` (`0002`+`0005`, 8 cols)
17. `permissions` (`0002`, 5 cols)
18. `role_permissions` (`0002`, 2 cols)
19. `operating_mode_history` (`0002`, 7 cols)
20. `detachable_modules` (`0002`, 17 cols)
21. `module_events` (`0002`, 7 cols)
22. `storage_files` (`0002`+`0004`/`0006`/`0009`, 22 cols)
23. `search_index_entries` (`0002`, 11 cols)
24. `media_assets` (`0002`, 11 cols)
25. `entitlements` (`0002`, 6 cols)
26. `quota_policies` (`0002`, 8 cols)
27. `usage_events` (`0002`, 8 cols)
28. `analytics_events` (`0002`, 8 cols)
29. `comm_channels` (`0002`, 9 cols)
30. `comm_messages` (`0002`+`0009`, 12 cols)
31. `ip_policies` (`0002`+`0007`, 12 cols)
32. `themes` (`0002`, 9 cols)
33. `tenant_branding` (`0002`+`0003`/`0006`, 15 cols)
34. `plugins` (`0002`, 15 cols)
35. `plugin_compliance_reports` (`0002`, 10 cols)
36. `api_keys` (`0002`, 12 cols)
37. `api_operations` (`0002`, 11 cols)
38. `webhooks` (`0002`, 10 cols)
39. `webhook_deliveries` (`0002`, 11 cols)
40. `background_jobs` (`0002`, 17 cols)
41. `cache_entries` (`0002`, 6 cols)
42. `secrets_vault` (`0002`, 13 cols)
43. `migration_archives` (`0002`, 12 cols)
44. `public_content_declarations` (`0002`, 13 cols)
45. `vpn_connections` (`0007`, 19 cols)
46. `trusted_update_keys` (`0008`, 17 cols)
