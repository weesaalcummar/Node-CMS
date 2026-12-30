import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ZipArchive } from 'archiver';

const outDir = path.resolve(process.cwd(), 'artifacts/demo-plugins');
fs.mkdirSync(outDir, { recursive: true });

// Generate an ephemeral local development Ed25519 keypair (never committed to git)
const keyPair = crypto.generateKeyPairSync('ed25519');
const pubPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const privPem = keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const canonicalPem = pubPem.trim();
const fpHex = crypto.createHash('sha256').update(Buffer.from(canonicalPem, 'utf8')).digest('hex');
const keyId = `pub_${fpHex.slice(0, 12)}`;

fs.writeFileSync(path.join(outDir, 'dev-public-key.pem'), pubPem, 'utf8');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createPluginEntryJs(version) {
  return `// Compiled BasketHunt Demo Plugin v${version}
function esc(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

export async function register(sdk) {
  const tableName = sdk.table('notes');

  const ensureTable = async () => {
    const db = sdk.db();
    if (db.driver === 'sqlite') {
      await db.executeDdl(\`CREATE TABLE IF NOT EXISTS \${tableName} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )\`);
    } else {
      await db.executeDdl(\`CREATE TABLE IF NOT EXISTS \${tableName} (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        tenant_id VARCHAR(64) NOT NULL,
        title VARCHAR(180) NOT NULL,
        body TEXT NOT NULL,
        created_at VARCHAR(40) NOT NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4\`);
    }
  };

  sdk.registerMenu({ label: 'Demo Notes', path: '/app/baskethunt-demo-plugin', scope: 'both' });
  sdk.registerMenu({ label: 'Demo Settings', path: '/app/baskethunt-demo-plugin/settings', scope: 'both' });

  sdk.registerRoute('GET', '/app/baskethunt-demo-plugin', async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    await ensureTable();
    const { activeTenant } = await sdk.resolveTenant(req);
    const db = sdk.db();
    const res = await db.query(
      \`SELECT id, title, body, created_at FROM \${tableName} WHERE tenant_id = ? ORDER BY id DESC LIMIT 100\`,
      [activeTenant.tenant_id]
    );
    const csrf = req.cmsSession.csrfToken;
    const rowsHtml = res.rows.map((r) => \`<tr>
      <td><strong>\${esc(r.title)}</strong><div style="color:#64748b;font-size:12px;">\${esc(r.body)}</div></td>
      <td>\${esc(r.created_at)}</td>
      <td style="text-align:right;">
        <form method="post" action="/app/baskethunt-demo-plugin/delete" style="display:inline;margin:0;">
          <input type="hidden" name="_csrf" value="\${esc(csrf)}">
          <input type="hidden" name="id" value="\${esc(r.id)}">
          <button type="submit" class="dng">Delete</button>
        </form>
      </td>
    </tr>\`).join('') || '<tr><td colspan="3" style="color:#64748b;">No tenant notes yet. Create one below.</td></tr>';

    return sdk.renderPage(reply, 'BasketHunt Demo Plugin', \`
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <h2 style="margin:0;">Tenant Notes — \${esc(activeTenant.name)}</h2>
          <a href="/app/baskethunt-demo-plugin/settings" style="color:#ff6b00;font-weight:600;text-decoration:none;">Settings →</a>
        </div>
        <p style="color:#475569;font-size:13px;">Running compiled plugin <strong>v${version}</strong> · Tenant-scoped table: <code>\${esc(tableName)}</code></p>
        <form method="post" action="/app/baskethunt-demo-plugin/create" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;">
          <input type="hidden" name="_csrf" value="\${esc(csrf)}">
          <input name="title" placeholder="Note title" required style="flex:1;min-width:180px;">
          <input name="body" placeholder="Optional details" style="flex:2;min-width:220px;">
          <button type="submit" class="pri">Add Note</button>
        </form>
      </div>
      <div class="card">
        <table><thead><tr><th>Title / Details</th><th>Created</th><th style="text-align:right;">Action</th></tr></thead><tbody>\${rowsHtml}</tbody></table>
      </div>
    \`);
  });

  sdk.registerRoute('POST', '/app/baskethunt-demo-plugin/create', async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    const body = req.body || {};
    sdk.requireCsrf(req, req.cmsSession.csrfToken);
    await ensureTable();
    const { activeTenant } = await sdk.resolveTenant(req);
    const title = String(body.title || '').trim().slice(0, 180);
    if (!title) return reply.redirect('/app/baskethunt-demo-plugin');
    await sdk.db().query(
      \`INSERT INTO \${tableName} (tenant_id, title, body, created_at) VALUES (?, ?, ?, ?)\`,
      [activeTenant.tenant_id, title, String(body.body || '').trim().slice(0, 1000), new Date().toISOString()]
    );
    return reply.redirect('/app/baskethunt-demo-plugin');
  });

  sdk.registerRoute('POST', '/app/baskethunt-demo-plugin/delete', async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    const body = req.body || {};
    sdk.requireCsrf(req, req.cmsSession.csrfToken);
    await ensureTable();
    const { activeTenant } = await sdk.resolveTenant(req);
    await sdk.db().query(
      \`DELETE FROM \${tableName} WHERE id = ? AND tenant_id = ?\`,
      [Number(body.id), activeTenant.tenant_id]
    );
    return reply.redirect('/app/baskethunt-demo-plugin');
  });

  sdk.registerRoute('GET', '/app/baskethunt-demo-plugin/settings', async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    return sdk.renderPage(reply, 'Demo Plugin Settings', \`
      <div class="card">
        <h2 style="margin-top:0;">Demo Plugin Settings</h2>
        <p>Installed Version: <strong>v${version}</strong></p>
        <p>API Endpoint: <code>GET /api/v1/plugins/baskethunt-demo-plugin/items</code></p>
        <p><a href="/app/baskethunt-demo-plugin" style="color:#ff6b00;font-weight:600;text-decoration:none;">← Back to Notes</a></p>
      </div>
    \`);
  });

  sdk.registerRoute('GET', '/api/v1/plugins/baskethunt-demo-plugin/items', async (req, reply) => {
    if (!sdk.requireAuth(req, reply)) return;
    await ensureTable();
    const { activeTenant } = await sdk.resolveTenant(req);
    const res = await sdk.db().query(
      \`SELECT id, title, body, created_at FROM \${tableName} WHERE tenant_id = ? ORDER BY id DESC LIMIT 100\`,
      [activeTenant.tenant_id]
    );
    return reply.send({ ok: true, version: '${version}', tenantId: activeTenant.tenant_id, items: res.rows });
  });
}
`;
}

