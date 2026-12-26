import fs from 'node:fs';
import path from 'node:path';
import type { AppPaths } from '../core/paths.js';
import type { DatabaseAdapter } from '../database/types.js';
import { atomicWriteJson } from '../utilities/fs-safe.js';
import { ConflictError, ValidationError } from '../core/errors.js';
import {
  inspectExternalTrustedKeys,
  parseAndValidateEd25519PublicKey,
  type InspectedExternalKey,
} from './crypto.js';

export interface ManagedTrustedKeyRecord {
  keyId: string;
  name: string;
  description: string;
  algorithm: 'Ed25519';
  fingerprintSha256: string;
  publicKeyPem: string;
  source: 'dashboard' | 'installer';
  status: 'active' | 'revoked';
  configuredBy: string;
  createdAt: string;
  updatedAt: string;
  lastVerifiedAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
  revokedReason: string | null;
  replacedByKeyId: string | null;
}

interface TrustStoreFilePayload {
  version: 1;
  keys: ManagedTrustedKeyRecord[];
  externalLastVerified: Record<string, string>;
}

export class UpdateTrustStore {
  private readonly paths: AppPaths;
  private readonly getDb?: () => DatabaseAdapter | null;

  constructor(paths: AppPaths, getDb?: () => DatabaseAdapter | null) {
    this.paths = paths;
    this.getDb = getDb;
  }

  public getStoreFilePath(): string {
    return path.join(this.paths.configDir, 'trusted-update-keys.json');
  }

