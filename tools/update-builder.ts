/**
 * BasketHunt Enterprise CMS - Offline Update Package Builder & Signing Utility
 *
 * Usage:
 *   npm run update:keygen -- --out ./my-keys --name release
 *   npm run update:build -- --version 1.1.0 --min 1.0.0 --max 1.0.9 --release-dir ./dist --migrations-dir ./migs --changelog ./CHANGELOG.md --out ./baskethunt-cms-1.1.0.zip --key ./private.pem
 *   npm run update:validate -- --zip ./baskethunt-cms-1.1.0.zip --pub ./public.pem
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import yauzl from 'yauzl';
import {
  formatFingerprint,
  generateEd25519KeyPair,
  parseAndValidateEd25519PublicKey,
  sha256Buffer,
  signManifestBytes,
  verifySignatureWithKey,
} from '../src/updater/crypto.js';
import { checksumsSchema, manifestSchema, type UpdateManifest } from '../src/updater/manifest.js';
import { validateArchiveEntryName } from '../src/updater/zip-validator.js';
import { PRODUCT_ID } from '../src/core/constants.js';

function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token?.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args[key] = next;
        i++;
      } else {
        args[key] = 'true';
      }
    }
  }
  return args;
}

function collectFilesRecursive(dir: string, prefix = ''): Array<{ relZipPath: string; diskPath: string }> {
  if (!fs.existsSync(dir)) return [];
  const results: Array<{ relZipPath: string; diskPath: string }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full, rel));
    } else if (entry.isFile()) {
      results.push({ relZipPath: rel, diskPath: full });
    }
  }
  return results.sort((a, b) => a.relZipPath.localeCompare(b.relZipPath));
}

export async function buildSignedUpdatePackage(opts: {
  version: string;
  minimumVersion: string;
  maximumVersion: string;
  minimumNodeVersion?: string;
  description: string;
  releaseDir: string;
  migrationsDir?: string;
  changelogPath?: string;
  changelogText?: string;
  outputZip: string;
  privateKeyPem?: string;
  packageType?: 'core-update' | 'security-patch' | 'bootstrap-update';
  product?: string;
  supportedDrivers?: Array<'mariadb' | 'sqlite'>;
  requiresRestart?: boolean;
  releaseDate?: string;
}): Promise<{ outputZip: string; manifest: UpdateManifest; fileCount: number }> {
  const checksumFiles: Record<string, string> = {};
  const entriesToPack: Array<{ zipName: string; data: Buffer }> = [];

  const relFiles = collectFilesRecursive(opts.releaseDir, 'release');
  for (const f of relFiles) {
    const data = fs.readFileSync(f.diskPath);
    checksumFiles[f.relZipPath] = sha256Buffer(data);
    entriesToPack.push({ zipName: f.relZipPath, data });
  }

  const migrationHashes: string[] = [];
  if (opts.migrationsDir && fs.existsSync(opts.migrationsDir)) {
    const migFiles = collectFilesRecursive(opts.migrationsDir, 'migrations');
    for (const f of migFiles) {
      const data = fs.readFileSync(f.diskPath);
      const hash = sha256Buffer(data);
      checksumFiles[f.relZipPath] = hash;
      migrationHashes.push(`${f.relZipPath}:${hash}`);
      entriesToPack.push({ zipName: f.relZipPath, data });
    }
  }

  const changelogText =
    opts.changelogText ??
    (opts.changelogPath && fs.existsSync(opts.changelogPath)
      ? fs.readFileSync(opts.changelogPath, 'utf8')
      : `# BasketHunt Enterprise CMS ${opts.version}\n\n${opts.description}\n`);
  const changelogBuf = Buffer.from(changelogText, 'utf8');
  checksumFiles['changelog.md'] = sha256Buffer(changelogBuf);
  entriesToPack.push({ zipName: 'changelog.md', data: changelogBuf });

  const checksumsPayload = JSON.stringify(
    { algorithm: 'sha256', files: checksumFiles },
    null,
    2
  );
  const checksumsBuf = Buffer.from(checksumsPayload + '\n', 'utf8');
  const checksumsSha256 = sha256Buffer(checksumsBuf);
  const migrationsSha256 =
    migrationHashes.length > 0 ? sha256Buffer(migrationHashes.join('\n')) : undefined;

  const manifest: UpdateManifest = {
    formatVersion: 1,
    product: opts.product || PRODUCT_ID,
    packageType: opts.packageType || 'core-update',
    version: opts.version,
    minimumVersion: opts.minimumVersion,
    maximumVersion: opts.maximumVersion,
    minimumNodeVersion: opts.minimumNodeVersion || '20.0.0',
    supportedDrivers: opts.supportedDrivers || ['mariadb', 'sqlite'],
    requiresBackup: true,
    requiresRestart: opts.requiresRestart !== false,
    hasMigrations: migrationHashes.length > 0,
    releaseDate: opts.releaseDate || new Date().toISOString().slice(0, 10),
    description: opts.description,
    checksumsSha256,
    ...(migrationsSha256 ? { migrationsSha256 } : {}),
    rollbackSupported: true,
  };

  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const sigBuf = opts.privateKeyPem
    ? Buffer.from(signManifestBytes(manifestBuf, opts.privateKeyPem) + '\n', 'utf8')
    : null;

  fs.mkdirSync(path.dirname(path.resolve(opts.outputZip)), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(opts.outputZip, { mode: 0o644 });
    const archive = new ZipArchive({ zlib: { level: 9 } });
    out.on('close', () => resolve());
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);

    archive.append(manifestBuf, { name: 'manifest.json' });
    if (sigBuf) {
      archive.append(sigBuf, { name: 'manifest.sig' });
    }
    archive.append(checksumsBuf, { name: 'checksums.json' });
    for (const item of entriesToPack) {
      archive.append(item.data, { name: item.zipName });
    }
    void archive.finalize();
  });

  return {
    outputZip: path.resolve(opts.outputZip),
    manifest,
    fileCount: entriesToPack.length + (sigBuf ? 3 : 2),
  };
}

export async function signExistingUpdateZip(
  inputZipPath: string,
  privateKeyPem: string,
  outputZipPath?: string
): Promise<{ outputZip: string; manifest: UpdateManifest; keyId: string; sha256: string }> {
  const entries: Array<{ name: string; data: Buffer; mode: number }> = [];
  let manifestBuf: Buffer | null = null;

  await new Promise<void>((resolve, reject) => {
    yauzl.open(inputZipPath, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err || new Error('Unable to open ZIP'));
      zip.on('error', reject);
      zip.on('entry', (entry) => {
        if (entry.fileName.endsWith('/')) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (sErr, stream) => {
          if (sErr || !stream) return reject(sErr || new Error('Stream error'));
          const chunks: Buffer[] = [];
          stream.on('data', (c: Buffer) => chunks.push(c));
          stream.on('error', reject);
          stream.on('end', () => {
            const buf = Buffer.concat(chunks);
            if (entry.fileName === 'manifest.json') {
              manifestBuf = buf;
            }
            if (entry.fileName !== 'manifest.sig') {
              const mode = (entry.externalFileAttributes >>> 16) & 0o777;
              entries.push({ name: entry.fileName, data: buf, mode: mode || 0o644 });
            }
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => resolve());
      zip.readEntry();
    });
  });

  if (!manifestBuf) {
    throw new Error('Update ZIP is missing manifest.json');
  }
  const manifest = manifestSchema.parse(JSON.parse(Buffer.from(manifestBuf).toString('utf8')));
  const sigBuf = Buffer.from(signManifestBytes(manifestBuf, privateKeyPem) + '\n', 'utf8');
  const pubPem = crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'pem' }).toString();
  const parsedPub = parseAndValidateEd25519PublicKey(pubPem);

  const destZip = path.resolve(outputZipPath || inputZipPath);
  const tmpOut = `${destZip}.signing.tmp`;
  fs.mkdirSync(path.dirname(destZip), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(tmpOut, { mode: 0o644 });
    const archive = new ZipArchive({ zlib: { level: 9 } });
    out.on('close', () => resolve());
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    for (const e of entries) {
      archive.append(e.data, { name: e.name, mode: e.mode });
    }
    archive.append(sigBuf, { name: 'manifest.sig', mode: 0o644 });
    void archive.finalize();
  });
  fs.renameSync(tmpOut, destZip);

  const zipSha = sha256Buffer(fs.readFileSync(destZip));
  fs.writeFileSync(`${destZip}.sha256`, `${zipSha}  ${path.basename(destZip)}\n`, { mode: 0o644 });

  return { outputZip: destZip, manifest, keyId: parsedPub.keyId, sha256: zipSha };
}

export async function validatePackageZip(zipPath: string, publicKeyPem: string): Promise<{
  valid: boolean;
  errors: string[];
  manifest?: UpdateManifest;
  fileCount: number;
}> {
  const errors: string[] = [];
  const files = new Map<string, Buffer>();

  try {
    await new Promise<void>((resolve, reject) => {
      yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
        if (err || !zip) return reject(err || new Error('Unable to open ZIP'));
        zip.on('error', reject);
        zip.on('entry', (entry) => {
          try {
            if (!entry.fileName.endsWith('/')) {
              validateArchiveEntryName(entry.fileName);
            }
            zip.openReadStream(entry, (sErr, stream) => {
              if (sErr || !stream) return reject(sErr || new Error('Stream error'));
              const chunks: Buffer[] = [];
              stream.on('data', (c: Buffer) => chunks.push(c));
              stream.on('error', reject);
              stream.on('end', () => {
                if (!entry.fileName.endsWith('/')) {
                  files.set(entry.fileName, Buffer.concat(chunks));
                }
                zip.readEntry();
              });
            });
          } catch (e) {
            reject(e);
          }
        });
        zip.on('end', () => resolve());
        zip.readEntry();
      });
    });
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
    return { valid: false, errors, fileCount: 0 };
  }

  const manifestBuf = files.get('manifest.json');
  const sigBuf = files.get('manifest.sig');
  const checksumsBuf = files.get('checksums.json');
  if (!manifestBuf || !sigBuf || !checksumsBuf) {
    errors.push('Missing manifest.json, manifest.sig, or checksums.json');
    return { valid: false, errors, fileCount: files.size };
  }

  const parsedManifest = manifestSchema.safeParse(JSON.parse(manifestBuf.toString('utf8')));
  if (!parsedManifest.success) {
    errors.push(`Invalid manifest: ${parsedManifest.error.issues[0]?.message}`);
    return { valid: false, errors, fileCount: files.size };
  }
  const manifest = parsedManifest.data;

  if (!verifySignatureWithKey(manifestBuf, sigBuf.toString('utf8'), publicKeyPem)) {
    errors.push('Ed25519 signature verification failed.');
  }

  if (sha256Buffer(checksumsBuf) !== manifest.checksumsSha256) {
    errors.push('checksums.json SHA-256 does not match signed manifest.');
  }

  const parsedChecksums = checksumsSchema.safeParse(JSON.parse(checksumsBuf.toString('utf8')));
  if (!parsedChecksums.success) {
    errors.push('Invalid checksums.json structure.');
    return { valid: false, errors, manifest, fileCount: files.size };
  }

  for (const [name, expected] of Object.entries(parsedChecksums.data.files)) {
    const data = files.get(name);
    if (!data) {
      errors.push(`Missing listed file: ${name}`);
      continue;
    }
    if (sha256Buffer(data) !== expected) {
      errors.push(`Checksum mismatch for ${name}`);
    }
  }

  return { valid: errors.length === 0, errors, manifest, fileCount: files.size };
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (cmd === 'keygen') {
    const outDir = path.resolve(args.out || './keys');
    const name = args.name || 'update';
    fs.mkdirSync(outDir, { recursive: true });
    const pair = generateEd25519KeyPair();
    const privPath = path.join(outDir, `${name}.priv.pem`);
    const pubPath = path.join(outDir, `${name}.pub.pem`);
    fs.writeFileSync(privPath, pair.privateKeyPem, { mode: 0o600 });
    fs.writeFileSync(pubPath, pair.publicKeyPem, { mode: 0o644 });
    const parsed = parseAndValidateEd25519PublicKey(pair.publicKeyPem);
    console.log(`Generated Ed25519 key pair (keyId=${pair.keyId}):`);
    console.log(`  SHA-256 Fingerprint:    ${parsed.fingerprintSha256}`);
    console.log(`  Private (KEEP OFFLINE): ${privPath}`);
    console.log(`  Public  (IMPORT IN UI): ${pubPath}`);
    return;
  }

  if (cmd === 'export-pub') {
    const keyPath = args.key;
    const outPath = args.out;
    if (!keyPath || !fs.existsSync(keyPath)) {
      console.error('Usage: export-pub --key <private.pem> [--out <public.pem>]');
      process.exit(1);
    }
    const privKey = crypto.createPrivateKey(fs.readFileSync(keyPath, 'utf8'));
    if (privKey.asymmetricKeyType !== 'ed25519') {
      console.error('Only Ed25519 private keys are supported.');
      process.exit(1);
    }
    const pubPem = crypto.createPublicKey(privKey).export({ type: 'spki', format: 'pem' }).toString().trim() + '\n';
    if (outPath) {
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(path.resolve(outPath), pubPem, { mode: 0o644 });
      console.log(`Exported public key to: ${path.resolve(outPath)}`);
    } else {
      process.stdout.write(pubPem);
    }
    return;
  }

  if (cmd === 'fingerprint') {
    const pubPath = args.pub;
    if (!pubPath || !fs.existsSync(pubPath)) {
      console.error('Usage: fingerprint --pub <public.pem|.pub>');
      process.exit(1);
    }
    const parsed = parseAndValidateEd25519PublicKey(fs.readFileSync(pubPath, 'utf8'));
    console.log(`Algorithm:   ${parsed.algorithm}`);
    console.log(`Key ID:      ${parsed.keyId}`);
    console.log(`SHA-256:     ${parsed.fingerprintSha256}`);
    console.log(`Formatted:   ${formatFingerprint(parsed.fingerprintSha256)}`);
    return;
  }

  if (cmd === 'build' || cmd === 'sign') {
    const version = args.version;
    const minV = args.min || '1.0.0';
    const maxV = args.max || '1.0.0';
    const releaseDir = path.resolve(args['release-dir'] || './dist');
    const keyPath = args.key;
    const outputZip = path.resolve(args.out || `./artifacts/${PRODUCT_ID}-${version}.zip`);

    if (!version || !keyPath || !fs.existsSync(keyPath)) {
      console.error('Usage: build --version <semver> --min <semver> --max <semver> --release-dir <dir> --key <private.pem> [--migrations-dir <dir>] [--out <zip>]');
      process.exit(1);
    }
    const res = await buildSignedUpdatePackage({
      version,
      minimumVersion: minV,
      maximumVersion: maxV,
      description: args.description || `BasketHunt Enterprise CMS v${version}`,
      releaseDir,
      migrationsDir: args['migrations-dir'] ? path.resolve(args['migrations-dir']) : undefined,
      changelogPath: args.changelog ? path.resolve(args.changelog) : undefined,
      outputZip,
      privateKeyPem: fs.readFileSync(keyPath, 'utf8'),
    });
    console.log(`Built signed package: ${res.outputZip} (${res.fileCount} entries, v${res.manifest.version})`);
    return;
  }

  if (cmd === 'sign-zip') {
    const zipPath = args.zip;
    const keyPath = args.key;
    const outPath = args.out;
    if (!zipPath || !fs.existsSync(zipPath) || !keyPath || !fs.existsSync(keyPath)) {
      console.error('Usage: sign-zip --zip <update.zip> --key <private.pem> [--out <signed.zip>]');
      process.exit(1);
    }
    const res = await signExistingUpdateZip(zipPath, fs.readFileSync(keyPath, 'utf8'), outPath);
    console.log(`Signed update ZIP: ${res.outputZip} (keyId=${res.keyId}, sha256=${res.sha256})`);
    return;
  }

  if (cmd === 'validate') {
    const zipPath = args.zip;
    const pubPath = args.pub;
    if (!zipPath || !pubPath || !fs.existsSync(zipPath) || !fs.existsSync(pubPath)) {
      console.error('Usage: validate --zip <package.zip> --pub <public.pem>');
      process.exit(1);
    }
    const result = await validatePackageZip(zipPath, fs.readFileSync(pubPath, 'utf8'));
    console.log(JSON.stringify(result, null, 2));
    if (!result.valid) process.exit(1);
    return;
  }

  console.error('Commands: keygen | export-pub | fingerprint | build | sign | validate');
  process.exit(1);
}

const isCli = process.argv[1] && path.resolve(process.argv[1]).endsWith('update-builder.ts');
if (isCli) {
  main().catch((err) => {
    console.error('[update-builder] Error:', err);
    process.exit(1);
  });
}
