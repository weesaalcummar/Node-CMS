# Plugin Lifecycle

Install -> Stage -> Verify (optional Ed25519 + SHA-256) -> Migrate -> Register -> HealthCheck -> Active. On disable/rollback/uninstall, CMS unregisters routes, services (`globalPluginServiceRegistry`), and dashboard widgets (`globalDashboardWidgetRegistry`).
