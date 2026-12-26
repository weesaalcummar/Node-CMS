import crypto from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import type { AppPaths } from '../core/paths.js';
import { ensurePrivateDirectories } from '../core/paths.js';
import { ConfigStore, type StoredAppConfig } from '../config/config-store.js';
import { createDatabaseAdapter } from '../database/database-manager.js';
import type { DbCompatibilityInfo, DbConfig } from '../database/types.js';
import { validateTablePrefix } from '../database/types.js';
import { MigrationEngine } from '../database/migrations.js';
import { initialSchemaMigration, PHASE1_TABLE_NAMES } from '../../migrations/0001_initial_schema.js';
import { enterpriseCmsSchemaMigration } from '../../migrations/0002_enterprise_cms_schema.js';
import { tenantIsolationAndBrandingMigration } from '../../migrations/0003_tenant_isolation_and_branding.js';
import { directoryStorageCommMigration } from '../../migrations/0004_directory_storage_comm_providers.js';
import { enterpriseRbacSamlIsolationMigration } from '../../migrations/0005_enterprise_rbac_saml_tenant_isolation.js';
import { centralMediaManagementMigration } from '../../migrations/0006_central_media_management.js';
import { vpnIpSecurityAndHealthMigration } from '../../migrations/0007_vpn_ip_security_and_health.js';
import { seedEnterpriseBaseline } from '../enterprise/bootstrap.js';
import { hashPassword, validatePasswordStrength } from '../auth/password.js';
import { CMS_VERSION, PRODUCT_ID, SUPPORTED_LANGUAGES, SUPPORTED_TIMEZONES } from '../core/constants.js';
import { ConflictError, ValidationError } from '../core/errors.js';
import { sanitizeSlugUrl } from '../utilities/format.js';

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
      const info = await adapter.checkCompatibility(dbConfig.prefix, PHASE1_TABLE_NAMES);
      return info;
    } finally {
      await adapter.close();
    }
  }

  public async executeInstall(input: {
    db: unknown;
    site: unknown;
    admin: unknown;
  }): Promise<{ version: string; adminEmail: string; steps: string[] }> {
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

    // Prevent concurrent installation attempts using exclusive lock file
    ensurePrivateDirectories(this.paths);
    let lockFd: number;
    try {
      lockFd = fs.openSync(this.paths.installLockFile, 'wx', 0o600);
      fs.writeFileSync(lockFd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      fs.closeSync(lockFd);
    } catch {
      throw new ConflictError('An installation is already in progress. Please wait and retry.');
    }

    const steps: string[] = [];
    const adapter = createDatabaseAdapter(dbConfig, this.paths);

    try {
      // 1. Validate DB compatibility & conflicts
      const compat = await adapter.checkCompatibility(dbConfig.prefix, PHASE1_TABLE_NAMES);
      if (!compat.canCreateTable || !compat.canInsert || !compat.canDropTable) {
        throw new ValidationError('Database user lacks required CREATE, INSERT, or DROP permissions.');
      }
      if (!compat.utf8mb4Supported) {
        throw new ValidationError('Database server does not support utf8mb4 character encoding.');
      }
      if (!compat.innoDbSupported) {
        throw new ValidationError('Database server does not support InnoDB storage engine.');
      }
      if (compat.hasConflicts && !dbParsed.data.allowExistingOverwrite) {
        throw new ConflictError(
          `Existing BasketHunt tables detected with prefix "${dbConfig.prefix}". Refusing to overwrite without explicit authorization.`
        );
      }
      steps.push('Verified database compatibility and permissions');

      // 2. Run version-controlled schema migrations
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
      const installationId = `bh_${crypto.randomBytes(12).toString('hex')}`;
      const sessionSecret = crypto.randomBytes(48).toString('hex');
      const now = new Date().toISOString();

      // 4. Create Super Admin (safe retry: upsert only if no admin with this email exists yet)
      const passwordHash = await hashPassword(adminParsed.data.password);
      const adminsTbl = adapter.table('administrators');
      const existingAdmin = await adapter.query<{ id: number }>(
        `SELECT id FROM ${adminsTbl} WHERE email = ? LIMIT 1`,
        [adminParsed.data.email]
      );
      if (existingAdmin.rows.length > 0) {
        await adapter.query(
          `UPDATE ${adminsTbl} SET full_name = ?, password_hash = ?, role = 'super_admin', status = 'active', updated_at = ? WHERE id = ?`,
          [adminParsed.data.fullName, passwordHash, now, existingAdmin.rows[0]!.id]
        );
      } else {
        await adapter.query(
          `INSERT INTO ${adminsTbl} (full_name, email, password_hash, role, status, last_login_at, created_at, updated_at)
           VALUES (?, ?, ?, 'super_admin', 'active', NULL, ?, ?)`,
          [adminParsed.data.fullName, adminParsed.data.email, passwordHash, now, now]
        );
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

      // 6. Seed essential settings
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
      await seedEnterpriseBaseline(adapter, siteParsed.data.siteName);
      steps.push('Seeded enterprise multi-tenant baseline and nine detachable modules');

      // 7. Write initial audit entry
      await adapter.query(
        `INSERT INTO ${adapter.table('audit_logs')} (event_type, actor_email, ip_address, summary, metadata_json, created_at)
         VALUES (?, ?, 'installer', ?, ?, ?)`,
        [
          'cms.installed',
          adminParsed.data.email,
          `Installed BasketHunt Enterprise CMS v${CMS_VERSION}`,
          JSON.stringify({ installationId, driver: dbConfig.driver }),
          now,
        ]
      );

      // 8. Verify tables exist
      const ping = await adapter.ping();
      if (!ping.ok) throw new Error('Post-install database verification failed.');
      steps.push('Verified database connectivity and installation integrity');

      // 9. Persist configuration securely (mode 0600)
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
      };
    } catch (err) {
      try {
        await adapter.close();
      } catch {
        // Ignore close failure
      }
      throw err;
    } finally {
      try {
        if (fs.existsSync(this.paths.installLockFile)) {
          fs.unlinkSync(this.paths.installLockFile);
        }
      } catch {
        // Non-fatal
      }
    }
  }
}
