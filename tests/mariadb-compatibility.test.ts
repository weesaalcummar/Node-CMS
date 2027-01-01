import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppPaths } from '../src/core/paths.js';
import { ConfigStore } from '../src/config/config-store.js';
import { MariaDbAdapter } from '../src/database/mariadb-adapter.js';
import { SqliteAdapter } from '../src/database/sqlite-adapter.js';
import { MigrationEngine, MigrationExecutionError } from '../src/database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../src/database/all-migrations.js';
import {
  acquireExclusiveLock,
  columnExists,
  constraintExists,
  foreignKeyExists,
  indexExists,
  parseDbServerVersion,
  releaseExclusiveLock,
  tableExists,
} from '../src/database/schema-helpers.js';
import type { DbConfig } from '../src/database/types.js';
import {
  ALL_CMS_TABLE_NAMES,
  InstallerDiagnosticError,
  InstallerService,
  sanitizeSecretText,
} from '../src/installer/installer-service.js';
import { JobsAndCacheService } from '../src/enterprise/jobs-cache.js';
import { initialSchemaMigration } from '../migrations/0001_initial_schema.js';
import { enterpriseCmsSchemaMigration } from '../migrations/0002_enterprise_cms_schema.js';
import { tenantIsolationAndBrandingMigration } from '../migrations/0003_tenant_isolation_and_branding.js';
import { directoryStorageCommMigration } from '../migrations/0004_directory_storage_comm_providers.js';
import { enterpriseRbacSamlIsolationMigration } from '../migrations/0005_enterprise_rbac_saml_tenant_isolation.js';
import { centralMediaManagementMigration } from '../migrations/0006_central_media_management.js';
import { vpnIpSecurityAndHealthMigration } from '../migrations/0007_vpn_ip_security_and_health.js';
import { updateTrustAndTenantProfileMigration } from '../migrations/0008_update_trust_and_tenant_profile.js';

const ALL_MIGRATIONS = [
  initialSchemaMigration,
  enterpriseCmsSchemaMigration,
  tenantIsolationAndBrandingMigration,
  directoryStorageCommMigration,
  enterpriseRbacSamlIsolationMigration,
  centralMediaManagementMigration,
  vpnIpSecurityAndHealthMigration,
  updateTrustAndTenantProfileMigration,
];

