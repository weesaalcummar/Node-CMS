import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type TrustedKeySource =
  | 'production-env'
  | 'production-file'
  | 'dashboard'
  | 'installer'
  | 'development';

export interface SignatureVerificationResult {
  valid: boolean;
  keySource?: TrustedKeySource;
  keyId?: string;
  reason?: string;
}

export interface ParsedEd25519PublicKey {
  canonicalPem: string;
  keyId: string;
  fingerprintSha256: string;
  algorithm: 'Ed25519';
}

export interface TrustedPublicKey {
  pem: string;
  source: TrustedKeySource;
  keyId: string;
  fingerprintSha256?: string;
  name?: string;
}

export interface InspectedExternalKey {
  keyId: string;
  fingerprintSha256: string;
  algorithm: string;
  source: TrustedKeySource;
  sourceLabel: string;
  status: 'active' | 'invalid';
  pem: string;
  error?: string;
}

export function sha256Buffer(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

export function computeKeyId(publicKeyPem: string): string {
  return sha256Buffer(publicKeyPem.trim()).slice(0, 16);
}

/**
 * Formats a 64-char SHA-256 hex fingerprint into colon-separated pairs for display.
 */
export function formatFingerprint(hex: string): string {
  const clean = hex.trim().toLowerCase();
  return clean.match(/.{1,2}/g)?.join(':') || clean;
}

/**
 * Converts an OpenSSH `ssh-ed25519 <base64> [comment]` public key into SPKI PEM.
 */
function openSshEd25519ToPem(line: string): string {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2 || parts[0] !== 'ssh-ed25519') {
    throw new Error('Not an OpenSSH ssh-ed25519 public key.');
  }
  const blob = Buffer.from(parts[1]!, 'base64');
  let offset = 0;
  if (blob.length < 8) {
    throw new Error('Malformed OpenSSH Ed25519 public key.');
  }
  const typeLen = blob.readUInt32BE(offset);
  offset += 4;
  if (offset + typeLen + 4 > blob.length) {
    throw new Error('Malformed OpenSSH Ed25519 key header.');
  }
  const keyType = blob.subarray(offset, offset + typeLen).toString('utf8');
  offset += typeLen;
  if (keyType !== 'ssh-ed25519') {
    throw new Error(`Unsupported OpenSSH key algorithm "${keyType}". Only Ed25519 public keys are supported.`);
  }
  const keyLen = blob.readUInt32BE(offset);
  offset += 4;
  if (keyLen !== 32 || offset + keyLen !== blob.length) {
    throw new Error('Invalid OpenSSH Ed25519 public key length.');
  }
  const rawPub = blob.subarray(offset, offset + 32);
  // ASN.1 SPKI prefix for OID 1.3.101.112 (Ed25519) + 32-byte BIT STRING
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const spkiDer = Buffer.concat([spkiPrefix, rawPub]);
  const keyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  return keyObj.export({ type: 'spki', format: 'pem' }).toString().trim();
}

/**
 * Validates and normalizes an uploaded or pasted Ed25519 public key.
 * Immediately rejects private keys, malformed keys, and non-Ed25519 algorithms.
 */
export function parseAndValidateEd25519PublicKey(rawInput: string): ParsedEd25519PublicKey {
  const input = String(rawInput || '').trim();
  if (!input) {
    throw new Error('Public key input is required.');
  }

  // Reject private keys immediately before any further processing
  if (/BEGIN[\s\w-]*PRIVATE\s+KEY/i.test(input) || /OPENSSH\s+PRIVATE\s+KEY/i.test(input)) {
    throw new Error(
      'Private keys are strictly rejected. Never upload or paste a private signing key; provide only the Ed25519 public key.'
    );
  }
  try {
    crypto.createPrivateKey(input);
    throw new Error(
      'Private keys are strictly rejected. Never upload or paste a private signing key; provide only the Ed25519 public key.'
    );
  } catch (err) {
    if (err instanceof Error && err.message.includes('Private keys are strictly rejected')) {
      throw err;
    }
  }

  let candidatePem = input;
  if (input.startsWith('ssh-ed25519 ')) {
    candidatePem = openSshEd25519ToPem(input);
  } else if (/^ssh-(rsa|dss|ecdsa)/i.test(input)) {
    throw new Error('Unsupported public key algorithm. Only Ed25519 public keys are supported.');
  }

  let keyObj: crypto.KeyObject;
  try {
    keyObj = crypto.createPublicKey(candidatePem);
  } catch {
    throw new Error(
      'Malformed public key. Provide a valid PEM-formatted Ed25519 public key (-----BEGIN PUBLIC KEY-----) or OpenSSH ssh-ed25519 .pub key.'
    );
  }

  if (keyObj.type !== 'public') {
    throw new Error('Only public keys are accepted.');
  }

  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `Unsupported key algorithm "${keyObj.asymmetricKeyType || 'unknown'}". Only Ed25519 public keys are supported.`
    );
  }

  const canonicalPem = keyObj.export({ type: 'spki', format: 'pem' }).toString().trim();
  const fingerprintSha256 = sha256Buffer(canonicalPem);
  const keyId = computeKeyId(canonicalPem);

  return {
    canonicalPem,
    keyId,
    fingerprintSha256,
    algorithm: 'Ed25519',
  };
}

