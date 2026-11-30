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

export interface CatalogDocument {
  schemaVersion: string;
  generatedAt: string;
  itemCount: number;
  items: CatalogItem[];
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
