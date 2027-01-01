import crypto from 'node:crypto';
import QRCode from 'qrcode';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function generateBase32Secret(byteLength = 20): string {
  const bytes = crypto.randomBytes(byteLength);
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return output;
}

export function decodeBase32(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]!);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function computeTotpAtCounter(secretBase32: string, counter: number): string {
  const key = decodeBase32(secretBase32);
  const counterBuf = Buffer.alloc(8);
  const high = Math.floor(counter / 0x100000000);
  const low = counter >>> 0;
  counterBuf.writeUInt32BE(high, 0);
  counterBuf.writeUInt32BE(low, 4);

  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binCode =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  return String(binCode % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(
  secretBase32: string,
  codeRaw: string,
  windowSteps = 1,
  nowMs = Date.now()
): boolean {
  const code = String(codeRaw || '').replace(/[\s-]+/g, '');
  if (!/^\d{6}$/.test(code)) return false;
  if (!secretBase32 || decodeBase32(secretBase32).length === 0) return false;

  const step = Math.floor(nowMs / 1000 / 30);
  const candidateBuf = Buffer.from(code, 'utf8');
  for (let delta = -windowSteps; delta <= windowSteps; delta++) {
    const expected = computeTotpAtCounter(secretBase32, step + delta);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (expectedBuf.length === candidateBuf.length && crypto.timingSafeEqual(expectedBuf, candidateBuf)) {
      return true;
    }
  }
  return false;
}

export function buildOtpAuthUri(params: {
  issuer: string;
  accountEmail: string;
  secretBase32: string;
}): string {
  const issuer = encodeURIComponent(params.issuer);
  const label = `${issuer}:${encodeURIComponent(params.accountEmail)}`;
  return `otpauth://totp/${label}?secret=${encodeURIComponent(params.secretBase32)}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
}

export async function generateQrCodeDataUrl(otpAuthUri: string): Promise<string> {
  const svg = await QRCode.toString(otpAuthUri, {
    type: 'svg',
    width: 210,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: { dark: '#0f172a', light: '#ffffff' },
  });
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

export function generateRecoveryCodes(count = 8): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(4).toString('hex').toUpperCase();
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}`);
  }
  return codes;
}

export function hashRecoveryCode(code: string): string {
  const normalized = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return crypto.createHash('sha256').update(`bh-mfa-rec-v1:${normalized}`, 'utf8').digest('hex');
}

export function consumeRecoveryCode(
  hashesJson: string | null | undefined,
  code: string
): { matched: boolean; remainingHashesJson: string } {
  const normalized = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (normalized.length < 6 || !hashesJson) {
    return { matched: false, remainingHashesJson: hashesJson || '[]' };
  }
  let hashes: string[] = [];
  try {
    const parsed = JSON.parse(hashesJson);
    if (Array.isArray(parsed)) hashes = parsed.map(String);
  } catch {
    return { matched: false, remainingHashesJson: '[]' };
  }

  const candidateHash = hashRecoveryCode(normalized);
  const candBuf = Buffer.from(candidateHash, 'utf8');
  let matchedIdx = -1;
  for (let i = 0; i < hashes.length; i++) {
    const itemBuf = Buffer.from(hashes[i]!, 'utf8');
    if (itemBuf.length === candBuf.length && crypto.timingSafeEqual(itemBuf, candBuf)) {
      matchedIdx = i;
      break;
    }
  }
  if (matchedIdx === -1) {
    return { matched: false, remainingHashesJson: JSON.stringify(hashes) };
  }
  const next = hashes.filter((_, idx) => idx !== matchedIdx);
  return { matched: true, remainingHashesJson: JSON.stringify(next) };
}
