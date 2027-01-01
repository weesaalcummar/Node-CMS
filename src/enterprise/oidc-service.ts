import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import { BoundedTtlMap } from '../core/bounded-cache.js';
import { PRIMARY_TENANT_ID } from './bootstrap.js';
import type { DirectoryAppItem } from './enterprise-context.js';

export interface OidcBannerState {
  enabled: boolean;
  providerLabel: string;
  preset: OidcPreset;
}

const oidcBannerCache = new BoundedTtlMap<string, OidcBannerState>(100, 10_000);

export function invalidateOidcBannerCache(appRoot?: string): void {
  if (appRoot) oidcBannerCache.delete(appRoot);
  else oidcBannerCache.clear();
}

export type OidcPreset = 'baskethunt' | 'google' | 'custom';

export interface OidcRoleMapping {
  super_admin: string;
  tenant_admin: string;
  app_admin: string;
  operator: string;
  viewer: string;
}

export interface OidcModuleConfig {
  preset: OidcPreset;
  providerLabel: string;
  issuerUrl: string;
  clientId: string;
  clientSecretId: string | null;
  scopes: string;
  roleClaim: string;
  roleMapping: OidcRoleMapping;
  autoProvision: boolean;
  allowTrustedEmailLinking?: boolean;
  allowSuperAdminMapping?: boolean;
  defaultTenantId?: string | null;
  discoveryUrl?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  userinfoEndpoint?: string;
  jwksUri?: string;
  endSessionEndpoint?: string;
  discoveryVerifiedAt?: string | null;
}

export interface OidcPublicState {
  enabled: boolean;
  activeProvider: 'local' | 'central';
  centralStatus: string;
  providerLabel: string;
  preset: OidcPreset;
  hasClientSecret: boolean;
  config: OidcModuleConfig;
}