function collectTsFiles(dirPath: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

test('Static SQL compatibility audit confirms zero unsafe SHOW LIKE ? probes or deprecated VALUES() upserts', () => {
  const root = process.cwd();
  const files = [
    ...collectTsFiles(path.join(root, 'migrations')),
    ...collectTsFiles(path.join(root, 'src')),
  ];

  for (const filePath of files) {
    const rel = path.relative(root, filePath);
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(
      !/SHOW\s+(COLUMNS|INDEX|INDEXES|TABLES|CHARACTER\s+SET|ENGINES)\b[^;`\n]*\?/i.test(content),
      `Unsafe parameterized SHOW statement found in ${rel}`
    );
    assert.ok(
      !/SHOW\s+COLUMNS\s+FROM/i.test(content),
      `Legacy SHOW COLUMNS FROM metadata probe found in ${rel}`
    );
    const upsertBlocks = content.match(/ON\s+DUPLICATE\s+KEY\s+UPDATE[^`'";]+/gi) || [];
    for (const block of upsertBlocks) {
      assert.ok(
        !/\bVALUES\s*\(/i.test(block),
        `Deprecated VALUES() inside ON DUPLICATE KEY UPDATE found in ${rel}`
      );
    }
  }
});

test('parseDbServerVersion detects MariaDB vs MySQL versions accurately', () => {
  const maria106 = parseDbServerVersion('10.6.18-MariaDB-1:10.6.18+maria~ubu2204');
  assert.equal(maria106.engine, 'MariaDB');
  assert.equal(maria106.minVersionMet, true);
  assert.equal(maria106.recommendedMet, true);

  const maria114 = parseDbServerVersion('11.4.2-MariaDB');
  assert.equal(maria114.engine, 'MariaDB');
  assert.equal(maria114.minVersionMet, true);
  assert.equal(maria114.recommendedMet, true);

  const maria103 = parseDbServerVersion('10.3.39-MariaDB');
  assert.equal(maria103.engine, 'MariaDB');
  assert.equal(maria103.minVersionMet, false);

  const mysql80 = parseDbServerVersion('8.0.36');
  assert.equal(mysql80.engine, 'MySQL');
  assert.equal(mysql80.minVersionMet, true);
  assert.equal(mysql80.recommendedMet, true);
});

test('MariaDbAdapter strict prepared-statement protocol simulation verifies information_schema helpers, parameter normalization, and all 7 migrations', async () => {
  const executedCalls: Array<{ mode: 'execute' | 'query'; sql: string; params: unknown[] }> = [];
  const existingTables = new Set<string>();
  const tableColumns = new Map<string, Set<string>>();
  const tableIndexes = new Map<string, Set<string>>();
  const tableConstraints = new Map<string, Set<{ name: string; type: string }>>();
  const migrationRows = new Map<string, Record<string, unknown>>();

  const addCol = (tbl: string, col: string) => {
    if (!tableColumns.has(tbl)) tableColumns.set(tbl, new Set());
    tableColumns.get(tbl)!.add(col);
  };
  const addIdx = (tbl: string, idx: string) => {
    if (!tableIndexes.has(tbl)) tableIndexes.set(tbl, new Set());
    tableIndexes.get(tbl)!.add(idx);
  };

  const mockPool = {
    async execute(sql: string, params: unknown[] = []) {
      // Strictly reject any SHOW ... ? like MariaDB 10.6+ COM_STMT_PREPARE
      if (/^\s*SHOW\b/i.test(sql) && sql.includes('?')) {
        const err = new Error(
          "You have an error in your SQL syntax; check the manual that corresponds to your MariaDB server version for the right syntax to use near '?' at line 1"
        ) as Error & { code: string; errno: number; sqlState: string };
        err.code = 'ER_PARSE_ERROR';
        err.errno = 1064;
        err.sqlState = '42000';
        throw err;
      }

      for (const p of params) {
        assert.notEqual(p, undefined, `Prepared statement parameter must never be undefined for SQL: ${sql}`);
        assert.notEqual(typeof p, 'boolean', `Prepared statement parameter must be normalized from boolean: ${sql}`);
      }

      executedCalls.push({ mode: 'execute', sql, params });

      if (/SELECT VERSION\(\) AS ver/i.test(sql)) {
        return [[{ ver: '10.6.18-MariaDB' }], []];
      }
      if (/FROM information_schema\.ENGINES/i.test(sql)) {
        return [[{ support: 'DEFAULT' }], []];
      }
      if (/FROM information_schema\.CHARACTER_SETS/i.test(sql)) {
        return [[{ cs: 'utf8mb4' }], []];
      }
      if (/FROM information_schema\.COLLATIONS/i.test(sql)) {
        return [[{ col: 'utf8mb4_unicode_ci' }], []];
      }
      if (/SELECT \? AS probe_val, \? AS probe_num/i.test(sql)) {
        return [[{ probe_val: params[0], probe_num: params[1] }], []];
      }
      if (/FROM information_schema\.TABLES/i.test(sql)) {
        if (/TABLE_NAME = \?/i.test(sql)) {
          const tbl = String(params[0]);
          return [existingTables.has(tbl) ? [{ found: 1 }] : [], []];
        }
        return [Array.from(existingTables).sort().map((name) => ({ name })), []];
      }
      if (/FROM information_schema\.COLUMNS/i.test(sql)) {
        const tbl = String(params[0]);
        if (/COLUMN_NAME = \?/i.test(sql)) {
          const col = String(params[1]);
          return [tableColumns.get(tbl)?.has(col) ? [{ found: 1 }] : [], []];
        }
        return [Array.from(tableColumns.get(tbl) || []).map((col) => ({ col })), []];
      }
      if (/FROM information_schema\.STATISTICS/i.test(sql)) {
        const tbl = String(params[0]);
        const idx = String(params[1]);
        return [tableIndexes.get(tbl)?.has(idx) ? [{ found: 1 }] : [], []];
      }
      if (/FROM information_schema\.TABLE_CONSTRAINTS/i.test(sql)) {
        const tbl = String(params[0]);
        const name = String(params[1]);
        const entries = Array.from(tableConstraints.get(tbl) || []);
        const hit = /CONSTRAINT_TYPE = 'FOREIGN KEY'/i.test(sql)
          ? entries.some((c) => c.name === name && c.type === 'FOREIGN KEY')
          : entries.some((c) => c.name === name);
        return [hit ? [{ found: 1 }] : [], []];
      }
      if (/FROM\s+`?([a-zA-Z0-9_]+schema_migrations)`?/i.test(sql) && /^\s*SELECT/i.test(sql)) {
        return [Array.from(migrationRows.values()), []];
      }
      if (/INSERT INTO\s+`?[a-zA-Z0-9_]+schema_migrations`?/i.test(sql)) {
        const [id, description, checksum, status, executed_at, execution_ms, error_message] = params;
        migrationRows.set(String(id), {
          id,
          description,
          checksum,
          status,
          executed_at,
          execution_ms,
          error_message,
        });
        return [{ affectedRows: 1, insertId: 0 }, []];
      }
      return [{ affectedRows: 1, insertId: 0 }, []];
    },
    async query(sql: string) {
      executedCalls.push({ mode: 'query', sql, params: [] });

      const createMatch = sql.match(/CREATE TABLE(?:\s+IF NOT EXISTS)?\s+`([a-zA-Z0-9_]+)`/i);
      if (createMatch) {
        const tbl = createMatch[1]!;
        existingTables.add(tbl);
        const colMatches = sql.matchAll(/^\s*`?([a-zA-Z_][a-zA-Z0-9_]*)`?\s+(?:INT|BIGINT|VARCHAR|CHAR|TEXT|LONGTEXT|TINYINT|DATETIME|TIMESTAMP)/gim);
        for (const m of colMatches) {
          addCol(tbl, m[1]!);
        }
        const idxMatches = sql.matchAll(/\bINDEX\s+`?([a-zA-Z0-9_]+)`?\s*\(/gi);
        for (const m of idxMatches) {
          addIdx(tbl, m[1]!);
        }
        const fkMatches = sql.matchAll(/CONSTRAINT\s+`?([a-zA-Z0-9_]+)`?\s+FOREIGN\s+KEY/gi);
        for (const m of fkMatches) {
          if (!tableConstraints.has(tbl)) tableConstraints.set(tbl, new Set());
          tableConstraints.get(tbl)!.add({ name: m[1]!, type: 'FOREIGN KEY' });
        }
        return [[], []];
      }

      const dropMatch = sql.match(/DROP TABLE(?:\s+IF EXISTS)?\s+`([a-zA-Z0-9_]+)`/i);
      if (dropMatch) {
        const tbl = dropMatch[1]!;
        existingTables.delete(tbl);
        tableColumns.delete(tbl);
        tableIndexes.delete(tbl);
        return [[], []];
      }

      const alterMatch = sql.match(/ALTER TABLE\s+`([a-zA-Z0-9_]+)`\s+(.+)$/is);
      if (alterMatch) {
        const tbl = alterMatch[1]!;
        const body = alterMatch[2]!;
        for (const m of body.matchAll(/ADD COLUMN\s+`?([a-zA-Z0-9_]+)`?/gi)) {
          addCol(tbl, m[1]!);
        }
        for (const m of body.matchAll(/ADD INDEX\s+`?([a-zA-Z0-9_]+)`?/gi)) {
          addIdx(tbl, m[1]!);
        }
        return [[], []];
      }

      const createIdxMatch = sql.match(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+`?([a-zA-Z0-9_]+)`?\s+ON\s+`([a-zA-Z0-9_]+)`/i);
      if (createIdxMatch) {
        addIdx(createIdxMatch[2]!, createIdxMatch[1]!);
        return [[], []];
      }

      return [[], []];
    },
    async end() {
      return;
    },
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-maria-sim-'));
  const adapter = new MariaDbAdapter({
    driver: 'mariadb',
    host: '127.0.0.1',
    port: 3306,
    database: 'baskethunt_test',
    user: 'bh_user',
    password: 'SecretDbPassword!99',
    prefix: 'bh_',
  });
  // Swap pool after closing real un-connected pool
  await adapter.close();
  (adapter as unknown as { pool: typeof mockPool }).pool = mockPool;

  try {
    // Verify parameter normalization (undefined -> null, boolean -> 1/0, Date -> ISO string)
    await adapter.query('SELECT ?, ?, ?, ?', [undefined, true, false, new Date('2026-01-01T00:00:00.000Z')]);
    const normCall = executedCalls[executedCalls.length - 1]!;
    assert.deepEqual(normCall.params, [null, 1, 0, '2026-01-01T00:00:00.000Z']);

    // Verify compatibility probe succeeds without legacy SHOW statements
    const compat = await adapter.checkCompatibility('bh_', ALL_CMS_TABLE_NAMES);
    assert.equal(compat.engine, 'MariaDB');
    assert.equal(compat.minVersionMet, true);
    assert.equal(compat.innoDbSupported, true);
    assert.equal(compat.utf8mb4Supported, true);
    assert.equal(compat.collationSupported, true);
    assert.equal(compat.preparedStatementsOk, true);
    assert.equal(compat.canCreateTable, true);
    assert.equal(compat.canAlterTable, true);
    assert.equal(compat.canInsert, true);
    assert.equal(compat.canDropTable, true);
    assert.equal(compat.partialInstallDetected, false);

    // Run full migrations 0001..0007 (including 0003 & 0007) against simulated MariaDB
    const engine = new MigrationEngine(adapter, tmpDir);
    await engine.runUp(ALL_MIGRATIONS);

    assert.equal(await tableExists(adapter, 'vpn_connections'), true);
    assert.equal(await columnExists(adapter, 'audit_logs', 'tenant_id'), true);
    assert.equal(await indexExists(adapter, 'audit_logs', 'idx_audit_tenant'), true);
    assert.equal(await indexExists(adapter, 'vpn_connections', 'idx_vpn_tenant_status'), true);
    assert.equal(await foreignKeyExists(adapter, 'sessions', adapter.table('fk_sessions_admin')), true);
    assert.equal(await constraintExists(adapter, 'sessions', adapter.table('fk_sessions_admin')), true);

    // Verify 0003 split compound ALTER into independent column and index checks
    const auditAlterCalls = executedCalls.filter(
      (c) => c.mode === 'query' && /ALTER TABLE\s+`bh_audit_logs`/i.test(c.sql)
    );
    assert.equal(auditAlterCalls.length, 2);
    assert.match(auditAlterCalls[0]!.sql, /ADD COLUMN `?tenant_id`?/i);
    assert.match(auditAlterCalls[1]!.sql, /ADD INDEX `?idx_audit_tenant`?/i);

    // Verify JobsAndCacheService.cacheSet MariaDB SQL avoids VALUES()
    const jobsCache = new JobsAndCacheService(() => adapter);
    await jobsCache.cacheSet('default', 'cms', 'config_key', { ok: true }, 120);
    const upsertCall = executedCalls.find((c) => /ON DUPLICATE KEY UPDATE/i.test(c.sql));
    assert.ok(upsertCall, 'Expected MariaDB ON DUPLICATE KEY UPDATE call');
    assert.ok(!/\bVALUES\s*\([^)]+\)/i.test(upsertCall.sql.split(/ON DUPLICATE KEY UPDATE/i)[1] || ''));
    assert.equal(upsertCall.params.length, 10);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SQLite partial installation mid-0003 resumes cleanly without duplicate admins, tenants, or destructive drops', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-partial-recover-'));
  const paths = createAppPaths({
    appRoot: process.cwd(),
    sharedRoot: path.join(tmpDir, 'shared'),
    releasesRoot: path.join(tmpDir, 'releases'),
    pointerFile: path.join(tmpDir, 'current-release.json'),
  });
  const dbConfig: DbConfig = {
    driver: 'sqlite',
    prefix: 'bh_',
    sqlitePath: paths.sqliteDbFile,
  };

  try {
    // Seed an interrupted partial install state: 0001 & 0002 applied, 0003 partially ran (column added, index missing) and marked failed
    const seedAdapter = new SqliteAdapter(dbConfig);
    const migEngine = new MigrationEngine(seedAdapter, paths.updateStateDir);
    await migEngine.ensureMigrationTable();
    await migEngine.runUp([initialSchemaMigration, enterpriseCmsSchemaMigration]);

    await seedAdapter.executeDdl(
      `ALTER TABLE "${seedAdapter.table('audit_logs')}" ADD COLUMN tenant_id VARCHAR(64)`
    );
    await seedAdapter.query(
      `INSERT INTO "${seedAdapter.table('schema_migrations')}"
        (id, description, checksum, status, executed_at, execution_ms, error_message)
       VALUES (?, ?, ?, 'failed', ?, 12, ?)`,
      [
        tenantIsolationAndBrandingMigration.id,
        tenantIsolationAndBrandingMigration.description,
        tenantIsolationAndBrandingMigration.checksum,
        new Date().toISOString(),
        "Simulated MariaDB syntax error near '?'",
      ]
    );

    const compat = await seedAdapter.checkCompatibility('bh_', ALL_CMS_TABLE_NAMES);
    assert.equal(compat.partialInstallDetected, true);
    assert.equal(compat.existingCompletedInstall, false);
    assert.equal(compat.failedMigrations.length, 1);
    assert.equal(compat.failedMigrations[0]?.id, '0003_tenant_isolation_and_branding');
    await seedAdapter.close();

    // Retry full installation via InstallerService without wiping partial schema
    const configStore = new ConfigStore(paths);
    let installedCallbackCalled = false;
    const installer = new InstallerService(paths, configStore, async () => {
      installedCallbackCalled = true;
    });

    const res = await installer.executeInstall({
      db: { driver: 'sqlite', prefix: 'bh_' },
      site: {
        siteName: 'Recovery Enterprise Site',
        siteUrl: 'https://cms.example.com',
        timezone: 'UTC',
        language: 'en',
      },
      admin: {
        fullName: 'Recovery Admin',
        email: 'recover@example.com',
        password: 'RecoverPassword123',
        confirmPassword: 'RecoverPassword123',
      },
    });

    assert.equal(res.resumedFromPartial, true);
    assert.equal(installedCallbackCalled, true);
    assert.equal(configStore.isInstalled(), true);

    const verifyDb = new SqliteAdapter(dbConfig);
    try {
      const migrations = await verifyDb.query<{ id: string; status: string }>(
        `SELECT id, status FROM "${verifyDb.table('schema_migrations')}" ORDER BY id ASC`
      );
      assert.equal(migrations.rows.length, ALL_CMS_MIGRATIONS.length);
      assert.ok(migrations.rows.every((r) => r.status === 'applied'));

      const admins = await verifyDb.query<{ email: string }>(
        `SELECT email FROM "${verifyDb.table('administrators')}"`
      );
      assert.equal(admins.rows.length, 1);
      assert.equal(admins.rows[0]?.email, 'recover@example.com');

      const tenants = await verifyDb.query<{ tenant_id: string }>(
        `SELECT tenant_id FROM "${verifyDb.table('tenants')}"`
      );
      assert.equal(tenants.rows.length, 1);
      assert.equal(await indexExists(verifyDb, 'audit_logs', 'idx_audit_tenant'), true);
      assert.equal(await indexExists(verifyDb, 'vpn_connections', 'idx_vpn_tenant_status'), true);
    } finally {
      await verifyDb.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Failed installation never marks CMS installed, redacts all passwords, and produces structured diagnostics', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-fail-diag-'));
  const paths = createAppPaths({
    appRoot: process.cwd(),
    sharedRoot: path.join(tmpDir, 'shared'),
    releasesRoot: path.join(tmpDir, 'releases'),
    pointerFile: path.join(tmpDir, 'current-release.json'),
  });
  const configStore = new ConfigStore(paths);
  const installer = new InstallerService(paths, configStore, async () => {
    throw new Error('Should not be called on failed install');
  });

  const dbSecret = 'UltraSecretDbPass#987';
  const adminSecret = 'UltraSecretAdminPass#654';

  try {
    assert.equal(
      sanitizeSecretText(`Error connecting with ${dbSecret} and password=${adminSecret}`, [dbSecret, adminSecret]),
      'Error connecting with [REDACTED] and password=[REDACTED]'
    );

    // Trigger an unreachable MariaDB port connection failure
    await assert.rejects(
      async () => {
        await installer.executeInstall({
          db: {
            driver: 'mariadb',
            host: '127.0.0.1',
            port: 39991,
            database: 'nonexistent_db',
            user: 'cms_user',
            password: dbSecret,
            prefix: 'bh_',
          },
          site: {
            siteName: 'Fail Test',
            siteUrl: 'https://fail.example.com',
            timezone: 'UTC',
            language: 'en',
          },
          admin: {
            fullName: 'Fail Admin',
            email: 'fail@example.com',
            password: adminSecret,
            confirmPassword: adminSecret,
          },
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof InstallerDiagnosticError);
        assert.ok(!err.message.includes(dbSecret));
        assert.ok(!err.message.includes(adminSecret));
        assert.equal(err.diagnostic.retrySafe, true);
        assert.ok(err.diagnostic.remediation.length > 10);
        return true;
      }
    );

    assert.equal(configStore.isInstalled(), false);
    assert.equal(fs.existsSync(paths.configFile), false);
    assert.equal(fs.existsSync(paths.installLockFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stale lock recovery reclaims dead-PID or expired lock files while blocking live concurrent locks', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-lock-test-'));
  const lockFile = path.join(tmpDir, 'install.lock');

  try {
    // Write a stale lock belonging to an impossible dead PID
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: 9999999, startedAt: new Date(Date.now() - 60_000).toISOString(), scope: 'install' })
    );
    acquireExclusiveLock(lockFile, { scope: 'install' }, 'Busy');
    assert.equal(fs.existsSync(lockFile), true);

    // Same live PID with fresh timestamp must block second concurrent attempt
    assert.throws(
      () => acquireExclusiveLock(lockFile, { scope: 'install' }, 'Concurrent install busy'),
      /Concurrent install busy/
    );

    releaseExclusiveLock(lockFile);
    assert.equal(fs.existsSync(lockFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MigrationExecutionError preserves MariaDB errno, code, sqlState, and migrationId without masking underlying error', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-mig-err-'));
  const db = new SqliteAdapter({ driver: 'sqlite', prefix: 'bh_', sqlitePath: ':memory:' });
  const engine = new MigrationEngine(db, tmpDir);

  try {
    await engine.ensureMigrationTable();
    await assert.rejects(
      async () => {
        await engine.runUp([
          {
            id: '9999_broken_test',
            description: 'Simulated MariaDB error propagation',
            checksum: 'a'.repeat(64),
            reversible: false,
            async up() {
              const e = new Error("Syntax error near '?' at line 1") as Error & {
                code: string;
                errno: number;
                sqlState: string;
              };
              e.code = 'ER_PARSE_ERROR';
              e.errno = 1064;
              e.sqlState = '42000';
              throw e;
            },
          },
        ]);
      },
      (err: unknown) => {
        assert.ok(err instanceof MigrationExecutionError);
        assert.equal(err.migrationId, '9999_broken_test');
        assert.equal(err.dbCode, 'ER_PARSE_ERROR');
        assert.equal(err.dbErrno, 1064);
        assert.equal(err.dbSqlState, '42000');
        assert.match(err.message, /9999_broken_test/);
        return true;
      }
    );
  } finally {
    await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Concurrent JobsAndCacheService cacheSet writes on absent keys succeed cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-cache-concurrent-'));
  const db = new SqliteAdapter({
    driver: 'sqlite',
    prefix: 'bh_',
    sqlitePath: path.join(tmpDir, 'cache.sqlite'),
  });
  try {
    const engine = new MigrationEngine(db, tmpDir);
    await engine.runUp(ALL_MIGRATIONS);
    const svc = new JobsAndCacheService(() => db);

    await Promise.all([
      svc.cacheSet('default', 'ns', 'race_key', { writer: 1 }, 60),
      svc.cacheSet('default', 'ns', 'race_key', { writer: 2 }, 60),
    ]);
    const val = await svc.cacheGet<{ writer: number }>('default', 'ns', 'race_key');
    assert.ok(val && (val.writer === 1 || val.writer === 2));
  } finally {
    await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Live MariaDB / MySQL integration tests — automatically executed whenever TEST_MARIADB_URL or TEST_MYSQL_URL is provided
function parseMysqlUrl(rawUrl: string, prefix: string): DbConfig {
  const u = new URL(rawUrl);
  return {
    driver: 'mariadb',
    host: u.hostname,
    port: u.port ? Number(u.port) : 3306,
    database: u.pathname.replace(/^\//, ''),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    prefix,
    tls: u.searchParams.get('tls') === 'true' || u.searchParams.get('ssl') === 'true',
  };
}

for (const [label, envVar] of [
  ['Live MariaDB', 'TEST_MARIADB_URL'],
  ['Live MySQL', 'TEST_MYSQL_URL'],
] as const) {
  const url = process.env[envVar];
  test(
    `${label} integration suite (set ${envVar} to execute against a live database server)`,
    { skip: !url ? `${envVar} not set in this environment` : false },
    async () => {
      const prefix = `t${Date.now().toString(36).slice(-4)}_`;
      const cfg = parseMysqlUrl(url!, prefix);
      const adapter = new MariaDbAdapter(cfg);
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-live-db-'));

      try {
        const compat = await adapter.checkCompatibility(prefix, ALL_CMS_TABLE_NAMES);
        assert.equal(compat.minVersionMet, true);
        assert.equal(compat.innoDbSupported, true);
        assert.equal(compat.utf8mb4Supported, true);
        assert.equal(compat.preparedStatementsOk, true);
        assert.equal(compat.canCreateTable, true);
        assert.equal(compat.canAlterTable, true);
        assert.equal(compat.canInsert, true);
        assert.equal(compat.canDropTable, true);

        const engine = new MigrationEngine(adapter, tmpDir);
        await engine.runUp(ALL_MIGRATIONS);

        assert.equal(await columnExists(adapter, 'audit_logs', 'tenant_id'), true);
        assert.equal(await indexExists(adapter, 'audit_logs', 'idx_audit_tenant'), true);
        assert.equal(await indexExists(adapter, 'vpn_connections', 'idx_vpn_tenant_status'), true);

        // Concurrent cache upsert test against live server
        const jobsCache = new JobsAndCacheService(() => adapter);
        await Promise.all([
          jobsCache.cacheSet('default', 'live', 'k1', { n: 1 }, 60),
          jobsCache.cacheSet('default', 'live', 'k1', { n: 2 }, 60),
        ]);
        const cached = await jobsCache.cacheGet<{ n: number }>('default', 'live', 'k1');
        assert.ok(cached && (cached.n === 1 || cached.n === 2));
      } finally {
        // Clean up isolated prefixed tables in reverse order so foreign keys drop cleanly
        try {
          const tbls = (await adapter.listTables()).filter((t) => t.startsWith(prefix)).reverse();
          for (const t of tbls) {
            await adapter.executeDdl(`DROP TABLE IF EXISTS \`${t}\``);
          }
        } catch {
          // Best-effort cleanup
        }
        await adapter.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );
}
