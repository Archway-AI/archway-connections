export const DEFAULT_ROOT: string;
export const DEFAULT_BASELINE_PATH: string;
export const REPOSITORY_NAME: string;
export const IMPL_DIRS: string[];
export const IMPL_ROOT_FILES: Set<string>;
export const ALLOWED_INFRA_HELPERS: Map<string, string>;
export const SKIP_PATH_PREFIXES: string[];
export const ESTATE_AUDIT_INLINE_RE: RegExp;

export type RatchetFileEntry = {
  count: number;
  targets: string[];
  inEstateAuditInline?: boolean;
};

export type RatchetLead = {
  filePath: string;
  lineNumber: number;
  targetSourceFile: string;
  assertedInvariant: string;
  classification: "brittle-implementation-grep" | "unresolved-read" | "legitimate-artifact-contract";
  replacementCategory: string;
  inEstateAuditInline: boolean;
};

export type RatchetScanSummary = {
  totalTestFilesScanned: number;
  totalHelperFilesScanned: number;
  allowedInfraHelpers: string[];
  testFilesWithFsRead: number;
  estateAuditInlineFiles: number;
  estateAuditInlineImplFiles: number;
  brittleImplementationGrepFiles: number;
  brittleImplementationGrepLeads: number;
  implementationGrepOnlyLeads: number;
  unresolvedReadLeads: number;
  legitimateArtifactContractFiles: number;
  legitimateArtifactContractLeads: number;
};

export type RatchetScanResult = {
  summary: RatchetScanSummary;
  files: Record<string, RatchetFileEntry>;
  leads: RatchetLead[];
};

export type RatchetBaselineFileMap = Record<string, { count: number; targets: string[] }>;

export type RatchetBaseline = {
  schemaVersion: 1;
  repository?: string;
  description?: string;
  maxTotalFiles: number;
  maxTotalLeads: number;
  maxEstateAuditInlineFiles: number;
  files?: RatchetBaselineFileMap;
  grandfatheredFiles?: RatchetBaselineFileMap;
};

export type RatchetScanOverrides = {
  ts?: unknown;
  implDirs?: string[];
  implRootFiles?: Set<string>;
  allowedInfraHelpers?: Map<string, string>;
  skipPathPrefixes?: string[];
};

export type RatchetEvaluation = {
  ok: boolean;
  violations: string[];
  tightenable: string[];
};

export function loadTypeScript(repoRoot?: string): unknown;
export function scanRepository(rootDir?: string, overrides?: RatchetScanOverrides): RatchetScanResult;
export function parseBaselineJson(raw: string, label?: string): RatchetBaseline;
export function loadBaseline(path: string, opts?: { rejectSymlink?: boolean }): RatchetBaseline;
export function buildBaselineFromScan(
  scan: RatchetScanResult,
  keyName?: "files" | "grandfatheredFiles",
): RatchetBaseline;
export function validateBaselineIntegrity(baseline: unknown, label?: string): string[];
export function compareBaselines(cur: RatchetBaseline, base: RatchetBaseline): string[];
export const compareBaselinesMonotonic: typeof compareBaselines;
export function evaluateRatchet(
  scan: RatchetScanResult,
  baseline: RatchetBaseline,
  opts?: { trustedBaseBaseline?: RatchetBaseline | null },
): RatchetEvaluation;