/**
 * Generates an Ed25519 key pair for signing update manifests.
 * Used exclusively by the offline developer packager and automated test suites.
 */
export function generateEd25519KeyPair(): { publicKeyPem: string; privateKeyPem: string; keyId: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    keyId: computeKeyId(publicKey),
  };
}

/**
 * Creates a detached base64 Ed25519 signature over canonical manifest JSON bytes.
 */
export function signManifestBytes(manifestBytes: Buffer, privateKeyPem: string): string {
  const signature = crypto.sign(null, manifestBytes, privateKeyPem);
  return signature.toString('base64');
}

/**
 * Verifies a detached Ed25519 signature using a specific public key PEM.
 */
export function verifySignatureWithKey(
  manifestBytes: Buffer,
  signatureBase64: string,
  publicKeyPem: string
): boolean {
  try {
    const sig = Buffer.from(signatureBase64.trim(), 'base64');
    if (sig.length !== 64) return false;
    return crypto.verify(null, manifestBytes, publicKeyPem, sig);
  } catch {
    return false;
  }
}

interface StoredTrustRecordMin {
  keyId?: string;
  name?: string;
  publicKeyPem?: string;
  fingerprintSha256?: string;
  source?: 'dashboard' | 'installer';
  status?: string;
}

function readDashboardKeysFromConfigDir(configDir: string): TrustedPublicKey[] {
  const trustFile = path.join(configDir, 'trusted-update-keys.json');
  if (!fs.existsSync(trustFile)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(trustFile, 'utf8')) as { keys?: StoredTrustRecordMin[] };
    const out: TrustedPublicKey[] = [];
    for (const rec of parsed.keys || []) {
      if (rec.status !== 'active' || !rec.publicKeyPem) continue;
      try {
        const validated = parseAndValidateEd25519PublicKey(rec.publicKeyPem);
        out.push({
          pem: validated.canonicalPem,
          source: rec.source === 'installer' ? 'installer' : 'dashboard',
          keyId: validated.keyId,
          fingerprintSha256: validated.fingerprintSha256,
          name: rec.name,
        });
      } catch {
        // Ignore invalid stored record
      }
    }
    return out;
  } catch {
    return [];
  }
}

function resolveCandidateConfigDirs(appRoot: string, explicitConfigDir?: string): string[] {
  if (explicitConfigDir) return [explicitConfigDir];
  const candidates = [
    path.join(appRoot, 'shared', 'config'),
    path.join(appRoot, 'private', 'config'),
  ];
  return candidates.filter((d) => fs.existsSync(d));
}

/**
 * Official BasketHunt release Ed25519 public key (matching config/bootstrap-signing.pub.pem
 * and GitHub Actions signing secret). Pre-trusted out of the box so customers never have to
 * manually generate or upload signing keys for official BasketHunt updates.
 */
export const OFFICIAL_UPDATE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAHX5X5O4COSAx7hnsrnDpLTdHB7L69p9IVoch892rTI8=',
  '-----END PUBLIC KEY-----',
].join('\n');

