import crypto from 'node:crypto';
import { z } from 'zod';
import type { AppPaths } from '../core/paths.js';
import { ensurePrivateDirectories } from '../core/paths.js';
import { ConfigStore, type StoredAppConfig } from '../config/config-store.js';
import { createDatabaseAdapter } from '../database/database-manager.js';
import type { DbCompatibilityInfo, DbConfig } from '../database/types.js';
import { validateTablePrefix } from '../database/types.js';
import { MigrationEngine, MigrationExecutionError } from '../database/migrations.js';
import { acquireExclusiveLock, releaseExclusiveLock } from '../database/schema-helpers.js';
import { initialSchemaMigration, PHASE1_TABLE_NAMES } from '../../migrations/0001_initial_schema.js';
import { ENTERPRISE_TABLE_NAMES, enterpriseCmsSchemaMigration } from '../../migrations/0002_enterprise_cms_schema.js';
import { tenantIsolationAndBrandingMigration } from '../../migrations/0003_tenant_isolation_and_branding.js';
import { directoryStorageCommMigration } from '../../migrations/0004_directory_storage_comm_providers.js';
import { enterpriseRbacSamlIsolationMigration } from '../../migrations/0005_enterprise_rbac_saml_tenant_isolation.js';
import { centralMediaManagementMigration } from '../../migrations/0006_central_media_management.js';
import { vpnIpSecurityAndHealthMigration } from '../../migrations/0007_vpn_ip_security_and_health.js';
import { PRIMARY_TENANT_ID, seedEnterpriseBaseline } from '../enterprise/bootstrap.js';
import { hashPassword, validatePasswordStrength } from '../auth/password.js';
import { CMS_VERSION, PRODUCT_ID, SUPPORTED_LANGUAGES, SUPPORTED_TIMEZONES } from '../core/constants.js';
import { AppError, ConflictError, ValidationError } from '../core/errors.js';
import { sanitizeSlugUrl } from '../utilities/format.js';

export const ALL_CMS_TABLE_NAMES = Array.from(
  new Set([...PHASE1_TABLE_NAMES, ...ENTERPRISE_TABLE_NAMES, 'vpn_connections'])
);

export interface InstallFailureDiagnostic {
  failedMigrationId?: string;
  failedOperation: string;
  dbEngine: string;
  dbVersion?: string;
  dbErrorCode?: string;
  dbErrno?: number;
  remediation: string;
  retrySafe: boolean;
}

export class InstallerDiagnosticError extends AppError {
  public readonly diagnostic: InstallFailureDiagnostic;

  constructor(
    message: string,
    statusCode: number,
    code: string,
    diagnostic: InstallFailureDiagnostic
  ) {
    super(message, statusCode, code, diagnostic);
    this.name = 'InstallerDiagnosticError';
    this.diagnostic = diagnostic;
  }
}

