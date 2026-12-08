export type ExtensionCategory =
  | 'monitor'
  | 'workflow'
  | 'skills-mcp'
  | 'theme-patch'
  | 'account-env';

export type ExtensionType = 'plugin' | 'sidecar' | 'skill' | 'mcp' | 'patch';

export type SourceFormat =
  | 'antigravity'
  | 'claude-plugin'
  | 'gemini-extension'
  | 'skill-md'
  | 'patch-script';

export type RiskLevel = 'low' | 'medium' | 'high';
export type Platform = 'windows' | 'macos' | 'linux';
export type ItemStatus = 'active' | 'deprecated' | 'archived';

export interface LocalizedText {
  'zh-CN': string;
  en: string;
}

export interface CatalogItem {
  id: string;
  name: string;
  displayName: LocalizedText;
  summary: LocalizedText;
  functionDescription?: LocalizedText;
  compatibilityRequirement?: LocalizedText;
  compatibility?: 'native-manifest' | 'convertible-manifest' | 'standalone-skill' | 'mcp-config';
  screenshots?: string[];
  readmePreview?: { text: string; screenshots: string[] };
  metadataProvenance?: {
    source: 'github-graphql' | 'github-rest' | 'legacy-cache';
    fetchedAt: string;
    lastAttemptAt: string;
    status: 'success' | 'failed' | 'cached';
    error: { code: string; message: string } | null;
  };
  verifiedInstall?: {
    commitSha: string;
    checkedAt: string;
    compatibilityEvidence?: {
      version: 1;
      method: 'static-install';
      host: 'antigravity';
      hostLoad: 'unconfirmed';
      sourceManifest: string;
      installedManifest: string;
      capabilities: Array<{ kind: string; path: string }>;
      limitations: string[];
    };
  };
  category: ExtensionCategory;
  type: ExtensionType;
  sourceFormat: SourceFormat;
  repo: {
    owner: string;
    name: string;
    defaultBranch: string;
    subdir: string;
    url: string;
  };
  latest: {
    version: string;
    tag: string;
    commitSha: string;
    publishedAt: string;
  };
  platforms: Platform[];
  tags: string[];
  iconUrl: string;
  readmeUrl: string;
  stats: { stars: number; forks: number };
  riskHint: RiskLevel;
  capabilities: string[];
  status: ItemStatus;
  featuredWeight?: number;
}

export interface CatalogIntakeAttempt {
  url: string;
  subdir?: string;
  origin?: string;
  status: 'accepted' | 'rejected' | 'review-required' | 'deferred';
  reason?: string;
  reasonCode?: string;
  elapsedMs?: number;
  checkedAt?: string;
  retryAt?: string;
  commitSha?: string;
  evidence?: NonNullable<CatalogItem['verifiedInstall']>['compatibilityEvidence'];
}

export interface CatalogDocument {
  schemaVersion: string;
  generatedAt: string;
  itemCount: number;
  items: CatalogItem[];
  intake?: {
    version: 1;
    generatedAt: string;
    checked: number;
    accepted: number;
    rejected: number;
    reviewRequired: number;
    deferred: number;
    pending: number;
    verifiedTotal: number;
    dshProbes?: number;
    dshCandidates?: number;
    discoveryWarnings?: number;
    attempts?: CatalogIntakeAttempt[];
    unresolved?: { total: number; reviewRequired: number; deferred: number; truncated: boolean; items: CatalogIntakeAttempt[] };
    batch?: {
      batchLimit: number;
      concurrency: number;
      budgetMs: number;
      averageElapsedMs: number | null;
      stopReason: string | null;
      retryAt: string | null;
      backlog: number;
    };
  };
}

export interface ScanFinding {
  ruleId: string;
  kind: 'capability' | 'indicator' | 'coverage' | 'policy';
  category: string;
  severity: RiskLevel;
  file: string;
  line: number;
  evidence?: string;
  evidenceKey?: string;
  explanation: string;
  action: string;
}

export interface ScanReport {
  riskLevel: RiskLevel;
  detectedType: ExtensionType;
  sourceFormat: SourceFormat;
  fileCount: number;
  totalBytes: number;
  coverage: {
    scannedTextFiles: number;
    unscannedTextFiles: number;
    maxTextFileBytes: number;
    excludedDependencyDirectoryCount: number;
  };
  capabilities: {
    hooks: Array<{ file: string; event: string; command: string; configurationKey: string }>;
    mcpServers: Array<{ file: string; name: string; command: string; args: string[]; remote?: true; endpoint?: string; envKeys: string[]; configurationKey: string }>;
    sidecars: Array<{ file: string; name: string; command: string; port?: number; configurationKey: string }>;
    installScripts: string[];
    npmLifecycleHooks: Array<{ file: string; event: string; command: string }>;
  };
  findings: ScanFinding[];
  requiresExplicitRiskAck: boolean;
  requiresCoverageReview: boolean;
}
