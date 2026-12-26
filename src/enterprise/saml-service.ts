import crypto from 'node:crypto';
import zlib from 'node:zlib';
import type { FastifyRequest } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import { PRIMARY_TENANT_ID } from './bootstrap.js';
import { getSettingValue, invalidateSettingsCache, setSettingValue, type DirectoryAppItem } from './enterprise-context.js';
import { assertSafeExternalUrl, mapClaimsToCmsRole, type OidcModuleConfig } from './oidc-service.js';

export interface SamlSpConfig {
  enabled: boolean;
  detached: boolean;
  providerLabel: string;
  idpEntityId: string;
  ssoUrl: string;
  sloUrl: string;
  spEntityId: string;
  nameIdFormat: string;
  roleAttribute: string;
  emailAttribute: string;
  nameAttribute: string;
  appsAttribute: string;
  autoProvision: boolean;
  idpCertificateSecretId: string | null;
  verifiedAt: string | null;
}

const VALID_CMS_ROLES = new Set(['super_admin', 'tenant_admin', 'app_admin', 'operator', 'viewer']);

function defaultSamlConfig(): SamlSpConfig {
  return {
    enabled: false,
    detached: false,
    providerLabel: 'Enterprise SAML 2.0 IdP',
    idpEntityId: '',
    ssoUrl: '',
    sloUrl: '',
    spEntityId: '',
    nameIdFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
    roleAttribute: 'role',
    emailAttribute: 'email',
    nameAttribute: 'name',
    appsAttribute: 'apps',
    autoProvision: true,
    idpCertificateSecretId: null,
    verifiedAt: null,
  };
}

export async function getSamlState(ctx: AppContext): Promise<{
  config: SamlSpConfig;
  hasCertificate: boolean;
}> {
  const def = defaultSamlConfig();
  if (!ctx.configStore.isInstalled() || !ctx.dbManager.isConnected()) {
    return { config: def, hasCertificate: false };
  }
  const raw = await getSettingValue(ctx, 'saml_sp_config', '');
  if (!raw) return { config: def, hasCertificate: false };
  try {
    const parsed = JSON.parse(raw) as Partial<SamlSpConfig>;
    const config = { ...def, ...parsed };
    return { config, hasCertificate: Boolean(config.idpCertificateSecretId) };
  } catch {
    return { config: def, hasCertificate: false };
  }
}

export function normalizePemCertificate(rawCert: string): string {
  const stripped = rawCert
    .replace(/-----BEGIN CERTIFICATE-----/g, '')
    .replace(/-----END CERTIFICATE-----/g, '')
    .replace(/\s+/g, '');
  if (!stripped || !/^[A-Za-z0-9+/=]+$/.test(stripped)) {
    throw new Error('Provide a valid X.509 PEM certificate for SAML assertion verification.');
  }
  const chunks = stripped.match(/.{1,64}/g) || [];
  const pem = `-----BEGIN CERTIFICATE-----\n${chunks.join('\n')}\n-----END CERTIFICATE-----`;
  // Validate with Node X509Certificate parser
  new crypto.X509Certificate(pem);
  return pem;
}

export function resolveSamlUrls(req: FastifyRequest, ctx: AppContext): {
  entityId: string;
  acsUrl: string;
  metadataUrl: string;
} {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0]?.trim();
  const xfHost = String(req.headers['x-forwarded-host'] || '').split(',')[0]?.trim();
  const host = xfHost || String(req.headers.host || '').trim();
  const base = host
    ? `${xfProto || (req.protocol === 'https' ? 'https' : 'http')}://${host}`
    : (ctx.configStore.get()?.siteUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  return {
    entityId: `${base}/auth/saml/metadata`,
    acsUrl: `${base}/auth/saml/acs`,
    metadataUrl: `${base}/auth/saml/metadata`,
  };
}

