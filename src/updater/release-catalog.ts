import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';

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
  downloadSizeBytes?: number;
  restartRequired: boolean;
  migrationRequired: boolean;
  minCompatibleVersion: string;
  cumulativeUpgradeSupported: boolean;
  requiresSequentialFrom?: string[];
  metadataSource: 'release-metadata.json' | 'changelog' | 'unknown';
}

/**
 * Parses structured release entries dynamically from CHANGELOG.md when release-metadata.json
 * is not present for an un-staged remote version.
 */
function parseChangelogSection(changelogText: string, cleanVer: string): Partial<StructuredReleaseMetadata> | null {
  const escaped = cleanVer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerRe = new RegExp(`^##\\s+\\[?v?${escaped}\\]?(?:\\s*[—–-]\\s*(.+?))?(?:\\s*\\((\\d{4}-\\d{2}-\\d{2})\\))?\\s*$`, 'im');
  const m = headerRe.exec(changelogText);
  if (!m) return null;

  const startIdx = m.index + m[0].length;
  const rest = changelogText.slice(startIdx);
  const nextHeading = rest.search(/^##\s+/m);
  const body = (nextHeading >= 0 ? rest.slice(0, nextHeading) : rest).trim();

  const bullets = body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[-*]\s+/.test(l))
    .map((l) => l.replace(/^[-*]\s+/, '').trim());

  const newFeatures = bullets.filter((b) => /\b(add|new|support|implement|introduce|convert)\b/i.test(b));
  const securityImprovements = bullets.filter((b) => /\b(security|oidc|csrf|rbac|lock|isolat|signed|hmac|encrypt)\b/i.test(b));
  const bugFixes = bullets.filter((b) => /\b(fix|resolve|repair|prevent|correct)\b/i.test(b));
  const improvements = bullets.filter(
    (b) => !newFeatures.includes(b) && !securityImprovements.includes(b) && !bugFixes.includes(b)
  );

  return {
    releaseTitle: m[1]?.trim() || `BasketHunt CMS v${cleanVer}`,
    releaseDate: m[2]?.trim() || '',
    summary: bullets[0] || `BasketHunt CMS v${cleanVer} release.`,
    newFeatures,
    improvements,
    bugFixes,
    securityImprovements,
    metadataSource: 'changelog',
  };
}

export function loadReleaseMetadataFromDisk(
  appRoot: string,
  version: string,
  releasesRoot?: string
): Partial<StructuredReleaseMetadata> | null {
  const cleanVer = version.replace(/^v/i, '').trim();
  const candidates = [
    releasesRoot ? path.join(releasesRoot, cleanVer, 'release-metadata.json') : '',
    path.join(appRoot, 'releases', cleanVer, 'release-metadata.json'),
    path.join(appRoot, 'release-metadata.json'),
  ].filter(Boolean);

  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StructuredReleaseMetadata>;
      if (parsed.version && parsed.version.replace(/^v/i, '') === cleanVer) {
        return { ...parsed, metadataSource: 'release-metadata.json' };
      }
    } catch {
      // ignore malformed
    }
  }

  const changelogPath = path.join(appRoot, 'docs', 'CHANGELOG.md');
  if (fs.existsSync(changelogPath)) {
    try {
      const text = fs.readFileSync(changelogPath, 'utf8');
      return parseChangelogSection(text, cleanVer);
    } catch {
      // ignore
    }
  }
  return null;
}

export function isReleaseCompatibleWithInstalled(
  meta: StructuredReleaseMetadata,
  installedVersion: string
): { compatible: boolean; reason?: string } {
  const inst = semver.valid(installedVersion);
  const target = semver.valid(meta.version);
  if (!inst || !target) {
    return { compatible: false, reason: 'Missing or invalid semantic version.' };
  }
  if (semver.lte(target, inst)) {
    return { compatible: false, reason: `Target v${target} is not newer than installed v${inst}.` };
  }
  if (meta.minCompatibleVersion && semver.valid(meta.minCompatibleVersion) && semver.lt(inst, meta.minCompatibleVersion)) {
    return {
      compatible: false,
      reason: `Requires at least v${meta.minCompatibleVersion} before installing v${target}.`,
    };
  }
  if (meta.requiresSequentialFrom?.length && !meta.requiresSequentialFrom.includes(inst)) {
    return { compatible: false, reason: 'Install the prerequisite release first.' };
  }
  if (meta.metadataSource === 'release-metadata.json' && !meta.cumulativeUpgradeSupported &&
      !meta.requiresSequentialFrom?.length && meta.minCompatibleVersion !== inst) {
    return { compatible: false, reason: 'Install the prerequisite release first.' };
  }
  return { compatible: true };
}

export function getStructuredReleaseMetadata(
  version: string | null | undefined,
  opts?: {
    published?: Partial<StructuredReleaseMetadata>;
    appRoot?: string;
    releasesRoot?: string;
    date?: string | null;
    fallbackNotes?: string | null;
    migrationRequired?: boolean;
    sizeBytes?: number;
    sizeLabel?: string;
  }
): StructuredReleaseMetadata {
  const cleanVer = String(version || '').replace(/^v/i, '').trim();
  const disk = opts?.published && opts.published.version === cleanVer
    ? { ...opts.published, metadataSource: 'release-metadata.json' as const }
    : opts?.appRoot && cleanVer ? loadReleaseMetadataFromDisk(opts.appRoot, cleanVer, opts.releasesRoot) : null;

  const safeNotes = (opts?.fallbackNotes || '').replace(/chore\(production\):[^\n]*/gi, '').trim();
  const sizeLabel =
    opts?.sizeLabel ||
    disk?.downloadSizeLabel ||
    (typeof disk?.downloadSizeBytes === 'number' && disk.downloadSizeBytes > 0
      ? `${(disk.downloadSizeBytes / (1024 * 1024)).toFixed(1)} MB`
      : typeof opts?.sizeBytes === 'number' && opts.sizeBytes > 0
        ? `${(opts.sizeBytes / (1024 * 1024)).toFixed(1)} MB`
        : 'Available on download');

  const releaseType: StructuredReleaseMetadata['releaseType'] =
    disk?.releaseType ||
    (semver.valid(cleanVer) && semver.patch(cleanVer) > 0 ? 'Maintenance & Security Update' : 'Feature Release');

  return {
    version: cleanVer || 'Pending',
    releaseDate: (opts?.date || disk?.releaseDate || '').slice(0, 10) || 'Available now',
    releaseTitle: disk?.releaseTitle || (cleanVer ? `BasketHunt CMS v${cleanVer}` : 'BasketHunt CMS Update'),
    releaseType,
    summary: disk?.summary || safeNotes || 'Release summary will be available once downloaded.',
    newFeatures: disk?.newFeatures || [],
    improvements: disk?.improvements || (safeNotes ? [safeNotes] : []),
    bugFixes: disk?.bugFixes || [],
    securityImprovements: disk?.securityImprovements || [],
    downloadSizeLabel: sizeLabel,
    downloadSizeBytes: disk?.downloadSizeBytes ?? opts?.sizeBytes,
    restartRequired: disk?.restartRequired ?? true,
    migrationRequired: opts?.migrationRequired ?? disk?.migrationRequired ?? false,
    minCompatibleVersion: disk?.minCompatibleVersion || '1.0.0',
    // Never assume unknown future releases support cumulative upgrades unless explicitly declared
    cumulativeUpgradeSupported: disk ? Boolean(disk.cumulativeUpgradeSupported) : false,
    requiresSequentialFrom: disk?.requiresSequentialFrom,
    metadataSource: disk?.metadataSource || 'unknown',
  };
}
