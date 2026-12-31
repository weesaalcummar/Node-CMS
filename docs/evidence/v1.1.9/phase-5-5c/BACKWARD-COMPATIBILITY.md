# Phase 5.5C — Backward Compatibility

- Legacy v1.0 `database-dump.json` archives are automatically detected and restored using batched transactional inserts.
- Legacy `BHE1` single-shot encrypted payloads are automatically decrypted alongside `BHE2` chunked streams.
- Verified explicitly by `STR-18` across SQLite, MariaDB 10.11, and MySQL 8.0.
