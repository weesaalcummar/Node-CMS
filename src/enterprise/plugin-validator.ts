export interface PluginManifest {
  pluginId: string;
  name: string;
  version: string;
  author?: string;
  description?: string;
  requiresRestart?: boolean;
  permissions?: string[];
  servicesUsed?: string[];
  apiCapabilities?: Array<{
    operationId: string;
    method: string;
    path: string;
    permission: string;
    enabled: boolean;
    description?: string;
  }>;
  prohibitedFlags?: string[];
  sourceSnippet?: string;
  files?: string[];
}

export interface ComplianceViolation {
  rule: string;
  severity: 'critical' | 'high';
  message: string;
  remediation: string;
}

export interface ComplianceValidationResult {
  passed: boolean;
  outcome: 'verified' | 'rejected';
  violations: ComplianceViolation[];
  warnings: string[];
  remediationSummary: string;
}

const PROHIBITED_PATTERNS: Array<{
  rule: string;
  regex: RegExp;
  message: string;
  remediation: string;
}> = [
  {
    rule: 'NO_INDEPENDENT_STORAGE',
    regex: /\b(fs\.writeFile|fs\.mkdir|multer|independentStorage|upload_dir|customUpload)\b/i,
    message: 'Plugin appears to implement its own file-management or storage path.',
    remediation: 'Replace the independent storage logic with CMS Storage Management service interfaces and declare "storage" in servicesUsed.',
  },
  {
    rule: 'NO_INDEPENDENT_AUTH',
    regex: /\b(customLogin|separateUserTable|passport\.use|jwt\.sign|independentAuth|user_passwords)\b/i,
    message: 'Plugin appears to implement a separate user directory or login flow.',
    remediation: 'Use the CMS Accounts & Identity service interface and declare required RBAC permissions.',
  },
  {
    rule: 'NO_DIRECT_DB_BYPASS',
    regex: /\b(mysql\.createConnection|createPool|sqlite3\.Database|new Database\(|DROP TABLE)\b/i,
    message: 'Plugin attempts direct database driver access bypassing tenant-scoped CMS persistence.',
    remediation: 'Remove raw database driver imports and use the tenant-scoped CMS data service.',
  },
  {
    rule: 'NO_DIRECT_SEARCH_PROVIDER',
    regex: /\b(@opensearch-project|algoliasearch|elasticsearch)\b/i,
    message: 'Plugin directly integrates with an external search provider.',
    remediation: 'Use Universal Search & Indexing service interfaces so Central providers stay replaceable.',
  },
  {
    rule: 'NO_DIRECT_ANALYTICS_PIPELINE',
    regex: /\b(clickhouse|pinot|mixpanel|amplitude)\b/i,
    message: 'Plugin introduces an unmanaged analytics pipeline.',
    remediation: 'Emit standard events through Universal Analytics instead of connecting directly to providers.',
  },
  {
    rule: 'NO_DIRECT_COMMS_PROVIDER',
    regex: /\b(nodemailer|twilio|sendgrid|mailgun|whatsapp-web)\b/i,
    message: 'Plugin connects directly to a communication provider.',
    remediation: 'Route Email, SMS, WhatsApp, and Voice through the CMS Communication Center.',
  },
  {
    rule: 'NO_LOCAL_VIDEO_TRANSCODING',
    regex: /\b(ffmpeg|fluent-ffmpeg|libx264|handbrake)\b/i,
    message: 'Plugin attempts local video transcoding, which is prohibited by CMS policy.',
    remediation: 'Store and serve original video files; delegate 360p/480p/720p transcoding to Central Media Processing.',
  },
];

/**
 * Static & manifest compliance validator enforcing PDF Section 18.
 * BasketHunt-only plugins must use shared CMS services and never rebuild infrastructure.
 */
export function validatePluginCompliance(manifest: PluginManifest): ComplianceValidationResult {
  const violations: ComplianceViolation[] = [];
  const warnings: string[] = [];

  if (!manifest.pluginId || !/^[a-z0-9][a-z0-9-_]{2,64}$/.test(manifest.pluginId)) {
    violations.push({
      rule: 'INVALID_PLUGIN_ID',
      severity: 'critical',
      message: 'Plugin ID must be lowercase alphanumeric with dashes/underscores (3–65 chars).',
      remediation: 'Set a valid identifier such as "bh-catalog-manager".',
    });
  }

  if (!manifest.name || manifest.name.trim().length < 2) {
    violations.push({
      rule: 'MISSING_NAME',
      severity: 'high',
      message: 'Plugin manifest is missing a display name.',
      remediation: 'Add a clear "name" field to the plugin manifest.',
    });
  }

  if (!manifest.version || !/^\d+\.\d+\.\d+(-[a-zA-Z0-9.-]+)?$/.test(manifest.version)) {
    violations.push({
      rule: 'INVALID_VERSION',
      severity: 'high',
      message: 'Plugin version must follow semantic versioning (e.g., 1.0.0).',
      remediation: 'Update "version" to a valid SemVer string.',
    });
  }

  if (manifest.author && !/baskethunt/i.test(manifest.author)) {
    violations.push({
      rule: 'BASKETHUNT_ONLY_POLICY',
      severity: 'critical',
      message: `Unapproved author "${manifest.author}". Only BasketHunt-developed and approved plugins are permitted.`,
      remediation: 'Ensure the package is signed and authored under BasketHunt governance.',
    });
  }

  // Inspect explicit flags or code snippets / file listings
  const inspectionText = [
    manifest.sourceSnippet || '',
    (manifest.prohibitedFlags || []).join(' '),
    (manifest.files || []).join(' '),
  ].join('\n');

  for (const check of PROHIBITED_PATTERNS) {
    if (check.regex.test(inspectionText)) {
      violations.push({
        rule: check.rule,
        severity: 'critical',
        message: check.message,
        remediation: check.remediation,
      });
    }
  }

  // Check API capabilities declarations have explicit permissions
  for (const cap of manifest.apiCapabilities || []) {
    if (cap.enabled && !cap.permission) {
      violations.push({
        rule: 'API_MISSING_PERMISSION',
        severity: 'critical',
        message: `Enabled API capability "${cap.operationId}" does not declare a required permission scope.`,
        remediation: 'Specify a granular permission code (e.g., "tenant:app:resource:write") on every enabled API operation.',
      });
    }
  }

  if (!manifest.servicesUsed || manifest.servicesUsed.length === 0) {
    warnings.push('No CMS shared services declared in servicesUsed. Verify plugin declares identity, storage, search, or analytics dependencies.');
  }

  if (!manifest.permissions || manifest.permissions.length === 0) {
    warnings.push('No explicit RBAC permissions declared. Plugin will have no delegated permissions until declared.');
  }

  const passed = violations.length === 0;
  return {
    passed,
    outcome: passed ? 'verified' : 'rejected',
    violations,
    warnings,
    remediationSummary: passed
      ? 'All mandatory CMS service-contract and compliance checks passed.'
      : `Plugin rejected (${violations.length} compliance failure${violations.length === 1 ? '' : 's'}). Remediate prohibited subsystems and resubmit.`,
  };
}