export function sanitizeSecretText(text: string, secrets: Array<string | undefined>): string {
  let out = String(text || '');
  for (const s of secrets) {
    if (s && s.length >= 2) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  out = out.replace(/(password\s*[:=]\s*)(['"]?)[^'"\s,;]+(\2)/gi, '$1[REDACTED]');
  return out;
}

function buildInstallDiagnostic(
  err: unknown,
  context: {
    operation: string;
    dbEngine: string;
    dbVersion?: string;
    secrets: Array<string | undefined>;
  }
): { message: string; statusCode: number; code: string; diagnostic: InstallFailureDiagnostic } {
  const e = err as Error & {
    code?: string;
    errno?: number;
    statusCode?: number;
    migrationId?: string;
    dbCode?: string;
    dbErrno?: number;
  };
  const rawMsg = e instanceof Error ? e.message : String(err);
  const cleanMsg = sanitizeSecretText(rawMsg, context.secrets);

  if (err instanceof InstallerDiagnosticError) {
    return {
      message: sanitizeSecretText(err.message, context.secrets),
      statusCode: err.statusCode,
      code: err.code,
      diagnostic: {
        ...err.diagnostic,
        remediation: sanitizeSecretText(err.diagnostic.remediation, context.secrets),
      },
    };
  }

  if (err instanceof MigrationExecutionError) {
    const dbCode = err.dbCode || e.code;
    const dbErrno = err.dbErrno ?? e.errno;
    let remediation = 'Verify database schema privileges (CREATE, ALTER, INDEX, INSERT, UPDATE) and retry installation safely.';
    if (dbCode === 'ER_TABLEACCESS_DENIED_ERROR' || dbCode === 'ER_DBACCESS_DENIED_ERROR' || dbErrno === 1142) {
      remediation = 'Grant CREATE, ALTER, INDEX, INSERT, UPDATE, DELETE, and DROP privileges on this database to the configured user, then retry.';
    } else if (dbCode === 'ER_TOO_LONG_KEY' || dbErrno === 1071) {
      remediation = 'Enable InnoDB dynamic row format / large prefix (MariaDB 10.6+ or MySQL 8.0+) and retry installation.';
    } else if (dbCode === 'ER_PARSE_ERROR' || dbErrno === 1064) {
      remediation = 'Verify the database server is MariaDB 10.4+ or MySQL 8.0+ and check the private server log for the failing DDL statement.';
    } else if (/checksum mismatch/i.test(cleanMsg)) {
      remediation = 'Existing schema_migrations history does not match this release checksum. Use a fresh table prefix or restore matching application files.';
    }
    return {
      message: cleanMsg,
      statusCode: 400,
      code: 'MIGRATION_FAILED',
      diagnostic: {
        failedMigrationId: err.migrationId,
        failedOperation: 'schema_migration',
        dbEngine: context.dbEngine,
        dbVersion: context.dbVersion,
        dbErrorCode: dbCode,
        dbErrno,
        remediation,
        retrySafe: true,
      },
    };
  }

  const code = e?.dbCode || e?.code;
  const errno = e?.dbErrno ?? e?.errno;
  let remediation = 'Review the database connection settings and retry installation.';
  if (code === 'ER_ACCESS_DENIED_ERROR' || errno === 1045) {
    remediation = 'Verify the database username, password, and host allow-list on your MariaDB/MySQL server.';
  } else if (code === 'ER_BAD_DB_ERROR' || errno === 1049) {
    remediation = 'Create the target database in your hosting panel first, or double-check the database name.';
  } else if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT') {
    remediation = 'Confirm the database host, port (3306), and firewall/socket settings are reachable from Node.js.';
  } else if (err instanceof ConflictError) {
    remediation = 'Use a unique table prefix (e.g. bh2_), an empty database, or check the explicit authorization option below to re-link the existing installation without deleting tenant data.';
  }

  return {
    message: cleanMsg,
    statusCode: err instanceof AppError ? err.statusCode : 400,
    code: err instanceof AppError ? err.code : 'INSTALL_FAILED',
    diagnostic: {
      failedOperation: context.operation,
      dbEngine: context.dbEngine,
      dbVersion: context.dbVersion,
      dbErrorCode: typeof code === 'string' ? code : undefined,
      dbErrno: typeof errno === 'number' ? errno : undefined,
      remediation,
      retrySafe: true,
    },
  };
}

export const dbInputSchema = z.object({
  driver: z.enum(['mariadb', 'sqlite']).default('mariadb'),
  host: z.string().trim().max(190).optional(),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  database: z.string().trim().max(120).optional(),
  user: z.string().trim().max(120).optional(),
  password: z.string().max(255).optional(),
  prefix: z.string().trim().max(16).default('bh_'),
  tls: z.union([z.boolean(), z.literal('on'), z.literal('true'), z.literal('1'), z.literal('')]).optional(),
  allowExistingOverwrite: z.boolean().optional(),
});

export const siteInputSchema = z.object({
  siteName: z.string().trim().min(2, 'Website name must be at least 2 characters.').max(120),
  siteUrl: z.string().trim().min(4, 'Website URL is required.').max(255),
  adminPath: z.string().trim().max(64).default('/'),
  timezone: z.string().trim().refine((v) => SUPPORTED_TIMEZONES.includes(v), 'Unsupported timezone.'),
  language: z.string().trim().refine((v) => SUPPORTED_LANGUAGES.some((l) => l.code === v), 'Unsupported language.'),
});

export const adminInputSchema = z.object({
  fullName: z.string().trim().min(2, 'Full name is required.').max(120),
  email: z.string().trim().toLowerCase().email('Please provide a valid email address.').max(190),
  password: z.string().min(10).max(128),
  confirmPassword: z.string(),
});

export function normalizeDbConfig(raw: z.infer<typeof dbInputSchema>, paths: AppPaths): DbConfig {
  const prefix = validateTablePrefix(raw.prefix || 'bh_');
  if (raw.driver === 'sqlite') {
    return {
      driver: 'sqlite',
      prefix,
      sqlitePath: paths.sqliteDbFile,
    };
  }
  if (!raw.host || !raw.database || !raw.user) {
    throw new ValidationError('Hostname, database name, and username are required for MariaDB/MySQL.');
  }
  return {
    driver: 'mariadb',
    host: raw.host,
    port: raw.port || 3306,
    database: raw.database,
    user: raw.user,
    password: raw.password || '',
    prefix,
    tls: raw.tls === true || raw.tls === 'on' || raw.tls === 'true' || raw.tls === '1',
    tlsRejectUnauthorized: true,
  };
}

export class InstallerService {
  private readonly paths: AppPaths;
  private readonly configStore: ConfigStore;
  private readonly onInstalled: (config: StoredAppConfig) => Promise<void>;

  constructor(
    paths: AppPaths,
    configStore: ConfigStore,
    onInstalled: (config: StoredAppConfig) => Promise<void>
  ) {
    this.paths = paths;
    this.configStore = configStore;
    this.onInstalled = onInstalled;
  }

  public async testDatabaseConnection(rawInput: unknown): Promise<DbCompatibilityInfo> {
    if (this.configStore.isInstalled()) {
      throw new ConflictError('BasketHunt Enterprise CMS is already installed.');
    }
    const parsed = dbInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new ValidationError(parsed.error.issues[0]?.message || 'Invalid database settings.');
    }
    const dbConfig = normalizeDbConfig(parsed.data, this.paths);
    const adapter = createDatabaseAdapter(dbConfig, this.paths);
    try {
      const info = await adapter.checkCompatibility(dbConfig.prefix, ALL_CMS_TABLE_NAMES);
      return info;
    } catch (err) {
      const built = buildInstallDiagnostic(err, {
        operation: 'database_preflight',
        dbEngine: dbConfig.driver === 'mariadb' ? 'MariaDB / MySQL' : 'SQLite',
        secrets: [dbConfig.password],
      });
      throw new InstallerDiagnosticError(
        built.message,
        built.statusCode,
        built.code,
        built.diagnostic
      );
    } finally {
      await adapter.close();
    }
  }

  public async executeInstall(input: {
    db: unknown;
    site: unknown;
    admin: unknown;
  }): Promise<{ version: string; adminEmail: string; steps: string[]; resumedFromPartial: boolean; warnings: string[] }> {
    if (this.configStore.isInstalled()) {
      throw new ConflictError('CMS is already installed. Reinstallation is permanently disabled.');
    }

    const dbParsed = dbInputSchema.safeParse(input.db);
    if (!dbParsed.success) {
      throw new ValidationError(dbParsed.error.issues[0]?.message || 'Invalid database configuration.');
    }
    const siteParsed = siteInputSchema.safeParse(input.site);
    if (!siteParsed.success) {
      throw new ValidationError(siteParsed.error.issues[0]?.message || 'Invalid website configuration.');
    }
    const adminParsed = adminInputSchema.safeParse(input.admin);
    if (!adminParsed.success) {
      throw new ValidationError(adminParsed.error.issues[0]?.message || 'Invalid administrator details.');
    }
    if (adminParsed.data.password !== adminParsed.data.confirmPassword) {
      throw new ValidationError('Passwords do not match.');
    }
    const pwdCheck = validatePasswordStrength(adminParsed.data.password);
    if (!pwdCheck.valid) {
      throw new ValidationError(pwdCheck.message || 'Password does not meet complexity requirements.');
    }

    let normalizedSiteUrl: string;
    try {
      normalizedSiteUrl = sanitizeSlugUrl(siteParsed.data.siteUrl);
    } catch {
      throw new ValidationError('Website URL must be a valid http:// or https:// URL.');
    }

    const dbConfig = normalizeDbConfig(dbParsed.data, this.paths);

    // Prevent concurrent installation attempts while recovering stale locks safely
    ensurePrivateDirectories(this.paths);
    acquireExclusiveLock(
      this.paths.installLockFile,
      { scope: 'install' },
      'An installation is already in progress. Please wait and retry.'
    );

    const steps: string[] = [];
    const adapter = createDatabaseAdapter(dbConfig, this.paths);
    let currentOp = 'database_preflight';
    let detectedEngine = dbConfig.driver === 'mariadb' ? 'MariaDB / MySQL' : 'SQLite';
    let detectedVersion: string | undefined;

    try {
      // 1. Validate full DB compatibility, engine version, encoding, prepared statements & permissions
      const compat = await adapter.checkCompatibility(dbConfig.prefix, ALL_CMS_TABLE_NAMES);
      detectedEngine = compat.engine;
      detectedVersion = compat.version;

      if (!compat.minVersionMet) {
        throw new InstallerDiagnosticError(
          `${compat.engine} ${compat.version} is below the minimum supported database version.`,
          400,
          'DB_VERSION_UNSUPPORTED',
          {
            failedOperation: 'version_check',
            dbEngine: compat.engine,
            dbVersion: compat.version,
            remediation: 'Upgrade the database server to MariaDB 10.6+ or MySQL 8.0+ and retry installation.',
            retrySafe: true,
          }
        );
      }
      if (!compat.innoDbSupported) {
        throw new InstallerDiagnosticError(
          'Database server does not support the InnoDB storage engine.',
          400,
          'INNODB_REQUIRED',
          {
            failedOperation: 'engine_check',
            dbEngine: compat.engine,
            dbVersion: compat.version,
            remediation: 'Enable InnoDB on your MariaDB/MySQL server and retry installation.',
            retrySafe: true,
          }
        );
      }
      if (!compat.utf8mb4Supported) {
        throw new InstallerDiagnosticError(
          'Database server does not support utf8mb4 character encoding.',
          400,
          'UTF8MB4_REQUIRED',
          {
            failedOperation: 'charset_check',
            dbEngine: compat.engine,
            dbVersion: compat.version,
            remediation: 'Enable utf8mb4 charset support on your database server and retry.',
            retrySafe: true,
          }
        );
      }
      if (!compat.preparedStatementsOk) {
        throw new InstallerDiagnosticError(
          'Database prepared-statement execution check failed.',
          400,
          'PREPARED_STATEMENT_FAILED',
          {
            failedOperation: 'prepared_statement_check',
            dbEngine: compat.engine,
            dbVersion: compat.version,
            remediation: 'Verify database driver and server compatibility for binary prepared statements.',
            retrySafe: true,
          }
        );
      }
      if (!compat.canCreateTable || !compat.canAlterTable || !compat.canInsert || !compat.canDropTable) {
        throw new InstallerDiagnosticError(
          'Database user lacks required CREATE, ALTER, INDEX, INSERT, or DROP permissions.',
          400,
          'INSUFFICIENT_PRIVILEGES',
          {
            failedOperation: 'privilege_check',
            dbEngine: compat.engine,
            dbVersion: compat.version,
            remediation: 'Grant ALL PRIVILEGES (or CREATE, ALTER, INDEX, INSERT, UPDATE, DELETE, DROP) on the target database.',
            retrySafe: true,
          }
        );
      }

      if (compat.existingCompletedInstall && !dbParsed.data.allowExistingOverwrite) {
        throw new ConflictError(
          `An existing completed BasketHunt installation was detected with prefix "${dbConfig.prefix}". Refusing to overwrite without explicit authorization.`
        );
      }

      if (compat.partialInstallDetected) {
        steps.push('Detected incomplete installation state; resuming safely without deleting existing data');
      } else {
        steps.push('Verified database compatibility and permissions');
      }

      // 2. Run version-controlled schema migrations (skips verified applied migrations, safely retries failed/missing ones)
      currentOp = 'schema_migration';
      const migrationEngine = new MigrationEngine(adapter, this.paths.updateStateDir);
      await migrationEngine.runUp([
        initialSchemaMigration,
        enterpriseCmsSchemaMigration,
        tenantIsolationAndBrandingMigration,
        directoryStorageCommMigration,
        enterpriseRbacSamlIsolationMigration,
        centralMediaManagementMigration,
        vpnIpSecurityAndHealthMigration,
      ]);
      steps.push('Executed database schema migrations (0001 - 0007)');

      // 3. Generate secure secrets & installation ID
      currentOp = 'seed_installation';
      const installationId = `bh_${crypto.randomBytes(12).toString('hex')}`;
      const sessionSecret = crypto.randomBytes(48).toString('hex');
      const now = new Date().toISOString();

      // 4. Create Super Admin idempotently (prevents duplicate admins on partial install recovery)
      const passwordHash = await hashPassword(adminParsed.data.password);
      const adminsTbl = adapter.table('administrators');
      const existingAdminByEmail = await adapter.query<{ id: number }>(
        `SELECT id FROM ${adminsTbl} WHERE email = ? LIMIT 1`,
        [adminParsed.data.email]
      );
      if (existingAdminByEmail.rows.length > 0) {
        await adapter.query(
          `UPDATE ${adminsTbl} SET full_name = ?, password_hash = ?, role = 'super_admin', status = 'active', updated_at = ? WHERE id = ?`,
          [adminParsed.data.fullName, passwordHash, now, existingAdminByEmail.rows[0]!.id]
        );
      } else {
        const existingSuperAdmin =
          compat.partialInstallDetected || dbParsed.data.allowExistingOverwrite
            ? await adapter.query<{ id: number }>(
                `SELECT id FROM ${adminsTbl} WHERE role = 'super_admin' ORDER BY id ASC LIMIT 1`
              )
            : { rows: [] as Array<{ id: number }> };
        if (existingSuperAdmin.rows.length > 0) {
          await adapter.query(
            `UPDATE ${adminsTbl} SET full_name = ?, email = ?, password_hash = ?, status = 'active', updated_at = ? WHERE id = ?`,
            [adminParsed.data.fullName, adminParsed.data.email, passwordHash, now, existingSuperAdmin.rows[0]!.id]
          );
        } else {
          await adapter.query(
            `INSERT INTO ${adminsTbl} (full_name, email, password_hash, role, status, last_login_at, created_at, updated_at)
             VALUES (?, ?, ?, 'super_admin', 'active', NULL, ?, ?)`,
            [adminParsed.data.fullName, adminParsed.data.email, passwordHash, now, now]
          );
        }
      }
      steps.push('Created Super Admin account');

      // 5. Record installation metadata
      const installTbl = adapter.table('installations');
      const existingInstall = await adapter.query<{ id: number }>(`SELECT id FROM ${installTbl} LIMIT 1`);
      if (existingInstall.rows.length > 0) {
        await adapter.query(
          `UPDATE ${installTbl} SET installation_id = ?, product = ?, version = ?, status = 'installed', site_name = ?, site_url = ?, updated_at = ? WHERE id = ?`,
          [installationId, PRODUCT_ID, CMS_VERSION, siteParsed.data.siteName, normalizedSiteUrl, now, existingInstall.rows[0]!.id]
        );
      } else {
        await adapter.query(
          `INSERT INTO ${installTbl} (installation_id, product, version, status, site_name, site_url, installed_at, updated_at)
           VALUES (?, ?, ?, 'installed', ?, ?, ?, ?)`,
          [installationId, PRODUCT_ID, CMS_VERSION, siteParsed.data.siteName, normalizedSiteUrl, now, now]
        );
      }

      // 6. Seed essential settings idempotently
      const settingsTbl = adapter.table('settings');
      const defaultSettings: Array<[string, string, string]> = [
        ['site_name', siteParsed.data.siteName, 'general'],
        ['site_url', normalizedSiteUrl, 'general'],
        ['admin_path', siteParsed.data.adminPath || '/', 'general'],
        ['timezone', siteParsed.data.timezone, 'general'],
        ['language', siteParsed.data.language, 'general'],
        ['log_level', process.env.LOG_LEVEL || 'info', 'system'],
        ['backup_retention_count', '5', 'updates'],
      ];
      for (const [key, value, group] of defaultSettings) {
        const exists = await adapter.query<{ setting_key: string }>(
          `SELECT setting_key FROM ${settingsTbl} WHERE setting_key = ? LIMIT 1`,
          [key]
        );
        if (exists.rows.length > 0) {
          await adapter.query(
            `UPDATE ${settingsTbl} SET setting_value = ?, setting_group = ?, updated_at = ? WHERE setting_key = ?`,
            [value, group, now, key]
          );
        } else {
          await adapter.query(
            `INSERT INTO ${settingsTbl} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, ?, ?)`,
            [key, value, group, now]
          );
        }
      }
      steps.push('Initialized essential CMS settings');

      // 6b. Seed enterprise baseline (primary tenant, default app, 9 detachable modules, RBAC, theme, SEO gateway)
      currentOp = 'seed_enterprise_baseline';
      await seedEnterpriseBaseline(adapter, siteParsed.data.siteName);
      steps.push('Seeded enterprise multi-tenant baseline and nine detachable modules');

      // 7. Write initial audit entry
      await adapter.query(
        `INSERT INTO ${adapter.table('audit_logs')} (event_type, tenant_id, actor_email, ip_address, summary, metadata_json, created_at)
         VALUES (?, ?, ?, 'installer', ?, ?, ?)`,
        [
          'cms.installed',
          PRIMARY_TENANT_ID,
          adminParsed.data.email,
          `Installed BasketHunt Enterprise CMS v${CMS_VERSION}`,
          JSON.stringify({ installationId, driver: dbConfig.driver, resumedFromPartial: compat.partialInstallDetected }),
          now,
        ]
      );

      // 8. Verify connectivity before committing configStore
      currentOp = 'post_install_verify';
      const ping = await adapter.ping();
      if (!ping.ok) throw new Error('Post-install database verification failed.');
      steps.push('Verified database connectivity and installation integrity');

      // 9. Persist configuration securely (mode 0600) — ONLY after full DB success
      const storedConfig: StoredAppConfig = {
        product: PRODUCT_ID,
        installed: true,
        installedAt: now,
        installationId,
        version: CMS_VERSION,
        sessionSecret,
        siteName: siteParsed.data.siteName,
        siteUrl: normalizedSiteUrl,
        adminPath: siteParsed.data.adminPath || '/',
        timezone: siteParsed.data.timezone,
        language: siteParsed.data.language,
        logLevel: (process.env.LOG_LEVEL as StoredAppConfig['logLevel']) || 'info',
        backupRetentionCount: 5,
        database: dbConfig,
      };
      this.configStore.save(storedConfig);
      steps.push('Saved configuration and disabled installer');

      await adapter.close();
      await this.onInstalled(storedConfig);

      return {
        version: CMS_VERSION,
        adminEmail: adminParsed.data.email,
        steps,
        resumedFromPartial: compat.partialInstallDetected,
        warnings: compat.warnings,
      };
    } catch (err) {
      const built = buildInstallDiagnostic(err, {
        operation: currentOp,
        dbEngine: detectedEngine,
        dbVersion: detectedVersion,
        secrets: [dbConfig.password, adminParsed.data.password],
      });
      throw new InstallerDiagnosticError(
        built.message,
        built.statusCode,
        built.code,
        built.diagnostic
      );
    } finally {
      try {
        await adapter.close();
      } catch {
        // Ignore close failure
      }
      releaseExclusiveLock(this.paths.installLockFile);
    }
  }
}
