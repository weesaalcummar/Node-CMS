export interface StructuredReleaseMetadata {
  version: string;
  releaseDate: string;
  releaseTitle: string;
  releaseType: 'Major Release' | 'Feature Release' | 'Maintenance & Security Update' | 'Hotfix';
  summary: string;
  newFeatures: string[];
  improvements: string[];
  bugFixes: string[];
  securityImprovements: string[];
  downloadSizeLabel: string;
  restartRequired: boolean;
  migrationRequired: boolean;
  cumulativeUpgradeSupported: boolean;
  requiresSequentialFrom?: string[];
}

const KNOWN_RELEASES: Record<string, StructuredReleaseMetadata> = {
  '1.1.5': {
    version: '1.1.5',
    releaseDate: '2026-12-27',
    releaseTitle: 'Enterprise Foundation Update',
    releaseType: 'Feature Release',
    summary: 'Automatic favicon conversion, compact administration sidebar, Super Admin route isolation, and hardened Identity, Communication, and Storage modules.',
    newFeatures: [
      'Automatic favicon conversion from JPG, JPEG, PNG, WEBP, ICO, and SVG into multi-size PNG icons (16–512 px).',
      'Communication Center transactional outbox, templates, consent suppression, quotas, and delivery webhooks.',
      'Checkpointed cloud storage migration with pause, resume, rollback, orphan detection, and reconciliation.',
    ],
    improvements: [
      'Compact administration sidebar spacing with 32 px parent rows, 30 px submenu rows, and 40 px mobile touch targets.',
      'Product-oriented Update Center with structured release notes and human-friendly progress tracking.',
    ],
    bugFixes: [
      'Fixed Super Admin form actions and HTMX endpoints to use canonical /super-admin routes.',
      'Fixed communication outbox schema column mapping and signed media delivery route access.',
    ],
    securityImprovements: [
      'Strict /super-admin route isolation blocking Tenant Admin direct access and retiring legacy write endpoints.',
      'Hardened OIDC identity linking by (issuer, sub) with Super Admin claim escalation protection.',
    ],
    downloadSizeLabel: '~18.0 MB',
    restartRequired: true,
    migrationRequired: false,
    cumulativeUpgradeSupported: true,
  },
  '1.1.4': {
    version: '1.1.4',
    releaseDate: '2026-12-27',
    releaseTitle: 'Version Consistency & Diagnostics Release',
    releaseType: 'Maintenance & Security Update',
    summary: 'Ensures admin views, footers, and Update Center diagnostics consistently reflect the running compiled CMS version.',
    newFeatures: ['Shared view context for consistent runtime version display across all admin panels.'],
    improvements: ['Diagnostic logs now include the active compiled release version.'],
    bugFixes: ['Fixed stale installation version badges after upgrades.'],
    securityImprovements: [],
    downloadSizeLabel: '~10.2 MB',
    restartRequired: true,
    migrationRequired: false,
    cumulativeUpgradeSupported: true,
  },
  '1.1.3': {
    version: '1.1.3',
    releaseDate: '2026-12-26',
    releaseTitle: 'Dependency & Update Reliability Hotfix',
    releaseType: 'Hotfix',
    summary: 'Resolves cross-platform dependency lockfile mismatches and improves Update Center error diagnostics.',
    newFeatures: [],
    improvements: ['Structured error reporting with collapsible technical diagnostics in the Update Center.'],
    bugFixes: ['Synchronized package lockfiles for deterministic production dependency installation.'],
    securityImprovements: ['Sanitized diagnostic logs to prevent credential or token exposure.'],
    downloadSizeLabel: '~10.0 MB',
    restartRequired: true,
    migrationRequired: false,
    cumulativeUpgradeSupported: true,
  },
  '1.1.2': {
    version: '1.1.2',
    releaseDate: '2026-12-26',
    releaseTitle: 'Navigation & Media Library Refinement',
    releaseType: 'Maintenance & Security Update',
    summary: 'Route-aware sidebar state persistence, isolated Module Center administration, and dedicated Media Library with layered metadata.',
    newFeatures: ['Automatic media metadata and SEO alt-text generation.'],
    improvements: ['Separated operational Media Library from system-level Media & Optimization settings.'],
    bugFixes: ['Fixed sidebar submenu collapse state across page refreshes and HTMX navigation.'],
    securityImprovements: [],
    downloadSizeLabel: '~10.0 MB',
    restartRequired: true,
    migrationRequired: false,
    cumulativeUpgradeSupported: true,
  },
  '1.1.1': {
    version: '1.1.1',
    releaseDate: '2026-12-25',
    releaseTitle: 'Portable Archive Extraction Hotfix',
    releaseType: 'Hotfix',
    summary: 'Replaces external tar CLI dependency with pure-Node streaming archive extraction for restricted hosting environments.',
    newFeatures: [],
    improvements: ['Pure-Node update extraction with zero external tar or git CLI requirement.'],
    bugFixes: ['Fixed spawn tar ENOENT errors during update staging.'],
    securityImprovements: ['Added archive path traversal, symlink, hardlink, and decompression-bomb protections.'],
    downloadSizeLabel: '~9.8 MB',
    restartRequired: true,
    migrationRequired: false,
    cumulativeUpgradeSupported: true,
  },
  '1.1.0': {
    version: '1.1.0',
    releaseDate: '2026-12-24',
    releaseTitle: 'Enterprise Routing, Public Website & Module Center',
    releaseType: 'Feature Release',
    summary: 'Introduces the public website landing page, SEO gateway, Module Center, and redesigned Update Center.',
    newFeatures: ['Public website landing page with SEO metadata, sitemap.xml, and robots.txt.', 'Collapsible Module Center.'],
    improvements: ['Separated public website routing from administration panels.'],
    bugFixes: ['Improved session restoration and tenant isolation.'],
    securityImprovements: ['Hardened CSRF and reverse-proxy origin diagnostics.'],
    downloadSizeLabel: '~9.8 MB',
    restartRequired: true,
    migrationRequired: false,
    cumulativeUpgradeSupported: true,
  },
  '1.0.0': {
    version: '1.0.0',
    releaseDate: '2026-12-20',
    releaseTitle: 'Initial Enterprise Release',
    releaseType: 'Major Release',
    summary: 'Initial release of BasketHunt Enterprise CMS with multi-tenant architecture, RBAC, and signed updates.',
    newFeatures: ['Multi-tenant CMS core, Update Security (Ed25519), and Installer Wizard.'],
    improvements: [],
    bugFixes: [],
    securityImprovements: ['Ed25519 package signature verification and scrypt authentication.'],
    downloadSizeLabel: '~9.5 MB',
    restartRequired: true,
    migrationRequired: false,
    cumulativeUpgradeSupported: true,
  },
};

