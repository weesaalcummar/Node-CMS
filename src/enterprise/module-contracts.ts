export type ModuleStatus =
  | 'local_active'
  | 'central_connected'
  | 'testing'
  | 'migration_required'
  | 'verified'
  | 'degraded'
  | 'failed'
  | 'removal_locked'
  | 'detached'
  | 'removed';

export interface DetachableModuleSpec {
  moduleKey: string;
  moduleNumber: number;
  name: string;
  shortName: string;
  description: string;
  contractVersion: string;
  routeSlug: string;
  defaultCentralCandidate: string;
  removalPrerequisites: string[];
  failureBehavior: string;
  supportsCentralInSingleTenant: boolean;
}

export const MODULE_STATUS_LABELS: Record<string, { label: string; tone: string }> = {
  local_active: { label: 'Local Active', tone: 'blue' },
  central_connected: { label: 'Central Connected', tone: 'green' },
  testing: { label: 'Testing', tone: 'amber' },
  migration_required: { label: 'Migration Required', tone: 'amber' },
  verified: { label: 'Verified', tone: 'green' },
  degraded: { label: 'Degraded', tone: 'amber' },
  failed: { label: 'Failed', tone: 'red' },
  removal_locked: { label: 'Removal Locked', tone: 'slate' },
  detached: { label: 'Detached', tone: 'slate' },
  removed: { label: 'Removed', tone: 'slate' },
  not_configured: { label: 'Not Configured', tone: 'slate' },
};

/**
 * Exact 9 detachable local-to-central modules defined in the
 * BasketHunt Enterprise CMS Functional Specification (Sections 5–14).
 */
