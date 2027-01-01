import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildOtpAuthUri,
  computeTotpAtCounter,
  generateBase32Secret,
  generateQrCodeDataUrl,
  verifyTotpCode,
} from '../src/auth/totp.js';

describe('v2.0.0 TOTP QR code setup modal', () => {
  it('generates valid CSP-safe SVG QR code data URL offline for otpauth:// URI', async () => {
    const secret = generateBase32Secret(20);
    const uri = buildOtpAuthUri({
      issuer: 'BasketHunt CMS',
      accountEmail: 'admin@baskethunt.local',
      secretBase32: secret,
    });
    assert.ok(uri.startsWith('otpauth://totp/'));

    const dataUrl = await generateQrCodeDataUrl(uri);
    assert.ok(dataUrl.startsWith('data:image/svg+xml;base64,'));
    const svg = Buffer.from(dataUrl.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8');
    assert.ok(svg.includes('<svg'));
    assert.ok(svg.includes('</svg>'));

    const nowMs = Date.now();
    const code = computeTotpAtCounter(secret, Math.floor(nowMs / 1000 / 30));
    assert.equal(verifyTotpCode(secret, code, 1, nowMs), true);
    assert.equal(verifyTotpCode(secret, '000000' === code ? '111111' : '000000', 0, nowMs), false);
  });

  it('profile view renders Not Configured badge, Configure TOTP modal, QR img, and Verify and Activate', () => {
    const tpl = fs.readFileSync(path.join(process.cwd(), 'views/dashboard/profile.njk'), 'utf8');
    assert.equal(tpl.includes('Not Configured'), true);
    assert.equal(tpl.includes('Configure TOTP'), true);
    assert.equal(tpl.includes('id="bh-totp-modal"'), true);
    assert.equal(tpl.includes('id="bh-totp-qr-img"'), true);
    assert.equal(tpl.includes('Verify and Activate'), true);
    assert.equal(tpl.includes('/mfa/cancel'), true);
    assert.equal(tpl.includes('onclick='), false);
  });

  it('auth-routes clears abandoned pending setup cookie on profile load and supports JSON modal endpoints', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/auth/auth-routes.ts'), 'utf8');
    assert.equal(src.includes('/profile/mfa/cancel'), true);
    assert.equal(src.includes('generateQrCodeDataUrl'), true);
    assert.equal(src.includes('clearTempCookie(req, reply, MFA_SETUP_COOKIE)'), true);
  });
});
