import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface SignatureVerificationResult {
  valid: boolean;
  keySource?: 'production-env' | 'production-file' | 'development';
  keyId?: string;
  reason?: string;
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

export interface TrustedPublicKey {
  pem: string;
  source: 'production-env' | 'production-file' | 'development';
  keyId: string;
}

/**
 * Loads trusted Ed25519 public keys according to strict environment separation.
 * Development keys are NEVER trusted in production unless BH_TRUST_DEV_KEYS=true
 * is explicitly set by an operator on a non-production staging instance.
 */
export function loadTrustedPublicKeys(appRoot: string, extraPublicKeys: TrustedPublicKey[] = []): TrustedPublicKey[] {
  const keys: TrustedPublicKey[] = [...extraPublicKeys];

  const envPem = process.env.BH_UPDATE_PUBLIC_KEY?.trim();
  if (envPem) {
    const normalized = envPem.replace(/\\n/g, '\n');
    keys.push({ pem: normalized, source: 'production-env', keyId: computeKeyId(normalized) });
  }

  const envKeyFile = process.env.BH_UPDATE_PUBLIC_KEY_FILE?.trim();
  if (envKeyFile && fs.existsSync(envKeyFile)) {
    const pem = fs.readFileSync(envKeyFile, 'utf8').trim();
    if (pem) {
      keys.push({ pem, source: 'production-file', keyId: computeKeyId(pem) });
    }
  }

  const prodKeyPath = path.join(appRoot, 'trusted-keys', 'production.pub.pem');
  if (fs.existsSync(prodKeyPath)) {
    const pem = fs.readFileSync(prodKeyPath, 'utf8').trim();
    if (pem) {
      keys.push({ pem, source: 'production-file', keyId: computeKeyId(pem) });
    }
  }

  // Strictly block development trust keys in production mode
  const isProd = process.env.NODE_ENV === 'production';
  const allowDevKeys = !isProd || process.env.BH_TRUST_DEV_KEYS === 'true';
  if (allowDevKeys) {
    const devCandidates = [
      path.join(appRoot, 'tools', 'dev-keys', 'dev-update.pub.pem'),
      path.join(appRoot, 'trusted-keys', 'dev-update.pub.pem'),
    ];
    for (const devPath of devCandidates) {
      if (fs.existsSync(devPath)) {
        const pem = fs.readFileSync(devPath, 'utf8').trim();
        if (pem) {
          keys.push({ pem, source: 'development', keyId: computeKeyId(pem) });
          break;
        }
      }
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
