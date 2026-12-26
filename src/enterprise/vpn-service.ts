import crypto from 'node:crypto';
import type { AppContext } from '../core/app-context.js';
import {
  isValidStaticIp,
  parseSubnetList,
  type VpnConnectionRecord,
  type VpnEnforcementMode,
  type VpnProtocol,
} from './ip-policy.js';

const VALID_PROTOCOLS = new Set<VpnProtocol>(['ipsec_ikev2', 'wireguard', 'openvpn_s2s']);
const VALID_MODES = new Set<VpnEnforcementMode>(['allow_tunnel_traffic', 'require_vpn_only', 'monitor_only']);
const DEFAULT_CIPHERS: Record<VpnProtocol, string> = {
  ipsec_ikev2: 'AES-256-GCM / SHA-256 / DH14',
  wireguard: 'ChaCha20-Poly1305 / Curve25519',
  openvpn_s2s: 'AES-256-GCM / TLS 1.3',
};

export interface CreateVpnInput {
  tenantId: string;
  actorEmail: string;
  name: string;
  protocol: string;
  remoteGatewayIp: string;
  localGatewayIp?: string;
  remoteSubnets: string;
  enforcementMode: string;
  ikeCipherSuite?: string;
  keepaliveSeconds?: number;
  pfsEnabled: boolean;
  pskOrPrivateKey?: string;
}

export async function listTenantVpnConnections(
  ctx: AppContext,
  tenantId: string
): Promise<VpnConnectionRecord[]> {
  const db = ctx.dbManager.get();
  const res = await db.query<VpnConnectionRecord>(
    `SELECT * FROM ${db.table('vpn_connections')} WHERE tenant_id = ? ORDER BY id DESC`,
    [tenantId]
  );
  return res.rows;
}

