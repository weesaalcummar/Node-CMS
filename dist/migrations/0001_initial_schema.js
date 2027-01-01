import { computeMigrationChecksum } from '../src/database/migrations.js';
export const PHASE1_TABLE_NAMES = [
    'installations',
    'administrators',
    'sessions',
    'settings',
    'schema_migrations',
    'update_history',
    'update_jobs',
    'update_logs',
    'backups',
    'audit_logs',
    'login_attempts',
];
export const initialSchemaMigration = {
    id: '0001_initial_schema',
    description: 'Create BasketHunt Enterprise CMS Phase 1 core tables',
    checksum: computeMigrationChecksum('baskethunt-cms-0001-initial-schema-v1.0.0'),
    reversible: false,
    async up(db) {
        const t = (name) => db.table(name);
        if (db.driver === 'mariadb') {
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS \`${t('installations')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        installation_id VARCHAR(64) NOT NULL UNIQUE,
        product VARCHAR(64) NOT NULL,
        version VARCHAR(32) NOT NULL,
        status VARCHAR(24) NOT NULL,
        site_name VARCHAR(160) NOT NULL,
        site_url VARCHAR(255) NOT NULL,
        installed_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS \`${t('administrators')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        full_name VARCHAR(120) NOT NULL,
        email VARCHAR(190) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        role VARCHAR(32) NOT NULL DEFAULT 'super_admin',
        status VARCHAR(24) NOT NULL DEFAULT 'active',
        last_login_at VARCHAR(40) NULL,
        created_at VARCHAR(40) NOT NULL,
        updated_at VARCHAR(40) NOT NULL,
        INDEX idx_admins_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS \`${t('sessions')}\` (
        id CHAR(64) PRIMARY KEY,
        admin_id INT NOT NULL,
        csrf_token CHAR(64) NOT NULL,
        ip_address VARCHAR(64) NOT NULL,
        user_agent VARCHAR(255) NOT NULL,
        reauth_verified_at VARCHAR(40) NULL,
        expires_at VARCHAR(40) NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        last_seen_at VARCHAR(40) NOT NULL,
        revoked_at VARCHAR(40) NULL,
        INDEX idx_sessions_admin (admin_id),
        INDEX idx_sessions_expires (expires_at),
        CONSTRAINT \`${t('fk_sessions_admin')}\` FOREIGN KEY (admin_id) REFERENCES \`${t('administrators')}\`(id) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS \`${t('settings')}\` (
        setting_key VARCHAR(120) PRIMARY KEY,
        setting_value TEXT NOT NULL,
        setting_group VARCHAR(48) NOT NULL DEFAULT 'general',
        updated_at VARCHAR(40) NOT NULL,
        INDEX idx_settings_group (setting_group)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS \`${t('backups')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        backup_id VARCHAR(64) NOT NULL UNIQUE,
        version VARCHAR(32) NOT NULL,
        trigger_type VARCHAR(32) NOT NULL,
        file_path VARCHAR(255) NOT NULL,
        checksum_sha256 CHAR(64) NOT NULL,
        size_bytes BIGINT NOT NULL DEFAULT 0,
        status VARCHAR(24) NOT NULL,
        verified TINYINT(1) NOT NULL DEFAULT 0,
        metadata_json LONGTEXT NOT NULL,
        created_by VARCHAR(190) NULL,
        created_at VARCHAR(40) NOT NULL,
        INDEX idx_backups_status (status),
        INDEX idx_backups_created (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS \`${t('update_jobs')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        job_id VARCHAR(64) NOT NULL UNIQUE,
        package_file VARCHAR(255) NOT NULL,
        from_version VARCHAR(32) NOT NULL,
        to_version VARCHAR(32) NOT NULL,
        action VARCHAR(24) NOT NULL,
        status VARCHAR(24) NOT NULL,
        stage VARCHAR(64) NOT NULL,
        progress INT NOT NULL DEFAULT 0,
        backup_id VARCHAR(64) NULL,
        error_message TEXT NULL,
        started_by VARCHAR(190) NOT NULL,
        started_at VARCHAR(40) NOT NULL,
        completed_at VARCHAR(40) NULL,
        INDEX idx_update_jobs_status (status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS \`${t('update_logs')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        job_id VARCHAR(64) NOT NULL,
        level VARCHAR(16) NOT NULL,
        stage VARCHAR(64) NOT NULL,
        message TEXT NOT NULL,
        created_at VARCHAR(40) NOT NULL,
        INDEX idx_update_logs_job (job_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS \`${t('update_history')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        job_id VARCHAR(64) NOT NULL,
        action VARCHAR(24) NOT NULL,
        from_version VARCHAR(32) NOT NULL,
        to_version VARCHAR(32) NOT NULL,
        status VARCHAR(24) NOT NULL,
        backup_id VARCHAR(64) NULL,
        summary TEXT NOT NULL,
        release_notes LONGTEXT NULL,
        performed_by VARCHAR(190) NOT NULL,
        started_at VARCHAR(40) NOT NULL,
        completed_at VARCHAR(40) NOT NULL,
        INDEX idx_update_history_completed (completed_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS \`${t('audit_logs')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        event_type VARCHAR(64) NOT NULL,
        actor_email VARCHAR(190) NULL,
        ip_address VARCHAR(64) NOT NULL,
        summary VARCHAR(255) NOT NULL,
        metadata_json TEXT NULL,
        created_at VARCHAR(40) NOT NULL,
        INDEX idx_audit_event (event_type),
        INDEX idx_audit_created (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS \`${t('login_attempts')}\` (
        id INT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(190) NOT NULL,
        ip_address VARCHAR(64) NOT NULL,
        succeeded TINYINT(1) NOT NULL DEFAULT 0,
        attempted_at VARCHAR(40) NOT NULL,
        INDEX idx_login_attempts_lookup (email, ip_address, attempted_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
        }
        else {
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS "${t('installations')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        installation_id TEXT NOT NULL UNIQUE,
        product TEXT NOT NULL,
        version TEXT NOT NULL,
        status TEXT NOT NULL,
        site_name TEXT NOT NULL,
        site_url TEXT NOT NULL,
        installed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS "${t('administrators')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        full_name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'super_admin',
        status TEXT NOT NULL DEFAULT 'active',
        last_login_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS "${t('sessions')}" (
        id TEXT PRIMARY KEY,
        admin_id INTEGER NOT NULL,
        csrf_token TEXT NOT NULL,
        ip_address TEXT NOT NULL,
        user_agent TEXT NOT NULL,
        reauth_verified_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        revoked_at TEXT,
        FOREIGN KEY (admin_id) REFERENCES "${t('administrators')}"(id) ON DELETE CASCADE
      )`);
            await db.executeDdl(`CREATE INDEX IF NOT EXISTS idx_sessions_admin ON "${t('sessions')}"(admin_id)`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS "${t('settings')}" (
        setting_key TEXT PRIMARY KEY,
        setting_value TEXT NOT NULL,
        setting_group TEXT NOT NULL DEFAULT 'general',
        updated_at TEXT NOT NULL
      )`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS "${t('backups')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        backup_id TEXT NOT NULL UNIQUE,
        version TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        file_path TEXT NOT NULL,
        checksum_sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        verified INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL,
        created_by TEXT,
        created_at TEXT NOT NULL
      )`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS "${t('update_jobs')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL UNIQUE,
        package_file TEXT NOT NULL,
        from_version TEXT NOT NULL,
        to_version TEXT NOT NULL,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        stage TEXT NOT NULL,
        progress INTEGER NOT NULL DEFAULT 0,
        backup_id TEXT,
        error_message TEXT,
        started_by TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT
      )`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS "${t('update_logs')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        level TEXT NOT NULL,
        stage TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`);
            await db.executeDdl(`CREATE INDEX IF NOT EXISTS idx_update_logs_job ON "${t('update_logs')}"(job_id)`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS "${t('update_history')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        action TEXT NOT NULL,
        from_version TEXT NOT NULL,
        to_version TEXT NOT NULL,
        status TEXT NOT NULL,
        backup_id TEXT,
        summary TEXT NOT NULL,
        release_notes TEXT,
        performed_by TEXT NOT NULL,
        started_at TEXT NOT NULL,
        completed_at TEXT NOT NULL
      )`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS "${t('audit_logs')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        actor_email TEXT,
        ip_address TEXT NOT NULL,
        summary TEXT NOT NULL,
        metadata_json TEXT,
        created_at TEXT NOT NULL
      )`);
            await db.executeDdl(`CREATE TABLE IF NOT EXISTS "${t('login_attempts')}" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL,
        ip_address TEXT NOT NULL,
        succeeded INTEGER NOT NULL DEFAULT 0,
        attempted_at TEXT NOT NULL
      )`);
            await db.executeDdl(`CREATE INDEX IF NOT EXISTS idx_login_attempts_lookup ON "${t('login_attempts')}"(email, ip_address, attempted_at)`);
        }
    },
};
