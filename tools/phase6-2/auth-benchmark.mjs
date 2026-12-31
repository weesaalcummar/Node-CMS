#!/usr/bin/env node
/**
 * Phase 6.2 — Authentication Performance & Security Benchmark
 *
 * 1. Exact in-process query-count & step-timing profiler (no production code pollution)
 * 2. Pure external HTTP benchmark against real `node app.cjs` (no app.inject())
 *
 * Supports: --engine sqlite|mariadb --label before|after --iters 20 --out <file.json>
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const repoRoot = '/Users/vishal/Desktop/BasketHunt Websites/Node-CMS-Phase5-6';
const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(name);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

const dbEngine = getArg('--engine', 'sqlite');
const label = getArg('--label', 'baseline');
const iters = Math.max(5, Number(getArg('--iters', '20')));
const outFile = path.resolve(repoRoot, getArg('--out', `docs/evidence/v1.1.9/phase-6-2/auth-bench-${dbEngine}-${label}.json`));

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return Number(s[idx].toFixed(2));
}

function summarize(values) {
  if (!values.length) return { count: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const sum = values.reduce((a, b) => a + b, 0);
  return {
    count: values.length,
    avg: Number((sum / values.length).toFixed(2)),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
    max: Number(Math.max(...values).toFixed(2)),
  };
}

function parseCookies(setCookieHeaders = []) {
  const map = {};
  for (const h of setCookieHeaders) {
    const first = h.split(';')[0] || '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      map[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
    }
  }
  return map;
}

function cookieHeader(map) {
  return Object.entries(map)
    .filter(([, v]) => v !== '' && v !== undefined)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function httpReq(agent, port, method, urlPath, headers = {}, bodyStr = null) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const hdrs = { ...headers };
    if (bodyStr !== null) {
      hdrs['content-length'] = Buffer.byteLength(bodyStr);
    }
    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method, agent, headers: hdrs, timeout: 15_000 },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body,
            ms: Number((performance.now() - t0).toFixed(2)),
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ status: 0, headers: {}, body: '', error: err.message, ms: Number((performance.now() - t0).toFixed(2)) }));
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

function extractCsrf(html) {
  const m = String(html).match(/name="_csrf"\s+value="([^"]+)"/);
  return m ? m[1] : '';
}

function generateTotp(secretBase32, timestampMs = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = secretBase32.replace(/=+$/g, '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const key = Buffer.from(bytes);
  const counter = Math.floor(timestampMs / 30000);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

function getServerMetrics(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'rss=,%cpu=,cputime=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    const parts = out.split(/\s+/);
    return {
      rssMB: Number.isFinite(Number(parts[0])) ? Number((Number(parts[0]) / 1024).toFixed(2)) : null,
      cpuPct: Number.isFinite(Number(parts[1])) ? Number(parts[1]) : null,
      cpuTime: parts[2] || null,
    };
  } catch {
    return { rssMB: null, cpuPct: null, cpuTime: null };
  }
}

async function setupTempMariaDb(runId) {
  const dbName = `bh_p62_${runId}`;
  const tempUser = `bhp62_${runId}`;
  const tempPass = crypto.randomBytes(16).toString('hex');
  execFileSync('mariadb', [
    '-e',
    `CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
     CREATE USER '${tempUser}'@'127.0.0.1' IDENTIFIED BY '${tempPass}';
     GRANT ALL PRIVILEGES ON \`${dbName}\`.* TO '${tempUser}'@'127.0.0.1';
     FLUSH PRIVILEGES;`,
  ]);
  return {
    dbConfig: {
      driver: 'mariadb',
      host: '127.0.0.1',
      port: 3306,
      database: dbName,
      user: tempUser,
      password: tempPass,
      prefix: 'bh_',
    },
    cleanup: () => {
      try {
        execFileSync('mariadb', [
          '-e',
          `DROP DATABASE IF EXISTS \`${dbName}\`;
           DROP USER IF EXISTS '${tempUser}'@'127.0.0.1';
           FLUSH PRIVILEGES;`,
        ]);
      } catch {
        // best effort cleanup
      }
    },
  };
}

const TEST_PASSWORD = 'BenchAuthPassword!2026';
const WRONG_PASSWORD = 'WrongPassword!9999';

async function seedFixture(workDir, port, dbConfig) {
  const { MigrationEngine } = await import(path.join(repoRoot, 'dist/src/database/migrations.js'));
  const { ALL_CMS_MIGRATIONS } = await import(path.join(repoRoot, 'dist/src/database/all-migrations.js'));
  const { seedEnterpriseBaseline } = await import(path.join(repoRoot, 'dist/src/enterprise/bootstrap.js'));
  const { hashPassword } = await import(path.join(repoRoot, 'dist/src/auth/password.js'));
  const { PRODUCT_ID, CMS_VERSION } = await import(path.join(repoRoot, 'dist/src/core/constants.js'));
  const { generateBase32Secret } = await import(path.join(repoRoot, 'dist/src/auth/totp.js'));
  const { SecretsVaultService } = await import(path.join(repoRoot, 'dist/src/enterprise/crypto-vault.js'));

  const db =
    dbConfig.driver === 'sqlite'
      ? new (await import(path.join(repoRoot, 'dist/src/database/sqlite-adapter.js'))).SqliteAdapter(dbConfig)
      : new (await import(path.join(repoRoot, 'dist/src/database/mariadb-adapter.js'))).MariaDbAdapter(dbConfig);

  const sessionSecret = crypto.randomBytes(32).toString('hex');
  const mig = new MigrationEngine(db, path.join(workDir, 'private', 'update-state'));
  await mig.runUp(ALL_CMS_MIGRATIONS);
  await seedEnterpriseBaseline(db, 'Auth Bench CMS');

  const now = new Date().toISOString();
  const pwHash = await hashPassword(TEST_PASSWORD);
  const totpSecret = generateBase32Secret();
  const vault = new SecretsVaultService(() => db, () => sessionSecret);
  const secretId = await vault.store({
    name: `mfa_totp_bench_${crypto.randomBytes(4).toString('hex')}`,
    value: totpSecret,
    scope: 'platform',
    actorEmail: 'system',
  });

  const users = [
    { email: 'sa-bench@baskethunt.local', name: 'Bench Super Admin', role: 'super_admin', status: 'active', mfa: 0 },
    { email: 'ta-bench@baskethunt.local', name: 'Bench Tenant Admin', role: 'tenant_admin', status: 'active', mfa: 0 },
    { email: 'viewer-bench@baskethunt.local', name: 'Bench Viewer', role: 'viewer', status: 'active', mfa: 0 },
    { email: 'restricted-bench@baskethunt.local', name: 'Bench Suspended', role: 'viewer', status: 'suspended', mfa: 0 },
    { email: 'mfa-bench@baskethunt.local', name: 'Bench MFA Admin', role: 'super_admin', status: 'active', mfa: 1 },
  ];

  const primaryTenant = (
    await db.query(`SELECT tenant_id FROM ${db.table('tenants')} ORDER BY is_primary DESC, id ASC LIMIT 1`)
  ).rows[0];
  const primaryTenantId = String(primaryTenant.tenant_id);

  for (const u of users) {
    await db.query(
      `INSERT INTO ${db.table('administrators')} (full_name, email, password_hash, role, status, mfa_enabled, mfa_secret_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [u.name, u.email, pwHash, u.role, u.status, u.mfa, u.mfa ? secretId : null, now, now]
    );
    const row = (await db.query(`SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`, [u.email])).rows[0];
    if (u.role !== 'super_admin') {
      await db.query(
        `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
         VALUES (?, ?, ?, 'active', ?)`,
        [primaryTenantId, Number(row.id), u.role, now]
      );
    }
  }

  // Add an expired session for session-expiry test
  const saRow = (await db.query(`SELECT id FROM ${db.table('administrators')} WHERE email = ? LIMIT 1`, ['sa-bench@baskethunt.local'])).rows[0];
  const expiredRawToken = crypto.randomBytes(32).toString('base64url');
  const expiredHash = crypto.createHash('sha256').update(expiredRawToken, 'utf8').digest('hex');
  await db.query(
    `INSERT INTO ${db.table('sessions')} (id, admin_id, csrf_token, ip_address, user_agent, expires_at, created_at, last_seen_at, revoked_at)
     VALUES (?, ?, ?, '127.0.0.1', 'bench', ?, ?, ?, NULL)`,
    [
      expiredHash,
      Number(saRow.id),
      crypto.randomBytes(32).toString('hex'),
      new Date(Date.now() - 60_000).toISOString(),
      new Date(Date.now() - 3600_000).toISOString(),
      new Date(Date.now() - 120_000).toISOString(),
    ]
  );

  // Pre-seed 500 synthetic audit logs and 50 login attempts to mirror realistic production table size
  for (let i = 0; i < 250; i++) {
    await db.query(
      `INSERT INTO ${db.table('audit_logs')} (event_type, tenant_id, actor_email, ip_address, summary, created_at)
       VALUES (?, ?, ?, '198.51.100.1', ?, ?)`,
      [i % 3 === 0 ? 'auth.login_success' : 'settings.updated', primaryTenantId, 'seed@baskethunt.local', `Seed event ${i}`, now]
    );
  }
  for (let i = 0; i < 40; i++) {
    await db.query(
      `INSERT INTO ${db.table('login_attempts')} (email, ip_address, succeeded, attempted_at)
       VALUES (?, ?, 0, ?)`,
      [`other${i}@baskethunt.local`, `203.0.113.${i + 1}`, new Date(Date.now() - 60_000).toISOString()]
    );
  }

  await db.close();

  const cfgDir = path.join(workDir, 'private', 'config');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, 'app.json'),
    JSON.stringify({
      product: PRODUCT_ID,
      installed: true,
      installedAt: now,
      installationId: 'auth-bench-62',
      version: CMS_VERSION,
      siteName: 'Auth Bench CMS',
      siteUrl: `http://127.0.0.1:${port}`,
      adminPath: '/super-admin',
      timezone: 'UTC',
      language: 'en',
      backupRetentionCount: 3,
      logLevel: 'error',
      sessionSecret,
      database: dbConfig,
    }),
    'utf8'
  );

  return { totpSecret, expiredRawToken, primaryTenantId };
}

async function runInProcessProfiler(workDir, totpSecret) {
  const { createCmsApp } = await import(path.join(repoRoot, 'dist/src/core/app-factory.js'));
  const { verifyPassword, hashPassword } = await import(path.join(repoRoot, 'dist/src/auth/password.js'));

  const { app, ctx } = await createCmsApp({
    appRoot: workDir,
    releaseDir: repoRoot,
    sharedRoot: path.join(workDir, 'private'),
    consoleLogging: false,
  });
  await app.ready();

  // Standalone scrypt timing (single, warm)
  const testHash = await hashPassword(TEST_PASSWORD);
  const scryptSingleMs = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    await verifyPassword(TEST_PASSWORD, testHash);
    scryptSingleMs.push(Number((performance.now() - t0).toFixed(2)));
  }

  // Concurrent scrypt timing (to measure libuv threadpool contention!)
  const scryptConcurrent = {};
  for (const c of [4, 8, 12]) {
    const tAll = performance.now();
    const ind = await Promise.all(
      Array.from({ length: c }, async () => {
        const t0 = performance.now();
        await verifyPassword(TEST_PASSWORD, testHash);
        return Number((performance.now() - t0).toFixed(2));
      })
    );
    scryptConcurrent[`c${c}`] = {
      wallMs: Number((performance.now() - tAll).toFixed(2)),
      individual: summarize(ind),
    };
  }

  // Instrument db.query to count & time SQL queries per route
  const db = ctx.dbManager.get();
  const origQuery = db.query.bind(db);
  const origPing = db.ping.bind(db);
  let activeTrace = null;

  db.query = async (sql, params) => {
    const t0 = performance.now();
    const res = await origQuery(sql, params);
    const ms = Number((performance.now() - t0).toFixed(3));
    if (activeTrace) {
      const compact = String(sql).replace(/\s+/g, ' ').trim().slice(0, 110);
      activeTrace.queries.push({ sql: compact, ms });
      activeTrace.dbTotalMs += ms;
    }
    return res;
  };
  db.ping = async () => {
    const t0 = performance.now();
    const res = await origPing();
    const ms = Number((performance.now() - t0).toFixed(3));
    if (activeTrace) {
      activeTrace.queries.push({ sql: 'PING (SELECT VERSION())', ms });
      activeTrace.dbTotalMs += ms;
    }
    return res;
  };

  async function traceInject(name, opts) {
    activeTrace = { name, queries: [], dbTotalMs: 0 };
    const t0 = performance.now();
    const res = await app.inject(opts);
    const totalMs = Number((performance.now() - t0).toFixed(2));
    const trace = {
      name,
      status: res.statusCode,
      location: res.headers.location || null,
      totalMs,
      dbTotalMs: Number(activeTrace.dbTotalMs.toFixed(2)),
      queryCount: activeTrace.queries.length,
      queries: activeTrace.queries,
      res,
    };
    activeTrace = null;
    return trace;
  }

  // Warm one pass first? Capture BOTH cold (first hit) and warm (2nd hit)!
  const traces = {};

  // 1. GET /login (cold + warm)
  const gLoginCold = await traceInject('GET /login (cold)', { method: 'GET', url: '/login' });
  const csrf = extractCsrf(gLoginCold.res.body);
  const csrfCookie = parseCookies([].concat(gLoginCold.res.headers['set-cookie'] || []));
  const gLoginWarm = await traceInject('GET /login (warm)', { method: 'GET', url: '/login', headers: { cookie: cookieHeader(csrfCookie) } });
  traces.getLoginCold = { ...gLoginCold, res: undefined };
  traces.getLoginWarm = { ...gLoginWarm, res: undefined };

  // 2. POST /login (Super Admin valid)
  const saPost = await traceInject('POST /login (super_admin)', {
    method: 'POST',
    url: '/login',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(csrfCookie),
      origin: 'http://localhost',
      host: 'localhost',
    },
    payload: new URLSearchParams({ _csrf: csrf, email: 'sa-bench@baskethunt.local', password: TEST_PASSWORD }).toString(),
  });
  const saCookies = parseCookies([].concat(saPost.res.headers['set-cookie'] || []));
  traces.postLoginSuperAdmin = { ...saPost, res: undefined };

  // 3. GET /super-admin (first load after login + warm load)
  const saDashFirst = await traceInject('GET /super-admin (first)', {
    method: 'GET',
    url: '/super-admin',
    headers: { cookie: cookieHeader(saCookies) },
  });
  const saDashWarm = await traceInject('GET /super-admin (warm)', {
    method: 'GET',
    url: '/super-admin',
    headers: { cookie: cookieHeader(saCookies) },
  });
  traces.getSuperAdminFirst = { ...saDashFirst, res: undefined };
  traces.getSuperAdminWarm = { ...saDashWarm, res: undefined };

  // 4. POST /login (Tenant Admin valid) + GET /admin/users
  const taPost = await traceInject('POST /login (tenant_admin)', {
    method: 'POST',
    url: '/login',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(csrfCookie),
      origin: 'http://localhost',
      host: 'localhost',
    },
    payload: new URLSearchParams({ _csrf: csrf, email: 'ta-bench@baskethunt.local', password: TEST_PASSWORD }).toString(),
  });
  const taCookies = parseCookies([].concat(taPost.res.headers['set-cookie'] || []));
  traces.postLoginTenantAdmin = { ...taPost, res: undefined };

  const taDashFirst = await traceInject('GET /admin/users (first)', {
    method: 'GET',
    url: '/admin/users',
    headers: { cookie: cookieHeader(taCookies) },
  });
  const taDashWarm = await traceInject('GET /admin/users (warm)', {
    method: 'GET',
    url: '/admin/users',
    headers: { cookie: cookieHeader(taCookies) },
  });
  traces.getTenantAdminFirst = { ...taDashFirst, res: undefined };
  traces.getTenantAdminWarm = { ...taDashWarm, res: undefined };

  // 5. Invalid login (wrong password) vs non-existent user (timing parity check!)
  const badPw = await traceInject('POST /login (wrong_password)', {
    method: 'POST',
    url: '/login',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(csrfCookie),
      origin: 'http://localhost',
      host: 'localhost',
      'x-forwarded-for': '198.51.100.20',
    },
    payload: new URLSearchParams({ _csrf: csrf, email: 'sa-bench@baskethunt.local', password: WRONG_PASSWORD }).toString(),
  });
  const unknownUser = await traceInject('POST /login (unknown_user)', {
    method: 'POST',
    url: '/login',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(csrfCookie),
      origin: 'http://localhost',
      host: 'localhost',
      'x-forwarded-for': '198.51.100.21',
    },
    payload: new URLSearchParams({ _csrf: csrf, email: 'nobody@baskethunt.local', password: WRONG_PASSWORD }).toString(),
  });
  traces.postLoginWrongPassword = { ...badPw, res: undefined };
  traces.postLoginUnknownUser = { ...unknownUser, res: undefined };

  // 6. MFA step 1 & step 2 (machine processing only)
  const mfaStep1 = await traceInject('POST /login (mfa_step1)', {
    method: 'POST',
    url: '/login',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(csrfCookie),
      origin: 'http://localhost',
      host: 'localhost',
    },
    payload: new URLSearchParams({ _csrf: csrf, email: 'mfa-bench@baskethunt.local', password: TEST_PASSWORD }).toString(),
  });
  const mfaCookies = { ...csrfCookie, ...parseCookies([].concat(mfaStep1.res.headers['set-cookie'] || [])) };
  const mfaStep2 = await traceInject('POST /login/mfa (mfa_step2)', {
    method: 'POST',
    url: '/login/mfa',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(mfaCookies),
      origin: 'http://localhost',
      host: 'localhost',
    },
    payload: new URLSearchParams({ _csrf: csrf, code: generateTotp(totpSecret) }).toString(),
  });
  traces.postLoginMfaStep1 = { ...mfaStep1, res: undefined };
  traces.postLoginMfaStep2 = { ...mfaStep2, res: undefined };

  // Clean up synthetic login_attempts inserted by profiler badPw/unknownUser
  await origQuery(`DELETE FROM ${db.table('login_attempts')} WHERE email IN (?, ?)`, [
    'sa-bench@baskethunt.local',
    'nobody@baskethunt.local',
  ]);
  await app.close();

  return {
    uvThreadpoolSize: process.env.UV_THREADPOOL_SIZE || '4 (default)',
    scryptParams: { N: 16384, r: 8, p: 1, keylen: 64 },
    scryptSingleMs: summarize(scryptSingleMs),
    scryptConcurrent,
    traces,
  };
}

async function waitForLivez(port) {
  const t0 = performance.now();
  while (performance.now() - t0 < 20_000) {
    try {
      const res = await httpReq(undefined, port, 'GET', '/livez');
      if (res.status === 200) return Number((performance.now() - t0).toFixed(2));
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('Server did not start on /livez');
}

async function runExternalHttpBench(workDir, port, fixture) {
  const child = spawn(process.execPath, [path.join(repoRoot, 'app.cjs')], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOST: '127.0.0.1',
      BH_SHARED_ROOT: path.join(workDir, 'private'),
      BH_RELEASE_DIR: repoRoot,
      BH_DISABLE_AUTO_UPDATER: 'true',
      BH_DISABLE_IMAGE_BACKFILL: 'true',
      TRUST_PROXY: 'loopback',
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  const results = {};
  try {
    const startupMs = await waitForLivez(port);
    const origin = `http://127.0.0.1:${port}`;

    // Prime one GET /login to obtain reusable pre-auth CSRF token + cookie
    const pre = await httpReq(agent, port, 'GET', '/login');
    const csrf = extractCsrf(pre.body);
    const preCookies = parseCookies(pre.headers['set-cookie']);

    async function doFullLogin(email, password, dashPath, extraHeaders = {}) {
      const tStart = performance.now();
      const post = await httpReq(
        agent,
        port,
        'POST',
        '/login',
        {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: cookieHeader(preCookies),
          origin,
          ...extraHeaders,
        },
        new URLSearchParams({ _csrf: csrf, email, password }).toString()
      );
      const cookies = parseCookies(post.headers['set-cookie']);
      let dashMs = 0;
      let dashStatus = null;
      if (post.status === 302 && dashPath && post.headers.location === dashPath) {
        const dash = await httpReq(agent, port, 'GET', dashPath, { cookie: cookieHeader(cookies) });
        dashMs = dash.ms;
        dashStatus = dash.status;
      }
      return {
        authStatus: post.status,
        location: post.headers.location || '',
        authMs: post.ms,
        dashStatus,
        dashMs,
        totalMs: Number((performance.now() - tStart).toFixed(2)),
        cookies,
      };
    }

    // Helper for repeated scenarios
    async function measureScenario(name, fn, count, expectOk) {
      const authTimes = [];
      const dashTimes = [];
      const totalTimes = [];
      let errors = 0;
      for (let i = 0; i < count; i++) {
        const r = await fn(i);
        authTimes.push(r.authMs);
        if (r.dashMs !== undefined && r.dashMs !== null) dashTimes.push(r.dashMs);
        totalTimes.push(r.totalMs);
        if (!expectOk(r)) errors++;
      }
      results[name] = {
        iterations: count,
        errors,
        errorRate: Number((errors / count).toFixed(4)),
        authServerMs: summarize(authTimes),
        dashboardMs: summarize(dashTimes),
        totalLoginToDashMs: summarize(totalTimes),
      };
    }

    // Warm-up
    await doFullLogin('sa-bench@baskethunt.local', TEST_PASSWORD, '/super-admin');

    // 1. Super Admin valid login -> /super-admin
    await measureScenario(
      'super_admin_valid',
      () => doFullLogin('sa-bench@baskethunt.local', TEST_PASSWORD, '/super-admin'),
      iters,
      (r) => r.authStatus === 302 && r.dashStatus === 200
    );

    // 2. Tenant Admin valid login -> /admin/users
    await measureScenario(
      'tenant_admin_valid',
      () => doFullLogin('ta-bench@baskethunt.local', TEST_PASSWORD, '/admin/users'),
      iters,
      (r) => r.authStatus === 302 && r.dashStatus === 200
    );

    // 3. Standard authenticated user (viewer) valid login -> /admin/users
    await measureScenario(
      'standard_user_valid',
      () => doFullLogin('viewer-bench@baskethunt.local', TEST_PASSWORD, '/admin/users'),
      iters,
      (r) => r.authStatus === 302 && r.dashStatus === 200
    );

    // 4. Logout & re-login cycle
    await measureScenario(
      'logout_and_relogin',
      async () => {
        const login1 = await doFullLogin('sa-bench@baskethunt.local', TEST_PASSWORD, '/super-admin');
        const dashGet = await httpReq(agent, port, 'GET', '/super-admin', { cookie: cookieHeader(login1.cookies) });
        const logoutCsrf = dashGet.body.match(/name="csrf-token"\s+content="([^"]+)"/)?.[1] || '';
        const t0 = performance.now();
        const logout = await httpReq(
          agent,
          port,
          'POST',
          '/logout',
          { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(login1.cookies), origin },
          new URLSearchParams({ _csrf: logoutCsrf }).toString()
        );
        const relogin = await doFullLogin('sa-bench@baskethunt.local', TEST_PASSWORD, '/super-admin');
        return {
          authStatus: relogin.authStatus,
          logoutStatus: logout.status,
          dashStatus: relogin.dashStatus,
          authMs: relogin.authMs,
          dashMs: relogin.dashMs,
          totalMs: Number((performance.now() - t0).toFixed(2)),
        };
      },
      Math.min(iters, 10),
      (r) => r.logoutStatus === 302 && r.authStatus === 302 && r.dashStatus === 200
    );

    // 5. MFA-enabled login (machine processing only, excludes human TOTP typing)
    await measureScenario(
      'mfa_enabled_machine_only',
      async () => {
        const t0 = performance.now();
        const s1 = await httpReq(
          agent,
          port,
          'POST',
          '/login',
          { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(preCookies), origin },
          new URLSearchParams({ _csrf: csrf, email: 'mfa-bench@baskethunt.local', password: TEST_PASSWORD }).toString()
        );
        const mfaCookies = { ...preCookies, ...parseCookies(s1.headers['set-cookie']) };
        const s1Get = await httpReq(agent, port, 'GET', '/login/mfa', { cookie: cookieHeader(mfaCookies) });
        const mfaCsrf = extractCsrf(s1Get.body);
        const tCode = generateTotp(fixture.totpSecret);
        const s2 = await httpReq(
          agent,
          port,
          'POST',
          '/login/mfa',
          { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader(mfaCookies), origin },
          new URLSearchParams({ _csrf: mfaCsrf, code: tCode }).toString()
        );
        const finalCookies = parseCookies(s2.headers['set-cookie']);
        const dash = await httpReq(agent, port, 'GET', '/super-admin', { cookie: cookieHeader(finalCookies) });
        return {
          s1Status: s1.status,
          authStatus: s2.status,
          dashStatus: dash.status,
          authMs: Number((s1.ms + s2.ms).toFixed(2)),
          dashMs: dash.ms,
          totalMs: Number((performance.now() - t0).toFixed(2)),
        };
      },
      Math.min(iters, 10),
      (r) => r.s1Status === 302 && r.authStatus === 302 && r.dashStatus === 200
    );

    // 6. Session expiry check (should redirect 302 -> /login)
    await measureScenario(
      'session_expiry',
      async () => {
        const res = await httpReq(agent, port, 'GET', '/super-admin', {
          cookie: `bh_cms_session=${fixture.expiredRawToken}`,
        });
        return { authStatus: res.status, location: res.headers.location || '', authMs: res.ms, totalMs: res.ms };
      },
      Math.min(iters, 10),
      (r) => r.authStatus === 302 && r.location === '/login'
    );

    // 7. Invalid login (wrong password), unknown user, restricted/suspended user (isolated synthetic IPs to avoid hitting cross-test IP lockout)
    await measureScenario(
      'invalid_wrong_password',
      (i) => doFullLogin('sa-bench@baskethunt.local', WRONG_PASSWORD, null, { 'x-forwarded-for': `198.51.100.${10 + i}` }),
      3,
      (r) => r.authStatus === 401
    );
    await measureScenario(
      'invalid_unknown_user',
      (i) => doFullLogin(`nonexistent-${i}-${Date.now()}@baskethunt.local`, WRONG_PASSWORD, null, { 'x-forwarded-for': `198.51.100.${30 + i}` }),
      10,
      (r) => r.authStatus === 401
    );
    // Restricted / suspended user
    await measureScenario(
      'restricted_suspended_user',
      (i) => doFullLogin('restricted-bench@baskethunt.local', TEST_PASSWORD, null, { 'x-forwarded-for': `198.51.100.${60 + i}` }),
      3,
      (r) => r.authStatus === 401
    );

    // 8. Concurrent legitimate logins (after clearing rate-limit counts via successful login)
    await doFullLogin('sa-bench@baskethunt.local', TEST_PASSWORD, null, { 'x-forwarded-for': '198.51.100.1' });
    await doFullLogin('ta-bench@baskethunt.local', TEST_PASSWORD, null, { 'x-forwarded-for': '198.51.100.2' });
    const concurrent = {};
    for (const c of [1, 4, 8, 12, 20]) {
      const tWall = performance.now();
      const batch = await Promise.all(
        Array.from({ length: c }, (_, idx) => {
          const email = idx % 2 === 0 ? 'sa-bench@baskethunt.local' : 'ta-bench@baskethunt.local';
          const dash = idx % 2 === 0 ? '/super-admin' : '/admin/users';
          return doFullLogin(email, TEST_PASSWORD, dash, { 'x-forwarded-for': `198.51.101.${idx + 1}` });
        })
      );
      const wallMs = Number((performance.now() - tWall).toFixed(2));
      const errors = batch.filter((r) => r.authStatus !== 302 || r.dashStatus !== 200).length;
      concurrent[`c${c}`] = {
        concurrency: c,
        wallMs,
        errors,
        errorRate: Number((errors / c).toFixed(4)),
        authServerMs: summarize(batch.map((r) => r.authMs)),
        totalLoginToDashMs: summarize(batch.map((r) => r.totalMs)),
        serverMetrics: getServerMetrics(child.pid),
      };
    }

    const endMetrics = getServerMetrics(child.pid);
    return { startupMs, scenarios: results, concurrent, endMetrics };
  } finally {
    agent.destroy();
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (!child.killed) child.kill('SIGKILL');
  }
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `bh-p62-auth-${dbEngine}-`));
  const port = 45000 + Math.floor(Math.random() * 3000);
  const runId = crypto.randomBytes(4).toString('hex');

  let mariaCleanup = null;
  let dbConfig;
  if (dbEngine === 'sqlite') {
    const sqlitePath = path.join(workDir, 'private', 'data', 'auth.sqlite');
    fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
    dbConfig = { driver: 'sqlite', prefix: 'bh_', sqlitePath };
  } else if (dbEngine === 'mariadb') {
    const setup = await setupTempMariaDb(runId);
    dbConfig = setup.dbConfig;
    mariaCleanup = setup.cleanup;
  } else {
    throw new Error(`Unsupported engine: ${dbEngine}`);
  }

  try {
    const fixture = await seedFixture(workDir, port, dbConfig);
    console.log(`[phase6-2] Profiling engine=${dbEngine} label=${label} iters=${iters}...`);
    const profiler = await runInProcessProfiler(workDir, fixture.totpSecret);
    const external = await runExternalHttpBench(workDir, port, fixture);

    const report = {
      generatedAt: new Date().toISOString(),
      phase: '6.2',
      label,
      dbEngine,
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      totalMemMB: Number((os.totalmem() / 1024 / 1024).toFixed(0)),
      profiler,
      external,
    };

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');

    console.log(`\n=== [${dbEngine}/${label}] scrypt single=${profiler.scryptSingleMs.p50}ms p95=${profiler.scryptSingleMs.p95}ms (UV_THREADPOOL_SIZE=${profiler.uvThreadpoolSize}) ===`);
    console.table(
      Object.entries(profiler.traces).map(([k, t]) => ({
        trace: k,
        status: t.status,
        totalMs: t.totalMs,
        dbMs: t.dbTotalMs,
        queries: t.queryCount,
      }))
    );
    console.table(
      Object.entries(external.scenarios).map(([k, s]) => ({
        scenario: k,
        err: s.errorRate,
        authP50: s.authServerMs.p50,
        authP95: s.authServerMs.p95,
        dashP50: s.dashboardMs.p50,
        dashP95: s.dashboardMs.p95,
        totalP50: s.totalLoginToDashMs.p50,
        totalP95: s.totalLoginToDashMs.p95,
        totalMax: s.totalLoginToDashMs.max,
      }))
    );
    console.table(
      Object.entries(external.concurrent).map(([k, s]) => ({
        level: k,
        wallMs: s.wallMs,
        err: s.errorRate,
        authP50: s.authServerMs.p50,
        authP95: s.authServerMs.p95,
        totalP95: s.totalLoginToDashMs.p95,
        rssMB: s.serverMetrics.rssMB,
      }))
    );
    console.log(`Saved ${outFile}`);
  } finally {
    if (mariaCleanup) mariaCleanup();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