export async function saveSamlConfiguration(
  ctx: AppContext,
  input: {
    providerLabel?: string;
    idpEntityId: string;
    ssoUrl: string;
    sloUrl?: string;
    spEntityId?: string;
    nameIdFormat?: string;
    roleAttribute?: string;
    emailAttribute?: string;
    nameAttribute?: string;
    appsAttribute?: string;
    autoProvision?: boolean;
    idpCertificate?: string;
  },
  actorEmail: string
): Promise<SamlSpConfig> {
  const { config: existing } = await getSamlState(ctx);
  const idpEntityId = String(input.idpEntityId || '').trim();
  if (!idpEntityId) throw new Error('SAML IdP Entity ID is required.');
  const safeSsoUrl = assertSafeExternalUrl(String(input.ssoUrl || '')).toString();
  const safeSloUrl = String(input.sloUrl || '').trim()
    ? assertSafeExternalUrl(String(input.sloUrl || '').trim()).toString()
    : '';

  let certSecretId = existing.idpCertificateSecretId;
  if (String(input.idpCertificate || '').trim()) {
    const pem = normalizePemCertificate(String(input.idpCertificate));
    certSecretId = await ctx.vault.store({
      name: 'saml_idp_x509_cert',
      value: pem,
      scope: 'module:identity',
      providerTag: 'saml2',
      actorEmail,
    });
  }
  if (!certSecretId) {
    throw new Error('An X.509 IdP signing certificate (PEM) is required.');
  }

  const next: SamlSpConfig = {
    enabled: existing.enabled,
    detached: false,
    providerLabel: String(input.providerLabel || 'Enterprise SAML 2.0 IdP').trim(),
    idpEntityId,
    ssoUrl: safeSsoUrl,
    sloUrl: safeSloUrl,
    spEntityId: String(input.spEntityId || existing.spEntityId || '').trim(),
    nameIdFormat:
      String(input.nameIdFormat || 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress').trim(),
    roleAttribute: String(input.roleAttribute || 'role').trim() || 'role',
    emailAttribute: String(input.emailAttribute || 'email').trim() || 'email',
    nameAttribute: String(input.nameAttribute || 'name').trim() || 'name',
    appsAttribute: String(input.appsAttribute || 'apps').trim() || 'apps',
    autoProvision: input.autoProvision !== false,
    idpCertificateSecretId: certSecretId,
    verifiedAt: null,
  };

  await setSettingValue(ctx, 'saml_sp_config', JSON.stringify(next), 'identity');
  invalidateSettingsCache('saml_sp_config');
  await ctx.audit.log({
    eventType: 'module.identity.configure_saml',
    actorEmail,
    summary: `Saved SAML 2.0 configuration for ${next.providerLabel}`,
  });
  return next;
}

export async function testAndActivateSaml(ctx: AppContext, actorEmail: string): Promise<string> {
  const { config } = await getSamlState(ctx);
  if (!config.idpEntityId || !config.ssoUrl || !config.idpCertificateSecretId) {
    throw new Error('Save IdP Entity ID, SSO URL, and X.509 Certificate before verifying SAML.');
  }
  const pem = await ctx.vault.getPlaintextForService(config.idpCertificateSecretId);
  if (!pem) throw new Error('Stored X.509 certificate could not be decrypted from Secrets Vault.');
  const x509 = new crypto.X509Certificate(pem);
  if (new Date(x509.validTo).getTime() < Date.now()) {
    throw new Error(`IdP signing certificate expired on ${x509.validTo}.`);
  }

  const now = new Date().toISOString();
  const updated: SamlSpConfig = {
    ...config,
    enabled: true,
    detached: false,
    verifiedAt: now,
  };
  await setSettingValue(ctx, 'saml_sp_config', JSON.stringify(updated), 'identity');
  invalidateSettingsCache('saml_sp_config');
  await ctx.audit.log({
    eventType: 'module.identity.activate_saml',
    actorEmail,
    summary: `Verified X.509 cert (subject: ${x509.subject}) and enabled SAML 2.0 SSO`,
  });
  return `SAML 2.0 verified & activated (Cert valid until ${x509.validTo}).`;
}

export async function toggleSamlDetach(ctx: AppContext, detach: boolean, actorEmail: string): Promise<void> {
  const { config } = await getSamlState(ctx);
  const updated: SamlSpConfig = {
    ...config,
    enabled: detach ? false : config.enabled,
    detached: detach,
  };
  await setSettingValue(ctx, 'saml_sp_config', JSON.stringify(updated), 'identity');
  invalidateSettingsCache('saml_sp_config');
  await ctx.audit.log({
    eventType: detach ? 'module.identity.detach_saml' : 'module.identity.restore_saml',
    actorEmail,
    summary: detach ? 'Detached optional SAML 2.0 SP provider (OIDC core preserved)' : 'Re-attached SAML 2.0 SP provider',
  });
}

export function buildSamlMetadataXml(params: { entityId: string; acsUrl: string }): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${esc(params.entityId)}">`,
    '  <md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">',
    '    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>',
    `    <md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${esc(params.acsUrl)}" index="1" isDefault="true"/>`,
    '  </md:SPSSODescriptor>',
    '</md:EntityDescriptor>',
  ].join('\n');
}

