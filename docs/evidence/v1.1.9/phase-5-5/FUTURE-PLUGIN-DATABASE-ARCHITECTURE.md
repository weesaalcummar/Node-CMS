# Future Independent Plugin Database Architecture (Phase 5.5)

## Goal
Support independently developed BasketHunt enterprise applications (Accounts Directory, PIM, Inventory & POS, CRM) with optional dedicated or shared CMS-managed databases **without** breaking single-database installations or Plugin SDK v1.0.

## Proposed Backward-Compatible Extension (`PluginSdkContext` v1.x)
```ts
// Optional future additive SDK method (default: shared CMS database)
sdk.getDatabase(connectionName?: string): Promise<DatabaseAdapter>;
```
- **Default behavior:** `sdk.db()` continues returning the primary CMS `DatabaseAdapter` with `plg_<plugin>_*` prefixing (zero breaking changes).
- **Registry:** `private/config/databases.json` (mode `0600`, encrypted credentials via `SecretsVaultService`) defines optional named connections (`accounts`, `pim`, `inventory`, `crm`).
- **Authorization:** Plugins declare `databases: ["pim"]` in `plugin.json`; Super Admin grants access per plugin in **Plugin Center**. Cross-database access without grant is denied.
- **Lazy Bounded Pools:** Named pools initialize **only** when an authorized active plugin first calls `sdk.getDatabase(name)`, with independent `connectionLimit`, `queueLimit`, `connectTimeout`, and graceful shutdown hooks.
- **Isolation & Operations:** Each named database tracks its own `schema_migrations`, health probe in `/readyz`, and independent backup/restore policy.