export function getStructuredReleaseMetadata(
  version: string | null | undefined,
  opts?: { date?: string | null; fallbackNotes?: string | null; migrationRequired?: boolean; sizeLabel?: string }
): StructuredReleaseMetadata {
  const cleanVer = String(version || '').replace(/^v/i, '').trim();
  const known = KNOWN_RELEASES[cleanVer];
  if (known) {
    return {
      ...known,
      releaseDate: opts?.date ? opts.date.slice(0, 10) : known.releaseDate,
      migrationRequired: opts?.migrationRequired ?? known.migrationRequired,
      downloadSizeLabel: opts?.sizeLabel || known.downloadSizeLabel,
    };
  }
  const safeNotes = (opts?.fallbackNotes || '').replace(/chore\(production\):[^\n]*/gi, '').trim();
  return {
    version: cleanVer || 'Pending',
    releaseDate: opts?.date ? opts.date.slice(0, 10) : 'Available now',
    releaseTitle: cleanVer ? `BasketHunt CMS v${cleanVer} Update` : 'BasketHunt CMS Update',
    releaseType: 'Maintenance & Security Update',
    summary: safeNotes || 'Includes cumulative platform stability, compatibility, and security enhancements.',
    newFeatures: [],
    improvements: safeNotes ? [safeNotes] : ['Cumulative system reliability and compatibility updates.'],
    bugFixes: [],
    securityImprovements: [],
    downloadSizeLabel: opts?.sizeLabel || 'Available on download',
    restartRequired: true,
    migrationRequired: opts?.migrationRequired ?? false,
    cumulativeUpgradeSupported: true,
  };
}
