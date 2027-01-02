import type { MigrationDefinition } from './migrations.js';
import { initialSchemaMigration } from '../../migrations/0001_initial_schema.js';
import { enterpriseCmsSchemaMigration } from '../../migrations/0002_enterprise_cms_schema.js';
import { tenantIsolationAndBrandingMigration } from '../../migrations/0003_tenant_isolation_and_branding.js';
import { directoryStorageCommMigration } from '../../migrations/0004_directory_storage_comm_providers.js';
import { enterpriseRbacSamlIsolationMigration } from '../../migrations/0005_enterprise_rbac_saml_tenant_isolation.js';
import { centralMediaManagementMigration } from '../../migrations/0006_central_media_management.js';
import { vpnIpSecurityAndHealthMigration } from '../../migrations/0007_vpn_ip_security_and_health.js';
import { updateTrustAndTenantProfileMigration } from '../../migrations/0008_update_trust_and_tenant_profile.js';
import { commOutboxIdempotencyAndStorageConfigsMigration } from '../../migrations/0009_comm_outbox_idempotency_and_storage_configs.js';
import { phase2bIndexesAndPerfMigration } from '../../migrations/0010_phase2b_indexes_and_perf.js';
import { pluginCenterFoundationMigration } from '../../migrations/0011_plugin_center_foundation.js';
import { pluginHardeningMigration } from '../../migrations/0012_plugin_hardening.js';
import { auditEventCreatedIndexMigration } from '../../migrations/0013_audit_event_created_index.js';
import { dashboardWidgetPreferencesMigration } from '../../migrations/0014_dashboard_widget_preferences.js';

export const ALL_CMS_MIGRATIONS: MigrationDefinition[] = [
  initialSchemaMigration,
  enterpriseCmsSchemaMigration,
  tenantIsolationAndBrandingMigration,
  directoryStorageCommMigration,
  enterpriseRbacSamlIsolationMigration,
  centralMediaManagementMigration,
  vpnIpSecurityAndHealthMigration,
  updateTrustAndTenantProfileMigration,
  commOutboxIdempotencyAndStorageConfigsMigration,
  phase2bIndexesAndPerfMigration,
  pluginCenterFoundationMigration,
  pluginHardeningMigration,
  auditEventCreatedIndexMigration,
  dashboardWidgetPreferencesMigration,
];

export const RUNTIME_ADDITIVE_MIGRATIONS: MigrationDefinition[] = [
  enterpriseCmsSchemaMigration,
  tenantIsolationAndBrandingMigration,
  directoryStorageCommMigration,
  enterpriseRbacSamlIsolationMigration,
  centralMediaManagementMigration,
  vpnIpSecurityAndHealthMigration,
  updateTrustAndTenantProfileMigration,
  commOutboxIdempotencyAndStorageConfigsMigration,
  phase2bIndexesAndPerfMigration,
  pluginCenterFoundationMigration,
  pluginHardeningMigration,
  auditEventCreatedIndexMigration,
  dashboardWidgetPreferencesMigration,
];