export async function createTenantVpnConnection(
  ctx: AppContext,
  input: CreateVpnInput
): Promise<{ ok: true; vpnId: string; name: string } | { ok: false; error: string }> {
  const name = String(input.name || '').trim();
  if (name.length < 2 || name.length > 120) {
    return { ok: false, error: 'VPN tunnel name must be between 2 and 120 characters.' };
  }

  const protocol: VpnProtocol = VALID_PROTOCOLS.has(input.protocol as VpnProtocol)
    ? (input.protocol as VpnProtocol)
    : 'ipsec_ikev2';

  const remoteGw = String(input.remoteGatewayIp || '').trim();
  if (!isValidStaticIp(remoteGw)) {
    return { ok: false, error: 'Remote Gateway IP must be a valid static IPv4 or IPv6 peer address.' };
  }

  const localGw = String(input.localGatewayIp || '').trim();
  if (localGw && !isValidStaticIp(localGw)) {
    return { ok: false, error: 'Local Endpoint IP must be a valid static IPv4 or IPv6 address (or leave blank).' };
  }

  const parsedSubnets = parseSubnetList(input.remoteSubnets);
  if (!parsedSubnets.valid) {
    return {
      ok: false,
      error: parsedSubnets.invalidEntry
        ? `Invalid remote tunnel subnet or static IP: "${parsedSubnets.invalidEntry}".`
        : 'Provide at least one remote subnet CIDR or static IP (e.g., 10.20.0.0/16).',
    };
  }

  const enforcementMode: VpnEnforcementMode = VALID_MODES.has(input.enforcementMode as VpnEnforcementMode)
    ? (input.enforcementMode as VpnEnforcementMode)
    : 'allow_tunnel_traffic';

  const rawKeepalive = Number(input.keepaliveSeconds ?? 25);
  const keepaliveSeconds = Number.isFinite(rawKeepalive)
    ? Math.min(300, Math.max(5, Math.round(rawKeepalive)))
    : 25;

  const cipherSuite = String(input.ikeCipherSuite || '').trim().slice(0, 96) || DEFAULT_CIPHERS[protocol];
  const vpnId = `vpn_${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();

  let pskSecretId: string | null = null;
  const rawSecret = String(input.pskOrPrivateKey || '').trim();
  if (rawSecret) {
    if (rawSecret.length < 8) {
      return { ok: false, error: 'Pre-shared key / WireGuard key must be at least 8 characters.' };
    }
    pskSecretId = await ctx.vault.store({
      name: `vpn:${input.tenantId}:${vpnId}:psk`,
      value: rawSecret,
      scope: 'tenant_vpn',
      providerTag: protocol,
      actorEmail: input.actorEmail,
    });
  }

  const db = ctx.dbManager.get();
  await db.query(
    `INSERT INTO ${db.table('vpn_connections')}
      (vpn_id, tenant_id, name, protocol, remote_gateway_ip, local_gateway_ip, remote_subnets,
       enforcement_mode, ike_cipher_suite, keepalive_seconds, pfs_enabled, psk_secret_id,
       status, last_verified_at, last_check_result, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, 'Configured — pending verification', ?, ?, ?)`,
    [
      vpnId,
      input.tenantId,
      name,
      protocol,
      remoteGw,
      localGw || null,
      parsedSubnets.entries.join(', '),
      enforcementMode,
      cipherSuite,
      keepaliveSeconds,
      input.pfsEnabled ? 1 : 0,
      pskSecretId,
      input.actorEmail,
      now,
      now,
    ]
  );

  ctx.ipPolicy.invalidateTenant(input.tenantId);
  return { ok: true, vpnId, name };
}

export async function verifyTenantVpnConnection(
  ctx: AppContext,
  vpnId: string,
  tenantId: string
): Promise<{ ok: boolean; summary: string }> {
  const db = ctx.dbManager.get();
  const res = await db.query<VpnConnectionRecord>(
    `SELECT * FROM ${db.table('vpn_connections')} WHERE vpn_id = ? AND tenant_id = ? LIMIT 1`,
    [vpnId, tenantId]
  );
  const vpn = res.rows[0];
  if (!vpn) {
    return { ok: false, summary: 'VPN tunnel record not found inside active tenant scope.' };
  }

  const issues: string[] = [];
  if (!isValidStaticIp(vpn.remote_gateway_ip)) {
    issues.push('Invalid remote peer IP');
  }
  const parsedSubnets = parseSubnetList(vpn.remote_subnets);
  if (!parsedSubnets.valid) {
    issues.push('Invalid remote subnet list');
  }
  let keyStatus = 'No pre-shared key stored';
  if (vpn.psk_secret_id) {
    const keyPlain = await ctx.vault.getPlaintextForService(vpn.psk_secret_id);
    if (!keyPlain || keyPlain.length < 8) {
      issues.push('Vault secret unavailable or revoked');
    } else {
      keyStatus = 'Vault AES-256-GCM key verified';
    }
  } else {
    issues.push('Missing tunnel PSK / peer key in Secrets Vault');
  }

  const now = new Date().toISOString();
  const passed = issues.length === 0;
  const summary = passed
    ? `Verified ${vpn.protocol.toUpperCase()} policy (${vpn.remote_gateway_ip} -> ${parsedSubnets.entries.length} subnet(s), ${keyStatus}, DPD ${vpn.keepalive_seconds}s)`
    : `Verification issues: ${issues.join('; ')}`;

  await db.query(
    `UPDATE ${db.table('vpn_connections')}
        SET last_verified_at = ?, last_check_result = ?, updated_at = ?
      WHERE vpn_id = ? AND tenant_id = ?`,
    [now, summary.slice(0, 250), now, vpnId, tenantId]
  );
  ctx.ipPolicy.invalidateTenant(tenantId);
  return { ok: passed, summary };
}

export async function toggleTenantVpnConnection(
  ctx: AppContext,
  vpnId: string,
  tenantId: string
): Promise<'active' | 'disabled' | null> {
  const db = ctx.dbManager.get();
  const res = await db.query<{ status: string }>(
    `SELECT status FROM ${db.table('vpn_connections')} WHERE vpn_id = ? AND tenant_id = ? LIMIT 1`,
    [vpnId, tenantId]
  );
  const row = res.rows[0];
  if (!row) return null;
  const next: 'active' | 'disabled' = row.status === 'active' ? 'disabled' : 'active';
  await db.query(
    `UPDATE ${db.table('vpn_connections')} SET status = ?, updated_at = ? WHERE vpn_id = ? AND tenant_id = ?`,
    [next, new Date().toISOString(), vpnId, tenantId]
  );
  ctx.ipPolicy.invalidateTenant(tenantId);
  return next;
}

export async function deleteTenantVpnConnection(
  ctx: AppContext,
  vpnId: string,
  tenantId: string
): Promise<boolean> {
  const db = ctx.dbManager.get();
  const res = await db.query<{ psk_secret_id: string | null }>(
    `SELECT psk_secret_id FROM ${db.table('vpn_connections')} WHERE vpn_id = ? AND tenant_id = ? LIMIT 1`,
    [vpnId, tenantId]
  );
  const row = res.rows[0];
  if (!row) return false;
  if (row.psk_secret_id) {
    await ctx.vault.revoke(row.psk_secret_id).catch(() => {});
  }
  await db.query(
    `DELETE FROM ${db.table('vpn_connections')} WHERE vpn_id = ? AND tenant_id = ?`,
    [vpnId, tenantId]
  );
  ctx.ipPolicy.invalidateTenant(tenantId);
  return true;
}
