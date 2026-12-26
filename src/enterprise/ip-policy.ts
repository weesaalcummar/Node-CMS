import net from 'node:net';
import type { DatabaseAdapter } from '../database/types.js';

export interface IpPolicyRecord {
  policy_id: string;
  tenant_id: string;
  app_id: string | null;
  scope: string;
  action: 'allow' | 'deny';
  cidr_rule: string;
  label: string | null;
  enabled: number;
  created_by: string;
  created_at: string;
}

export interface IpEvalResult {
  allowed: boolean;
  reason: string;
  matchedRule?: string;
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

  // Handle IPv4-mapped IPv6 addresses like ::ffff:192.0.2.1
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
  const trimmed = raw.trim();
  // Strip IPv4-mapped prefix for matching simplicity
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const tail = trimmed.slice(7);
    if (net.isIPv4(tail)) return tail;
  }
  return trimmed;
}

export function isValidCidrOrIp(rule: string): boolean {
  const trimmed = rule.trim();
  if (!trimmed) return false;
  if (!trimmed.includes('/')) {
    return net.isIP(trimmed) !== 0;
  }
  const [addr, maskStr] = trimmed.split('/');
  if (!addr || !maskStr || !/^\d{1,3}$/.test(maskStr)) return false;
  const mask = Number(maskStr);
  const ver = net.isIP(addr);
  if (ver === 4) return mask >= 0 && mask <= 32;
  if (ver === 6) return mask >= 0 && mask <= 128;
  return false;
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

/**
 * Cached IP Security Policy evaluator (Module 9).
 * Supports tenant-wide defaults + application exceptions with IPv4/IPv6/CIDR.
 * Fails closed when policy evaluation errors.
 */
export class IpPolicyService {
  private readonly getDb: () => DatabaseAdapter;
  private cache = new Map<string, { loadedAt: number; rules: IpPolicyRecord[] }>();
  private readonly ttlMs = 30_000;

  constructor(getDb: () => DatabaseAdapter) {
    this.getDb = getDb;
  }

  public invalidateTenant(tenantId: string): void {
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${tenantId}:`)) this.cache.delete(key);
    }
  }

  public invalidateAll(): void {
    this.cache.clear();
  }

  public getCacheSize(): number {
    return this.cache.size;
  }

  public async loadRules(tenantId: string, appId?: string | null): Promise<IpPolicyRecord[]> {
    const cacheKey = `${tenantId}:${appId || '*'}`;
    const hit = this.cache.get(cacheKey);
    if (hit && Date.now() - hit.loadedAt < this.ttlMs) {
      return hit.rules;
    }
    const db = this.getDb();
    const params: unknown[] = [tenantId];
    let sql = `SELECT policy_id, tenant_id, app_id, scope, action, cidr_rule, label, enabled, created_by, created_at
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

  public async evaluate(tenantId: string, appId: string | null, clientIp: string): Promise<IpEvalResult> {
    try {
      const rules = await this.loadRules(tenantId, appId);
      if (rules.length === 0) {
        return { allowed: true, reason: 'No active IP restrictions configured for this tenant/application.' };
      }

      const appRules = rules.filter((r) => r.scope === 'application' && r.app_id === appId);
      const tenantRules = rules.filter((r) => r.scope === 'tenant');

      // Explicit denies take precedence within each scope
      for (const r of appRules) {
        if (r.action === 'deny' && ipMatchesRule(clientIp, r.cidr_rule)) {
          return { allowed: false, reason: `Blocked by application deny rule (${r.cidr_rule}).`, matchedRule: r.policy_id };
        }
      }
      for (const r of tenantRules) {
        if (r.action === 'deny' && ipMatchesRule(clientIp, r.cidr_rule)) {
          return { allowed: false, reason: `Blocked by tenant deny rule (${r.cidr_rule}).`, matchedRule: r.policy_id };
        }
      }

      const appAllows = appRules.filter((r) => r.action === 'allow');
      const tenantAllows = tenantRules.filter((r) => r.action === 'allow');
      const allAllows = [...appAllows, ...tenantAllows];

      if (allAllows.length === 0) {
        return { allowed: true, reason: 'No allowlist restriction active; request did not match any deny rule.' };
      }

      for (const r of allAllows) {
        if (ipMatchesRule(clientIp, r.cidr_rule)) {
          return { allowed: true, reason: `Allowed by ${r.scope} allowlist rule (${r.cidr_rule}).`, matchedRule: r.policy_id };
        }
      }

      return {
        allowed: false,
        reason: `Client IP (${clientIp}) is not in the permitted allowlist.`,
      };
    } catch (err) {
      // Fail-closed invariant from PDF Section 14.2
      return {
        allowed: false,
        failClosed: true,
        reason: `IP policy evaluation unavailable (fail-closed): ${err instanceof Error ? err.message : 'error'}`,
      };
    }
  }
}
