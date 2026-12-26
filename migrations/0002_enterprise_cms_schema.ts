import type { MigrationDefinition } from '../src/database/migrations.js';
import { computeMigrationChecksum } from '../src/database/migrations.js';

export const ENTERPRISE_TABLE_NAMES = [
  'tenants',
  'applications',
  'tenant_applications',
  'tenant_memberships',
  'roles',
  'permissions',
  'role_permissions',
  'operating_mode_history',
  'detachable_modules',
  'module_events',
  'storage_files',
  'search_index_entries',
  'media_assets',
  'entitlements',
  'quota_policies',
  'usage_events',
  'analytics_events',
  'comm_channels',
  'comm_messages',
  'ip_policies',
  'themes',
  'tenant_branding',
  'plugins',
  'plugin_compliance_reports',
  'api_keys',
  'api_operations',
  'webhooks',
  'webhook_deliveries',
  'background_jobs',
  'cache_entries',
  'secrets_vault',
  'migration_archives',
  'public_content_declarations',
];

export const enterpriseCmsSchemaMigration: MigrationDefinition = {
  id: '0002_enterprise_cms_schema',
  description: 'Add BasketHunt Enterprise CMS multi-tenant core, 9 detachable modules, governance, API/webhooks, jobs, vault, and SEO tables',
  checksum: computeMigrationChecksum('baskethunt-cms-0002-enterprise-schema-v1.0.0'),
  reversible: false,
  async up(db) {
    const t = (name: string) => db.table(name);
    const isMaria = db.driver === 'mariadb';

    const ddl = async (mariaSql: string, sqliteSql: string) => {
      await db.executeDdl(isMaria ? mariaSql : sqliteSql);
    };

    // 1. Tenants / Organizations (core invariant from day one, even in single_tenant mode)
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('tenants')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL UNIQUE,
        name VARCHAR(160) NOT NULL,
        slug VARCHAR(120) NOT NULL UNIQUE,
        status VARCHAR(24) NOT NULL DEFAULT 'active',
        is_primary TINYINT(1) NOT NULL DEFAULT 0,
        central_ref VARCHAR(120) NULL,
        contact_email VARCHAR(190) NULL,
        notes TEXT NULL,
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        INDEX idx_tenants_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('tenants')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'active',
        is_primary INTEGER NOT NULL DEFAULT 0,
        central_ref TEXT,
        contact_email TEXT,
        notes TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`
    );

    // 2. Applications
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('applications')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        app_id VARCHAR(64) NOT NULL UNIQUE,
        slug VARCHAR(80) NOT NULL UNIQUE,
        name VARCHAR(160) NOT NULL,
        description VARCHAR(255) NULL,
        launch_url VARCHAR(255) NOT NULL DEFAULT '/',
        theme_slug VARCHAR(80) NOT NULL DEFAULT 'baskethunt-enterprise',
        status VARCHAR(24) NOT NULL DEFAULT 'active',
        ip_fail_closed TINYINT(1) NOT NULL DEFAULT 1,
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('applications')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        app_id TEXT NOT NULL UNIQUE,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT,
        launch_url TEXT NOT NULL DEFAULT '/',
        theme_slug TEXT NOT NULL DEFAULT 'baskethunt-enterprise',
        status TEXT NOT NULL DEFAULT 'active',
        ip_fail_closed INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`
    );

    // 3. Tenant <-> Application assignments
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('tenant_applications')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL,
        app_id VARCHAR(64) NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'active',
        assigned_at VARCHAR(40) NOT NULL,
        UNIQUE KEY uq_tenant_app (tenant_id, app_id),
        INDEX idx_ta_tenant (tenant_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('tenant_applications')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        assigned_at TEXT NOT NULL,
        UNIQUE (tenant_id, app_id)
      )`
    );

    // 4. Tenant memberships (user <-> tenant + role)
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('tenant_memberships')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL,
        admin_id INT NOT NULL,
        role_slug VARCHAR(48) NOT NULL DEFAULT 'tenant_admin',
        status VARCHAR(24) NOT NULL DEFAULT 'active',
        created_at VARCHAR(40) NOT NULL,
        UNIQUE KEY uq_tenant_member (tenant_id, admin_id),
        INDEX idx_tm_admin (admin_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('tenant_memberships')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        admin_id INTEGER NOT NULL,
        role_slug TEXT NOT NULL DEFAULT 'tenant_admin',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        UNIQUE (tenant_id, admin_id)
      )`
    );

    // 5. RBAC Roles & Permissions
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('roles')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        slug VARCHAR(48) NOT NULL UNIQUE,
        name VARCHAR(120) NOT NULL,
        scope VARCHAR(24) NOT NULL DEFAULT 'global',
        description VARCHAR(255) NULL,
        is_system TINYINT(1) NOT NULL DEFAULT 0,
        created_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('roles')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'global',
        description TEXT,
        is_system INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`
    );

    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('permissions')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        code VARCHAR(96) NOT NULL UNIQUE,
        label VARCHAR(160) NOT NULL,
        resource VARCHAR(48) NOT NULL,
        scope VARCHAR(24) NOT NULL DEFAULT 'global'
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('permissions')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'global'
      )`
    );

    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('role_permissions')}\` (
        role_slug VARCHAR(48) NOT NULL,
        permission_code VARCHAR(96) NOT NULL,
        PRIMARY KEY (role_slug, permission_code)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('role_permissions')}" (
        role_slug TEXT NOT NULL,
        permission_code TEXT NOT NULL,
        PRIMARY KEY (role_slug, permission_code)
      )`
    );

    // 6. Operating mode history
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('operating_mode_history')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        from_mode VARCHAR(32) NOT NULL,
        to_mode VARCHAR(32) NOT NULL,
        status VARCHAR(24) NOT NULL,
        checks_json LONGTEXT NOT NULL,
        actor_email VARCHAR(190) NOT NULL,
        created_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('operating_mode_history')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_mode TEXT NOT NULL,
        to_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        checks_json TEXT NOT NULL,
        actor_email TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`
    );

    // 7. Detachable Modules (exact 9 modules) & Module Events
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('detachable_modules')}\` (
        module_key VARCHAR(48) PRIMARY KEY,
        module_number INT NOT NULL,
        name VARCHAR(120) NOT NULL,
        description VARCHAR(255) NOT NULL,
        contract_version VARCHAR(24) NOT NULL DEFAULT '1.0.0',
        active_provider VARCHAR(32) NOT NULL DEFAULT 'local',
        local_status VARCHAR(32) NOT NULL DEFAULT 'local_active',
        central_provider VARCHAR(64) NULL,
        central_status VARCHAR(32) NOT NULL DEFAULT 'not_configured',
        health_status VARCHAR(32) NOT NULL DEFAULT 'local_active',
        central_config_json LONGTEXT NULL,
        last_test_at VARCHAR(40) NULL,
        last_test_result VARCHAR(255) NULL,
        last_verified_at VARCHAR(40) NULL,
        removal_unlocked TINYINT(1) NOT NULL DEFAULT 0,
        blockers_json TEXT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('detachable_modules')}" (
        module_key TEXT PRIMARY KEY,
        module_number INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        contract_version TEXT NOT NULL DEFAULT '1.0.0',
        active_provider TEXT NOT NULL DEFAULT 'local',
        local_status TEXT NOT NULL DEFAULT 'local_active',
        central_provider TEXT,
        central_status TEXT NOT NULL DEFAULT 'not_configured',
        health_status TEXT NOT NULL DEFAULT 'local_active',
        central_config_json TEXT,
        last_test_at TEXT,
        last_test_result TEXT,
        last_verified_at TEXT,
        removal_unlocked INTEGER NOT NULL DEFAULT 0,
        blockers_json TEXT,
        updated_at TEXT NOT NULL
      )`
    );

    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('module_events')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        module_key VARCHAR(48) NOT NULL,
        action VARCHAR(48) NOT NULL,
        status VARCHAR(24) NOT NULL,
        actor_email VARCHAR(190) NOT NULL,
        details TEXT NULL,
        created_at VARCHAR(40) NOT NULL,
        INDEX idx_mod_events_key (module_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('module_events')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        module_key TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        actor_email TEXT NOT NULL,
        details TEXT,
        created_at TEXT NOT NULL
      )`
    );

    // 8. Module 3: Storage Management
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('storage_files')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        file_id VARCHAR(64) NOT NULL UNIQUE,
        tenant_id VARCHAR(64) NOT NULL,
        app_id VARCHAR(64) NOT NULL,
        owner_email VARCHAR(190) NOT NULL,
        original_name VARCHAR(255) NOT NULL,
        storage_ref VARCHAR(255) NOT NULL,
        provider VARCHAR(32) NOT NULL DEFAULT 'local',
        mime_type VARCHAR(120) NOT NULL,
        size_bytes BIGINT NOT NULL DEFAULT 0,
        checksum_sha256 CHAR(64) NOT NULL,
        visibility VARCHAR(24) NOT NULL DEFAULT 'private',
        category VARCHAR(32) NOT NULL DEFAULT 'document',
        created_at VARCHAR(40) NOT NULL,
        INDEX idx_files_tenant (tenant_id),
        INDEX idx_files_app (app_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('storage_files')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        owner_email TEXT NOT NULL,
        original_name TEXT NOT NULL,
        storage_ref TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'local',
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        checksum_sha256 TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'private',
        category TEXT NOT NULL DEFAULT 'document',
        created_at TEXT NOT NULL
      )`
    );

    // 9. Module 4: Universal Search & Indexing
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('search_index_entries')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        entry_id VARCHAR(64) NOT NULL UNIQUE,
        tenant_id VARCHAR(64) NOT NULL,
        app_id VARCHAR(64) NOT NULL,
        resource_type VARCHAR(64) NOT NULL,
        resource_id VARCHAR(120) NOT NULL,
        title VARCHAR(255) NOT NULL,
        body_text TEXT NOT NULL,
        visibility VARCHAR(24) NOT NULL DEFAULT 'private',
        permission_required VARCHAR(96) NULL,
        updated_at VARCHAR(40) NOT NULL,
        INDEX idx_search_tenant (tenant_id),
        INDEX idx_search_type (resource_type)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('search_index_entries')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body_text TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'private',
        permission_required TEXT,
        updated_at TEXT NOT NULL
      )`
    );

    // 10. Module 5: Media Optimization & Conversion (NO local video transcoding!)
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('media_assets')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        media_id VARCHAR(64) NOT NULL UNIQUE,
        file_id VARCHAR(64) NOT NULL,
        tenant_id VARCHAR(64) NOT NULL,
        app_id VARCHAR(64) NOT NULL,
        media_type VARCHAR(24) NOT NULL,
        original_ref VARCHAR(255) NOT NULL,
        processing_status VARCHAR(32) NOT NULL DEFAULT 'original_only',
        derivatives_json TEXT NULL,
        processor_mode VARCHAR(24) NOT NULL DEFAULT 'local',
        updated_at VARCHAR(40) NOT NULL,
        INDEX idx_media_tenant (tenant_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('media_assets')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        media_id TEXT NOT NULL UNIQUE,
        file_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        media_type TEXT NOT NULL,
        original_ref TEXT NOT NULL,
        processing_status TEXT NOT NULL DEFAULT 'original_only',
        derivatives_json TEXT,
        processor_mode TEXT NOT NULL DEFAULT 'local',
        updated_at TEXT NOT NULL
      )`
    );

    // 11. Module 6: Entitlements, Quotas & Metering
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('entitlements')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL,
        feature_key VARCHAR(80) NOT NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 1,
        source VARCHAR(24) NOT NULL DEFAULT 'local',
        updated_at VARCHAR(40) NOT NULL,
        UNIQUE KEY uq_entitlement (tenant_id, feature_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('entitlements')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        feature_key TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        source TEXT NOT NULL DEFAULT 'local',
        updated_at TEXT NOT NULL,
        UNIQUE (tenant_id, feature_key)
      )`
    );

    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('quota_policies')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL,
        resource_key VARCHAR(64) NOT NULL,
        policy_mode VARCHAR(24) NOT NULL DEFAULT 'unlimited',
        limit_value BIGINT NULL,
        exhaustion_action VARCHAR(24) NOT NULL DEFAULT 'block',
        unit VARCHAR(24) NOT NULL DEFAULT 'count',
        updated_at VARCHAR(40) NOT NULL,
        UNIQUE KEY uq_quota (tenant_id, resource_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('quota_policies')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        policy_mode TEXT NOT NULL DEFAULT 'unlimited',
        limit_value INTEGER,
        exhaustion_action TEXT NOT NULL DEFAULT 'block',
        unit TEXT NOT NULL DEFAULT 'count',
        updated_at TEXT NOT NULL,
        UNIQUE (tenant_id, resource_key)
      )`
    );

    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('usage_events')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        idempotency_key VARCHAR(96) NOT NULL UNIQUE,
        tenant_id VARCHAR(64) NOT NULL,
        app_id VARCHAR(64) NOT NULL,
        resource_key VARCHAR(64) NOT NULL,
        amount BIGINT NOT NULL DEFAULT 1,
        period_month VARCHAR(7) NOT NULL,
        recorded_at VARCHAR(40) NOT NULL,
        INDEX idx_usage_tenant_period (tenant_id, resource_key, period_month)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('usage_events')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        idempotency_key TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        amount INTEGER NOT NULL DEFAULT 1,
        period_month TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      )`
    );

    // 12. Module 7: Universal Analytics (separate from Audit Trail!)
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('analytics_events')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        event_id VARCHAR(64) NOT NULL UNIQUE,
        event_name VARCHAR(64) NOT NULL,
        tenant_id VARCHAR(64) NOT NULL,
        app_id VARCHAR(64) NOT NULL,
        actor_ref VARCHAR(120) NULL,
        payload_json TEXT NULL,
        created_at VARCHAR(40) NOT NULL,
        INDEX idx_analytics_tenant (tenant_id),
        INDEX idx_analytics_name (event_name),
        INDEX idx_analytics_created (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('analytics_events')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        event_name TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        actor_ref TEXT,
        payload_json TEXT,
        created_at TEXT NOT NULL
      )`
    );

    // 13. Module 8: Communication Center (4 independent channels)
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('comm_channels')}\` (
        channel_key VARCHAR(24) PRIMARY KEY,
        name VARCHAR(64) NOT NULL,
        active_provider VARCHAR(24) NOT NULL DEFAULT 'local',
        status VARCHAR(32) NOT NULL DEFAULT 'local_active',
        central_provider VARCHAR(64) NULL,
        config_json TEXT NULL,
        last_test_at VARCHAR(40) NULL,
        last_test_result VARCHAR(255) NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('comm_channels')}" (
        channel_key TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        active_provider TEXT NOT NULL DEFAULT 'local',
        status TEXT NOT NULL DEFAULT 'local_active',
        central_provider TEXT,
        config_json TEXT,
        last_test_at TEXT,
        last_test_result TEXT,
        updated_at TEXT NOT NULL
      )`
    );

    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('comm_messages')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        message_id VARCHAR(64) NOT NULL UNIQUE,
        idempotency_key VARCHAR(96) NULL,
        tenant_id VARCHAR(64) NOT NULL,
        channel_key VARCHAR(24) NOT NULL,
        recipient VARCHAR(190) NOT NULL,
        subject VARCHAR(255) NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'queued',
        provider_used VARCHAR(32) NOT NULL DEFAULT 'local',
        attempts INT NOT NULL DEFAULT 1,
        error_message TEXT NULL,
        created_at VARCHAR(40) NOT NULL,
        INDEX idx_comm_msg_tenant (tenant_id),
        INDEX idx_comm_msg_channel (channel_key)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('comm_messages')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        idempotency_key TEXT,
        tenant_id TEXT NOT NULL,
        channel_key TEXT NOT NULL,
        recipient TEXT NOT NULL,
        subject TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        provider_used TEXT NOT NULL DEFAULT 'local',
        attempts INTEGER NOT NULL DEFAULT 1,
        error_message TEXT,
        created_at TEXT NOT NULL
      )`
    );

    // 14. Module 9: Application IP Security
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('ip_policies')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        policy_id VARCHAR(64) NOT NULL UNIQUE,
        tenant_id VARCHAR(64) NOT NULL,
        app_id VARCHAR(64) NULL,
        scope VARCHAR(24) NOT NULL DEFAULT 'tenant',
        action VARCHAR(16) NOT NULL DEFAULT 'allow',
        cidr_rule VARCHAR(80) NOT NULL,
        label VARCHAR(160) NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 1,
        created_by VARCHAR(190) NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        INDEX idx_ip_tenant (tenant_id),
        INDEX idx_ip_app (app_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('ip_policies')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        policy_id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        app_id TEXT,
        scope TEXT NOT NULL DEFAULT 'tenant',
        action TEXT NOT NULL DEFAULT 'allow',
        cidr_rule TEXT NOT NULL,
        label TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`
    );

    // 15. Theme Center & Tenant Branding (Permanent built-in)
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('themes')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        slug VARCHAR(80) NOT NULL UNIQUE,
        name VARCHAR(120) NOT NULL,
        version VARCHAR(24) NOT NULL DEFAULT '1.0.0',
        status VARCHAR(24) NOT NULL DEFAULT 'published',
        is_default TINYINT(1) NOT NULL DEFAULT 0,
        allowed_tokens_json TEXT NOT NULL,
        description VARCHAR(255) NULL,
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('themes')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '1.0.0',
        status TEXT NOT NULL DEFAULT 'published',
        is_default INTEGER NOT NULL DEFAULT 0,
        allowed_tokens_json TEXT NOT NULL,
        description TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`
    );

    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('tenant_branding')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL,
        app_id VARCHAR(64) NOT NULL DEFAULT 'default',
        theme_slug VARCHAR(80) NOT NULL DEFAULT 'baskethunt-enterprise',
        primary_color VARCHAR(16) NOT NULL DEFAULT '#FF6B00',
        accent_color VARCHAR(16) NOT NULL DEFAULT '#111318',
        logo_file_id VARCHAR(64) NULL,
        updated_by VARCHAR(190) NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        UNIQUE KEY uq_branding (tenant_id, app_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('tenant_branding')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        app_id TEXT NOT NULL DEFAULT 'default',
        theme_slug TEXT NOT NULL DEFAULT 'baskethunt-enterprise',
        primary_color TEXT NOT NULL DEFAULT '#FF6B00',
        accent_color TEXT NOT NULL DEFAULT '#111318',
        logo_file_id TEXT,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (tenant_id, app_id)
      )`
    );

    // 16. Plugin Governance & Plugin Center (Permanent built-in)
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('plugins')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        plugin_id VARCHAR(80) NOT NULL UNIQUE,
        name VARCHAR(120) NOT NULL,
        version VARCHAR(24) NOT NULL,
        description VARCHAR(255) NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'installed',
        compliance_status VARCHAR(24) NOT NULL DEFAULT 'verified',
        requires_restart TINYINT(1) NOT NULL DEFAULT 0,
        permissions_json TEXT NULL,
        api_capabilities_json TEXT NULL,
        services_used_json TEXT NULL,
        manifest_json LONGTEXT NULL,
        installed_by VARCHAR(190) NOT NULL,
        installed_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('plugins')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        plugin_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'installed',
        compliance_status TEXT NOT NULL DEFAULT 'verified',
        requires_restart INTEGER NOT NULL DEFAULT 0,
        permissions_json TEXT,
        api_capabilities_json TEXT,
        services_used_json TEXT,
        manifest_json TEXT,
        installed_by TEXT NOT NULL,
        installed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`
    );

    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('plugin_compliance_reports')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        report_id VARCHAR(64) NOT NULL UNIQUE,
        plugin_id VARCHAR(80) NOT NULL,
        version VARCHAR(24) NOT NULL,
        outcome VARCHAR(24) NOT NULL,
        violations_json LONGTEXT NOT NULL,
        warnings_json TEXT NULL,
        remediation TEXT NULL,
        checked_by VARCHAR(190) NOT NULL,
        checked_at VARCHAR(40) NOT NULL,
        INDEX idx_pcr_plugin (plugin_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('plugin_compliance_reports')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        report_id TEXT NOT NULL UNIQUE,
        plugin_id TEXT NOT NULL,
        version TEXT NOT NULL,
        outcome TEXT NOT NULL,
        violations_json TEXT NOT NULL,
        warnings_json TEXT,
        remediation TEXT,
        checked_by TEXT NOT NULL,
        checked_at TEXT NOT NULL
      )`
    );

    // 17. Universal REST API Keys, Operation Registry & Webhooks
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('api_keys')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        key_id VARCHAR(64) NOT NULL UNIQUE,
        tenant_id VARCHAR(64) NOT NULL,
        name VARCHAR(120) NOT NULL,
        key_prefix VARCHAR(24) NOT NULL,
        key_hash CHAR(64) NOT NULL UNIQUE,
        scopes_json TEXT NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'active',
        last_used_at VARCHAR(40) NULL,
        created_by VARCHAR(190) NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        revoked_at VARCHAR(40) NULL,
        INDEX idx_apikeys_tenant (tenant_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('api_keys')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key_id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scopes_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        last_used_at TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      )`
    );

    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('api_operations')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        operation_id VARCHAR(96) NOT NULL UNIQUE,
        plugin_id VARCHAR(80) NOT NULL,
        method VARCHAR(12) NOT NULL,
        path VARCHAR(160) NOT NULL,
        permission_code VARCHAR(96) NOT NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 0,
        rate_limit_rpm INT NOT NULL DEFAULT 60,
        idempotent TINYINT(1) NOT NULL DEFAULT 1,
        description VARCHAR(255) NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('api_operations')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operation_id TEXT NOT NULL UNIQUE,
        plugin_id TEXT NOT NULL,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        permission_code TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        rate_limit_rpm INTEGER NOT NULL DEFAULT 60,
        idempotent INTEGER NOT NULL DEFAULT 1,
        description TEXT,
        updated_at TEXT NOT NULL
      )`
    );

    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('webhooks')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        webhook_id VARCHAR(64) NOT NULL UNIQUE,
        tenant_id VARCHAR(64) NOT NULL,
        app_id VARCHAR(64) NOT NULL,
        target_url VARCHAR(255) NOT NULL,
        events_json TEXT NOT NULL,
        secret_id VARCHAR(64) NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'active',
        created_by VARCHAR(190) NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        INDEX idx_webhooks_tenant (tenant_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('webhooks')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        webhook_id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        app_id TEXT NOT NULL,
        target_url TEXT NOT NULL,
        events_json TEXT NOT NULL,
        secret_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`
    );

    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('webhook_deliveries')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        delivery_id VARCHAR(64) NOT NULL UNIQUE,
        webhook_id VARCHAR(64) NOT NULL,
        tenant_id VARCHAR(64) NOT NULL,
        event_name VARCHAR(80) NOT NULL,
        payload_json TEXT NOT NULL,
        status VARCHAR(24) NOT NULL,
        http_status INT NULL,
        attempts INT NOT NULL DEFAULT 1,
        error_message TEXT NULL,
        delivered_at VARCHAR(40) NOT NULL,
        INDEX idx_whd_webhook (webhook_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('webhook_deliveries')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        delivery_id TEXT NOT NULL UNIQUE,
        webhook_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        event_name TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        http_status INTEGER,
        attempts INTEGER NOT NULL DEFAULT 1,
        error_message TEXT,
        delivered_at TEXT NOT NULL
      )`
    );

    // 18. Background Jobs, Queues & Tenant-Scoped Cache
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('background_jobs')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        job_id VARCHAR(64) NOT NULL UNIQUE,
        queue_name VARCHAR(48) NOT NULL DEFAULT 'default',
        job_type VARCHAR(64) NOT NULL,
        tenant_id VARCHAR(64) NOT NULL,
        app_id VARCHAR(64) NOT NULL DEFAULT 'central-cms',
        idempotency_key VARCHAR(96) NULL,
        priority INT NOT NULL DEFAULT 5,
        status VARCHAR(24) NOT NULL DEFAULT 'queued',
        attempts INT NOT NULL DEFAULT 0,
        max_attempts INT NOT NULL DEFAULT 3,
        payload_json TEXT NULL,
        result_json TEXT NULL,
        error_message TEXT NULL,
        scheduled_for VARCHAR(40) NOT NULL,
        completed_at VARCHAR(40) NULL,
        created_at VARCHAR(40) NOT NULL,
        INDEX idx_jobs_queue_status (queue_name, status),
        INDEX idx_jobs_tenant (tenant_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('background_jobs')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL UNIQUE,
        queue_name TEXT NOT NULL DEFAULT 'default',
        job_type TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        app_id TEXT NOT NULL DEFAULT 'central-cms',
        idempotency_key TEXT,
        priority INTEGER NOT NULL DEFAULT 5,
        status TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        payload_json TEXT,
        result_json TEXT,
        error_message TEXT,
        scheduled_for TEXT NOT NULL,
        completed_at TEXT,
        created_at TEXT NOT NULL
      )`
    );

    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('cache_entries')}\` (
        cache_key VARCHAR(190) PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL,
        namespace VARCHAR(48) NOT NULL DEFAULT 'default',
        value_json LONGTEXT NOT NULL,
        expires_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        INDEX idx_cache_tenant (tenant_id),
        INDEX idx_cache_ns (namespace)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('cache_entries')}" (
        cache_key TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        namespace TEXT NOT NULL DEFAULT 'default',
        value_json TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`
    );

    // 19. Encrypted Secrets Vault (AES-256-GCM at rest)
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('secrets_vault')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        secret_id VARCHAR(64) NOT NULL UNIQUE,
        name VARCHAR(120) NOT NULL UNIQUE,
        scope VARCHAR(32) NOT NULL DEFAULT 'platform',
        provider_tag VARCHAR(64) NULL,
        ciphertext LONGTEXT NOT NULL,
        iv VARCHAR(48) NOT NULL,
        auth_tag VARCHAR(48) NOT NULL,
        version INT NOT NULL DEFAULT 1,
        status VARCHAR(24) NOT NULL DEFAULT 'active',
        created_by VARCHAR(190) NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        rotated_at VARCHAR(40) NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('secrets_vault')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        secret_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL DEFAULT 'platform',
        provider_tag TEXT,
        ciphertext TEXT NOT NULL,
        iv TEXT NOT NULL,
        auth_tag TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'active',
        created_by TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        rotated_at TEXT
      )`
    );

    // 20. Migration Center Archives (separate from Update Center!)
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('migration_archives')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        archive_id VARCHAR(64) NOT NULL UNIQUE,
        mode VARCHAR(24) NOT NULL DEFAULT 'full',
        consistency_mode VARCHAR(24) NOT NULL DEFAULT 'offline',
        scope_json TEXT NOT NULL,
        file_path VARCHAR(255) NOT NULL,
        checksum_sha256 CHAR(64) NOT NULL,
        size_bytes BIGINT NOT NULL DEFAULT 0,
        cms_version VARCHAR(32) NOT NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'verified',
        created_by VARCHAR(190) NOT NULL,
        created_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('migration_archives')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        archive_id TEXT NOT NULL UNIQUE,
        mode TEXT NOT NULL DEFAULT 'full',
        consistency_mode TEXT NOT NULL DEFAULT 'offline',
        scope_json TEXT NOT NULL,
        file_path TEXT NOT NULL,
        checksum_sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        cms_version TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'verified',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`
    );

    // 21. Public Content & SEO Gateway Declarations
    await ddl(
      `CREATE TABLE IF NOT EXISTS \`${t('public_content_declarations')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        content_id VARCHAR(64) NOT NULL UNIQUE,
        tenant_id VARCHAR(64) NOT NULL,
        app_slug VARCHAR(80) NOT NULL,
        plugin_id VARCHAR(80) NOT NULL,
        slug VARCHAR(120) NOT NULL,
        title VARCHAR(200) NOT NULL,
        meta_description VARCHAR(255) NULL,
        body_text LONGTEXT NOT NULL,
        visibility VARCHAR(24) NOT NULL DEFAULT 'public',
        indexable TINYINT(1) NOT NULL DEFAULT 1,
        canonical_url VARCHAR(255) NULL,
        updated_at VARCHAR(40) NOT NULL,
        UNIQUE KEY uq_public_slug (app_slug, slug),
        INDEX idx_pub_visibility (visibility, indexable)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      `CREATE TABLE IF NOT EXISTS "${t('public_content_declarations')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content_id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        app_slug TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        meta_description TEXT,
        body_text TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'public',
        indexable INTEGER NOT NULL DEFAULT 1,
        canonical_url TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE (app_slug, slug)
      )`
    );
  },
};
