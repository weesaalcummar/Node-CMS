import crypto from 'node:crypto';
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
export class SecretsVaultService {
  private readonly getDb: () => DatabaseAdapter;
  private readonly getMasterSecret: () => string;
  private cachedKeyFingerprint: string | null = null;
  private cachedDerivedKey: Buffer | null = null;

  constructor(getDb: () => DatabaseAdapter, getMasterSecret: () => string) {
    this.getDb = getDb;
    this.getMasterSecret = getMasterSecret;
  }

  private deriveKey(): Buffer {
    const envKey = process.env.BH_VAULT_KEY?.trim();
    const material = envKey && envKey.length >= 16 ? envKey : this.getMasterSecret();
    const fingerprint = crypto.createHash('sha256').update(material, 'utf8').digest('hex');
    if (this.cachedDerivedKey && this.cachedKeyFingerprint === fingerprint) {
      return this.cachedDerivedKey;
    }
    const derived = crypto.scryptSync(material, 'baskethunt-cms-vault-v1', 32);
    this.cachedKeyFingerprint = fingerprint;
    this.cachedDerivedKey = derived;
    return derived;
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