export const DETACHABLE_MODULE_SPECS: DetachableModuleSpec[] = [
  {
    moduleKey: 'identity',
    moduleNumber: 1,
    name: 'Accounts & OIDC Identity',
    shortName: 'Identity',
    description: 'Local user directory, authentication, sessions, and role mapping with future Central Accounts/OIDC replacement.',
    contractVersion: '1.0.0',
    routeSlug: 'identity',
    defaultCentralCandidate: 'BasketHunt Central Accounts (OIDC)',
    removalPrerequisites: [
      'Central Accounts & OIDC configured and verified',
      'Callback, token validation, role mapping, and revocation tested',
      'Emergency Super Admin recovery path tested and preserved',
    ],
    failureBehavior: 'Retain local identity; fail closed on invalid tokens.',
    supportsCentralInSingleTenant: true,
  },
  {
    moduleKey: 'tenants',
    moduleNumber: 2,
    name: 'Tenant Management',
    shortName: 'Tenants',
    description: 'Organization directory, lifecycle (suspend/reactivate/retire), and idempotent Central tenant sync in multi-tenant mode.',
    contractVersion: '1.0.0',
    routeSlug: 'tenants',
    defaultCentralCandidate: 'BasketHunt Central Tenant Service',
    removalPrerequisites: [
      'Operating mode transitioned to Multi-Tenant Mode',
      'Central Tenant Management connected and verified',
      'All stable tenant IDs reconciled with zero conflicts',
    ],
    failureBehavior: 'Tenant isolation core remains permanent; Central connection unavailable in single-tenant mode.',
    supportsCentralInSingleTenant: false,
  },
  {
    moduleKey: 'storage',
    moduleNumber: 3,
    name: 'Storage Management',
    shortName: 'Storage',
    description: 'Unified file/media storage with tenant/app metadata, SHA-256 checksums, protected delivery, and single cloud provider option.',
    contractVersion: '1.0.0',
    routeSlug: 'storage',
    defaultCentralCandidate: 'S3 / Cloudflare R2 / Backblaze B2',
    removalPrerequisites: [
      'One installation-wide cloud provider configured and tested',
      'Object counts, sizes, checksums, and protected reads verified',
      'Local originals preserved until migration report passes',
    ],
    failureBehavior: 'Retain local originals; deny private files if auth fails.',
    supportsCentralInSingleTenant: true,
  },
  {
    moduleKey: 'search',
    moduleNumber: 4,
    name: 'Universal Search & Indexing',
    shortName: 'Search',
    description: 'Provider-independent search/index/rebuild interface with strict tenant and permission filtering.',
    contractVersion: '1.0.0',
    routeSlug: 'search',
    defaultCentralCandidate: 'OpenSearch (replaceable with Algolia)',
    removalPrerequisites: [
      'Central search provider verified with query and index tests',
      'Tenant and permission filtering validated across indexes',
      'Full index rebuild verified without missing records',
    ],
    failureBehavior: 'Degraded search notice; private data never leaks to public scope.',
    supportsCentralInSingleTenant: true,
  },
  {
    moduleKey: 'media',
    moduleNumber: 5,
    name: 'Media Optimization & Conversion',
    shortName: 'Media',
    description: 'Local image derivative metadata with original fallback. Video transcoding is NEVER performed locally (Central 360p/480p/720p).',
    contractVersion: '1.0.0',
    routeSlug: 'media',
    defaultCentralCandidate: 'Central Media Processing Service (360p/480p/720p)',
    removalPrerequisites: [
      'Central media processor verified and reachable',
      '360p/480p/720p derivative outputs verified accessible',
      'Original asset fallback confirmed on processing failure',
    ],
    failureBehavior: 'Always preserve and serve original uploaded image/video.',
    supportsCentralInSingleTenant: true,
  },
  {
    moduleKey: 'quota',
    moduleNumber: 6,
    name: 'Quota Management & Usage Metering',
    shortName: 'Quotas',
    description: 'Feature entitlements, quota limits, and idempotent usage metering. Local mode defaults to unlimited.',
    contractVersion: '1.0.0',
    routeSlug: 'quota',
    defaultCentralCandidate: 'OpenMeter / Central Entitlements',
    removalPrerequisites: [
      'Central metering & entitlement provider verified',
      'Idempotent usage counters reconciled for active period',
      'Exhaustion behavior (block/throttle/queue/overage) verified',
    ],
    failureBehavior: 'Local mode unlimited; Central metered checks enforce server-side.',
    supportsCentralInSingleTenant: true,
  },
  {
    moduleKey: 'analytics',
    moduleNumber: 7,
    name: 'Universal Analytics',
    shortName: 'Analytics',
    description: 'Standard product/usage event analytics kept strictly separate from authoritative immutable Audit Logs.',
    contractVersion: '1.0.0',
    routeSlug: 'analytics',
    defaultCentralCandidate: 'ClickHouse (Apache Pinot candidate)',
    removalPrerequisites: [
      'Central analytics ingestion verified and benchmarked',
      'Event schema & tenant minimization checks passed',
      'Audit Trail confirmed independent of analytics availability',
    ],
    failureBehavior: 'Buffer non-critical analytics events without blocking requests.',
    supportsCentralInSingleTenant: true,
  },
  {
    moduleKey: 'communication',
    moduleNumber: 8,
    name: 'Communication Center',
    shortName: 'Comms',
    description: 'Four independent channels (Email, SMS, WhatsApp, Voice) with delivery logs, retries, suppression, and idempotency.',
    contractVersion: '1.0.0',
    routeSlug: 'communication',
    defaultCentralCandidate: 'Central Communication Services',
    removalPrerequisites: [
      'Email channel verified on Central provider',
      'SMS channel verified on Central provider',
      'WhatsApp channel verified on Central provider',
      'Voice channel verified on Central provider',
    ],
    failureBehavior: 'Master local engine stays locked until all 4 channels migrate.',
    supportsCentralInSingleTenant: true,
  },
  {
    moduleKey: 'ip-security',
    moduleNumber: 9,
    name: 'Application IP Security',
    shortName: 'IP Security',
    description: 'Tenant-wide defaults and app-specific IPv4/IPv6/CIDR policies with caching, invalidation, and fail-closed protection.',
    contractVersion: '1.0.0',
    routeSlug: 'ip-security',
    defaultCentralCandidate: 'Central IP Security Engine',
    removalPrerequisites: [
      'Central IP security engine verified and synchronized',
      'Tenant policies & app exceptions migrated and tested',
      'Fail-closed enforcement confirmed on protected routes',
    ],
    failureBehavior: 'FAIL CLOSED for all protected HTML, APIs, and private files.',
    supportsCentralInSingleTenant: true,
  },
];

export const DETACHABLE_MODULE_MAP = new Map(DETACHABLE_MODULE_SPECS.map((m) => [m.moduleKey, m]));