interface OidcDiscoveryDoc {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

interface JwkKey {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
}

const VALID_CMS_ROLES = new Set(['super_admin', 'tenant_admin', 'app_admin', 'operator', 'viewer']);

export const OIDC_PRESETS: Record<OidcPreset, { label: string; issuer: string }> = {
  baskethunt: {
    label: 'BasketHunt Accounts (Central)',
    issuer: 'https://accounts.baskethunt.com',
  },
  google: {
    label: 'Google Identity (accounts.google.com)',
    issuer: 'https://accounts.google.com',
  },
  custom: {
    label: 'Custom OIDC Provider',
    issuer: '',
  },
};

function isBlockedPrivateOrMetaHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h === '0.0.0.0' ||
    h === '::' ||
    h === '::1' ||
    h === 'metadata.google.internal' ||
    h.endsWith('.local') ||
    h.endsWith('.internal')
  ) {
    return true;
  }
  const m4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (m4) {
    const a = Number(m4[1]);
    const b = Number(m4[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  return false;
}

export function assertSafeExternalUrl(rawUrl: string, allowLocalTest = process.env.BH_ALLOW_LOCAL_OIDC_TEST === 'true'): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Enter a valid URL.');
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
  if (allowLocalTest && isLoopback && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return parsed;
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('External OIDC URLs must use https://.');
  }
  if (isBlockedPrivateOrMetaHost(parsed.hostname)) {
    throw new Error('External OIDC URLs cannot point to internal, loopback, or metadata hosts.');
  }
  return parsed;
}

function defaultOidcConfig(): OidcModuleConfig {
  return {
    preset: 'baskethunt',
    providerLabel: OIDC_PRESETS.baskethunt.label,
    issuerUrl: OIDC_PRESETS.baskethunt.issuer,
    clientId: '',
    clientSecretId: null,
    scopes: 'openid profile email',
    roleClaim: 'role',
    roleMapping: {
      super_admin: 'super_admin',
      tenant_admin: 'tenant_admin',
      app_admin: 'app_admin',
      operator: 'operator',
      viewer: 'viewer',
    },
    autoProvision: true,
    discoveryVerifiedAt: null,
  };
}

function normalizeOidcConfig(rawJson: string | null | undefined): OidcModuleConfig {
  const base = defaultOidcConfig();
  if (!rawJson) return base;
  try {
    const parsed = JSON.parse(rawJson) as Partial<OidcModuleConfig>;
    return {
      ...base,
      ...parsed,
      preset: parsed.preset === 'google' || parsed.preset === 'custom' ? parsed.preset : 'baskethunt',
      roleMapping: {
        ...base.roleMapping,
        ...(parsed.roleMapping || {}),
      },
      autoProvision: parsed.autoProvision !== false,
    };
  } catch {
    return base;
  }
}

export async function getOidcBannerState(ctx: AppContext): Promise<OidcBannerState> {
  const fallback: OidcBannerState = {
    enabled: false,
    providerLabel: OIDC_PRESETS.baskethunt.label,
    preset: 'baskethunt',
  };
  if (!ctx.configStore.isInstalled() || !ctx.dbManager.isConnected()) {
    return fallback;
  }
  const cacheKey = ctx.paths.appRoot;
  const hit = oidcBannerCache.get(cacheKey);
  if (hit !== undefined) return hit;

  const s = await getOidcState(ctx);
  const banner: OidcBannerState = {
    enabled: s.enabled,
    providerLabel: s.providerLabel,
    preset: s.preset,
  };
  oidcBannerCache.set(cacheKey, banner, 10_000);
  return banner;
}

export async function getOidcState(ctx: AppContext): Promise<OidcPublicState> {
  const fallback: OidcPublicState = {
    enabled: false,
    activeProvider: 'local',
    centralStatus: 'not_configured',
    providerLabel: OIDC_PRESETS.baskethunt.label,
    preset: 'baskethunt',
    hasClientSecret: false,
    config: defaultOidcConfig(),
  };
  if (!ctx.configStore.isInstalled() || !ctx.dbManager.isConnected()) {
    return fallback;
  }
  const db = ctx.dbManager.get();
  const res = await db.query<{
    active_provider: string;
    central_status: string;
    central_provider: string | null;
    central_config_json: string | null;
  }>(
    `SELECT active_provider, central_status, central_provider, central_config_json
       FROM ${db.table('detachable_modules')}
      WHERE module_key = 'identity'
      LIMIT 1`
  );
  const row = res.rows[0];
  if (!row) return fallback;
  const config = normalizeOidcConfig(row.central_config_json);
  const activeProvider = row.active_provider === 'central' ? 'central' : 'local';
  const enabled = Boolean(
    config.clientId &&
      config.authorizationEndpoint &&
      config.tokenEndpoint &&
      config.jwksUri &&
      config.discoveryVerifiedAt &&
      (row.central_status === 'verified' || activeProvider === 'central')
  );
  return {
    enabled,
    activeProvider,
    centralStatus: row.central_status || 'not_configured',
    providerLabel: config.providerLabel || row.central_provider || OIDC_PRESETS.baskethunt.label,
    preset: config.preset,
    hasClientSecret: Boolean(config.clientSecretId),
    config,
  };
}

export async function saveOidcConfiguration(
  ctx: AppContext,
  input: {
    preset?: string;
    providerLabel?: string;
    issuerUrl: string;
    clientId: string;
    clientSecret?: string;
    scopes?: string;
    roleClaim?: string;
    autoProvision?: boolean;
    roleMapSuperAdmin?: string;
    roleMapTenantAdmin?: string;
    roleMapAppAdmin?: string;
    roleMapOperator?: string;
    roleMapViewer?: string;
  },
  actorEmail: string
): Promise<OidcModuleConfig> {
  const existing = await getOidcState(ctx);
  const preset: OidcPreset =
    input.preset === 'google' || input.preset === 'custom' ? input.preset : 'baskethunt';
  const rawIssuer =
    (input.issuerUrl || '').trim() ||
    (preset !== 'custom' ? OIDC_PRESETS[preset].issuer : '');
  const safeIssuer = assertSafeExternalUrl(rawIssuer).toString().replace(/\/+$/, '');
  const clientId = String(input.clientId || '').trim();
  if (!clientId) {
    throw new Error('OIDC Client ID is required.');
  }

  let clientSecretId = existing.config.clientSecretId;
  const trimmedSecret = String(input.clientSecret || '').trim();
  if (trimmedSecret) {
    clientSecretId = await ctx.vault.store({
      name: 'oidc_client_secret',
      value: trimmedSecret,
      scope: 'module:identity',
      providerTag: preset,
      actorEmail,
    });
  }

  const label =
    String(input.providerLabel || '').trim() ||
    OIDC_PRESETS[preset].label;

  const issuerChanged = existing.config.issuerUrl.replace(/\/+$/, '') !== safeIssuer;
  const nextConfig: OidcModuleConfig = {
    preset,
    providerLabel: label,
    issuerUrl: safeIssuer,
    clientId,
    clientSecretId,
    scopes: String(input.scopes || 'openid profile email').trim() || 'openid profile email',
    roleClaim: String(input.roleClaim || 'role').trim() || 'role',
    roleMapping: {
      super_admin: String(input.roleMapSuperAdmin || 'super_admin').trim() || 'super_admin',
      tenant_admin: String(input.roleMapTenantAdmin || 'tenant_admin').trim() || 'tenant_admin',
      app_admin: String(input.roleMapAppAdmin || 'app_admin').trim() || 'app_admin',
      operator: String(input.roleMapOperator || 'operator').trim() || 'operator',
      viewer: String(input.roleMapViewer || 'viewer').trim() || 'viewer',
    },
    autoProvision: input.autoProvision !== false,
    ...(issuerChanged
      ? {
          discoveryUrl: undefined,
          authorizationEndpoint: undefined,
          tokenEndpoint: undefined,
          userinfoEndpoint: undefined,
          jwksUri: undefined,
          endSessionEndpoint: undefined,
          discoveryVerifiedAt: null,
        }
      : {
          discoveryUrl: existing.config.discoveryUrl,
          authorizationEndpoint: existing.config.authorizationEndpoint,
          tokenEndpoint: existing.config.tokenEndpoint,
          userinfoEndpoint: existing.config.userinfoEndpoint,
          jwksUri: existing.config.jwksUri,
          endSessionEndpoint: existing.config.endSessionEndpoint,
          discoveryVerifiedAt: existing.config.discoveryVerifiedAt,
        }),
  };

  const db = ctx.dbManager.get();
  const now = new Date().toISOString();
  await db.query(
    `UPDATE ${db.table('detachable_modules')}
        SET central_provider = ?,
            central_status = 'testing',
            central_config_json = ?,
            last_test_result = ?,
            updated_at = ?
      WHERE module_key = 'identity'`,
    [
      label,
      JSON.stringify(nextConfig),
      'OIDC configuration saved. Run Live Discovery & JWKS Verification to enable sign-in.',
      now,
    ]
  );
  await db.query(
    `INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at)
     VALUES ('identity', 'configure_oidc', 'testing', ?, ?, ?)`,
    [actorEmail, `Saved OIDC provider settings for ${label} (${safeIssuer})`, now]
  );
  await ctx.audit.log({
    eventType: 'module.identity.configure_oidc',
    actorEmail,
    summary: `Configured OIDC identity provider ${label}`,
    metadata: { preset, issuerUrl: safeIssuer, clientId },
  });
  invalidateOidcBannerCache(ctx.paths.appRoot);

  return nextConfig;
}

async function fetchJsonWithTimeout<T>(url: string, init?: RequestInit, timeoutMs = 8000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(init?.headers || {}),
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function testOidcDiscovery(
  ctx: AppContext,
  actorEmail: string
): Promise<{ config: OidcModuleConfig; jwkCount: number }> {
  const state = await getOidcState(ctx);
  const cfg = state.config;
  if (!cfg.issuerUrl || !cfg.clientId) {
    throw new Error('Save the OIDC Issuer URL and Client ID before running discovery verification.');
  }
  const safeIssuer = assertSafeExternalUrl(cfg.issuerUrl).toString().replace(/\/+$/, '');
  const discoveryUrl = `${safeIssuer}/.well-known/openid-configuration`;
  const doc = await fetchJsonWithTimeout<OidcDiscoveryDoc>(discoveryUrl);

  if (!doc.issuer || !doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
    throw new Error('Discovery document is missing required OIDC endpoints (authorization, token, or jwks_uri).');
  }

  const authUrl = assertSafeExternalUrl(doc.authorization_endpoint).toString();
  const tokenUrl = assertSafeExternalUrl(doc.token_endpoint).toString();
  const jwksUrl = assertSafeExternalUrl(doc.jwks_uri).toString();
  const userinfoUrl = doc.userinfo_endpoint ? assertSafeExternalUrl(doc.userinfo_endpoint).toString() : undefined;
  const endSessionUrl = doc.end_session_endpoint ? assertSafeExternalUrl(doc.end_session_endpoint).toString() : undefined;

  const jwks = await fetchJsonWithTimeout<{ keys?: JwkKey[] }>(jwksUrl);
  const keys = Array.isArray(jwks.keys) ? jwks.keys : [];
  if (keys.length === 0) {
    throw new Error('OIDC JWKS endpoint returned zero signing keys.');
  }

  const now = new Date().toISOString();
  const updated: OidcModuleConfig = {
    ...cfg,
    issuerUrl: doc.issuer.replace(/\/+$/, ''),
    discoveryUrl,
    authorizationEndpoint: authUrl,
    tokenEndpoint: tokenUrl,
    userinfoEndpoint: userinfoUrl,
    jwksUri: jwksUrl,
    endSessionEndpoint: endSessionUrl,
    discoveryVerifiedAt: now,
  };

  const db = ctx.dbManager.get();
  await db.query(
    `UPDATE ${db.table('detachable_modules')}
        SET central_status = 'verified',
            central_config_json = ?,
            last_test_at = ?,
            last_test_result = ?,
            updated_at = ?
      WHERE module_key = 'identity'`,
    [
      JSON.stringify(updated),
      now,
      `OIDC Discovery & JWKS verified (${keys.length} signing key(s) loaded).`,
      now,
    ]
  );
  await db.query(
    `INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at)
     VALUES ('identity', 'test_oidc', 'verified', ?, ?, ?)`,
    [actorEmail, `Verified OIDC discovery & JWKS (${keys.length} keys) for ${updated.providerLabel}`, now]
  );
  await ctx.audit.log({
    eventType: 'module.identity.test_oidc',
    actorEmail,
    summary: `Verified OIDC Discovery & JWKS for ${updated.providerLabel}`,
  });
  invalidateOidcBannerCache(ctx.paths.appRoot);

  return { config: updated, jwkCount: keys.length };
}

export async function activateCentralIdentity(ctx: AppContext, actorEmail: string): Promise<void> {
  const state = await getOidcState(ctx);
  if (!state.config.discoveryVerifiedAt || state.centralStatus !== 'verified') {
    throw new Error('Run and pass Live OIDC Discovery & JWKS verification before activating Central identity.');
  }
  const db = ctx.dbManager.get();
  const now = new Date().toISOString();
  await db.query(
    `UPDATE ${db.table('detachable_modules')}
        SET active_provider = 'central',
            health_status = 'central_connected',
            central_status = 'verified',
            removal_unlocked = 1,
            blockers_json = '[]',
            last_verified_at = COALESCE(last_verified_at, ?),
            updated_at = ?
      WHERE module_key = 'identity'`,
    [now, now]
  );
  await db.query(
    `INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at)
     VALUES ('identity', 'activate_central', 'verified', ?, ?, ?)`,
    [actorEmail, `Activated Central Accounts & OIDC (${state.providerLabel}) as primary identity provider.`, now]
  );
  await ctx.audit.log({
    eventType: 'module.identity.activate_central',
    actorEmail,
    summary: `Activated Central OIDC provider ${state.providerLabel}`,
  });
  invalidateOidcBannerCache(ctx.paths.appRoot);
}

export async function resetToLocalIdentity(ctx: AppContext, actorEmail: string): Promise<void> {
  const db = ctx.dbManager.get();
  const now = new Date().toISOString();
  await db.query(
    `UPDATE ${db.table('detachable_modules')}
        SET active_provider = 'local',
            local_status = 'local_active',
            health_status = 'local_active',
            removal_unlocked = 0,
            updated_at = ?
      WHERE module_key = 'identity'`,
    [now]
  );
  await db.query(
    `INSERT INTO ${db.table('module_events')} (module_key, action, status, actor_email, details, created_at)
     VALUES ('identity', 'reset_local', 'local_active', ?, 'Switched identity back to Local Accounts Directory (Central OIDC config preserved).', ?)`,
    [actorEmail, now]
  );
  invalidateOidcBannerCache(ctx.paths.appRoot);
  await ctx.audit.log({
    eventType: 'module.identity.reset_local',
    actorEmail,
    summary: 'Switched primary identity provider back to Local Directory',
  });
}

export function resolveOidcRedirectUri(req: FastifyRequest, ctx: AppContext): string {
  const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0]?.trim();
  const xfHost = String(req.headers['x-forwarded-host'] || '').split(',')[0]?.trim();
  const host = xfHost || String(req.headers.host || '').trim();
  if (host) {
    const proto = xfProto || (req.protocol === 'https' ? 'https' : 'http');
    return `${proto}://${host}/auth/oidc/callback`;
  }
  const siteUrl = ctx.configStore.get()?.siteUrl;
  if (siteUrl) {
    return `${siteUrl.replace(/\/+$/, '')}/auth/oidc/callback`;
  }
  return 'http://127.0.0.1:3000/auth/oidc/callback';
}

export async function createAuthorizationRequest(
  req: FastifyRequest,
  ctx: AppContext
): Promise<{ authorizeUrl: string; encryptedTxCookie: string }> {
  const stateInfo = await getOidcState(ctx);
  if (!stateInfo.enabled || !stateInfo.config.authorizationEndpoint || !stateInfo.config.clientId) {
    throw new Error('OIDC provider is not configured and verified.');
  }
  const state = crypto.randomBytes(24).toString('base64url');
  const nonce = crypto.randomBytes(24).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
  const redirectUri = resolveOidcRedirectUri(req, ctx);

  const authUrl = new URL(stateInfo.config.authorizationEndpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', stateInfo.config.clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', stateInfo.config.scopes || 'openid profile email');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('nonce', nonce);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  const txPayload = JSON.stringify({
    state,
    nonce,
    codeVerifier,
    redirectUri,
    createdAt: Date.now(),
  });
  const encryptedTxCookie = Buffer.from(JSON.stringify(ctx.vault.encrypt(txPayload)), 'utf8').toString('base64url');

  return { authorizeUrl: authUrl.toString(), encryptedTxCookie };
}

function decodeJwtPart<T>(part: string): T {
  const json = Buffer.from(part, 'base64url').toString('utf8');
  return JSON.parse(json) as T;
}

async function verifyIdTokenJwt(params: {
  idToken: string;
  jwksUri: string;
  expectedIssuer: string;
  expectedAudience: string;
  expectedNonce: string;
}): Promise<Record<string, unknown>> {
  const parts = params.idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed OIDC id_token JWT.');
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const header = decodeJwtPart<{ alg?: string; kid?: string }>(headerB64);
  const claims = decodeJwtPart<Record<string, unknown>>(payloadB64);

  const alg = String(header.alg || 'RS256');
  const supported = new Set(['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'ES512', 'EdDSA']);
  if (!supported.has(alg)) {
    throw new Error(`Unsupported OIDC ID token signing algorithm: ${alg}`);
  }

  const jwks = await fetchJsonWithTimeout<{ keys?: JwkKey[] }>(params.jwksUri);
  const keys = Array.isArray(jwks.keys) ? jwks.keys : [];
  if (keys.length === 0) {
    throw new Error('Provider JWKS contains no verification keys.');
  }

  let candidate = header.kid ? keys.find((k) => k.kid === header.kid) : keys[0];
  if (!candidate && keys.length === 1) candidate = keys[0];
  if (!candidate) {
    throw new Error(`Signing key kid "${header.kid || ''}" not found in provider JWKS.`);
  }

  const publicKey = crypto.createPublicKey({
    key: candidate as unknown as crypto.JsonWebKey,
    format: 'jwk',
  });
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
  const signature = Buffer.from(sigB64, 'base64url');

  let sigValid = false;
  if (alg === 'EdDSA') {
    sigValid = crypto.verify(null, signingInput, publicKey, signature);
  } else {
    const hashName = alg.endsWith('384') ? 'sha384' : alg.endsWith('512') ? 'sha512' : 'sha256';
    if (alg.startsWith('ES')) {
      sigValid = crypto.verify(
        hashName,
        signingInput,
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        signature
      );
    } else {
      sigValid = crypto.verify(hashName, signingInput, publicKey, signature);
    }
  }

  if (!sigValid) {
    throw new Error('OIDC ID token cryptographic signature verification failed.');
  }

  const normIss = String(claims.iss || '').replace(/\/+$/, '');
  const expIss = params.expectedIssuer.replace(/\/+$/, '');
  if (!normIss || normIss !== expIss) {
    throw new Error(`OIDC token issuer mismatch (${normIss} !== ${expIss}).`);
  }

  const aud = claims.aud;
  const audMatches = Array.isArray(aud)
    ? aud.map(String).includes(params.expectedAudience)
    : String(aud || '') === params.expectedAudience;
  if (!audMatches) {
    throw new Error('OIDC token audience mismatch.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(claims.exp || 0);
  if (!exp || exp < nowSec - 60) {
    throw new Error('OIDC ID token has expired.');
  }

  if (String(claims.nonce || '') !== params.expectedNonce) {
    throw new Error('OIDC ID token nonce validation failed.');
  }

  return claims;
}

export function mapClaimsToCmsRole(
  claims: Record<string, unknown>,
  cfg: OidcModuleConfig
): string | null {
  const claimKey = cfg.roleClaim || 'role';
  const rawValues: string[] = [];
  const pushVal = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) rawValues.push(v.trim());
    else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string' && item.trim()) rawValues.push(item.trim());
      }
    }
  };
  pushVal(claims[claimKey]);
  if (claimKey !== 'roles') pushVal(claims.roles);
  if (claimKey !== 'groups') pushVal(claims.groups);

  const priority: Array<keyof OidcRoleMapping> = [
    'super_admin',
    'tenant_admin',
    'app_admin',
    'operator',
    'viewer',
  ];
  for (const cmsRole of priority) {
    const mappedPattern = (cfg.roleMapping[cmsRole] || '').trim().toLowerCase();
    if (!mappedPattern) continue;
    const targets = mappedPattern.split(',').map((s) => s.trim()).filter(Boolean);
    for (const val of rawValues) {
      if (targets.includes(val.toLowerCase()) || val.toLowerCase() === cmsRole) {
        return cmsRole;
      }
    }
  }
  return null;
}

export async function handleOidcCallback(
  ctx: AppContext,
  encryptedTxCookie: string | undefined,
  params: { code?: string; state?: string; error?: string; errorDescription?: string }
): Promise<{
  admin: { id: number; email: string; full_name: string; role: string; mfa_enabled: number };
  idToken: string | null;
  providerLabel: string;
}> {
  if (params.error) {
    throw new Error(params.errorDescription || `OIDC provider error: ${params.error}`);
  }
  if (!encryptedTxCookie || !params.code || !params.state) {
    throw new Error('Missing OIDC authorization code, state, or transaction cookie.');
  }

  let tx: { state: string; nonce: string; codeVerifier: string; redirectUri: string; createdAt: number };
  try {
    const encObj = JSON.parse(Buffer.from(encryptedTxCookie, 'base64url').toString('utf8')) as {
      ciphertext: string;
      iv: string;
      authTag: string;
    };
    tx = JSON.parse(ctx.vault.decrypt(encObj));
  } catch {
    throw new Error('OIDC login state could not be verified. Please start sign-in again.');
  }

  if (Date.now() - tx.createdAt > 10 * 60 * 1000) {
    throw new Error('OIDC sign-in session timed out. Please try again.');
  }
  const a = Buffer.from(tx.state, 'utf8');
  const b = Buffer.from(params.state, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('OIDC state mismatch detected.');
  }

  const stateInfo = await getOidcState(ctx);
  const cfg = stateInfo.config;
  if (!stateInfo.enabled || !cfg.tokenEndpoint || !cfg.jwksUri) {
    throw new Error('OIDC provider is not active or discovery is incomplete.');
  }

  const clientSecret = cfg.clientSecretId ? await ctx.vault.getPlaintextForService(cfg.clientSecretId) : null;
  const formBody = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: tx.redirectUri,
    client_id: cfg.clientId,
    code_verifier: tx.codeVerifier,
  });
  if (clientSecret) {
    formBody.set('client_secret', clientSecret);
  }

  const tokenData = await fetchJsonWithTimeout<{
    access_token?: string;
    id_token?: string;
    error?: string;
    error_description?: string;
  }>(cfg.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody.toString(),
  });

  if (tokenData.error || !tokenData.id_token) {
    throw new Error(tokenData.error_description || tokenData.error || 'OIDC token exchange did not return an id_token.');
  }

  let claims = await verifyIdTokenJwt({
    idToken: tokenData.id_token,
    jwksUri: cfg.jwksUri,
    expectedIssuer: cfg.issuerUrl,
    expectedAudience: cfg.clientId,
    expectedNonce: tx.nonce,
  });

  // Enrich from UserInfo endpoint when configured and access_token was issued
  if (cfg.userinfoEndpoint && tokenData.access_token) {
    try {
      const userInfo = await fetchJsonWithTimeout<Record<string, unknown>>(cfg.userinfoEndpoint, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      if (userInfo.sub && claims.sub && String(userInfo.sub).trim() !== String(claims.sub).trim()) {
        throw new Error('OIDC UserInfo subject does not match verified ID token subject.');
      }
      claims = { ...userInfo, ...claims };
    } catch (err) {
      if (err instanceof Error && err.message.includes('UserInfo subject')) {
        throw err;
      }
      // Proceed cleanly with verified ID token claims if optional UserInfo endpoint fails
    }
  }

  const subject = String(claims.sub || '').trim();
  const email = String(claims.email || '').trim().toLowerCase();
  if (!subject || !email) {
    throw new Error('OIDC provider did not return required sub and email claims.');
  }
  const issuerKey = (cfg.issuerUrl || cfg.preset || '').trim().replace(/\/+$/, '');
  const fullName = String(claims.name || email.split('@')[0] || 'CMS User').trim().slice(0, 120);
  const rawMappedRole = mapClaimsToCmsRole(claims, cfg);
  // Prevent unintended Super Admin privilege escalation: downgrade disallowed super_admin claims to least-privileged 'viewer'
  const mappedRole =
    rawMappedRole === 'super_admin' && !cfg.allowSuperAdminMapping ? 'viewer' : rawMappedRole;

  const rawAppsClaim = claims.apps ?? claims.applications ?? claims.authorized_apps ?? [];
  const directoryApps: DirectoryAppItem[] = [];
  if (Array.isArray(rawAppsClaim)) {
    for (const item of rawAppsClaim) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const name = String(rec.name || rec.label || rec.slug || '').trim();
        const launchUrl = String(rec.launchUrl || rec.launch_url || rec.url || '').trim();
        if (name && (/^https?:\/\//i.test(launchUrl) || launchUrl.startsWith('/'))) {
          directoryApps.push({
            slug: String(rec.slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-')),
            name,
            launchUrl,
            description: rec.description ? String(rec.description) : undefined,
            role: rec.role ? String(rec.role) : undefined,
          });
        }
      }
    }
  }
  const appsJson = JSON.stringify(directoryApps.slice(0, 24));

  const db = ctx.dbManager.get();
  const now = new Date().toISOString();

  // 1. Match strictly by validated issuer + subject; one-time controlled migration for legacy preset-linked identities
  const primaryProvider = issuerKey || cfg.preset;
  const existingBySub = await db.query<{
    id: number;
    email: string;
    full_name: string;
    role: string;
    status: string;
    mfa_enabled: number;
  }>(
    `SELECT id, email, full_name, role, status, mfa_enabled
       FROM ${db.table('administrators')}
      WHERE oidc_provider = ? AND oidc_subject = ?
      LIMIT 1`,
    [primaryProvider, subject]
  );

  let adminRow = existingBySub.rows[0];
  if (!adminRow && cfg.preset && cfg.preset !== primaryProvider) {
    // Require exact validated issuer identity (including full path) for legacy preset migration;
    // never match solely on origin or general trusted-email-linking.
    const presetDefaultIssuer = (OIDC_PRESETS[cfg.preset]?.issuer || '').trim().replace(/\/+$/, '');
    const exactIssuerMatch = Boolean(presetDefaultIssuer && issuerKey && presetDefaultIssuer === issuerKey);
    if (exactIssuerMatch) {
      const legacyPresetMatch = await db.query<{
        id: number;
        email: string;
        full_name: string;
        role: string;
        status: string;
        mfa_enabled: number;
      }>(
        `SELECT id, email, full_name, role, status, mfa_enabled
           FROM ${db.table('administrators')}
          WHERE oidc_provider = ? AND oidc_subject = ?
          LIMIT 1`,
        [cfg.preset, subject]
      );
      if (legacyPresetMatch.rows[0]) {
        adminRow = legacyPresetMatch.rows[0];
        await db.query(
          `UPDATE ${db.table('administrators')} SET oidc_provider = ?, updated_at = ? WHERE id = ?`,
          [primaryProvider, now, adminRow.id]
        );
      }
    }
  }

  // 2. Email-only fallback is blocked by default to prevent account takeover;
  //    only permitted when email_verified is true AND allowTrustedEmailLinking is enabled.
  if (!adminRow) {
    const emailCandidate = await db.query<{
      id: number;
      email: string;
      full_name: string;
      role: string;
      status: string;
      mfa_enabled: number;
      oidc_subject: string | null;
    }>(
      `SELECT id, email, full_name, role, status, mfa_enabled, oidc_subject
         FROM ${db.table('administrators')}
        WHERE email = ?
        LIMIT 1`,
      [email]
    );
    if (emailCandidate.rows[0]) {
      const emailVerified = claims.email_verified === true || claims.email_verified === 'true';
      if (!cfg.allowTrustedEmailLinking || !emailVerified || emailCandidate.rows[0].oidc_subject) {
        throw new Error(
          'An account with this email already exists and automatic email-based OIDC linking is disabled or email is unverified.'
        );
      }
      adminRow = emailCandidate.rows[0];
    }
  }
  let resolvedAdmin: { id: number; email: string; full_name: string; role: string; status: string; mfa_enabled: number };
  if (adminRow) {
    if (adminRow.status !== 'active') {
      throw new Error('Your account directory status is suspended or inactive.');
    }
    const nextRole = mappedRole && VALID_CMS_ROLES.has(mappedRole) ? mappedRole : adminRow.role;
    const providerRef = issuerKey || cfg.preset;
    try {
      await db.query(
        `UPDATE ${db.table('administrators')}
            SET oidc_provider = ?, oidc_subject = ?, full_name = ?, role = ?, directory_apps_json = ?, last_login_at = ?, updated_at = ?
          WHERE id = ?`,
        [providerRef, subject, fullName, nextRole, appsJson, now, now, adminRow.id]
      );
    } catch {
      await db.query(
        `UPDATE ${db.table('administrators')}
            SET oidc_provider = ?, oidc_subject = ?, full_name = ?, role = ?, last_login_at = ?, updated_at = ?
          WHERE id = ?`,
        [providerRef, subject, fullName, nextRole, now, now, adminRow.id]
      );
    }
    resolvedAdmin = {
      ...adminRow,
      full_name: fullName,
      role: nextRole,
    };
  } else {
    if (!cfg.autoProvision) {
      throw new Error('Your account is not provisioned in this CMS directory. Contact your administrator.');
    }
    const assignedRole = mappedRole && VALID_CMS_ROLES.has(mappedRole) ? mappedRole : 'viewer';
    const randomUnusablePass = `oidc:${crypto.randomBytes(24).toString('hex')}`;
    let createdId = 0;
    const providerRef = issuerKey || cfg.preset;
    try {
      const insertRes = await db.query(
        `INSERT INTO ${db.table('administrators')}
          (full_name, email, password_hash, role, status, oidc_provider, oidc_subject, directory_apps_json, last_login_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
        [fullName, email, randomUnusablePass, assignedRole, providerRef, subject, appsJson, now, now, now]
      );
      createdId = Number(insertRes.insertId);
    } catch {
      const insertRes = await db.query(
        `INSERT INTO ${db.table('administrators')}
          (full_name, email, password_hash, role, status, oidc_provider, oidc_subject, last_login_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
        [fullName, email, randomUnusablePass, assignedRole, providerRef, subject, now, now, now]
      );
      createdId = Number(insertRes.insertId);
    }
    if (cfg.defaultTenantId) {
      await db.query(
        `INSERT INTO ${db.table('tenant_memberships')} (tenant_id, admin_id, role_slug, status, created_at)
         VALUES (?, ?, ?, 'active', ?)`,
        [cfg.defaultTenantId, createdId, assignedRole, now]
      );
    }
    resolvedAdmin = {
      id: createdId,
      email,
      full_name: fullName,
      role: assignedRole,
      status: 'active',
      mfa_enabled: 0,
    };
  }

  return {
    admin: {
      id: Number(resolvedAdmin.id),
      email: resolvedAdmin.email,
      full_name: resolvedAdmin.full_name,
      role: resolvedAdmin.role,
      mfa_enabled: Number(resolvedAdmin.mfa_enabled || 0),
    },
    idToken: tokenData.id_token,
    providerLabel: cfg.providerLabel,
  };
}

export async function buildOidcLogoutUrl(
  ctx: AppContext,
  idTokenHint: string | null | undefined,
  postLogoutRedirectUri: string
): Promise<string | null> {
  if (!idTokenHint) return null;
  const state = await getOidcState(ctx);
  if (!state.config.endSessionEndpoint) return null;
  try {
    const endUrl = assertSafeExternalUrl(state.config.endSessionEndpoint);
    endUrl.searchParams.set('id_token_hint', idTokenHint);
    endUrl.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
    return endUrl.toString();
  } catch {
    return null;
  }
}
