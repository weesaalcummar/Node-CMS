import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseAdapter } from '../database/types.js';

export interface SecretSummary {
  secret_id: string;
  name: string;
  scope: string;
  provider_tag: string | null;
  version: number;
  status: string;
  created_by: string;
  updated_at: string;
  rotated_at: string | null;
}

/**
 * AES-256-GCM secrets management vault.
 * Keys are derived from BH_VAULT_KEY (when set) or the installation's sessionSecret.
 * Plaintext values are never returned in listings, logs, or error messages.
 */
export type VaultKeySource = 'env' | 'file' | 'session_secret';

/**
 * Resolves the active vault key material in priority order:
 *   1. BH_VAULT_KEY environment variable (>= 16 chars)
 *   2. Dedicated private key file (<configDir>/vault.key, mode 0600)
 *   3. Legacy fallback to installation sessionSecret (backward compatibility)
 */
export function resolveVaultKeyInfo(
  configDir: string | undefined,
  getMasterSecret: () => string
): { material: string; source: VaultKeySource } {
  const envKey = process.env.BH_VAULT_KEY?.trim();
  if (envKey && envKey.length >= 16) {
    return { material: envKey, source: 'env' };
  }
  if (configDir) {
    const keyFile = path.join(configDir, 'vault.key');
    if (fs.existsSync(keyFile)) {
      const fileKey = fs.readFileSync(keyFile, 'utf8').trim();
      if (fileKey.length >= 32) {
        return { material: fileKey, source: 'file' };
      }
      throw new Error('Dedicated vault.key file exists but is malformed; refusing to regenerate over existing key.');
    }
  }
  return { material: getMasterSecret(), source: 'session_secret' };
}

/**
 * Provisions a dedicated random vault key file (0600) if one does not already exist.
 * Never overwrites an existing vault.key.
 */
export function provisionDedicatedVaultKey(configDir: string): { keyPath: string; created: boolean } {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(configDir, 'vault.key');
  if (fs.existsSync(keyPath)) {
    return { keyPath, created: false };
  }
  const tmpPath = `${keyPath}.tmp.${process.pid}.${Date.now()}`;
  const keyHex = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tmpPath, keyHex + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, keyPath);
  return { keyPath, created: true };
}

export type VaultMigrationPhase =
  | 'after_pending_write'
  | 'before_tx'
  | 'after_row_update'
  | 'before_commit'
  | 'after_commit_before_rename';

function writeFileDurable(filePath: string, content: string, mode = 0o600): void {
  const fd = fs.openSync(filePath, 'w', mode);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function tryDecryptAll(
  rows: Array<{ secret_id: string; ciphertext: string; iv: string; auth_tag: string }>,
  key: Buffer
): Array<{ secret_id: string; plaintext: string }> | null {
  const out: Array<{ secret_id: string; plaintext: string }> = [];
  for (const row of rows) {
    try {
      const dec = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(row.iv, 'base64'));
      dec.setAuthTag(Buffer.from(row.auth_tag, 'base64'));
      const plaintext = Buffer.concat([dec.update(Buffer.from(row.ciphertext, 'base64')), dec.final()]).toString('utf8');
      out.push({ secret_id: row.secret_id, plaintext });
    } catch {
      return null;
    }
  }
  return out;
}

export class SecretsVaultService {
  private readonly getDb: () => DatabaseAdapter;
  private readonly getMasterSecret: () => string;
  private readonly configDir?: string;
  private cachedKeyFingerprint: string | null = null;
  private cachedDerivedKey: Buffer | null = null;

  constructor(getDb: () => DatabaseAdapter, getMasterSecret: () => string, configDir?: string) {
    this.getDb = getDb;
    this.getMasterSecret = getMasterSecret;
    this.configDir = configDir;
  }

  public getKeySource(): VaultKeySource {
    return resolveVaultKeyInfo(this.configDir, this.getMasterSecret).source;
  }

  private deriveKey(): Buffer {
    const { material } = resolveVaultKeyInfo(this.configDir, this.getMasterSecret);
    const fingerprint = crypto.createHash('sha256').update(material, 'utf8').digest('hex');
    if (this.cachedDerivedKey && this.cachedKeyFingerprint === fingerprint) {
      return this.cachedDerivedKey;
    }
    const derived = crypto.scryptSync(material, 'baskethunt-cms-vault-v1', 32);
    this.cachedKeyFingerprint = fingerprint;
    this.cachedDerivedKey = derived;
    return derived;
  }

