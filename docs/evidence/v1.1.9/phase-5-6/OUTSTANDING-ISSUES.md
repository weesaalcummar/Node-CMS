# Phase 5.6 / 5.5D1 — Outstanding Issues & External Blockers

## Application Defects
- **None open locally.** Every locally reproducible defect identified in Phases 5.5D / 5.6 / 5.5D1 has been resolved and verified on this branch.

## External Infrastructure Blockers (Outside Local Control)
1. **GitHub Actions billing block (`EXT-01`):** Repository runners refuse to start jobs due to account billing/spending limit. Do not repeatedly dispatch blocked workflows until billing is restored by the repository owner.
2. **Exact target DB versions unavailable locally (`EXT-02`):** Local environment has Homebrew `13.1.2-MariaDB` (verified cleanly via isolated disposable instance on port `13306`, then cleaned up). No local `MySQL 8.0`, `MariaDB 10.11`, or Docker daemon is installed; those exact versions must be verified on CI or a Linux staging host.
3. **macOS `kern.ipc.somaxconn=128` (`HTTP-01` note):** Explains `ECONNRESET` at `c=250`/`500` when socket churn overflows the listen backlog during `fresh`/`gradual` burst tests. Zero HTTP `500`/`502`/`503`/`429`/`ETIMEDOUT` occurred in any mode. Confirm higher-concurrency behavior on Linux staging where `somaxconn` is typically `4096+`.
