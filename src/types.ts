export interface SkillEntry {
  id: string;
  name: string;
  description: string;
  vaultDir: string;
  sourceDir: string;
  cluster: string;
  clusterLabel: string;
  isPrimary: boolean;
  pinned: boolean;
  qualityScore: number;
  zhTriggers: string[];
  enTriggers: string[];
  headings: string[];
  assets: string[];
  catalogTokens: number;
  bodyTokens: number;
  sha256: string;
}

export interface VaultCatalog {
  version: number;
  updatedAt: string;
  totalCatalogTokens: number;
  totalBodyTokens: number;
  skills: SkillEntry[];
}

export interface AbsorbRecord {
  id: string;
  originalPath: string;
  vaultPath: string;
  absorbedAt: string;
  sha256: string;
}

export interface AbsorbManifest {
  version: number;
  records: AbsorbRecord[];
}

export interface RouteMatch {
  skill: SkillEntry;
  score: number;
  reason: string;
  suppressedAlternates: string[];
}

export interface TokenAccounting {
  baselineCatalogTokens: number;
  routerOverheadTokens: number;
  injectedTokens: number;
  netSavedTokens: number;
  savingRatio: number;
}

export interface RouteResult {
  query: string;
  status: "matched" | "chitchat_bypassed" | "no_match";
  stage: "stage0_chitchat" | "stage1_bm25" | "stage2_llm_rerank";
  confidence: "high" | "medium" | "low" | "none";
  matches: RouteMatch[];
  latencyMs: number;
  accounting: TokenAccounting;
}

export interface TelemetryEvent {
  ts: string;
  mode: "mcp" | "hook" | "cli";
  queryPreview: string;
  status: RouteResult["status"];
  stage: RouteResult["stage"];
  matchedIds: string[];
  baselineTokens: number;
  actualTokens: number;
  savedTokens: number;
  latencyMs: number;
}

export interface RouterOptions {
  topK?: number;
  includeAlternates?: boolean;
  mode?: "mcp" | "hook" | "cli";
  enableLlmFallback?: boolean;
  recordTelemetry?: boolean;
}

export interface ScanReport {
  scannedDirs: string[];
  totalSkills: number;
  totalCatalogTokens: number;
  totalBodyTokens: number;
  clusters: Array<{
    cluster: string;
    label: string;
    count: number;
    primaryId: string;
    members: string[];
  }>;
  entries: SkillEntry[];
}