export async function createSamlAuthnRequestUrl(
  req: FastifyRequest,
  ctx: AppContext
): Promise<{ redirectUrl: string; encryptedTxCookie: string }> {
  const { config } = await getSamlState(ctx);
  if (!config.enabled || config.detached || !config.ssoUrl) {
    throw new Error('SAML 2.0 SSO is not currently enabled.');
  }
  const urls = resolveSamlUrls(req, ctx);
  const spEntityId = config.spEntityId || urls.entityId;
  const reqId = `id_${crypto.randomBytes(16).toString('hex')}`;
  const relayState = crypto.randomBytes(18).toString('base64url');
  const issueInstant = new Date().toISOString();

  const authnReq = [
    '<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"',
    ` ID="${reqId}" Version="2.0" IssueInstant="${issueInstant}"`,
    ` Destination="${config.ssoUrl}"`,
    ` ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"`,
    ` AssertionConsumerServiceURL="${urls.acsUrl}">`,
    `<saml:Issuer>${spEntityId}</saml:Issuer>`,
    `<samlp:NameIDPolicy Format="${config.nameIdFormat}" AllowCreate="true"/>`,
    '</samlp:AuthnRequest>',
  ].join('');

  const deflated = zlib.deflateRawSync(Buffer.from(authnReq, 'utf8')).toString('base64');
  const target = new URL(config.ssoUrl);
  target.searchParams.set('SAMLRequest', deflated);
  target.searchParams.set('RelayState', relayState);

  const tx = JSON.stringify({
    reqId,
    relayState,
    spEntityId,
    acsUrl: urls.acsUrl,
    createdAt: Date.now(),
  });
  const encryptedTxCookie = Buffer.from(JSON.stringify(ctx.vault.encrypt(tx)), 'utf8').toString('base64url');
  return { redirectUrl: target.toString(), encryptedTxCookie };
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function assertNoXxe(xml: string): void {
  if (/<!\s*(DOCTYPE|ENTITY|ATTLIST|NOTATION)\b/i.test(xml)) {
    throw new Error('Rejected unsafe XML declaration (DOCTYPE/ENTITY prohibited).');
  }
  const assertionMatches = xml.match(/<(?:[\w-]+:)?Assertion\b/gi) || [];
  if (assertionMatches.length > 1) {
    throw new Error('Rejected SAML response with multiple Assertion elements (signature wrapping protection).');
  }
  const signatureMatches = xml.match(/<(?:[\w-]+:)?Signature\b/gi) || [];
  if (signatureMatches.length > 1) {
    throw new Error('Rejected SAML response with multiple XML Signature elements.');
  }
}

function extractFirstTagText(xml: string, localName: string): string | null {
  const re = new RegExp(`<(?:[\\w-]+:)?${localName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${localName}>`, 'i');
  const m = re.exec(xml);
  return m ? decodeXmlEntities(m[1]!.replace(/<[^>]+>/g, '').trim()) : null;
}

function extractFirstBlock(xml: string, localName: string): string | null {
  const re = new RegExp(`<(?:[\\w-]+:)?${localName}\\b[^>]*>[\\s\\S]*?<\\/(?:[\\w-]+:)?${localName}>`, 'i');
  const m = re.exec(xml);
  return m ? m[0] : null;
}

function extractAttributesMap(xml: string): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  const attrRe = /<(?:[\w-]+:)?Attribute\b[^>]*Name="([^"]+)"[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?Attribute>/gi;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(xml)) !== null) {
    const name = decodeXmlEntities(m[1]!).trim();
    const inner = m[2]!;
    const vals: string[] = [];
    const valRe = /<(?:[\w-]+:)?AttributeValue\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?AttributeValue>/gi;
    let vm: RegExpExecArray | null;
    while ((vm = valRe.exec(inner)) !== null) {
      const cleaned = decodeXmlEntities(vm[1]!.replace(/<[^>]+>/g, '').trim());
      if (cleaned) vals.push(cleaned);
    }
    if (vals.length > 0) {
      map[name] = vals;
    }
  }
  return map;
}

