# Customer Data Integrity Verification

- **Plugin records (`PW-40`):** Deterministic SHA-256 checksum over sorted `(tenant_id, title, note)` rows verified identical before and after failed migration (Package B), failed initialization (Package C), failed health check (Package D), corrected upgrade (Package E), and repeated failure cycle (`PLG-20`).
- **Settings, permissions & tenant assignments (`PW-40`):** Verified intact across all 3 database engines (`SQLite`, `MariaDB 10.11`, `MySQL 8.0`).
- **Unrelated plugins & media (`PW-40`):** `bh-unrelated-demo@1.0.0`, `log/stderr.log` sentinel, and uploaded media SHA-256 verified unchanged.
- **State A vs State B (`REC-15`):** Independent SHA-256 state digests over tenants and settings confirm zero mixed State A / State B records after interruption at all 6 stages and after a second interruption during recovery.
