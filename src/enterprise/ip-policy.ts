import net from 'node:net';
import type { DatabaseAdapter } from '../database/types.js';

export type IpRuleType = 'static_ip' | 'cidr';
export type VpnProtocol = 'ipsec_ikev2' | 'wireguard' | 'openvpn_s2s';
export type VpnEnforcementMode = 'allow_tunnel_traffic' | 'require_vpn_only' | 'monitor_only';

export interface IpPolicyRecord {
  policy_id: string;
  tenant_id: string;
  app_id: string | null;
  scope: string;
  rule_type?: IpRuleType;
  action: 'allow' | 'deny';
  cidr_rule: string;
  label: string | null;
  enabled: number;
  created_by: string;
  created_at: string;
}

export interface VpnConnectionRecord {
  vpn_id: string;
  tenant_id: string;
  name: string;
  protocol: VpnProtocol;
  remote_gateway_ip: string;
  local_gateway_ip: string | null;
  remote_subnets: string;
  enforcement_mode: VpnEnforcementMode;
  ike_cipher_suite: string;
  keepalive_seconds: number;
  pfs_enabled: number;
  psk_secret_id: string | null;
  status: 'active' | 'disabled';
  last_verified_at: string | null;
  last_check_result: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface IpEvalResult {
  allowed: boolean;
  reason: string;
  matchedRule?: string;
  matchedVpnId?: string;
  failClosed?: boolean;
}

function parseIpv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = (value << 8n) + BigInt(n);
  }
  return value;
}

function expandIpv6ToBigInt(ip: string): bigint | null {
  const lower = ip.toLowerCase();
  if (!lower.includes(':')) return null;
  const halves = lower.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];

  if (right.length > 0 && right[right.length - 1]!.includes('.')) {
    const v4 = parseIpv4ToBigInt(right.pop()!);
    if (v4 === null) return null;
    right.push(((v4 >> 16n) & 0xffffn).toString(16));
    right.push((v4 & 0xffffn).toString(16));
  }

  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;

  let value = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    value = (value << 16n) + BigInt(parseInt(g, 16));
  }
  return value;
}

export function normalizeIp(raw: string): string {
  let trimmed = raw.trim();
  if (!trimmed) return '';

  // Strip bracketed IPv6 e.g. "[2a09:bac5::1]:443" or "[::1]"
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx > 1) {
      trimmed = trimmed.slice(1, closeIdx);
    }
  } else if (net.isIP(trimmed) === 0) {
    // Strip optional ":port" from IPv4 addresses such as "203.0.113.10:51234"
    const ipv4Port = trimmed.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/);
    if (ipv4Port?.[1] && net.isIPv4(ipv4Port[1])) {
      trimmed = ipv4Port[1];
    }
  }

  // Strip optional IPv6 zone identifier (e.g. "fe80::1%eth0")
  const zoneIdx = trimmed.indexOf('%');
  if (zoneIdx > 0 && trimmed.includes(':')) {
    trimmed = trimmed.slice(0, zoneIdx);
  }

  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const tail = trimmed.slice(7);
    if (net.isIPv4(tail)) return tail;
  }
  return trimmed;
}

export function isValidStaticIp(rule: string): boolean {
  const trimmed = rule.trim();
  if (!trimmed || trimmed.includes('/')) return false;
  return net.isIP(trimmed) !== 0;
}

export function isValidCidrRange(rule: string): boolean {
  const trimmed = rule.trim();
  if (!trimmed || !trimmed.includes('/')) return false;
  const parts = trimmed.split('/');
  if (parts.length !== 2) return false;
  const [addr, maskStr] = parts;
  if (!addr || !maskStr || !/^\d{1,3}$/.test(maskStr)) return false;
  const mask = Number(maskStr);
  const ver = net.isIP(addr);
  if (ver === 4) return mask >= 0 && mask <= 32;
  if (ver === 6) return mask >= 0 && mask <= 128;
  return false;
}

export function isValidCidrOrIp(rule: string): boolean {
  return isValidStaticIp(rule) || isValidCidrRange(rule);
}

export function parseIpRuleInput(
  mode: string | undefined,
  raw: string
): { valid: true; ruleType: IpRuleType; normalized: string } | { valid: false; error: string } {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    return { valid: false, error: 'Enter a valid Static IP address or CIDR range.' };
  }
  if (mode === 'static_ip') {
    if (!isValidStaticIp(trimmed)) {
      return {
        valid: false,
        error: 'Enter a valid Static IPv4 or IPv6 address without a CIDR slash (e.g., 203.0.113.10 or 2001:db8::1).',
      };
    }
    return { valid: true, ruleType: 'static_ip', normalized: normalizeIp(trimmed) };
  }
  if (mode === 'cidr') {
    if (!isValidCidrRange(trimmed)) {
      return {
        valid: false,
        error: 'Enter a valid CIDR subnet range with mask (e.g., 10.0.0.0/8 or 2001:db8::/32).',
      };
    }
    return { valid: true, ruleType: 'cidr', normalized: trimmed };
  }
  if (isValidStaticIp(trimmed)) {
    return { valid: true, ruleType: 'static_ip', normalized: normalizeIp(trimmed) };
  }
  if (isValidCidrRange(trimmed)) {
    return { valid: true, ruleType: 'cidr', normalized: trimmed };
  }
  return {
    valid: false,
    error: 'Enter a valid Static IP (e.g., 203.0.113.10) or CIDR range (e.g., 10.0.0.0/8).',
  };
}

