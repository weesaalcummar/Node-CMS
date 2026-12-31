# Restoration Recovery Architecture & Stage Policy

| Stage | On Interruption | Recovery Strategy | Data Safety Guarantee |
|-------|----------------|-------------------|-----------------------|
| `safety_backup` | Maintenance enabled on restart | `rollback_to_safety` or `resume_source` | DB untouched; safety backup preserved |
| `schema_restore` | Maintenance enabled on restart | `rollback_to_safety` (default) | Rebuilds clean State B schema from verified archive |
| `record_restore` | Maintenance enabled on restart | `rollback_to_safety` (default) | Eliminates mixed State A / State B rows |
| `media_restore` | Maintenance enabled on restart | `rollback_to_safety` (default) | Restores verified media files cleanly |
| `config_restore` | Maintenance enabled on restart | `rollback_to_safety` (default) | Atomic config snapshot replacement |
| `final_verify` | Maintenance enabled on restart | `rollback_to_safety` (default) | Completes only after table/index/view verification |
| Recovery interrupted (2nd crash) | Journal retains `retryCount` & `interrupted_detected` | Re-run `recoverInterruptedRestore()` | Deterministic completion on retry |
