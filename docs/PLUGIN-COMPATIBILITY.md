# BasketHunt Enterprise CMS v2.1.0 — Plugin Compatibility Matrix

| Plugin Package | Version | Upload & Stage | Install / Upgrade | Boot & Register | Native `/admin` Group | SQLite | MariaDB / MySQL | Notes |
|---|---|---|---|---|---|---|---|---|
| `bh-starter-plugin` | `1.0.0` | Verified | Verified | Verified | Verified | Pass | Supported | Official SDK v1.1 starter plugin |
| `bh-pharmacy-pim` | `1.4.1` | Verified | Verified | Verified (285ms) | `PIM` (order 20) | Partial* | Native | *`/admin/pim/products` uses `GREATEST()` (plugin-side MySQL/MariaDB SQL) |
| `bh-pharmacy-inventory` | `1.1.2 → 1.1.3` | Verified | Verified | Verified (122ms) | `Inventory` (order 60) | Pass | Native | Native `/admin/inventory` renders HTTP 200 |
| `bh-pharmacy-inventory` | `1.2.1` | Present locally | Verify in test run | — | `Inventory` | — | — | Latest locally available archive |
| `POS plugin` | — | Not present locally | **UNVERIFIED** | — | — | — | — | Not found in UP Pharmacy `artifacts/plugins/` |

## Sidebar Ordering Contract (All Versions ≥ v2.1.0)
1. Dynamically registered plugin menu groups (sorted by `order`, then `label`)
2. Ungrouped plugin menus (inside `Applications`, hidden when empty)
3. **Application Admin** (always last menu group)
4. **Back to Super Admin** (Super Admin only)

## SDK Compatibility
| Plugin `sdkVersion` | CMS v2.0.0 | CMS v2.1.0 (SDK 1.1.0) |
|---|---|---|
| *(omitted / 1.0)* | Supported | Supported (backward compatible) |
| `>=1.0.0` | Supported | Supported |
| `>=1.1.0` | Incompatible | Supported |
| `>=2.0.0` | Incompatible | Rejected cleanly with actionable message |