export function parseSubnetList(raw: string): { valid: boolean; entries: string[]; invalidEntry?: string } {
  const parts = String(raw || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return { valid: false, entries: [] };
  }
  for (const entry of parts) {
    if (!isValidCidrOrIp(entry)) {
      return { valid: false, entries: [], invalidEntry: entry };
    }
  }
  return { valid: true, entries: parts };
}

export function ipMatchesRule(rawIp: string, rawRule: string): boolean {
  const ip = normalizeIp(rawIp);
  const rule = rawRule.trim();
  const [addrPart, maskPart] = rule.split('/');
  if (!addrPart) return false;
  const addr = normalizeIp(addrPart);

  const ipVer = net.isIP(ip);
  const ruleVer = net.isIP(addr);
  if (ipVer === 0 || ruleVer === 0 || ipVer !== ruleVer) return false;

  if (ipVer === 4) {
    const ipVal = parseIpv4ToBigInt(ip);
    const ruleVal = parseIpv4ToBigInt(addr);
    if (ipVal === null || ruleVal === null) return false;
    const prefixLen = maskPart !== undefined ? Number(maskPart) : 32;
    if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > 32) return false;
    if (prefixLen === 0) return true;
    const shift = BigInt(32 - prefixLen);
    return (ipVal >> shift) === (ruleVal >> shift);
  }

  const ipVal = expandIpv6ToBigInt(ip);
  const ruleVal = expandIpv6ToBigInt(addr);
  if (ipVal === null || ruleVal === null) return false;
  const prefixLen = maskPart !== undefined ? Number(maskPart) : 128;
  if (!Number.isInteger(prefixLen) || prefixLen < 0 || prefixLen > 128) return false;
  if (prefixLen === 0) return true;
  const shift = BigInt(128 - prefixLen);
  return (ipVal >> shift) === (ruleVal >> shift);
}

export function ipMatchesVpn(clientIp: string, vpn: VpnConnectionRecord): boolean {
  if (ipMatchesRule(clientIp, vpn.remote_gateway_ip)) {
    return true;
  }
  const subnets = String(vpn.remote_subnets || '')
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return subnets.some((sub) => ipMatchesRule(clientIp, sub));
}

/**
 * Cached IP & Site-to-Site VPN Security Policy evaluator (Module 9 + Tenant Admin).
 * Supports tenant defaults + application exceptions with Static IPv4/IPv6, CIDR ranges,
 * and Site-to-Site VPN tunnel gateways/subnets.
 * Fails closed when policy evaluation errors.
 */
export class IpPolicyService {
  private readonly getDb: () => DatabaseAdapter;
  private cache = new Map<string, { loadedAt: number; rules: IpPolicyRecord[] }>();
  private vpnCache = new Map<string, { loadedAt: number; connections: VpnConnectionRecord[] }>();
  private readonly ttlMs = 30_000;

  constructor(getDb: () => DatabaseAdapter) {
    this.getDb = getDb;
  }