function canonicalizeSignedInfoVariants(signedInfoXml: string): string[] {
  const variants = new Set<string>([signedInfoXml]);
  // Variant 2: Ensure xmlns or xmlns:ds is present for canonical XML verification
  const tagMatch = /^<([\w-]+:)?SignedInfo([^>]*)>([\s\S]*)<\/([\w-]+:)?SignedInfo>$/i.exec(signedInfoXml.trim());
  if (tagMatch) {
    const prefix = tagMatch[1] || '';
    const attrsRaw = tagMatch[2] || '';
    const body = tagMatch[3] || '';
    const normalizedBody = body.replace(/<([^\s/>]+)([^>]*)\/>/g, '<$1$2></$1>');
    if (!/xmlns(:ds)?=/.test(attrsRaw)) {
      const nsAttr = prefix ? ` xmlns:ds="http://www.w3.org/2000/09/xmldsig#"` : ` xmlns="http://www.w3.org/2000/09/xmldsig#"`;
      variants.add(`<${prefix}SignedInfo${nsAttr}${attrsRaw}>${normalizedBody}</${prefix}SignedInfo>`);
      variants.add(`<${prefix}SignedInfo${attrsRaw}${nsAttr}>${normalizedBody}</${prefix}SignedInfo>`);
    } else {
      variants.add(`<${prefix}SignedInfo${attrsRaw}>${normalizedBody}</${prefix}SignedInfo>`);
    }
  }
  return Array.from(variants);
}

function verifyXmlSignature(xml: string, certPem: string): void {
  const sigBlock = extractFirstBlock(xml, 'Signature');
  if (!sigBlock) {
    throw new Error('SAML response does not contain a required XML ds:Signature.');
  }
  const signedInfo = extractFirstBlock(sigBlock, 'SignedInfo');
  const sigValueRaw = extractFirstTagText(sigBlock, 'SignatureValue');
  if (!signedInfo || !sigValueRaw) {
    throw new Error('Malformed SAML XML ds:Signature (missing SignedInfo or SignatureValue).');
  }
  const sigMethodMatch = /Algorithm="([^"]+)"/i.exec(extractFirstBlock(signedInfo, 'SignatureMethod') || '');
  const sigAlgUri = sigMethodMatch?.[1] || 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
  const hashAlg = sigAlgUri.includes('sha512')
    ? 'sha512'
    : sigAlgUri.includes('sha384')
      ? 'sha384'
      : sigAlgUri.includes('sha1')
        ? 'sha1'
        : 'sha256';

  const sigBytes = Buffer.from(sigValueRaw.replace(/\s+/g, ''), 'base64');
  const pubKey = crypto.createPublicKey(certPem);

  const variants = canonicalizeSignedInfoVariants(signedInfo);
  let verified = false;
  for (const candidate of variants) {
    if (crypto.verify(hashAlg, Buffer.from(candidate, 'utf8'), pubKey, sigBytes)) {
      verified = true;
      break;
    }
  }
  if (!verified) {
    throw new Error('SAML XML cryptographic signature verification failed against stored IdP certificate.');
  }
}

export function extractDirectoryApps(rawValue: unknown): DirectoryAppItem[] {
  if (!rawValue) return [];
  const rawList = Array.isArray(rawValue) ? rawValue : [rawValue];
  const items: unknown[] = [];

  for (const entry of rawList) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            items.push(...parsed);
            continue;
          }
        } catch {
          // fall through
        }
      } else if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object') {
            items.push(parsed);
            continue;
          }
        } catch {
          // fall through
        }
      }
      if (trimmed.includes(',')) {
        items.push(...trimmed.split(',').map((s) => s.trim()).filter(Boolean));
      } else {
        items.push(trimmed);
      }
    } else if (entry && typeof entry === 'object') {
      items.push(entry);
    }
  }

  const normalized: DirectoryAppItem[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const url = item.trim();
      if (/^https?:\/\//i.test(url)) {
        try {
          const parsed = new URL(url);
          normalized.push({
            slug: parsed.hostname.split('.')[0] || 'app',
            name: parsed.hostname,
            launchUrl: parsed.toString(),
            description: parsed.hostname,
          });
        } catch {
          // skip invalid URL
        }
      }
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const name = String(rec.name || rec.label || rec.slug || '').trim();
      const launchUrl = String(rec.launchUrl || rec.launch_url || rec.url || '').trim();
      if (name && (/^https?:\/\//i.test(launchUrl) || launchUrl.startsWith('/'))) {
        normalized.push({
          slug: String(rec.slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-')),
          name,
          launchUrl,
          description: rec.description ? String(rec.description) : undefined,
          role: rec.role ? String(rec.role) : undefined,
        });
      }
    }
  }
  return normalized.slice(0, 24);
}