  private readStore(): TrustStoreFilePayload {
    const file = this.getStoreFilePath();
    if (!fs.existsSync(file)) {
      return { version: 1, keys: [], externalLastVerified: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<TrustStoreFilePayload>;
      return {
        version: 1,
        keys: Array.isArray(parsed.keys) ? parsed.keys : [],
        externalLastVerified: parsed.externalLastVerified && typeof parsed.externalLastVerified === 'object'
          ? parsed.externalLastVerified
          : {},
      };
    } catch {
      return { version: 1, keys: [], externalLastVerified: {} };
    }
  }

  private writeStore(payload: TrustStoreFilePayload): void {
    fs.mkdirSync(this.paths.configDir, { recursive: true, mode: 0o750 });
    atomicWriteJson(this.getStoreFilePath(), payload, 0o600);
  }

  private async syncRecordToDb(rec: ManagedTrustedKeyRecord): Promise<void> {
    const db = this.getDb?.();
    if (!db) return;
    try {
      const tbl = db.table('trusted_update_keys');
      const existing = await db.query<{ key_id: string }>(
        `SELECT key_id FROM ${tbl} WHERE key_id = ? LIMIT 1`,
        [rec.keyId]
      );
      if (existing.rows.length > 0) {
        await db.query(
          `UPDATE ${tbl}
              SET name = ?, description = ?, status = ?, last_verified_at = ?,
                  revoked_at = ?, revoked_by = ?, revoked_reason = ?, replaced_by_key_id = ?, updated_at = ?
            WHERE key_id = ?`,
          [
            rec.name,
            rec.description || null,
            rec.status,
            rec.lastVerifiedAt,
            rec.revokedAt,
            rec.revokedBy,
            rec.revokedReason,
            rec.replacedByKeyId,
            rec.updatedAt,
            rec.keyId,
          ]
        );
      } else {
        await db.query(
          `INSERT INTO ${tbl}
            (key_id, name, description, algorithm, fingerprint_sha256, public_key_pem, source, status, configured_by, last_verified_at, revoked_at, revoked_by, revoked_reason, replaced_by_key_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            rec.keyId,
            rec.name,
            rec.description || null,
            rec.algorithm,
            rec.fingerprintSha256,
            rec.publicKeyPem,
            rec.source,
            rec.status,
            rec.configuredBy,
            rec.lastVerifiedAt,
            rec.revokedAt,
            rec.revokedBy,
            rec.revokedReason,
            rec.replacedByKeyId,
            rec.createdAt,
            rec.updatedAt,
          ]
        );
      }
    } catch {
      // File store in private/config/trusted-update-keys.json remains authoritative across DB migrations/rollbacks
    }
  }

  public listManagedKeys(): ManagedTrustedKeyRecord[] {
    return this.readStore().keys;
  }

  public listExternalKeys(): Array<InspectedExternalKey & { lastVerifiedAt: string | null }> {
    const store = this.readStore();
    return inspectExternalTrustedKeys(this.paths.appRoot).map((k) => ({
      ...k,
      lastVerifiedAt: store.externalLastVerified[k.keyId] || null,
    }));
  }

  public getStatusSummary(): {
    status: 'Configuration Required' | 'Active' | 'Invalid Key' | 'Revoked';
    activeCount: number;
    managedActiveCount: number;
    externalActiveCount: number;
    invalidExternalCount: number;
    revokedCount: number;
    dateConfigured: string | null;
    lastModified: string | null;
    configuredBy: string | null;
    lastVerifiedAt: string | null;
  } {
    const managed = this.listManagedKeys();
    const external = this.listExternalKeys();

    const managedActive = managed.filter((k) => k.status === 'active');
    const managedRevoked = managed.filter((k) => k.status === 'revoked');
    const externalActive = external.filter((k) => k.status === 'active');
    const externalInvalid = external.filter((k) => k.status === 'invalid');

    const activeCount = managedActive.length + externalActive.length;
    let status: 'Configuration Required' | 'Active' | 'Invalid Key' | 'Revoked' = 'Configuration Required';
    if (externalInvalid.length > 0 && activeCount === 0) {
      status = 'Invalid Key';
    } else if (activeCount > 0) {
      status = 'Active';
    } else if (managedRevoked.length > 0) {
      status = 'Revoked';
    }

    const sortedByCreated = [...managed].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const sortedByUpdated = [...managed].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const verifiedTimestamps = [
      ...managed.map((k) => k.lastVerifiedAt).filter((v): v is string => Boolean(v)),
      ...external.map((k) => k.lastVerifiedAt).filter((v): v is string => Boolean(v)),
    ].sort((a, b) => b.localeCompare(a));

    return {
      status,
      activeCount,
      managedActiveCount: managedActive.length,
      externalActiveCount: externalActive.length,
      invalidExternalCount: externalInvalid.length,
      revokedCount: managedRevoked.length,
      dateConfigured: sortedByCreated[0]?.createdAt || null,
      lastModified: sortedByUpdated[0]?.updatedAt || null,
      configuredBy: sortedByUpdated[0]?.configuredBy || (externalActive.length > 0 ? 'Operator Environment / File' : null),
      lastVerifiedAt: verifiedTimestamps[0] || null,
    };
  }

  public async addKey(input: {
    name: string;
    description?: string;
    rawKey: string;
    configuredBy: string;
    source: 'dashboard' | 'installer';
  }): Promise<ManagedTrustedKeyRecord> {
    const cleanName = String(input.name || '').trim();
    if (cleanName.length < 2 || cleanName.length > 120) {
      throw new ValidationError('Key display name must be between 2 and 120 characters.');
    }

    const parsed = parseAndValidateEd25519PublicKey(input.rawKey);
    const store = this.readStore();
    const externalActive = inspectExternalTrustedKeys(this.paths.appRoot).filter((k) => k.status === 'active');

    const dupManaged = store.keys.find(
      (k) => k.fingerprintSha256 === parsed.fingerprintSha256 && k.status === 'active'
    );
    const dupExternal = externalActive.find((k) => k.fingerprintSha256 === parsed.fingerprintSha256);
    if (dupManaged || dupExternal) {
      throw new ConflictError(
        `Duplicate public key detected (Key ID ${parsed.keyId}). This Ed25519 key is already active.`
      );
    }

    const existingRevoked = store.keys.find((k) => k.fingerprintSha256 === parsed.fingerprintSha256);
    const now = new Date().toISOString();
    if (existingRevoked) {
      existingRevoked.name = cleanName;
      existingRevoked.description = String(input.description || '').trim();
      existingRevoked.status = 'active';
      existingRevoked.configuredBy = input.configuredBy;
      existingRevoked.source = input.source;
      existingRevoked.revokedAt = null;
      existingRevoked.revokedBy = null;
      existingRevoked.revokedReason = null;
      existingRevoked.replacedByKeyId = null;
      existingRevoked.updatedAt = now;
      this.writeStore(store);
      await this.syncRecordToDb(existingRevoked);
      return existingRevoked;
    }

    const record: ManagedTrustedKeyRecord = {
      keyId: parsed.keyId,
      name: cleanName,
      description: String(input.description || '').trim(),
      algorithm: 'Ed25519',
      fingerprintSha256: parsed.fingerprintSha256,
      publicKeyPem: parsed.canonicalPem,
      source: input.source,
      status: 'active',
      configuredBy: input.configuredBy,
      createdAt: now,
      updatedAt: now,
      lastVerifiedAt: null,
      revokedAt: null,
      revokedBy: null,
      revokedReason: null,
      replacedByKeyId: null,
    };

    store.keys.push(record);
    this.writeStore(store);
    await this.syncRecordToDb(record);
    return record;
  }

  public async rotateKey(input: {
    oldKeyId: string;
    newName: string;
    newDescription?: string;
    newRawKey: string;
    revokeOld: boolean;
    configuredBy: string;
  }): Promise<{ newKey: ManagedTrustedKeyRecord; oldKeyRevoked: boolean }> {
    const store = this.readStore();
    const oldKey = store.keys.find((k) => k.keyId === input.oldKeyId);
    if (!oldKey) {
      throw new ValidationError('Target key for rotation was not found among dashboard-managed keys.');
    }

    const newKey = await this.addKey({
      name: input.newName,
      description: input.newDescription,
      rawKey: input.newRawKey,
      configuredBy: input.configuredBy,
      source: 'dashboard',
    });

    let oldKeyRevoked = false;
    if (input.revokeOld && oldKey.status === 'active' && oldKey.keyId !== newKey.keyId) {
      const freshStore = this.readStore();
      const target = freshStore.keys.find((k) => k.keyId === input.oldKeyId);
      if (target) {
        const now = new Date().toISOString();
        target.status = 'revoked';
        target.revokedAt = now;
        target.revokedBy = input.configuredBy;
        target.revokedReason = `Rotated to replacement key ${newKey.keyId}`;
        target.replacedByKeyId = newKey.keyId;
        target.updatedAt = now;
        this.writeStore(freshStore);
        await this.syncRecordToDb(target);
        oldKeyRevoked = true;
      }
    }

    return { newKey, oldKeyRevoked };
  }

  public async revokeKey(input: {
    keyId: string;
    actorEmail: string;
    reason?: string;
    allowLastKeyRemoval?: boolean;
  }): Promise<ManagedTrustedKeyRecord> {
    const store = this.readStore();
    const target = store.keys.find((k) => k.keyId === input.keyId);
    if (!target) {
      throw new ValidationError(
        'Key not found among dashboard-managed keys. Externally managed environment/file keys cannot be revoked from the dashboard.'
      );
    }
    if (target.status === 'revoked') {
      throw new ValidationError('This public key is already revoked.');
    }

    const externalActiveCount = inspectExternalTrustedKeys(this.paths.appRoot).filter((k) => k.status === 'active').length;
    const managedActiveCount = store.keys.filter((k) => k.status === 'active').length;

    if (managedActiveCount <= 1 && externalActiveCount === 0 && !input.allowLastKeyRemoval) {
      throw new ConflictError(
        'Cannot revoke the last active trusted public key. Add a replacement key first, or use the explicitly confirmed Recovery Workflow.'
      );
    }

    const now = new Date().toISOString();
    target.status = 'revoked';
    target.revokedAt = now;
    target.revokedBy = input.actorEmail;
    target.revokedReason = String(input.reason || 'Revoked by Super Administrator').trim().slice(0, 250);
    target.updatedAt = now;

    this.writeStore(store);
    await this.syncRecordToDb(target);
    return target;
  }

  public async recordVerification(keyId: string): Promise<void> {
    const store = this.readStore();
    const now = new Date().toISOString();
    const managed = store.keys.find((k) => k.keyId === keyId);
    if (managed) {
      managed.lastVerifiedAt = now;
      managed.updatedAt = now;
      this.writeStore(store);
      await this.syncRecordToDb(managed);
    } else {
      store.externalLastVerified[keyId] = now;
      this.writeStore(store);
    }
  }
}