  public invalidateTenant(tenantId: string): void {
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${tenantId}:`)) this.cache.delete(key);
    }
    this.vpnCache.delete(tenantId);
  }

  public invalidateAll(): void {
    this.cache.clear();
    this.vpnCache.clear();
  }

  public getCacheSize(): number {
    return this.cache.size + this.vpnCache.size;
  }

  public async loadRules(tenantId: string, appId?: string | null): Promise<IpPolicyRecord[]> {
    const cacheKey = `${tenantId}:${appId || '*'}`;
    const hit = this.cache.get(cacheKey);
    if (hit && Date.now() - hit.loadedAt < this.ttlMs) {
      return hit.rules;
    }
    const db = this.getDb();
    const params: unknown[] = [tenantId];
    let sql = `SELECT policy_id, tenant_id, app_id, scope, rule_type, action, cidr_rule, label, enabled, created_by, created_at
                 FROM ${db.table('ip_policies')}
                WHERE tenant_id = ? AND enabled = 1`;
    if (appId) {
      sql += ` AND (scope = 'tenant' OR app_id = ?)`;
      params.push(appId);
    }
    sql += ` ORDER BY scope DESC, id ASC`;
    const res = await db.query<IpPolicyRecord>(sql, params);
    this.cache.set(cacheKey, { loadedAt: Date.now(), rules: res.rows });
    return res.rows;
  }

  public async loadActiveVpnConnections(tenantId: string): Promise<VpnConnectionRecord[]> {
    const hit = this.vpnCache.get(tenantId);
    if (hit && Date.now() - hit.loadedAt < this.ttlMs) {
      return hit.connections;
    }
    const db = this.getDb();
    const res = await db.query<VpnConnectionRecord>(
      `SELECT * FROM ${db.table('vpn_connections')} WHERE tenant_id = ? AND status = 'active' ORDER BY id ASC`,
      [tenantId]
    );
    this.vpnCache.set(tenantId, { loadedAt: Date.now(), connections: res.rows });
    return res.rows;
  }

  public async evaluate(tenantId: string, appId: string | null, clientIp: string): Promise<IpEvalResult> {
    const rawIp = String(clientIp || '').trim();
    const normalized = normalizeIp(rawIp);
    if (!normalized || net.isIP(normalized) === 0) {
      return {
        allowed: false,
        reason: `Invalid IP address format (${rawIp || 'empty'}). Provide a valid IPv4 or IPv6 address.`,
      };
    }
    try {
      const [rules, vpns] = await Promise.all([
        this.loadRules(tenantId, appId),
        this.loadActiveVpnConnections(tenantId),
      ]);

      const appRules = rules.filter((r) => r.scope === 'application' && r.app_id === appId);
      const tenantRules = rules.filter((r) => r.scope === 'tenant');

      // Explicit denies always take precedence within each scope
      for (const r of appRules) {
        if (r.action === 'deny' && ipMatchesRule(clientIp, r.cidr_rule)) {
          return {
            allowed: false,
            reason: `Blocked by application deny rule (${r.cidr_rule}).`,
            matchedRule: r.policy_id,
          };
        }
      }
      for (const r of tenantRules) {
        if (r.action === 'deny' && ipMatchesRule(clientIp, r.cidr_rule)) {
          return {
            allowed: false,
            reason: `Blocked by tenant deny rule (${r.cidr_rule}).`,
            matchedRule: r.policy_id,
          };
        }
      }

      // Enforce mandatory Site-to-Site VPN policies first if any require_vpn_only tunnel is active
      const mandatoryVpns = vpns.filter((v) => v.enforcement_mode === 'require_vpn_only');
      if (mandatoryVpns.length > 0) {
        const matchedVpn = mandatoryVpns.find((v) => ipMatchesVpn(clientIp, v)) ||
          vpns.find((v) => v.enforcement_mode === 'allow_tunnel_traffic' && ipMatchesVpn(clientIp, v));
        if (matchedVpn) {
          return {
            allowed: true,
            reason: `Allowed via active Site-to-Site VPN tunnel "${matchedVpn.name}" (${matchedVpn.protocol}).`,
            matchedVpnId: matchedVpn.vpn_id,
          };
        }
        return {
          allowed: false,
          reason: `Client IP (${clientIp}) rejected: active Site-to-Site VPN tunnel (${mandatoryVpns.map((v) => v.name).join(', ')}) required.`,
        };
      }

      const appAllows = appRules.filter((r) => r.action === 'allow');
      const tenantAllows = tenantRules.filter((r) => r.action === 'allow');
      const allAllows = [...appAllows, ...tenantAllows];
      const allowingVpns = vpns.filter((v) => v.enforcement_mode === 'allow_tunnel_traffic');

      if (allAllows.length === 0 && allowingVpns.length === 0) {
        return { allowed: true, reason: 'No active IP or Site-to-Site VPN restrictions configured for this tenant/application.' };
      }

      for (const r of allAllows) {
        if (ipMatchesRule(clientIp, r.cidr_rule)) {
          const kind = r.rule_type === 'static_ip' || !r.cidr_rule.includes('/') ? 'Static IP' : 'CIDR';
          return {
            allowed: true,
            reason: `Allowed by ${r.scope} ${kind} rule (${r.cidr_rule}).`,
            matchedRule: r.policy_id,
          };
        }
      }

      for (const vpn of allowingVpns) {
        if (ipMatchesVpn(clientIp, vpn)) {
          return {
            allowed: true,
            reason: `Allowed via active Site-to-Site VPN "${vpn.name}" (${vpn.protocol}).`,
            matchedVpnId: vpn.vpn_id,
          };
        }
      }

      return {
        allowed: false,
        reason: `Client IP (${clientIp}) is not in the permitted Static IP, CIDR, or Site-to-Site VPN allowlist.`,
      };
    } catch (err) {
      // Fail-closed invariant from PDF Section 14.2
      return {
        allowed: false,
        failClosed: true,
        reason: `IP/VPN policy evaluation unavailable (fail-closed): ${err instanceof Error ? err.message : 'error'}`,
      };
    }
  }
}