async function buildSignedZip(version) {
  const manifest = {
    schemaVersion: '1.0',
    pluginId: 'baskethunt-demo-plugin',
    name: 'BasketHunt Demo Plugin',
    version,
    publisherId: 'baskethunt-dev',
    description: `Compiled demonstration plugin v${version} with tenant-scoped CRUD notes, settings page, and API endpoint.`,
    entryPoint: 'dist/index.js',
    sdkVersion: '1.0',
    minCmsVersion: '1.1.0',
    permissions: ['demo:read', 'demo:write'],
    requiresRestart: true,
    menus: [
      { label: 'Demo Notes', path: '/app/baskethunt-demo-plugin', scope: 'both' },
      { label: 'Demo Settings', path: '/app/baskethunt-demo-plugin/settings', scope: 'both' },
    ],
  };

  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
  const entryBuf = Buffer.from(createPluginEntryJs(version), 'utf8');
  const readmeBuf = Buffer.from(`# BasketHunt Demo Plugin v${version}\nCompiled demo package for Plugin Center validation.\n`, 'utf8');

  const checksums = {
    'plugin.json': sha256(manifestBuf),
    'dist/index.js': sha256(entryBuf),
    'README.md': sha256(readmeBuf),
  };
  const checksumsBuf = Buffer.from(JSON.stringify(checksums, null, 2), 'utf8');
  const signatureBase64 = crypto.sign(null, checksumsBuf, privPem).toString('base64');
  const signatureEnv = {
    algorithm: 'ed25519',
    publisherId: 'baskethunt-dev',
    keyId,
    signatureBase64,
    signedAt: new Date().toISOString(),
  };

  const zipPath = path.join(outDir, `baskethunt-demo-plugin-v${version}.zip`);
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(zipPath);
    const archive = new ZipArchive({ zlib: { level: 9 } });
    out.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(out);
    archive.append(manifestBuf, { name: 'plugin.json' });
    archive.append(entryBuf, { name: 'dist/index.js' });
    archive.append(readmeBuf, { name: 'README.md' });
    archive.append(checksumsBuf, { name: 'checksums.json' });
    archive.append(Buffer.from(JSON.stringify(signatureEnv, null, 2), 'utf8'), { name: 'signature.json' });
    void archive.finalize();
  });

  console.log(`Built ${zipPath} (keyId=${keyId})`);
}

await buildSignedZip('1.0.0');
await buildSignedZip('1.0.1');