export async function handleSamlAcsPost(
  ctx: AppContext,
  input: {
    samlResponseB64: string;
    relayState?: string;
    encryptedTxCookie?: string;
    expectedSpEntityId: string;
    roleMapping?: OidcModuleConfig['roleMapping'];
  }
): Promise<{
  admin: { id: number; email: string; full_name: string; role: string; mfa_enabled: number };
  providerLabel: string;
}> {
  const { config } = await getSamlState(ctx);
  if (!config.enabled || config.detached || !config.idpCertificateSecretId) {
    throw new Error('SAML 2.0 SSO is not active or configured.');
  }
  if (!input.samlResponseB64) {
    throw new Error('Missing SAMLResponse payload.');
  }

  let expectedAudience = config.spEntityId || input.expectedSpEntityId;
  if (input.encryptedTxCookie && input.relayState) {
    try {
      const encObj = JSON.parse(Buffer.from(input.encryptedTxCookie, 'base64url').toString('utf8')) as {
        ciphertext: string;
        iv: string;
        authTag: string;
      };
      const tx = JSON.parse(ctx.vault.decrypt(encObj)) as {
        relayState: string;
        spEntityId: string;
        createdAt: number;
      };
      if (Date.now() - tx.createdAt > 10 * 60 * 1000) {
        throw new Error('SAML sign-in request expired.');
      }
      if (tx.relayState !== input.relayState) {
        throw new Error('SAML RelayState mismatch.');
      }
      if (tx.spEntityId) expectedAudience = tx.spEntityId;
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : 'Invalid SAML transaction state.');
    }
  }

  const xml = Buffer.from(input.samlResponseB64, 'base64').toString('utf8');
  assertNoXxe(xml);

  const certPem = await ctx.vault.getPlaintextForService(config.idpCertificateSecretId);
  if (!certPem) throw new Error('SAML IdP certificate unavailable.');
  verifyXmlSignature(xml, certPem);

  const statusCodeMatch = /<(?:\w+:)?StatusCode[^>]*Value="([^"]+)"/i.exec(xml);
  if (statusCodeMatch && !statusCodeMatch[1]!.endsWith(':Success')) {
    throw new Error(`IdP rejected SAML authentication (${statusCodeMatch[1]}).`);
  }

  const assertionXml = extractFirstBlock(xml, 'Assertion') || xml;
  const issuer = extractFirstTagText(assertionXml, 'Issuer') || extractFirstTagText(xml, 'Issuer');
  if (!issuer || issuer.replace(/\/+$/, '') !== config.idpEntityId.replace(/\/+$/, '')) {
    throw new Error(`SAML Issuer mismatch (${issuer || 'none'} !== ${config.idpEntityId}).`);
  }

  const audience = extractFirstTagText(assertionXml, 'Audience');
  if (audience && expectedAudience && audience.replace(/\/+$/, '') !== expectedAudience.replace(/\/+$/, '')) {
    throw new Error('SAML Audience restriction mismatch.');
  }

  const condMatch = /<(?:\w+:)?Conditions\b([^>]*)>/i.exec(assertionXml);
  if (condMatch) {
    const condAttrs = condMatch[1]!;
    const notBefore = /NotBefore="([^"]+)"/i.exec(condAttrs)?.[1];
    const notOnOrAfter = /NotOnOrAfter="([^"]+)"/i.exec(condAttrs)?.[1];
    const skewMs = 5 * 60 * 1000;
    const nowMs = Date.now();
    if (notBefore && new Date(notBefore).getTime() > nowMs + skewMs) {
      throw new Error('SAML assertion is not valid yet (NotBefore).');
    }
    if (notOnOrAfter && new Date(notOnOrAfter).getTime() <= nowMs - skewMs) {
      throw new Error('SAML assertion has expired (NotOnOrAfter).');
    }
  }

  const attrs = extractAttributesMap(assertionXml);
  const nameId = extractFirstTagText(assertionXml, 'NameID');
  const rawEmail =
    attrs[config.emailAttribute]?.[0] ||
    attrs.email?.[0] ||
    attrs.mail?.[0] ||
    attrs['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress']?.[0] ||
    nameId ||
    '';
  const email = rawEmail.trim().toLowerCase();
  if (!email || !email.includes('@')) {
    throw new Error('SAML assertion did not include a valid user email or NameID.');
  }

  const fullName = (
    attrs[config.nameAttribute]?.[0] ||
    attrs.name?.[0] ||
    attrs.displayName?.[0] ||
    attrs['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name']?.[0] ||
    email.split('@')[0] ||
    'SAML User'
  )
    .trim()
    .slice(0, 120);

  const syntheticClaims: Record<string, unknown> = {
    role: attrs[config.roleAttribute] || attrs.role || attrs.roles || attrs.groups,
    roles: attrs.roles || attrs.groups,
  };
  const mappedRole = mapClaimsToCmsRole(syntheticClaims, {
    preset: 'custom',
    providerLabel: config.providerLabel,
    issuerUrl: config.idpEntityId,
    clientId: 'saml',
    clientSecretId: null,
    scopes: '',
    roleClaim: 'role',
    roleMapping: input.roleMapping || {
      super_admin: 'super_admin',
      tenant_admin: 'tenant_admin',
      app_admin: 'app_admin',
      operator: 'operator',
      viewer: 'viewer',
    },
    autoProvision: config.autoProvision,
  });

  const appsVal =
    attrs[config.appsAttribute] || attrs.apps || attrs.applications || attrs.authorized_apps || null;
  const directoryApps = extractDirectoryApps(appsVal);

  const db = ctx.dbManager.get();
  const now = new Date().toISOString();
  const existingRes = await db.query<{
    id: number;
    email: string;
    full_name: string;
    role: string;
    status: string;
    mfa_enabled: number;
  }>(
    `SELECT id, email, full_name, role, status, COALESCE(mfa_enabled, 0) AS mfa_enabled
       FROM ${db.table('administrators')}
      WHERE email = ?
      LIMIT 1`,
    [email]
  );

  let resolvedAdmin: { id: number; email: string; full_name: string; role: string; mfa_enabled: number };
  const row = existingRes.rows[0];
  if (row) {
    if (row.status !== 'active') throw new Error('Account is suspended or inactive.');
    const nextRole = mappedRole && VALID_CMS_ROLES.has(mappedRole) ? mappedRole : row.role;
    try {
      await db.query(
        `UPDATE ${db.table('administrators')}
            SET oidc_provider = 'saml2', full_name = ?, role = ?, directory_apps_json = ?, last_login_at = ?, updated_at = ?
          WHERE id = ?`,
        [fullName, nextRole, JSON.stringify(directoryApps), now, now, row.id]
      );
    } catch {
      await db.query(
        `UPDATE ${db.table('administrators')}
            SET oidc_provider = 'saml2', full_name = ?, role = ?, last_login_at = ?, updated_at = ?
          WHERE id = ?`,
        [fullName, nextRole, now, now, row.id]
      );
    }
    resolvedAdmin = { id: Number(row.id), email: row.email, full_name: fullName, role: nextRole, mfa_enabled: Number(row.mfa_enabled || 0) };
  } else {
    if (!config.autoProvision) {
      throw new Error('Account is not provisioned in directory and SAML auto-provisioning is disabled.');
    }
    const assignedRole = mappedRole && VALID_CMS_ROLES.has(mappedRole) ? mappedRole : 'viewer';
    const randPass = `saml:${crypto.randomBytes(24).toString('hex')}`;
    let insertId = 0;
    try {
      const ins = await db.query(
        `INSERT INTO ${db.table('administrators')}
          (full_name, email, password_hash, role, status, oidc_provider, oidc_subject, directory_apps_json, last_login_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', 'saml2', ?, ?, ?, ?, ?)`,
        [fullName, email, randPass, assignedRole, nameId || email, JSON.stringify(directoryApps), now, now, now]
      );
      insertId = Number(ins.insertId);
    } catch {
      const ins = await db.query(
        `INSERT INTO ${db.table('administrators')}
          (full_name, email, password_hash, role, status, oidc_provider, oidc_subject, last_login_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', 'saml2', ?, ?, ?, ?)`,
        [fullName, email, randPass, assignedRole, nameId || email, now, now, now]
      );
      insertId = Number(ins.insertId);
    }
    await db.query(
      `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
       VALUES (?, ?, ?, 'active', ?)`,
      [PRIMARY_TENANT_ID, insertId, assignedRole, now]
    );
    resolvedAdmin = { id: insertId, email, full_name: fullName, role: assignedRole, mfa_enabled: 0 };
  }

  return {
    admin: resolvedAdmin,
    providerLabel: config.providerLabel,
  };
}
