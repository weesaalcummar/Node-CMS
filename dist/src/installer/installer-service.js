import crypto from 'node:crypto';
import { z } from 'zod';
import { ensurePrivateDirectories } from '../core/paths.js';
import { createDatabaseAdapter } from '../database/database-manager.js';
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
import { updateTrustAndTenantProfileMigration } from '../../migrations/0008_update_trust_and_tenant_profile.js';
import { getPrimaryTenantId, PRIMARY_TENANT_ID, seedEnterpriseBaseline } from '../enterprise/bootstrap.js';
import { parseAndValidateEd25519PublicKey } from '../updater/crypto.js';
import { UpdateTrustStore } from '../updater/trust-store.js';
import { hashPassword, validatePasswordStrength } from '../auth/password.js';
import { CMS_VERSION, PRODUCT_ID, SUPPORTED_LANGUAGES, SUPPORTED_TIMEZONES } from '../core/constants.js';
import { AppError, ConflictError, ValidationError } from '../core/errors.js';
import { sanitizeSlugUrl } from '../utilities/format.js';
export const ALL_CMS_TABLE_NAMES = Array.from(new Set([...PHASE1_TABLE_NAMES, ...ENTERPRISE_TABLE_NAMES, 'vpn_connections', 'trusted_update_keys']));
export const RESERVED_ORG_SLUGS = new Set([
    'admin',
    'api',
    'install',
    'login',
    'logout',
    'updates',
    'settings',
    'system',
    'super-admin',
    'tenant',
    'tenants',
    'public',
    'assets',
    'static',
    'healthz',
    'livez',
    'readyz',
    'default',
    'null',
    'undefined',
    'root',
    'www',
]);
export function slugifyOrganizationName(raw) {
    return String(raw || '')
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64);
}
export class InstallerDiagnosticError extends AppError {
    diagnostic;
    constructor(message, statusCode, code, diagnostic) {
        super(message, statusCode, code, diagnostic);
        this.name = 'InstallerDiagnosticError';
        this.diagnostic = diagnostic;
    }
}
export function sanitizeSecretText(text, secrets) {
    let out = String(text || '');
    for (const s of secrets) {
        if (s && s.length >= 2) {
            out = out.split(s).join('[REDACTED]');
        }
    }
    out = out.replace(/(password\s*[:=]\s*)(['"]?)[^'"\s,;]+(\2)/gi, '$1[REDACTED]');
    return out;
}
function buildInstallDiagnostic(err, context) {
    const e = err;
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
        }
        else if (dbCode === 'ER_TOO_LONG_KEY' || dbErrno === 1071) {
            remediation = 'Enable InnoDB dynamic row format / large prefix (MariaDB 10.6+ or MySQL 8.0+) and retry installation.';
        }
        else if (dbCode === 'ER_PARSE_ERROR' || dbErrno === 1064) {
            remediation = 'Verify the database server is MariaDB 10.4+ or MySQL 8.0+ and check the private server log for the failing DDL statement.';
        }
        else if (/checksum mismatch/i.test(cleanMsg)) {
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
    }
    else if (code === 'ER_BAD_DB_ERROR' || errno === 1049) {
        remediation = 'Create the target database in your hosting panel first, or double-check the database name.';
    }
    else if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT') {
        remediation = 'Confirm the database host, port (3306), and firewall/socket settings are reachable from Node.js.';
    }
    else if (err instanceof ConflictError) {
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
    adminPath: z.string().trim().max(64).default('/super-admin'),
    timezone: z.string().trim().refine((v) => SUPPORTED_TIMEZONES.includes(v), 'Unsupported timezone.'),
    language: z.string().trim().refine((v) => SUPPORTED_LANGUAGES.some((l) => l.code === v), 'Unsupported language.'),
});
export const adminInputSchema = z.object({
    fullName: z.string().trim().min(2, 'Full name is required.').max(120),
    email: z.string().trim().toLowerCase().email('Please provide a valid email address.').max(190),
    password: z.string().min(10).max(128),
    confirmPassword: z.string(),
});
export const organizationInputSchema = z.object({
    name: z.string().trim().min(2, 'Organization name must be at least 2 characters.').max(160),
    slug: z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/, 'Organization slug must be 2-64 lowercase letters, numbers, or hyphens.')
        .refine((v) => !RESERVED_ORG_SLUGS.has(v), 'That organization slug is reserved. Please choose another.'),
    contactEmail: z.string().trim().toLowerCase().email('Organization contact email must be a valid email address.').max(190),
    country: z.string().trim().min(2, 'Country is required.').max(80),
    timezone: z.string().trim().refine((v) => SUPPORTED_TIMEZONES.includes(v), 'Unsupported organization timezone.'),
    logoRef: z.string().trim().max(255).optional().default(''),
    contactPhone: z.string().trim().max(40).optional().default(''),
    websiteUrl: z
        .string()
        .trim()
        .max(255)
        .optional()
        .default('')
        .refine((v) => !v || /^https?:\/\/.+/i.test(v), 'Organization website URL must start with http:// or https://.'),
    description: z.string().trim().max(1000).optional().default(''),
    address: z.string().trim().max(500).optional().default(''),
    defaultLanguage: z.string().trim().max(16).optional().default(''),
    defaultCurrency: z.string().trim().max(16).optional().default(''),
    operatingMode: z.enum(['single_tenant', 'multi_tenant']).default('single_tenant'),
});
export const updateSecurityInstallSchema = z.object({
    skip: z.boolean().optional().default(true),
    keyName: z.string().trim().max(120).optional().default(''),
    description: z.string().trim().max(500).optional().default(''),
    publicKey: z.string().trim().max(8192).optional().default(''),
    confirmFingerprint: z.boolean().optional().default(false),
});
export function normalizeDbConfig(raw, paths) {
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
    paths;
    configStore;
    onInstalled;
    constructor(paths, configStore, onInstalled) {
        this.paths = paths;
        this.configStore = configStore;
        this.onInstalled = onInstalled;
    }
    async testDatabaseConnection(rawInput) {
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
        }
        catch (err) {
            const built = buildInstallDiagnostic(err, {
                operation: 'database_preflight',
                dbEngine: dbConfig.driver === 'mariadb' ? 'MariaDB / MySQL' : 'SQLite',
                secrets: [dbConfig.password],
            });
            throw new InstallerDiagnosticError(built.message, built.statusCode, built.code, built.diagnostic);
        }
        finally {
            await adapter.close();
        }
    }
    async executeInstall(input) {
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
        let normalizedSiteUrl;
        try {
            normalizedSiteUrl = sanitizeSlugUrl(siteParsed.data.siteUrl);
        }
        catch {
            throw new ValidationError('Website URL must be a valid http:// or https:// URL.');
        }
        // Validate Primary Organization Setup (derive safe non-hardcoded fallback only when legacy callers omit it)
        const orgInputRaw = input.organization ?? {
            name: siteParsed.data.siteName,
            slug: slugifyOrganizationName(siteParsed.data.siteName) || 'primary-org',
            contactEmail: adminParsed.data.email,
            country: 'United States',
            timezone: siteParsed.data.timezone,
            operatingMode: 'single_tenant',
        };
        const orgParsed = organizationInputSchema.safeParse(orgInputRaw);
        if (!orgParsed.success) {
            throw new ValidationError(orgParsed.error.issues[0]?.message || 'Invalid primary organization details.');
        }
        // Validate optional Update Security key BEFORE touching the database
        const updateSecParsed = updateSecurityInstallSchema.safeParse(input.updateSecurity ?? { skip: true });
        if (!updateSecParsed.success) {
            throw new ValidationError(updateSecParsed.error.issues[0]?.message || 'Invalid update security configuration.');
        }
        let validatedInstallKey = null;
        if (!updateSecParsed.data.skip && updateSecParsed.data.publicKey) {
            if (!updateSecParsed.data.confirmFingerprint) {
                throw new ValidationError('Please confirm the Ed25519 public key SHA-256 fingerprint before installing.');
            }
            parseAndValidateEd25519PublicKey(updateSecParsed.data.publicKey);
            validatedInstallKey = {
                keyName: updateSecParsed.data.keyName || `${orgParsed.data.name} Release Key`,
                description: updateSecParsed.data.description || 'Configured during initial CMS installation',
                publicKey: updateSecParsed.data.publicKey,
            };
        }
        const dbConfig = normalizeDbConfig(dbParsed.data, this.paths);
        // Prevent concurrent installation attempts while recovering stale locks safely
        ensurePrivateDirectories(this.paths);
        acquireExclusiveLock(this.paths.installLockFile, { scope: 'install' }, 'An installation is already in progress. Please wait and retry.');
        const steps = [];
        const adapter = createDatabaseAdapter(dbConfig, this.paths);
        let currentOp = 'database_preflight';
        let detectedEngine = dbConfig.driver === 'mariadb' ? 'MariaDB / MySQL' : 'SQLite';
        let detectedVersion;
        try {
            // 1. Validate full DB compatibility, engine version, encoding, prepared statements & permissions
            const compat = await adapter.checkCompatibility(dbConfig.prefix, ALL_CMS_TABLE_NAMES);
            detectedEngine = compat.engine;
            detectedVersion = compat.version;
            if (!compat.minVersionMet) {
                throw new InstallerDiagnosticError(`${compat.engine} ${compat.version} is below the minimum supported database version.`, 400, 'DB_VERSION_UNSUPPORTED', {
                    failedOperation: 'version_check',
                    dbEngine: compat.engine,
                    dbVersion: compat.version,
                    remediation: 'Upgrade the database server to MariaDB 10.6+ or MySQL 8.0+ and retry installation.',
                    retrySafe: true,
                });
            }
            if (!compat.innoDbSupported) {
                throw new InstallerDiagnosticError('Database server does not support the InnoDB storage engine.', 400, 'INNODB_REQUIRED', {
                    failedOperation: 'engine_check',
                    dbEngine: compat.engine,
                    dbVersion: compat.version,
                    remediation: 'Enable InnoDB on your MariaDB/MySQL server and retry installation.',
                    retrySafe: true,
                });
            }
            if (!compat.utf8mb4Supported) {
                throw new InstallerDiagnosticError('Database server does not support utf8mb4 character encoding.', 400, 'UTF8MB4_REQUIRED', {
                    failedOperation: 'charset_check',
                    dbEngine: compat.engine,
                    dbVersion: compat.version,
                    remediation: 'Enable utf8mb4 charset support on your database server and retry.',
                    retrySafe: true,
                });
            }
            if (!compat.preparedStatementsOk) {
                throw new InstallerDiagnosticError('Database prepared-statement execution check failed.', 400, 'PREPARED_STATEMENT_FAILED', {
                    failedOperation: 'prepared_statement_check',
                    dbEngine: compat.engine,
                    dbVersion: compat.version,
                    remediation: 'Verify database driver and server compatibility for binary prepared statements.',
                    retrySafe: true,
                });
            }
            if (!compat.canCreateTable || !compat.canAlterTable || !compat.canInsert || !compat.canDropTable) {
                throw new InstallerDiagnosticError('Database user lacks required CREATE, ALTER, INDEX, INSERT, or DROP permissions.', 400, 'INSUFFICIENT_PRIVILEGES', {
                    failedOperation: 'privilege_check',
                    dbEngine: compat.engine,
                    dbVersion: compat.version,
                    remediation: 'Grant ALL PRIVILEGES (or CREATE, ALTER, INDEX, INSERT, UPDATE, DELETE, DROP) on the target database.',
                    retrySafe: true,
                });
            }
            if (compat.existingCompletedInstall && !dbParsed.data.allowExistingOverwrite) {
                throw new ConflictError(`An existing completed BasketHunt installation was detected with prefix "${dbConfig.prefix}". Refusing to overwrite without explicit authorization.`);
            }
            if (compat.partialInstallDetected) {
                steps.push('Detected incomplete installation state; resuming safely without deleting existing data');
            }
            else {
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
                updateTrustAndTenantProfileMigration,
            ]);
            steps.push('Executed database schema migrations (0001 - 0008)');
            // 3. Generate secure secrets & installation ID
            currentOp = 'seed_installation';
            const installationId = `bh_${crypto.randomBytes(12).toString('hex')}`;
            const sessionSecret = crypto.randomBytes(48).toString('hex');
            const now = new Date().toISOString();
            // 4. Create Super Admin idempotently (prevents duplicate admins on partial install recovery)
            const passwordHash = await hashPassword(adminParsed.data.password);
            const adminsTbl = adapter.table('administrators');
            const existingAdminByEmail = await adapter.query(`SELECT id FROM ${adminsTbl} WHERE email = ? LIMIT 1`, [adminParsed.data.email]);
            let ownerAdminId;
            if (existingAdminByEmail.rows.length > 0) {
                ownerAdminId = existingAdminByEmail.rows[0].id;
                await adapter.query(`UPDATE ${adminsTbl} SET full_name = ?, password_hash = ?, role = 'super_admin', status = 'active', updated_at = ? WHERE id = ?`, [adminParsed.data.fullName, passwordHash, now, ownerAdminId]);
            }
            else {
                const existingSuperAdmin = compat.partialInstallDetected || dbParsed.data.allowExistingOverwrite
                    ? await adapter.query(`SELECT id FROM ${adminsTbl} WHERE role = 'super_admin' ORDER BY id ASC LIMIT 1`)
                    : { rows: [] };
                if (existingSuperAdmin.rows.length > 0) {
                    ownerAdminId = existingSuperAdmin.rows[0].id;
                    await adapter.query(`UPDATE ${adminsTbl} SET full_name = ?, email = ?, password_hash = ?, status = 'active', updated_at = ? WHERE id = ?`, [adminParsed.data.fullName, adminParsed.data.email, passwordHash, now, ownerAdminId]);
                }
                else {
                    const ins = await adapter.query(`INSERT INTO ${adminsTbl} (full_name, email, password_hash, role, status, last_login_at, created_at, updated_at)
             VALUES (?, ?, ?, 'super_admin', 'active', NULL, ?, ?)`, [adminParsed.data.fullName, adminParsed.data.email, passwordHash, now, now]);
                    if (ins.insertId) {
                        ownerAdminId = Number(ins.insertId);
                    }
                    else {
                        const look = await adapter.query(`SELECT id FROM ${adminsTbl} WHERE email = ? LIMIT 1`, [adminParsed.data.email]);
                        ownerAdminId = look.rows[0].id;
                    }
                }
            }
            steps.push('Created Super Admin account');
            // 5. Record installation metadata
            const installTbl = adapter.table('installations');
            const existingInstall = await adapter.query(`SELECT id FROM ${installTbl} LIMIT 1`);
            if (existingInstall.rows.length > 0) {
                await adapter.query(`UPDATE ${installTbl} SET installation_id = ?, product = ?, version = ?, status = 'installed', site_name = ?, site_url = ?, updated_at = ? WHERE id = ?`, [installationId, PRODUCT_ID, CMS_VERSION, siteParsed.data.siteName, normalizedSiteUrl, now, existingInstall.rows[0].id]);
            }
            else {
                await adapter.query(`INSERT INTO ${installTbl} (installation_id, product, version, status, site_name, site_url, installed_at, updated_at)
           VALUES (?, ?, ?, 'installed', ?, ?, ?, ?)`, [installationId, PRODUCT_ID, CMS_VERSION, siteParsed.data.siteName, normalizedSiteUrl, now, now]);
            }
            // 6. Seed essential settings idempotently
            const settingsTbl = adapter.table('settings');
            const defaultSettings = [
                ['site_name', siteParsed.data.siteName, 'general'],
                ['site_url', normalizedSiteUrl, 'general'],
                ['admin_path', siteParsed.data.adminPath || '/super-admin', 'general'],
                ['timezone', siteParsed.data.timezone, 'general'],
                ['language', siteParsed.data.language, 'general'],
                ['log_level', process.env.LOG_LEVEL || 'info', 'system'],
                ['backup_retention_count', '5', 'updates'],
            ];
            for (const [key, value, group] of defaultSettings) {
                const exists = await adapter.query(`SELECT setting_key FROM ${settingsTbl} WHERE setting_key = ? LIMIT 1`, [key]);
                if (exists.rows.length > 0) {
                    await adapter.query(`UPDATE ${settingsTbl} SET setting_value = ?, setting_group = ?, updated_at = ? WHERE setting_key = ?`, [value, group, now, key]);
                }
                else {
                    await adapter.query(`INSERT INTO ${settingsTbl} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, ?, ?)`, [key, value, group, now]);
                }
            }
            steps.push('Initialized essential CMS settings');
            // 6b. Check duplicate organization slug if non-primary tenant already uses it, then seed enterprise baseline
            currentOp = 'seed_enterprise_baseline';
            const dupSlug = await adapter.query(`SELECT tenant_id, is_primary FROM ${adapter.table('tenants')} WHERE slug = ? LIMIT 1`, [orgParsed.data.slug]);
            if (dupSlug.rows.length > 0 && Number(dupSlug.rows[0].is_primary) !== 1) {
                throw new ConflictError(`Organization slug "${orgParsed.data.slug}" is already in use.`);
            }
            const generatedTenantId = input.organization
                ? `tn_${crypto.randomBytes(6).toString('hex')}`
                : PRIMARY_TENANT_ID;
            await seedEnterpriseBaseline(adapter, siteParsed.data.siteName, {
                tenantId: generatedTenantId,
                name: orgParsed.data.name,
                slug: orgParsed.data.slug,
                contactEmail: orgParsed.data.contactEmail,
                country: orgParsed.data.country,
                timezone: orgParsed.data.timezone,
                logoRef: orgParsed.data.logoRef,
                contactPhone: orgParsed.data.contactPhone,
                websiteUrl: orgParsed.data.websiteUrl,
                description: orgParsed.data.description,
                address: orgParsed.data.address,
                defaultLanguage: orgParsed.data.defaultLanguage || siteParsed.data.language,
                defaultCurrency: orgParsed.data.defaultCurrency,
                operatingMode: orgParsed.data.operatingMode,
                ownerAdminId,
            });
            const primaryTenantId = await getPrimaryTenantId(adapter);
            steps.push('Configured primary organization and enterprise baseline');
            // 6c. Optional Update Security key enrollment
            let updateSecurityConfigured = false;
            if (validatedInstallKey) {
                const trustStore = new UpdateTrustStore(this.paths, () => adapter);
                await trustStore.addKey({
                    name: validatedInstallKey.keyName,
                    description: validatedInstallKey.description,
                    rawKey: validatedInstallKey.publicKey,
                    configuredBy: adminParsed.data.email,
                    source: 'installer',
                });
                updateSecurityConfigured = true;
                steps.push('Configured trusted Ed25519 update public key');
            }
            // 7. Write initial audit entry
            await adapter.query(`INSERT INTO ${adapter.table('audit_logs')} (event_type, tenant_id, actor_email, ip_address, summary, metadata_json, created_at)
         VALUES (?, ?, ?, 'installer', ?, ?, ?)`, [
                'cms.installed',
                primaryTenantId,
                adminParsed.data.email,
                `Installed BasketHunt Enterprise CMS v${CMS_VERSION}`,
                JSON.stringify({
                    installationId,
                    primaryTenantId,
                    operatingMode: orgParsed.data.operatingMode,
                    updateSecurityConfigured,
                    driver: dbConfig.driver,
                    resumedFromPartial: compat.partialInstallDetected,
                }),
                now,
            ]);
            // 8. Verify connectivity before committing configStore
            currentOp = 'post_install_verify';
            const ping = await adapter.ping();
            if (!ping.ok)
                throw new Error('Post-install database verification failed.');
            steps.push('Verified database connectivity and installation integrity');
            // 9. Persist configuration securely (mode 0600) — ONLY after full DB success
            const storedConfig = {
                product: PRODUCT_ID,
                installed: true,
                installedAt: now,
                installationId,
                version: CMS_VERSION,
                sessionSecret,
                siteName: siteParsed.data.siteName,
                siteUrl: normalizedSiteUrl,
                adminPath: siteParsed.data.adminPath || '/super-admin',
                timezone: siteParsed.data.timezone,
                language: siteParsed.data.language,
                logLevel: process.env.LOG_LEVEL || 'info',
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
                primaryTenantId,
                operatingMode: orgParsed.data.operatingMode,
                updateSecurityConfigured,
                steps,
                resumedFromPartial: compat.partialInstallDetected,
                warnings: compat.warnings,
            };
        }
        catch (err) {
            const built = buildInstallDiagnostic(err, {
                operation: currentOp,
                dbEngine: detectedEngine,
                dbVersion: detectedVersion,
                secrets: [dbConfig.password, adminParsed.data.password],
            });
            throw new InstallerDiagnosticError(built.message, built.statusCode, built.code, built.diagnostic);
        }
        finally {
            try {
                await adapter.close();
            }
            catch {
                // Ignore close failure
            }
            releaseExclusiveLock(this.paths.installLockFile);
        }
    }
}