  /**
   * Safely migrates all encrypted secrets_vault rows from legacy sessionSecret encryption
   * to a dedicated private <configDir>/vault.key file inside a single DB transaction.
   * Uses a durable vault.key.pending journal so a SIGKILL after DB commit cleanly recovers
   * on the next startup without data loss, mixed states, or key regeneration.
   * Verifies every row decrypts identically after re-encryption before committing.
   */
  public async migrateToDedicatedVaultKey(
    configDir: string,
    opts?: { onPhase?: (phase: VaultMigrationPhase, detail?: { rowIndex?: number; total?: number }) => Promise<void> | void }
  ): Promise<{ migratedCount: number; alreadyDedicated: boolean; recoveredPending?: boolean; keyPath: string }> {
    const keyPath = path.join(configDir, 'vault.key');
    const pendingPath = path.join(configDir, 'vault.key.pending');
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

    if (fs.existsSync(keyPath)) {
      if (fs.existsSync(pendingPath)) {
        try { fs.unlinkSync(pendingPath); } catch {}
      }
      return { migratedCount: 0, alreadyDedicated: true, keyPath };
    }

    const db = this.getDb();
    const rowsRes = await db.query<{ secret_id: string; ciphertext: string; iv: string; auth_tag: string }>(
      `SELECT secret_id, ciphertext, iv, auth_tag FROM ${db.table('secrets_vault')} ORDER BY secret_id ASC`
    );
    const legacyKey = crypto.scryptSync(this.getMasterSecret(), 'baskethunt-cms-vault-v1', 32);

    // Crash recovery: if a previous attempt died after writing vault.key.pending, reconcile deterministically.
    if (fs.existsSync(pendingPath)) {
      const pendingHex = fs.readFileSync(pendingPath, 'utf8').trim();
      if (pendingHex.length >= 32) {
        const pendingKey = crypto.scryptSync(pendingHex, 'baskethunt-cms-vault-v1', 32);
        if (rowsRes.rows.length > 0 && tryDecryptAll(rowsRes.rows, pendingKey)) {
          fs.renameSync(pendingPath, keyPath);
          this.cachedKeyFingerprint = null;
          this.cachedDerivedKey = null;
          return { migratedCount: 0, alreadyDedicated: true, recoveredPending: true, keyPath };
        }
        if (tryDecryptAll(rowsRes.rows, legacyKey)) {
          try { fs.unlinkSync(pendingPath); } catch {}
        } else {
          throw new Error(
            'Detected inconsistent vault migration state (pending key present, rows unreadable by both pending and legacy keys). Refusing to overwrite or regenerate vault.key.'
          );
        }
      } else {
        // Malformed pending file: only remove if all rows remain readable with legacy key.
        if (tryDecryptAll(rowsRes.rows, legacyKey)) {
          try { fs.unlinkSync(pendingPath); } catch {}
        } else {
          throw new Error('Malformed vault.key.pending and unreadable vault rows; manual recovery required.');
        }
      }
    }

    const decryptedRecords = tryDecryptAll(rowsRes.rows, legacyKey);
    if (!decryptedRecords) {
      throw new Error('Unable to decrypt existing secrets_vault rows with legacy sessionSecret; refusing to regenerate vault.key.');
    }

    const newKeyHex = crypto.randomBytes(32).toString('hex');
    const newKey = crypto.scryptSync(newKeyHex, 'baskethunt-cms-vault-v1', 32);
    writeFileDurable(pendingPath, newKeyHex + '\n', 0o600);
    await opts?.onPhase?.('after_pending_write', { total: decryptedRecords.length });

    await opts?.onPhase?.('before_tx', { total: decryptedRecords.length });
    await db.beginTransaction();
    try {
      for (let idx = 0; idx < decryptedRecords.length; idx++) {
        const rec = decryptedRecords[idx]!;
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', newKey, iv);
        const enc = Buffer.concat([cipher.update(rec.plaintext, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        // Verify round-trip before updating row
        const verifyDec = crypto.createDecipheriv('aes-256-gcm', newKey, iv);
        verifyDec.setAuthTag(tag);
        const check = Buffer.concat([verifyDec.update(enc), verifyDec.final()]).toString('utf8');
        if (check !== rec.plaintext) throw new Error(`Round-trip verification failed for secret ${rec.secret_id}`);

        await db.query(
          `UPDATE ${db.table('secrets_vault')} SET ciphertext = ?, iv = ?, auth_tag = ? WHERE secret_id = ?`,
          [enc.toString('base64'), iv.toString('base64'), tag.toString('base64'), rec.secret_id]
        );
        if (idx === 0) {
          await opts?.onPhase?.('after_row_update', { rowIndex: idx, total: decryptedRecords.length });
        }
      }
      await opts?.onPhase?.('before_commit', { total: decryptedRecords.length });
      await db.commit();
      await opts?.onPhase?.('after_commit_before_rename', { total: decryptedRecords.length });
      fs.renameSync(pendingPath, keyPath);
      this.cachedKeyFingerprint = null;
      this.cachedDerivedKey = null;
      return { migratedCount: decryptedRecords.length, alreadyDedicated: false, keyPath };
    } catch (err) {
      await db.rollback();
      try { fs.unlinkSync(pendingPath); } catch {}
      throw err;
    }
  }

  public encrypt(plaintext: string): { ciphertext: string; iv: string; authTag: string } {
    const key = this.deriveKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      ciphertext: encrypted.toString('base64'),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
    };
  }

  public decrypt(payload: { ciphertext: string; iv: string; authTag: string }): string {
    const key = this.deriveKey();
    const iv = Buffer.from(payload.iv, 'base64');
    const authTag = Buffer.from(payload.authTag, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(payload.ciphertext, 'base64')),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  }

  public async store(params: {
    name: string;
    value: string;
    scope?: string;
    providerTag?: string | null;
    actorEmail: string;
  }): Promise<string> {
    const db = this.getDb();
    const now = new Date().toISOString();
    const enc = this.encrypt(params.value);
    const existing = await db.query<{ secret_id: string; version: number }>(
      `SELECT secret_id, version FROM ${db.table('secrets_vault')} WHERE name = ? LIMIT 1`,
      [params.name]
    );
    if (existing.rows[0]) {
      await db.query(
        `UPDATE ${db.table('secrets_vault')}
            SET ciphertext = ?, iv = ?, auth_tag = ?, version = ?, status = 'active',
                scope = ?, provider_tag = ?, updated_at = ?, rotated_at = ?
          WHERE secret_id = ?`,
        [
          enc.ciphertext,
          enc.iv,
          enc.authTag,
          Number(existing.rows[0].version) + 1,
          params.scope || 'platform',
          params.providerTag || null,
          now,
          now,
          existing.rows[0].secret_id,
        ]
      );
      return existing.rows[0].secret_id;
    }

    const secretId = `sec_${crypto.randomBytes(10).toString('hex')}`;
    await db.query(
      `INSERT INTO ${db.table('secrets_vault')}
        (secret_id, name, scope, provider_tag, ciphertext, iv, auth_tag, version, status, created_by, updated_at, rotated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, NULL)`,
      [
        secretId,
        params.name,
        params.scope || 'platform',
        params.providerTag || null,
        enc.ciphertext,
        enc.iv,
        enc.authTag,
        params.actorEmail,
        now,
      ]
    );
    return secretId;
  }

  public async rotate(secretId: string, newValue: string): Promise<number> {
    const db = this.getDb();
    const res = await db.query<{ version: number }>(
      `SELECT version FROM ${db.table('secrets_vault')} WHERE secret_id = ? LIMIT 1`,
      [secretId]
    );
    if (!res.rows[0]) throw new Error('Secret not found.');
    const nextVersion = Number(res.rows[0].version) + 1;
    const enc = this.encrypt(newValue);
    const now = new Date().toISOString();
    await db.query(
      `UPDATE ${db.table('secrets_vault')}
          SET ciphertext = ?, iv = ?, auth_tag = ?, version = ?, status = 'active', rotated_at = ?, updated_at = ?
        WHERE secret_id = ?`,
      [enc.ciphertext, enc.iv, enc.authTag, nextVersion, now, now, secretId]
    );
    return nextVersion;
  }

  public async revoke(secretId: string): Promise<void> {
    const db = this.getDb();
    await db.query(
      `UPDATE ${db.table('secrets_vault')} SET status = 'revoked', updated_at = ? WHERE secret_id = ?`,
      [new Date().toISOString(), secretId]
    );
  }

  public async getPlaintextForService(secretId: string): Promise<string | null> {
    const db = this.getDb();
    const res = await db.query<{ ciphertext: string; iv: string; auth_tag: string; status: string }>(
      `SELECT ciphertext, iv, auth_tag, status FROM ${db.table('secrets_vault')} WHERE secret_id = ? LIMIT 1`,
      [secretId]
    );
    const row = res.rows[0];
    if (!row || row.status !== 'active') return null;
    return this.decrypt({ ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag });
  }

  public async listSummaries(): Promise<SecretSummary[]> {
    const db = this.getDb();
    const res = await db.query<SecretSummary>(
      `SELECT secret_id, name, scope, provider_tag, version, status, created_by, updated_at, rotated_at
         FROM ${db.table('secrets_vault')}
        ORDER BY updated_at DESC`
    );
    return res.rows;
  }
}
