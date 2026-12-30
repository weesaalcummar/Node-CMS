# Release Packaging Dry Run (v1.1.8)

Both production release artifacts built and validated locally without publishing:

| Artifact | Size | Entries | SHA-256 | Preflight |
| --- | ---: | ---: | --- | --- |
| `artifacts/production/BasketHunt-CMS-v1.1.8-linux-x64.zip` | 18.20 MB | 5,166 | `9784527d57eb79738b9a1e01077b3ce161c70eb19896c67012664b88da824983` | PASS (`16/16` deps checked) |
| `artifacts/updates/BasketHunt-CMS-v1.1.8-update.zip` | 18.00 MB | 4,883 | `ea1de438e627d10708d8ff898e665bd80cf0415062d1336c3ef94536cae9feaf` | PASS (unsigned dry-run) |

Security exclusions verified by build scripts: excludes `.git`, `private/`, `shared/`, `log/`, local SQLite DBs, `public/assets/aistudio/`, private signing keys, and dev dependencies.
