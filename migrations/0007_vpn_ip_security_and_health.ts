import type { MigrationDefinition } from '../src/database/migrations.js';
import type { DatabaseAdapter } from '../src/database/types.js';
import { computeMigrationChecksum } from '../src/database/migrations.js';

async function tableHasColumn(db: DatabaseAdapter, tableName: string, colName: string): Promise<boolean> {
  const fullTable = db.table(tableName);
  if (db.driver === 'mariadb') {
    const res = await db.query<{ Field: string }>(`SHOW COLUMNS FROM \`${fullTable}\` LIKE ?`, [colName]);
    return res.rows.length > 0;
  }
  const res = await db.query<{ name: string }>(`PRAGMA table_info("${fullTable}")`);
  return res.rows.some((r) => r.name === colName);
}

/**
 * Migration 0007:
 * - Adds `rule_type` ('static_ip' | 'cidr') to `ip_policies` so static IPs and CIDR ranges are cleanly distinguished.
 * - Creates tenant-isolated `vpn_connections` table for Site-to-Site VPN gateway & subnet security configuration.
 */
export const vpnIpSecurityAndHealthMigration: MigrationDefinition = {
  id: '0007_vpn_ip_security_and_health',
  description: 'Add rule_type to ip_policies and create tenant-scoped vpn_connections table for Site-to-Site VPN security',
  checksum: computeMigrationChecksum('baskethunt-cms-0007-vpn-ip-security-v1.0.0'),
  reversible: false,
  async up(db) {
    const t = (name: string) => db.table(name);

    if (!(await tableHasColumn(db, 'ip_policies', 'rule_type'))) {
      if (db.driver === 'mariadb') {
        await db.executeDdl(
          `ALTER TABLE \`${t('ip_policies')}\` ADD COLUMN \`rule_type\` VARCHAR(24) NOT NULL DEFAULT 'cidr'`
        );
      } else {
        await db.executeDdl(
          `ALTER TABLE "${t('ip_policies')}" ADD COLUMN "rule_type" TEXT NOT NULL DEFAULT 'cidr'`
        );
      }
      // Infer static_ip for any existing rule without '/'
      await db.query(
        `UPDATE ${t('ip_policies')} SET rule_type = 'static_ip' WHERE cidr_rule NOT LIKE '%/%'`
      );
    }

    if (db.driver === 'mariadb') {
      await db.executeDdl(
        `CREATE TABLE IF NOT EXISTS \`${t('vpn_connections')}\` (
          id INT AUTO_INCREMENT PRIMARY KEY,
          vpn_id VARCHAR(64) NOT NULL UNIQUE,
          tenant_id VARCHAR(64) NOT NULL,
          name VARCHAR(120) NOT NULL,
          protocol VARCHAR(32) NOT NULL DEFAULT 'ipsec_ikev2',
          remote_gateway_ip VARCHAR(128) NOT NULL,
          local_gateway_ip VARCHAR(128) NULL,
          remote_subnets TEXT NOT NULL,
          enforcement_mode VARCHAR(32) NOT NULL DEFAULT 'allow_tunnel_traffic',
          ike_cipher_suite VARCHAR(96) NOT NULL DEFAULT 'AES-256-GCM / SHA-256 / DH14',
          keepalive_seconds INT NOT NULL DEFAULT 25,
          pfs_enabled TINYINT(1) NOT NULL DEFAULT 1,
          psk_secret_id VARCHAR(64) NULL,
          status VARCHAR(24) NOT NULL DEFAULT 'active',
          last_verified_at VARCHAR(40) NULL,
          last_check_result VARCHAR(255) NULL,
          created_by VARCHAR(190) NOT NULL,
          created_at VARCHAR(40) NOT NULL,
          updated_at VARCHAR(40) NOT NULL,
          INDEX idx_vpn_tenant_status (tenant_id, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
      );
    } else {
      await db.executeDdl(
        `CREATE TABLE IF NOT EXISTS "${t('vpn_connections')}" (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          vpn_id TEXT NOT NULL UNIQUE,
          tenant_id TEXT NOT NULL,
          name TEXT NOT NULL,
          protocol TEXT NOT NULL DEFAULT 'ipsec_ikev2',
          remote_gateway_ip TEXT NOT NULL,
          local_gateway_ip TEXT,
          remote_subnets TEXT NOT NULL,
          enforcement_mode TEXT NOT NULL DEFAULT 'allow_tunnel_traffic',
          ike_cipher_suite TEXT NOT NULL DEFAULT 'AES-256-GCM / SHA-256 / DH14',
          keepalive_seconds INTEGER NOT NULL DEFAULT 25,
          pfs_enabled INTEGER NOT NULL DEFAULT 1,
          psk_secret_id TEXT,
          status TEXT NOT NULL DEFAULT 'active',
          last_verified_at TEXT,
          last_check_result TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`
      );
      await db.executeDdl(
        `CREATE INDEX IF NOT EXISTS "idx_vpn_tenant_status" ON "${t('vpn_connections')}" (tenant_id, status)`
      );
    }
  },
};