export function inspectExternalTrustedKeys(appRoot: string): InspectedExternalKey[] {
  const results: InspectedExternalKey[] = [];

  const inspectOne = (rawPem: string, source: TrustedKeySource, sourceLabel: string) => {
    const trimmed = rawPem.trim();
    if (!trimmed) return;
    try {
      const parsed = parseAndValidateEd25519PublicKey(trimmed);
      results.push({
        keyId: parsed.keyId,
        fingerprintSha256: parsed.fingerprintSha256,
        algorithm: parsed.algorithm,
        source,
        sourceLabel,
        status: 'active',
        pem: parsed.canonicalPem,
      });
    } catch (err) {
      results.push({
        keyId: computeKeyId(trimmed),
        fingerprintSha256: sha256Buffer(trimmed),
        algorithm: 'Unknown',
        source,
        sourceLabel,
        status: 'invalid',
        pem: trimmed,
        error: err instanceof Error ? err.message : 'Invalid key',
      });
    }
  };

  inspectOne(OFFICIAL_UPDATE_PUBLIC_KEY_PEM, 'production-file', 'BasketHunt Official Release Key');

  const envPem = process.env.BH_UPDATE_PUBLIC_KEY?.trim();
  if (envPem) {
    inspectOne(envPem.replace(/\\n/g, '\n'), 'production-env', 'Environment (BH_UPDATE_PUBLIC_KEY)');
  }

  const envKeyFile = process.env.BH_UPDATE_PUBLIC_KEY_FILE?.trim();
  if (envKeyFile && fs.existsSync(envKeyFile)) {
    inspectOne(fs.readFileSync(envKeyFile, 'utf8'), 'production-file', `File (${envKeyFile})`);
  }

  const prodKeyPath = path.join(appRoot, 'trusted-keys', 'production.pub.pem');
  if (fs.existsSync(prodKeyPath)) {
    inspectOne(fs.readFileSync(prodKeyPath, 'utf8'), 'production-file', 'File (trusted-keys/production.pub.pem)');
  }

  const isProd = process.env.NODE_ENV === 'production';
  const allowDevKeys = !isProd || process.env.BH_TRUST_DEV_KEYS === 'true';
  if (allowDevKeys) {
    const devCandidates = [
      path.join(appRoot, 'tools', 'dev-keys', 'dev-update.pub.pem'),
      path.join(appRoot, 'trusted-keys', 'dev-update.pub.pem'),
    ];
    for (const devPath of devCandidates) {
      if (fs.existsSync(devPath)) {
        inspectOne(fs.readFileSync(devPath, 'utf8'), 'development', `Development (${path.relative(appRoot, devPath)})`);
        break;
      }
    }
  }

  return results;
}

/**
 * Loads trusted Ed25519 public keys according to strict environment separation.
 * Development keys are NEVER trusted in production unless BH_TRUST_DEV_KEYS=true
 * is explicitly set by an operator on a non-production staging instance.
 */
export function loadTrustedPublicKeys(
  appRoot: string,
  extraPublicKeys: TrustedPublicKey[] = [],
  configDir?: string
): TrustedPublicKey[] {
  const keys: TrustedPublicKey[] = [];
  const seenIds = new Set<string>();

  const pushUnique = (k: TrustedPublicKey) => {
    if (seenIds.has(k.keyId)) return;
    seenIds.add(k.keyId);
    keys.push(k);
  };

  for (const k of extraPublicKeys) {
    pushUnique(k);
  }

  for (const ext of inspectExternalTrustedKeys(appRoot)) {
    if (ext.status === 'active') {
      pushUnique({
        pem: ext.pem,
        source: ext.source,
        keyId: ext.keyId,
        fingerprintSha256: ext.fingerprintSha256,
        name: ext.sourceLabel,
      });
    }
  }

  for (const dir of resolveCandidateConfigDirs(appRoot, configDir)) {
    for (const dk of readDashboardKeysFromConfigDir(dir)) {
      pushUnique(dk);
    }
  }

  return keys;
}

export function verifyManifestSignature(
  manifestBytes: Buffer,
  signatureBase64: string,
  trustedKeys: TrustedPublicKey[]
): SignatureVerificationResult {
  if (!signatureBase64 || !signatureBase64.trim()) {
    return { valid: false, reason: 'Missing detached signature (manifest.sig).' };
  }
  if (trustedKeys.length === 0) {
    return {
      valid: false,
      reason: 'No trusted Ed25519 public key configured on this installation.',
    };
  }
  for (const key of trustedKeys) {
    if (verifySignatureWithKey(manifestBytes, signatureBase64, key.pem)) {
      return { valid: true, keySource: key.source, keyId: key.keyId };
    }
  }
  return {
    valid: false,
    reason: 'Signature verification failed. Package is unsigned, modified, or signed by an untrusted key.',
  };
}
