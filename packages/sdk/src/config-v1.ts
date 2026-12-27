import { createHash } from "node:crypto";
import { ConsentScope, EventName, firstUnstorable } from "@archwayai/connections-spec";
import { z } from "zod";
import {
  CdpListSchema,
  CONFIG_RETL_DRIVERS,
  CONFIG_SOURCE_KINDS,
  ConfigSecretRejectedError,
  CONNECTIONS_CONFIG_SCHEMA_VERSION,
  ConnectionsRetlColumnMappingSchema,
  ConnectionsTrackingRulesSchema,
  DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE,
  MAX_SOURCE_RATE_LIMIT_PER_MINUTE,
  checkRetlDependencies,
  validateConnectionsConfig,
} from "./config-as-code.ts";
import type {
  ConnectionsConfigValidateOptions,
  ConnectionsConfigValidationIssue,
  ConnectionsWorkspaceConfig,
} from "./config-as-code.ts";
import { FilterInputSchema } from "./filter.ts";
import type { FilterNode } from "./filter.ts";
import { MoneyMappingSchema } from "./money.ts";
import { searchParamNames } from "./search-param-names.ts";
import { validateExternalWarehouseSql, validateReadOnlySql } from "./sql-guard.ts";
import { isBlockedHostname } from "./ssrf.ts";

export const CONNECTIONS_CONFIG_V1_SCHEMA_ID = "archway.connections.config.v1" as const;
export const CONNECTIONS_CONFIG_V1_SCHEMA_VERSION = "1" as const;
export const CONNECTIONS_CONFIG_V1_SCHEMA_URI =
  "https://archwayai.com/schemas/archway.connections.config.v1.schema.json" as const;

export const SECRET_REF_PATTERN =
  /^(?:env:[A-Za-z0-9_-]{1,128}|(?:custody|vault|doppler|connect|kms|aws-sm):[A-Za-z0-9_./:-]{1,128})$/;
export const CONFIG_V1_REVISION_PATTERN = /^sha256:[0-9a-f]{64}$/;

const MAX_CONFIG_DEPTH = 32;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LEGACY_CREDENTIAL_REF_RE = /^[A-Za-z0-9_-]{1,128}$/;
const CUSTOM_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const TRACKING_PLAN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;
const IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const RETL_SOURCE_PREFIX = "retl:";

const FORBIDDEN_SECRET_KEY_RE =
  /^(?:api[_-]?keys?|api[_-]?token|project[_-]?api[_-]?key|private[_-]?api[_-]?key|api[_-]?secret|access[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|signing[_-]?secrets?|service[_-]?secret|hmac[_-]?secret|jwt[_-]?secret|write[_-]?key|password|passwd|passphrase|secret|bearer[_-]?token|auth[_-]?token|refresh[_-]?token|bot[_-]?token|bridge[_-]?token|encryption[_-]?key|master[_-]?key|session[_-]?secret|shared[_-]?secret|sealed[_-]?credentials|webhook[_-]?secret|service[_-]?account[_-]?key|x-api-key|authorization|cookie)$/i;

const RAW_SECRET_VALUE_RULES: ReadonlyArray<{ readonly rule: string; readonly pattern: RegExp }> = [
  { rule: "resend_key", pattern: /(?:^|\b)re_[A-Za-z0-9]{12,}/ },
  { rule: "stripe_key", pattern: /(?:^|\b)(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{12,}/ },
  { rule: "provider_sk", pattern: /(?:^|\b)sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}/ },
  { rule: "webhook_secret", pattern: /(?:^|\b)whsec_[A-Za-z0-9]{12,}/ },
  { rule: "write_key", pattern: /(?:^|\b)wk_[A-Za-z0-9_-]{12,}/ },
  { rule: "posthog_key", pattern: /(?:^|\b)phc_[A-Za-z0-9_-]{12,}/ },
  { rule: "pat_token", pattern: /(?:^|\b)pat-[A-Za-z0-9_-]{12,}/ },
  { rule: "shopify_token", pattern: /(?:^|\b)(?:shpat|shpca|shppa|shpss|shpua)_[A-Za-z0-9_-]{12,}/ },
  { rule: "aws_access_key", pattern: /(?:^|\b)(?:AKIA|ASIA)[0-9A-Z]{16}/ },
  { rule: "github_token", pattern: /(?:^|\b)gh[pousr]_[A-Za-z0-9]{20,}/ },
  { rule: "github_fine_grained_token", pattern: /(?:^|\b)github_pat_[A-Za-z0-9_]{20,}/ },
  { rule: "slack_token", pattern: /(?:^|\b)xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { rule: "pem_private_key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { rule: "jwt_token", pattern: /\.(?<=\beyJ[A-Za-z0-9_-]{10,}\.)[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { rule: "sealed_envelope", pattern: /(?:^|\b)v[12]\.[A-Za-z0-9+/=_-]{12,}\.[A-Za-z0-9+/=_-]{16,}\.[A-Za-z0-9+/=_-]+/ },
  { rule: "archway_api_key", pattern: /(?:^|\b)arch_(?:live|test|sk)_[A-Za-z0-9_-]{16,}/ },
  { rule: "archway_short_token", pattern: /(?:^|\b)(?:aw|al)_(?:live|test)_[A-Za-z0-9_-]{16,}/ },
  { rule: "auth_header_credential", pattern: /\b(?:Bearer|Basic)\s+[A-Za-z0-9+/_=-]{16,}\b/i },
];

const CREDENTIAL_QUERY_SUFFIX =
  /(?:^|[_-])(?:auth|token|sig|signature|jwt|(?:api|access|private|secret|signing|write|clickhouse)[_-]key)$/i;

const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export type SecretRef = {
  readonly $secretRef: string;
};

export const SecretRefSchema = z.strictObject({
  $secretRef: z
    .string()
    .regex(
      SECRET_REF_PATTERN,
      'must match "<scheme>:<ref>" where scheme is env, custody, vault, doppler, connect, kms, or aws-sm',
    ),
});

export function isSecretRefObject(value: unknown): value is SecretRef {
  return isPlainObject(value) && Object.keys(value).length === 1 && typeof value.$secretRef === "string";
}

export function scanRawSecretsInText(
  text: string,
  exemptValues: ReadonlySet<string> = new Set(),
): string | null {
  if (exemptValues.has(text)) return null;
  let candidate = text;
  for (const exempt of exemptValues) {
    if (exempt && candidate.includes(exempt)) {
      candidate = candidate.split(exempt).join("");
    }
  }
  for (const { rule, pattern } of RAW_SECRET_VALUE_RULES) {
    if (pattern.test(candidate)) return rule;
  }
  return null;
}

export function isValidSecretRef(value: unknown): value is SecretRef {
  return (
    isSecretRefObject(value) &&
    SECRET_REF_PATTERN.test(value.$secretRef) &&
    scanRawSecretsInText(value.$secretRef) === null
  );
}

/**
 * Maps a structured `$secretRef` to the persisted DB `credential_ref` / `connection_ref` string.
 * `env:<slug>` where `<slug>` matches legacy `/^[A-Za-z0-9_-]{1,128}$/` stores `<slug>` directly so
 * the environment ref suffix and warehouse AAD remain stable.
 * Non-`env` schemes (e.g. `custody:...`, `vault:...`) and non-slug `env:` refs persist their full URI.
 */
export function secretRefToDbRef(ref: SecretRef | null | undefined): string | null {
  if (!ref) return null;
  const raw = ref.$secretRef.trim();
  if (raw.startsWith("env:")) {
    const slug = raw.slice(4);
    if (LEGACY_CREDENTIAL_REF_RE.test(slug)) return slug;
  }
  return raw;
}

/** Maps a persisted DB `credential_ref` / `connection_ref` string back to a canonical `$secretRef` object. */
export function dbRefToSecretRef(ref: string | null | undefined): SecretRef | null {
  if (!ref) return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;
  if (SECRET_REF_PATTERN.test(trimmed)) return { $secretRef: trimmed };
  return { $secretRef: `env:${trimmed}` };
}

const safeColName = z
  .string()
  .min(1)
  .max(128)
  .refine((k) => !FORBIDDEN_OBJECT_KEYS.has(k), "forbidden column name");

const safeIdentifier = z
  .string()
  .regex(IDENTIFIER_RE, "must be a lowercase snake_case identifier")
  .refine((k) => !FORBIDDEN_OBJECT_KEYS.has(k), "forbidden identifier");

const sourceReferenceName = z
  .string()
  .trim()
  .min(1)
  .superRefine((name, ctx) => {
    const maximum = 128 + (name.startsWith(RETL_SOURCE_PREFIX) ? RETL_SOURCE_PREFIX.length : 0);
    if (name.length > maximum) {
      ctx.addIssue({ code: "too_big", origin: "string", maximum, inclusive: true });
    }
  });

const EventFilterV1Schema = z
  .strictObject({
    sourceNames: z.array(sourceReferenceName).min(1).optional(),
    include: z.array(z.string().min(1).max(128)).optional(),
    exclude: z.array(z.string().min(1).max(128)).optional(),
    when: FilterInputSchema.optional(),
  })
  .default({});

const CdpTraitFilterV1Schema = z.strictObject({
  field: z.string().min(1).max(74),
  op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "exists", "not_exists"]),
  value: z.union([z.string().max(1024), z.number().finite(), z.boolean()]).optional(),
});

const CdpAudienceIrV1Schema = z.strictObject({
  version: z.literal("audience-ir/1"),
  workspaceId: z.string().min(1).max(128).optional(),
  parentModel: safeIdentifier.optional(),
  root: z.record(z.string(), z.unknown()),
});

const CdpJourneyGraphV1Schema = z.strictObject({
  journeyId: z.string().min(1).max(128).optional(),
  versionId: z.string().min(1).max(128).optional(),
  versionNum: z.number().int().positive().optional(),
  entryNodeId: z.string().min(1).max(128),
  nodes: z.array(z.record(z.string(), z.unknown())).min(1).max(200),
  exitRules: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
});

const CdpSegmentV1Schema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  ir: CdpAudienceIrV1Schema,
  holdoutPct: z.number().int().min(0).max(50).default(0),
  holdoutSalt: z.string().min(1).max(128).nullable().default(null),
});

const CdpJourneyV1Schema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  graph: CdpJourneyGraphV1Schema,
  observedStatus: z.enum(["draft", "active", "paused", "archived"]).optional(),
});

const CdpComputedTraitV1Schema = z.strictObject({
  key: safeIdentifier,
  name: z.string().trim().min(1).max(128),
  sourceKind: z.enum(["events", "data_graph"]),
  eventName: EventName.nullable().optional().default(null),
  entityName: safeIdentifier.nullable().optional().default(null),
  propertyPath: z.string().min(1).max(74).nullable().optional().default(null),
  aggregation: z.enum(["count", "sum", "avg", "min", "max", "first", "last", "most_frequent", "exists"]),
  window: z.enum(["7d", "30d", "90d", "365d", "lifetime"]),
  filterJson: z.strictObject({ conditions: z.array(CdpTraitFilterV1Schema).max(20).optional() }).default({}),
  enabled: z.boolean().default(true),
});

export const ConnectionsIdrPolicyV1Schema = z.strictObject({
  strictAuth: z.boolean().default(false),
  maxInstanceIds: z.number().int().min(1).max(10_000).default(50),
  maxEmailHashes: z.number().int().min(1).max(10_000).default(10),
  maxPhoneHashes: z.number().int().min(1).max(10_000).default(10),
  denylistValues: z.array(z.string().trim().min(1).max(512)).max(1000).default([]),
  enableAccountGraph: z.boolean().default(true),
  enableHouseholdGraph: z.boolean().default(false),
});

export const ConnectionsCdpConfigV1Schema = z.strictObject({
  idrPolicy: ConnectionsIdrPolicyV1Schema.optional(),
  dataGraph: z.record(z.string(), z.unknown()).nullable().optional(),
  computedTraits: z.array(CdpComputedTraitV1Schema).optional(),
  lists: z.array(CdpListSchema).optional(),
  audiences: z.array(CdpSegmentV1Schema).optional(),
  journeys: z.array(CdpJourneyV1Schema).optional(),
});

export const ConnectionsSourceV1Schema = z.strictObject({
  kind: z.enum(CONFIG_SOURCE_KINDS),
  name: z.string().trim().min(1).max(128),
  defaultConsentScope: ConsentScope.default("unknown"),
  environment: z.enum(["test", "preview", "production"]).default("production"),
  rateLimitPerMinute: z.number().int().min(1).max(MAX_SOURCE_RATE_LIMIT_PER_MINUTE).default(DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE),
  disabled: z.boolean().default(false),
  observedKeyPrefix: z.string().nullable().optional(),
});

export const ConnectionsDestinationV1Schema = z.strictObject({
  type: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(128),
  enabled: z.boolean().default(false),
  config: z.record(z.string(), z.unknown()).default({}),
  eventFilter: EventFilterV1Schema,
  consentCategory: z.enum(["marketing", "analytics"]).nullable().default(null),
  testMode: z.boolean().default(false),
  credentialRef: SecretRefSchema.nullable().default(null),
  retryWindowHours: z.number().int().min(1).max(24 * 14).default(24),
  maxConcurrency: z.number().int().min(1).max(256).nullable().optional().default(null),
  requestsPerSecond: z.number().positive().max(10_000).nullable().optional().default(null),
  observedNeedsReauth: z.boolean().optional(),
  observedPausedReason: z.string().nullable().optional(),
});

export const ConnectionsTrackingPlanV1Schema = z.strictObject({
  name: z.string().min(1).max(80).regex(TRACKING_PLAN_NAME_RE),
  status: z.enum(["draft", "active", "disabled"]).default("draft"),
  enforcementMode: z.enum(["observe", "quarantine", "drop"]),
  rules: ConnectionsTrackingRulesSchema,
});

export const ConnectionsRetlSyncV1Schema = z.strictObject({
  name: z.string().trim().min(1).max(128),
  enabled: z.boolean().default(false),
  driver: z.enum(CONFIG_RETL_DRIVERS),
  connectionRef: SecretRefSchema,
  querySql: z.string().min(1).max(16_384),
  primaryKeyColumn: safeColName,
  eventName: EventName.default("identify"),
  eventType: z.enum(["track", "identify", "group"]).default("identify"),
  syncMode: z.enum(["upsert", "insert_only", "diff"]).default("upsert"),
  removedEventName: EventName.nullable().optional().default(null),
  columnMapping: ConnectionsRetlColumnMappingSchema.default({}),
  defaultConsentScope: ConsentScope.default("unknown"),
  scheduleMinutes: z.number().int().min(1).max(10_080).nullable().optional().default(null),
  dependsOn: z.string().trim().min(1).max(128).optional(),
  observedLastRunStatus: z.enum(["ok", "error", "cancelled"]).nullable().optional(),
});

export const ConnectionsLinkDomainV1Schema = z.strictObject({
  customDomain: z.string().trim().min(1).max(253).nullable().default(null),
  brandName: z.string().trim().min(1).max(128).default("Archway"),
  appleTeamId: z.string().trim().min(1).max(32).nullable().default(null),
  appleBundleIds: z.array(z.string().trim().min(1).max(128)).max(32).default([]),
  appleAppClipIds: z.array(z.string().trim().min(1).max(128)).max(16).default([]),
  applePaths: z.array(z.string().trim().min(1).max(128)).max(64).default(["/l/*", "/go/*"]),
  iosAppStoreUrl: z.string().trim().min(1).max(2048).nullable().default(null),
  androidPackageName: z.string().trim().min(1).max(128).nullable().default(null),
  androidSha256Fingerprints: z.array(z.string().trim().min(1).max(128)).max(32).default([]),
  defaultFallbackUrl: z.string().trim().min(1).max(2048).nullable().default(null),
  observedDomainVerified: z.boolean().optional(),
});

export const ConnectionsConfigV1ResourcesSchema = z.strictObject({
  sources: z.array(ConnectionsSourceV1Schema).optional(),
  destinations: z.array(ConnectionsDestinationV1Schema).optional(),
  trackingPlans: z.array(ConnectionsTrackingPlanV1Schema).optional(),
  retlSyncs: z.array(ConnectionsRetlSyncV1Schema).optional(),
  linkDomain: ConnectionsLinkDomainV1Schema.nullable().optional(),
  cdp: ConnectionsCdpConfigV1Schema.optional(),
});

export const ConnectionsConfigV1Schema = z.strictObject({
  schema: z.literal(CONNECTIONS_CONFIG_V1_SCHEMA_ID),
  schema_version: z.literal(CONNECTIONS_CONFIG_V1_SCHEMA_VERSION),
  content_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  resources: ConnectionsConfigV1ResourcesSchema,
});

export type ConnectionsSourceV1 = Omit<z.output<typeof ConnectionsSourceV1Schema>, "observedKeyPrefix">;
export type ConnectionsDestinationV1 = Omit<
  z.output<typeof ConnectionsDestinationV1Schema>,
  "observedNeedsReauth" | "observedPausedReason"
>;
export type ConnectionsTrackingPlanV1 = z.output<typeof ConnectionsTrackingPlanV1Schema>;
export type ConnectionsRetlSyncV1 = Omit<z.output<typeof ConnectionsRetlSyncV1Schema>, "observedLastRunStatus">;
export type ConnectionsLinkDomainV1 = Omit<z.output<typeof ConnectionsLinkDomainV1Schema>, "observedDomainVerified">;
export type CdpAudienceIrV1 = z.output<typeof CdpAudienceIrV1Schema>;
export type CdpJourneyGraphV1 = z.output<typeof CdpJourneyGraphV1Schema>;
export type ConnectionsIdrPolicyV1 = z.output<typeof ConnectionsIdrPolicyV1Schema>;
export type ConnectionsCdpConfigV1 = {
  readonly idrPolicy?: ConnectionsIdrPolicyV1;
  readonly dataGraph?: Record<string, unknown> | null;
  readonly computedTraits?: readonly z.output<typeof CdpComputedTraitV1Schema>[];
  readonly lists?: readonly z.output<typeof CdpListSchema>[];
  readonly audiences?: readonly z.output<typeof CdpSegmentV1Schema>[];
  readonly journeys?: readonly Omit<z.output<typeof CdpJourneyV1Schema>, "observedStatus">[];
};

export type ConnectionsConfigV1Resources = {
  readonly sources?: readonly ConnectionsSourceV1[];
  readonly destinations?: readonly ConnectionsDestinationV1[];
  readonly trackingPlans?: readonly ConnectionsTrackingPlanV1[];
  readonly retlSyncs?: readonly ConnectionsRetlSyncV1[];
  readonly linkDomain?: ConnectionsLinkDomainV1 | null;
  readonly cdp?: ConnectionsCdpConfigV1;
};

export type ConnectionsConfigV1Document = {
  readonly schema: typeof CONNECTIONS_CONFIG_V1_SCHEMA_ID;
  readonly schema_version: typeof CONNECTIONS_CONFIG_V1_SCHEMA_VERSION;
  readonly content_sha256: string;
  readonly resources: ConnectionsConfigV1Resources;
};

export type ConnectionsConfigV1Input = z.input<typeof ConnectionsConfigV1Schema>;

export interface ConnectionsConfigV1ValidationResult {
  readonly valid: boolean;
  readonly schema: typeof CONNECTIONS_CONFIG_V1_SCHEMA_ID;
  readonly schema_version: typeof CONNECTIONS_CONFIG_V1_SCHEMA_VERSION;
  readonly canonical: ConnectionsConfigV1Document | null;
  readonly content_sha256: string | null;
  readonly revision: string | null;
  readonly adapted_from?: typeof CONNECTIONS_CONFIG_SCHEMA_VERSION;
  readonly issues: readonly ConnectionsConfigValidationIssue[];
  readonly warnings: readonly ConnectionsConfigValidationIssue[];
}

export type ConnectionsConfigV1DiffAction = "create" | "update" | "delete" | "unchanged";

export interface ConnectionsConfigV1DiffChange {
  readonly resource: string;
  readonly section: string;
  readonly key: string;
  readonly action: ConnectionsConfigV1DiffAction;
  readonly before?: unknown;
  readonly after?: unknown;
}

export type ConnectionsConfigV1RiskLevel = "none" | "low" | "medium" | "high";

export interface ConnectionsConfigV1DiffPlan {
  readonly schema: typeof CONNECTIONS_CONFIG_V1_SCHEMA_ID;
  readonly schema_version: typeof CONNECTIONS_CONFIG_V1_SCHEMA_VERSION;
  readonly current_revision: string;
  readonly desired_revision: string;
  readonly plan_hash: string;
  readonly prune: boolean;
  readonly has_changes: boolean;
  readonly summary: {
    readonly create: number;
    readonly update: number;
    readonly delete: number;
    readonly unchanged: number;
  };
  readonly risk: {
    readonly level: ConnectionsConfigV1RiskLevel;
    readonly reasons: readonly string[];
  };
  readonly changes: readonly ConnectionsConfigV1DiffChange[];
  readonly unmanaged: readonly string[];
  readonly warnings: readonly string[];
}

export class ConnectionsConfigOverlayError extends Error {
  readonly code: string;
  readonly path: string;

  constructor(code: string, path: string, message: string) {
    super(message);
    this.name = "ConnectionsConfigOverlayError";
    this.code = code;
    this.path = path;
  }
}

function stableSortValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_CONFIG_DEPTH) {
    throw new ConnectionsConfigOverlayError(
      "config_too_deep",
      "config",
      `Configuration exceeds maximum nesting depth of ${MAX_CONFIG_DEPTH}`,
    );
  }
  if (Array.isArray(value)) return value.map((v) => stableSortValue(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort(compareCodePoints)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k)) {
        throw new ConnectionsConfigOverlayError("forbidden_key", k, `Forbidden prototype key "${k}"`);
      }
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) {
        Object.defineProperty(out, k, {
          value: stableSortValue(v, depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  }
  return value;
}

export function canonicalJsonV1(value: unknown): string {
  return JSON.stringify(stableSortValue(value));
}

function sha256HexString(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/(?<!\.)\.+$/, "");
}

function canonicalizeUrl(raw: string): string {
  try {
    return new URL(raw.trim()).toString();
  } catch {
    return raw.trim();
  }
}

function stripKeys(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const drop = new Set(keys);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (!drop.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}

export function checkConnectionsConfigTreeBounds(
  root: unknown,
  rootPath = "config",
):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "config_too_deep" | "forbidden_key" | "non_json_value"; readonly path: string; readonly message: string } {
  return checkTreeBoundsAndKeys(root, rootPath);
}

function checkTreeBoundsAndKeys(
  root: unknown,
  rootPath = "config",
):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "config_too_deep" | "forbidden_key" | "non_json_value"; readonly path: string; readonly message: string } {
  const stack: { value: unknown; path: string; depth: number }[] = [{ value: root, path: rootPath, depth: 0 }];
  while (stack.length > 0) {
    const { value, path, depth } = stack.pop()!;
    if (depth > MAX_CONFIG_DEPTH) {
      return {
        ok: false,
        code: "config_too_deep",
        path,
        message: `Configuration exceeds maximum nesting depth of ${MAX_CONFIG_DEPTH}`,
      };
    }
    if (
      typeof value === "bigint" ||
      typeof value === "symbol" ||
      typeof value === "function" ||
      (typeof value === "number" && !Number.isFinite(value))
    ) {
      return { ok: false, code: "non_json_value", path, message: "Configuration must contain JSON values" };
    }
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) {
        stack.push({ value: value[i], path: `${path}[${i}]`, depth: depth + 1 });
      }
      continue;
    }
    if (value && typeof value === "object") {
      const keys = Object.keys(value as Record<string, unknown>);
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = keys[i]!;
        if (FORBIDDEN_OBJECT_KEYS.has(k)) {
          return {
            ok: false,
            code: "forbidden_key",
            path: `${path}.${k}`,
            message: `Forbidden prototype key at "${path}.${k}"`,
          };
        }
        stack.push({ value: (value as Record<string, unknown>)[k], path: `${path}.${k}`, depth: depth + 1 });
      }
    }
  }
  return { ok: true };
}

type AssetScope = "workspace" | "portable";

function isAssetSecretKey(key: string): boolean {
  return FORBIDDEN_SECRET_KEY_RE.test(key) || /^(?:credentials|token)$/i.test(key);
}

const EMBEDDED_URI_RE = /:\/\/(?<=([a-z][a-z0-9+.-]*):\/\/)[^\s"'<>]+/gi;

export function containsUriCredential(value: string, scope: AssetScope = "workspace"): boolean {
  for (const match of value.matchAll(EMBEDDED_URI_RE)) {
    const cleaned = `${match[1]}${match[0]}`.replace(/(?<![),.;])[),.;]+$/, "");
    const url = URL.parse(cleaned);
    if (!url) continue;
    if (url.username || url.password) return true;
    if (url.protocol === "http:" || url.protocol === "https:") {
      for (const key of searchParamNames(url)) {
        if (isAssetSecretKey(key) || CREDENTIAL_QUERY_SUFFIX.test(key)) return true;
        if (scope === "portable" && /(?:^|[_-])key$/i.test(key)) return true;
      }
    }
  }
  return false;
}

function fieldName(field: unknown): string {
  return typeof field === "string" ? field.split(".").filter(Boolean).at(-1)?.trim() ?? "" : "";
}

function hasKeyedLiteral(record: Record<string, unknown>, matches: (key: string) => boolean): boolean {
  return (
    record.value != null &&
    [record.property, record.trait, record.key, record.field, record.path].some((field) => matches(fieldName(field)))
  );
}

/**
 * Rejects raw secret keys, raw secret values (including inside `$secretRef` strings),
 * credential-bearing URIs (any scheme with `user:pass@host` or HTTP(S) secret query params),
 * and keyed secret literals across the entire config tree.
 */
export function assertNoRawSecretsInConfigV1(config: unknown): void {
  const stack: { value: unknown; path: string; depth: number; asset?: AssetScope }[] = [
    { value: config, path: "config", depth: 0 },
  ];
  while (stack.length > 0) {
    const { value, path, depth, asset } = stack.pop()!;
    if (depth > MAX_CONFIG_DEPTH) {
      throw new ConfigSecretRejectedError(path, `Configuration exceeds maximum nesting depth of ${MAX_CONFIG_DEPTH}`);
    }
    if (typeof value === "string") {
      if (scanRawSecretsInText(value) !== null || containsUriCredential(value, asset ?? "workspace")) {
        throw new ConfigSecretRejectedError(
          path,
          `Raw secret detected at "${path}"; use structured { "$secretRef": "<scheme>:<ref>" } instead.`,
        );
      }
      continue;
    }
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) {
        stack.push({ value: value[i], path: `${path}[${i}]`, depth: depth + 1, asset });
      }
      continue;
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (asset && record.type === "set_variable" && typeof record.key === "string" && isAssetSecretKey(record.key)) {
        throw new ConfigSecretRejectedError(`${path}.value`);
      }
      if (asset === "workspace" && hasKeyedLiteral(record, isAssetSecretKey)) {
        throw new ConfigSecretRejectedError(`${path}.value`);
      }
      const entries = Object.entries(record);
      for (let i = entries.length - 1; i >= 0; i--) {
        const [k, v] = entries[i]!;
        if (scanRawSecretsInText(k) !== null || containsUriCredential(k, asset ?? "workspace")) {
          throw new ConfigSecretRejectedError(
            path,
            `Raw secret detected in key under "${path}"; use structured { "$secretRef": "<scheme>:<ref>" } instead.`,
          );
        }
        if (k !== "$secretRef" && isAssetSecretKey(k)) {
          throw new ConfigSecretRejectedError(
            `${path}.${k}`,
            `Raw secret field "${path}.${k}" is forbidden; use structured { "$secretRef": "<scheme>:<ref>" } instead.`,
          );
        }
        let childAsset = asset;
        if ((path === "config.cdp" || path === "config.resources.cdp") && k === "lists") {
          childAsset = "portable";
        } else if (
          (path === "config.cdp" || path === "config.resources.cdp") &&
          (k === "audiences" || k === "journeys" || k === "computedTraits")
        ) {
          childAsset = "workspace";
        }
        stack.push({ value: v, path: `${path}.${k}`, depth: depth + 1, asset: childAsset });
      }
    }
  }
}

function normalizeEventFilterV1(
  filter: z.output<typeof EventFilterV1Schema>,
): z.output<typeof EventFilterV1Schema> {
  const out: z.output<typeof EventFilterV1Schema> = {};
  if (filter.sourceNames) out.sourceNames = [...new Set(filter.sourceNames)].sort(compareCodePoints);
  if (filter.include && filter.include.length > 0) out.include = [...new Set(filter.include)].sort(compareCodePoints);
  if (filter.exclude && filter.exclude.length > 0) out.exclude = [...new Set(filter.exclude)].sort(compareCodePoints);
  if (filter.when) out.when = stableSortValue(filter.when) as FilterNode;
  return out;
}

function normalizeCdpV1(cdp: z.output<typeof ConnectionsCdpConfigV1Schema>): ConnectionsCdpConfigV1 {
  const out: {
    idrPolicy?: ConnectionsIdrPolicyV1;
    dataGraph?: Record<string, unknown> | null;
    computedTraits?: z.output<typeof CdpComputedTraitV1Schema>[];
    lists?: z.output<typeof CdpListSchema>[];
    audiences?: z.output<typeof CdpSegmentV1Schema>[];
    journeys?: Omit<z.output<typeof CdpJourneyV1Schema>, "observedStatus">[];
  } = {};

  if (cdp.idrPolicy !== undefined) {
    out.idrPolicy = {
      strictAuth: cdp.idrPolicy.strictAuth,
      maxInstanceIds: cdp.idrPolicy.maxInstanceIds,
      maxEmailHashes: cdp.idrPolicy.maxEmailHashes,
      maxPhoneHashes: cdp.idrPolicy.maxPhoneHashes,
      denylistValues: [...new Set(cdp.idrPolicy.denylistValues.map((v) => v.trim()))].sort(compareCodePoints),
      enableAccountGraph: cdp.idrPolicy.enableAccountGraph,
      enableHouseholdGraph: cdp.idrPolicy.enableHouseholdGraph,
    };
  }
  if (cdp.dataGraph !== undefined) {
    out.dataGraph = cdp.dataGraph ? (stableSortValue(cdp.dataGraph) as Record<string, unknown>) : null;
  }
  if (cdp.computedTraits !== undefined) {
    out.computedTraits = [...cdp.computedTraits]
      .map((t) => ({
        key: t.key.trim(),
        name: t.name.trim(),
        sourceKind: t.sourceKind,
        eventName: t.eventName ?? null,
        entityName: t.entityName ?? null,
        propertyPath: t.propertyPath ?? null,
        aggregation: t.aggregation,
        window: t.window,
        filterJson: stableSortValue(t.filterJson ?? {}) as { conditions?: z.output<typeof CdpTraitFilterV1Schema>[] },
        enabled: t.enabled,
      }))
      .sort((a, b) => compareCodePoints(a.key, b.key));
  }
  if (cdp.lists !== undefined) {
    out.lists = [...cdp.lists]
      .map((l) => ({ name: l.name.trim(), description: l.description?.trim() ?? null }))
      .sort((a, b) => compareCodePoints(a.name, b.name));
  }
  if (cdp.audiences !== undefined) {
    out.audiences = [...cdp.audiences]
      .map((a) => ({
        name: a.name.trim(),
        ir: stableSortValue(stripKeys(a.ir, ["workspaceId"])) as CdpAudienceIrV1,
        holdoutPct: a.holdoutPct,
        holdoutSalt: a.holdoutSalt ?? null,
      }))
      .sort((a, b) => compareCodePoints(a.name, b.name));
  }
  if (cdp.journeys !== undefined) {
    out.journeys = [...cdp.journeys]
      .map((j) => ({
        name: j.name.trim(),
        graph: stableSortValue(stripKeys(j.graph, ["journeyId", "versionId", "versionNum"])) as CdpJourneyGraphV1,
      }))
      .sort((a, b) => compareCodePoints(a.name, b.name));
  }
  return out;
}

function normalizeResourcesV1(
  resources: z.output<typeof ConnectionsConfigV1ResourcesSchema>,
): ConnectionsConfigV1Resources {
  const out: {
    sources?: ConnectionsSourceV1[];
    destinations?: ConnectionsDestinationV1[];
    trackingPlans?: ConnectionsTrackingPlanV1[];
    retlSyncs?: ConnectionsRetlSyncV1[];
    linkDomain?: ConnectionsLinkDomainV1 | null;
    cdp?: ConnectionsCdpConfigV1;
  } = {};

  if (resources.sources !== undefined) {
    out.sources = [...resources.sources]
      .map((s) => ({
        kind: s.kind,
        name: s.name.trim(),
        defaultConsentScope: s.defaultConsentScope,
        environment: s.environment,
        rateLimitPerMinute: s.rateLimitPerMinute,
        disabled: s.disabled,
      }))
      .sort((a, b) => compareCodePoints(a.name, b.name));
  }
  if (resources.destinations !== undefined) {
    out.destinations = [...resources.destinations]
      .map((d) => ({
        type: d.type.trim(),
        name: d.name.trim(),
        enabled: d.enabled,
        config: stableSortValue(d.config) as Record<string, unknown>,
        eventFilter: normalizeEventFilterV1(d.eventFilter),
        consentCategory: d.consentCategory ?? null,
        testMode: d.testMode,
        credentialRef: d.credentialRef ? { $secretRef: d.credentialRef.$secretRef.trim() } : null,
        retryWindowHours: d.retryWindowHours,
        maxConcurrency: d.maxConcurrency ?? null,
        requestsPerSecond: d.requestsPerSecond ?? null,
      }))
      .sort((a, b) => compareCodePoints(a.name, b.name));
  }
  if (resources.trackingPlans !== undefined) {
    out.trackingPlans = [...resources.trackingPlans]
      .map((p) => ({
        name: p.name.trim(),
        status: p.status,
        enforcementMode: p.enforcementMode,
        rules: stableSortValue(p.rules) as z.output<typeof ConnectionsTrackingRulesSchema>,
      }))
      .sort((a, b) => compareCodePoints(a.name, b.name));
  }
  if (resources.retlSyncs !== undefined) {
    out.retlSyncs = [...resources.retlSyncs]
      .map((r) => ({
        name: r.name.trim(),
        enabled: r.enabled,
        driver: r.driver,
        connectionRef: { $secretRef: r.connectionRef.$secretRef.trim() },
        querySql: r.querySql.trim(),
        primaryKeyColumn: r.primaryKeyColumn.trim(),
        eventName: r.eventName,
        eventType: r.eventType,
        syncMode: r.syncMode,
        removedEventName: r.removedEventName ?? null,
        columnMapping: stableSortValue(r.columnMapping) as z.output<typeof ConnectionsRetlColumnMappingSchema>,
        defaultConsentScope: r.defaultConsentScope,
        scheduleMinutes: r.scheduleMinutes ?? null,
        ...(r.dependsOn && { dependsOn: r.dependsOn }),
      }))
      .sort((a, b) => compareCodePoints(a.name, b.name));
  }
  if (resources.linkDomain !== undefined) {
    out.linkDomain = resources.linkDomain
      ? {
          customDomain: resources.linkDomain.customDomain ? normalizeDomain(resources.linkDomain.customDomain) : null,
          brandName: resources.linkDomain.brandName.trim(),
          appleTeamId: resources.linkDomain.appleTeamId ? resources.linkDomain.appleTeamId.trim().toUpperCase() : null,
          appleBundleIds: [...new Set(resources.linkDomain.appleBundleIds.map((v) => v.trim()))].sort(compareCodePoints),
          appleAppClipIds: [...new Set(resources.linkDomain.appleAppClipIds.map((v) => v.trim()))].sort(compareCodePoints),
          applePaths: [...resources.linkDomain.applePaths.map((v) => v.trim())],
          iosAppStoreUrl: resources.linkDomain.iosAppStoreUrl ? canonicalizeUrl(resources.linkDomain.iosAppStoreUrl) : null,
          androidPackageName: resources.linkDomain.androidPackageName ? resources.linkDomain.androidPackageName.trim() : null,
          androidSha256Fingerprints: [
            ...new Set(resources.linkDomain.androidSha256Fingerprints.map((v) => v.trim().toUpperCase())),
          ].sort(compareCodePoints),
          defaultFallbackUrl: resources.linkDomain.defaultFallbackUrl
            ? canonicalizeUrl(resources.linkDomain.defaultFallbackUrl)
            : null,
        }
      : null;
  }
  if (resources.cdp !== undefined) {
    out.cdp = normalizeCdpV1(resources.cdp);
  }
  return out;
}

export function computeConnectionsConfigV1Hash(resources: ConnectionsConfigV1Resources): string {
  return sha256HexString(
    canonicalJsonV1({
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      resources,
    }),
  );
}

export function revisionForConnectionsConfigV1(doc: Pick<ConnectionsConfigV1Document, "content_sha256">): string {
  return `sha256:${doc.content_sha256}`;
}

export function canonicalizeConnectionsConfigV1(
  input: ConnectionsConfigV1Input | ConnectionsConfigV1Document | Omit<ConnectionsConfigV1Document, "content_sha256">,
): ConnectionsConfigV1Document {
  const parsed = ConnectionsConfigV1Schema.parse(input);
  const resources = normalizeResourcesV1(parsed.resources);
  const content_sha256 = computeConnectionsConfigV1Hash(resources);
  return {
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    content_sha256,
    resources,
  };
}

export function isConnectionsConfigV1(raw: unknown): boolean {
  return isPlainObject(raw) && raw.schema === CONNECTIONS_CONFIG_V1_SCHEMA_ID;
}

export function isLegacyConnectionsConfig(raw: unknown): boolean {
  return isPlainObject(raw) && raw.schemaVersion === CONNECTIONS_CONFIG_SCHEMA_VERSION;
}

function validatePublicHttpsUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "must be a valid URL";
  }
  if (u.protocol !== "https:") return "must use https:";
  if (u.username || u.password) return "must not embed credentials";
  if (isBlockedHostname(u.hostname)) return `host "${u.hostname}" is private or reserved`;
  return null;
}

function checkUniqueKeys(
  section: string,
  keys: readonly string[],
  issues: ConnectionsConfigValidationIssue[],
): void {
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) {
      issues.push({
        path: section,
        severity: "error",
        code: "duplicate_key",
        message: `Duplicate ${section} key "${key}"`,
      });
    }
    seen.add(key);
  }
}

function checkJourneyWebhooks(
  journey: { readonly graph: Record<string, unknown> },
  path: string,
  issues: ConnectionsConfigValidationIssue[],
): void {
  const nodes = journey.graph.nodes;
  if (!Array.isArray(nodes)) return;
  for (const node of nodes) {
    if (!node || typeof node !== "object" || (node as { type?: unknown }).type !== "webhook") continue;
    const url = (node as { url?: unknown }).url;
    if (typeof url !== "string") continue;
    const problem = validatePublicHttpsUrl(url);
    if (problem) {
      issues.push({
        path,
        severity: "error",
        code: "unsafe_journey_webhook_url",
        message: `Journey webhook URL ${problem}`,
      });
    }
  }
}

/**
 * Explicit adapter from legacy `archway.connections.config/1` to canonical `archway.connections.config.v1`.
 * Preserves section presence for partial edits and wraps `credentialRef`/`connectionRef` in `{ "$secretRef": "env:..." }`.
 */
export function fromLegacyConnectionsConfig(
  raw: unknown,
  options: ConnectionsConfigValidateOptions = {},
): ConnectionsConfigV1ValidationResult {
  const legacy = validateConnectionsConfig(raw, options);
  if (!legacy.valid || !legacy.normalized) {
    return {
      valid: false,
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      canonical: null,
      content_sha256: null,
      revision: null,
      adapted_from: CONNECTIONS_CONFIG_SCHEMA_VERSION,
      issues: legacy.issues,
      warnings: [],
    };
  }

  const rawRec = isPlainObject(raw) ? raw : {};
  const rawCdp = isPlainObject(rawRec.cdp) ? rawRec.cdp : null;
  const norm = legacy.normalized;

  const resources: Record<string, unknown> = {};
  if (Object.hasOwn(rawRec, "sources")) resources.sources = norm.sources;
  if (Object.hasOwn(rawRec, "destinations")) {
    resources.destinations = norm.destinations.map((d) => ({
      ...d,
      credentialRef: dbRefToSecretRef(d.credentialRef),
    }));
  }
  if (Object.hasOwn(rawRec, "trackingPlans")) resources.trackingPlans = norm.trackingPlans;
  if (Object.hasOwn(rawRec, "retlSyncs")) {
    resources.retlSyncs = norm.retlSyncs.map((r) => ({
      ...r,
      connectionRef: dbRefToSecretRef(r.connectionRef)!,
    }));
  }
  if (Object.hasOwn(rawRec, "linkDomain")) resources.linkDomain = norm.linkDomain;
  if (norm.cdp && rawCdp) {
    const cdpOut: Record<string, unknown> = {};
    if (Object.hasOwn(rawCdp, "idrPolicy") && norm.cdp.idrPolicy) cdpOut.idrPolicy = norm.cdp.idrPolicy;
    if (Object.hasOwn(rawCdp, "dataGraph") && norm.cdp.dataGraph !== undefined) cdpOut.dataGraph = norm.cdp.dataGraph;
    if (Object.hasOwn(rawCdp, "computedTraits")) cdpOut.computedTraits = norm.cdp.computedTraits;
    if (Object.hasOwn(rawCdp, "lists")) cdpOut.lists = norm.cdp.lists ?? [];
    if (Object.hasOwn(rawCdp, "audiences")) cdpOut.audiences = norm.cdp.audiences;
    if (Object.hasOwn(rawCdp, "journeys")) cdpOut.journeys = norm.cdp.journeys;
    resources.cdp = cdpOut;
  }

  const adapted = validateConnectionsConfigV1(
    {
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      resources,
    },
    options,
  );
  return {
    ...adapted,
    adapted_from: CONNECTIONS_CONFIG_SCHEMA_VERSION,
  };
}

/** Explicit adapter from canonical `archway.connections.config.v1` back to legacy `archway.connections.config/1`. */
export function toLegacyConnectionsConfig(
  input: ConnectionsConfigV1Document | ConnectionsConfigV1Input,
): ConnectionsWorkspaceConfig {
  const canonical = canonicalizeConnectionsConfigV1(input);
  const res = canonical.resources;
  return {
    schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION,
    sources: (res.sources ?? []).map((s) => ({ ...s })),
    destinations: (res.destinations ?? []).map((d) => ({
      ...d,
      config: { ...d.config },
      eventFilter: { ...d.eventFilter },
      credentialRef: secretRefToDbRef(d.credentialRef),
    })),
    trackingPlans: (res.trackingPlans ?? []).map((p) => ({
      ...p,
      rules: structuredClone(p.rules),
    })),
    retlSyncs: (res.retlSyncs ?? []).map((r) => ({
      ...r,
      connectionRef: secretRefToDbRef(r.connectionRef) ?? r.connectionRef.$secretRef,
      columnMapping: structuredClone(r.columnMapping),
    })),
    linkDomain: res.linkDomain ? structuredClone(res.linkDomain) : null,
    ...(res.cdp
      ? {
          cdp: {
            ...(res.cdp.idrPolicy ? { idrPolicy: structuredClone(res.cdp.idrPolicy) } : {}),
            ...(res.cdp.dataGraph !== undefined ? { dataGraph: structuredClone(res.cdp.dataGraph) } : {}),
            computedTraits: (res.cdp.computedTraits ?? []).map((t) => structuredClone(t)),
            ...(res.cdp.lists && res.cdp.lists.length > 0 ? { lists: res.cdp.lists.map((l) => ({ ...l })) } : {}),
            audiences: (res.cdp.audiences ?? []).map((a) => structuredClone(a)),
            journeys: (res.cdp.journeys ?? []).map((j) => structuredClone(j)),
          },
        }
      : {}),
  };
}

/**
 * Validates an `archway.connections.config.v1` document (or adapts legacy `archway.connections.config/1`).
 * Rejects unknown keys, prototype pollution, raw secrets (even inside `$secretRef`), SSRF URLs, write SQL,
 * duplicate keys, and incomplete link configurations.
 */
export function validateConnectionsConfigV1(
  raw: unknown,
  options: ConnectionsConfigValidateOptions = {},
): ConnectionsConfigV1ValidationResult {
  const fail = (
    issues: readonly ConnectionsConfigValidationIssue[],
    warnings: readonly ConnectionsConfigValidationIssue[] = [],
  ): ConnectionsConfigV1ValidationResult => ({
    valid: false,
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    canonical: null,
    content_sha256: null,
    revision: null,
    issues,
    warnings,
  });

  const treeCheck = checkTreeBoundsAndKeys(raw);
  if (!treeCheck.ok) {
    return fail([{ path: treeCheck.path, severity: "error", code: treeCheck.code, message: treeCheck.message }]);
  }

  const unstorable = firstUnstorable(raw);
  if (unstorable) {
    return fail([
      {
        path: unstorable.path || "config",
        severity: "error",
        code: "unstorable_value",
        message: unstorable.message,
      },
    ]);
  }

  if (isLegacyConnectionsConfig(raw)) {
    return fromLegacyConnectionsConfig(raw, options);
  }

  try {
    assertNoRawSecretsInConfigV1(raw);
  } catch (err) {
    if (err instanceof ConfigSecretRejectedError) {
      return fail([
        {
          path: err.fieldPath,
          severity: "error",
          code: "raw_secret_forbidden",
          message: err.message,
        },
      ]);
    }
    throw err;
  }

  const parsed = ConnectionsConfigV1Schema.safeParse(raw);
  if (!parsed.success) {
    return fail(
      parsed.error.issues.map((i) => ({
        path: i.path.join(".") || "config",
        severity: "error" as const,
        code: i.code,
        message: i.message,
      })),
    );
  }

  const issues: ConnectionsConfigValidationIssue[] = [];
  const warnings: ConnectionsConfigValidationIssue[] = [];
  const cfg = parsed.data;
  const res = cfg.resources;

  if (res.sources) {
    checkUniqueKeys("resources.sources", res.sources.map((s) => s.name.trim()), issues);
    for (const s of res.sources) {
      const trimmed = s.name.trim();
      if (trimmed.startsWith("__archway_") || trimmed.startsWith(RETL_SOURCE_PREFIX)) {
        issues.push({
          path: `resources.sources.${trimmed}.name`,
          severity: "error",
          code: "reserved_source_name",
          message: `Source name "${trimmed}" uses a reserved system prefix ("__archway_" or "retl:")`,
        });
      }
    }
  }

  if (res.destinations) {
    checkUniqueKeys("resources.destinations", res.destinations.map((d) => d.name.trim()), issues);
    for (const dest of res.destinations) {
      if (dest.type === "segment" && ("url" in dest.config || "host" in dest.config || "endpoint" in dest.config)) {
        issues.push({
          path: `resources.destinations.${dest.name}.config`,
          severity: "error",
          code: "unsafe_destination_url",
          message: "Segment endpoints are fixed by region",
        });
      }
      if ("money" in dest.config && !MoneyMappingSchema.safeParse(dest.config.money).success) {
        issues.push({
          path: `resources.destinations.${dest.name}.config.money`,
          severity: "error",
          code: "invalid_destination_config",
          message: "Invalid purchase or refund amount selection",
        });
      }
      if (!options.skipAdapterUrlChecks) {
        if (dest.type === "webhook" && typeof dest.config.url === "string") {
          const problem = validatePublicHttpsUrl(dest.config.url);
          if (problem) {
            issues.push({
              path: `resources.destinations.${dest.name}.config.url`,
              severity: "error",
              code: "unsafe_destination_url",
              message: `Webhook destination URL ${problem}`,
            });
          }
        }
        if (dest.type === "posthog" && typeof dest.config.host === "string") {
          const problem = validatePublicHttpsUrl(dest.config.host);
          if (problem) {
            issues.push({
              path: `resources.destinations.${dest.name}.config.host`,
              severity: "error",
              code: "unsafe_destination_url",
              message: `PostHog destination host ${problem}`,
            });
          }
        }
        if (dest.type === "clickhouse" && typeof dest.config.url === "string") {
          const problem = validatePublicHttpsUrl(dest.config.url);
          if (problem) {
            issues.push({
              path: `resources.destinations.${dest.name}.config.url`,
              severity: "error",
              code: "unsafe_destination_url",
              message: `ClickHouse destination URL ${problem}`,
            });
          }
        }
      }
    }
  }

  if (res.trackingPlans) {
    checkUniqueKeys("resources.trackingPlans", res.trackingPlans.map((p) => p.name.trim()), issues);
    const activePlans = res.trackingPlans.filter((p) => p.status === "active");
    if (activePlans.length > 1) {
      issues.push({
        path: "resources.trackingPlans",
        severity: "error",
        code: "multiple_active_tracking_plans",
        message: "At most one tracking plan can be active per workspace",
      });
    }
  }

  if (res.retlSyncs) {
    checkUniqueKeys("resources.retlSyncs", res.retlSyncs.map((r) => r.name.trim()), issues);
    checkRetlDependencies(res.retlSyncs, issues, "resources.retlSyncs");
    for (const sync of res.retlSyncs) {
      const sqlCheck =
        sync.driver === "postgres" || sync.driver === "clickhouse"
          ? validateReadOnlySql(sync.querySql)
          : validateExternalWarehouseSql(sync.querySql);
      if (!sqlCheck.ok) {
        issues.push({
          path: `resources.retlSyncs.${sync.name}.querySql`,
          severity: "error",
          code: "invalid_retl_sql",
          message: sqlCheck.error,
        });
      }
      if (sync.syncMode === "diff" && !sync.removedEventName) {
        issues.push({
          path: `resources.retlSyncs.${sync.name}.removedEventName`,
          severity: "error",
          code: "missing_removed_event_name",
          message: `Reverse ETL sync "${sync.name}" in diff mode requires removedEventName`,
        });
      }
    }
  }

  if (res.linkDomain) {
    const ld = res.linkDomain;
    if (ld.customDomain !== null) {
      const normalized = normalizeDomain(ld.customDomain);
      if (!CUSTOM_DOMAIN_RE.test(normalized) || isBlockedHostname(normalized)) {
        issues.push({
          path: "resources.linkDomain.customDomain",
          severity: "error",
          code: "invalid_custom_domain",
          message: `Link custom domain "${ld.customDomain}" is not a valid public hostname`,
        });
      }
    }
    if (ld.iosAppStoreUrl !== null) {
      const problem = validatePublicHttpsUrl(ld.iosAppStoreUrl);
      if (problem) {
        issues.push({
          path: "resources.linkDomain.iosAppStoreUrl",
          severity: "error",
          code: "unsafe_link_url",
          message: `iosAppStoreUrl ${problem}`,
        });
      }
    }
    if (ld.defaultFallbackUrl !== null) {
      const problem = validatePublicHttpsUrl(ld.defaultFallbackUrl);
      if (problem) {
        issues.push({
          path: "resources.linkDomain.defaultFallbackUrl",
          severity: "error",
          code: "unsafe_link_url",
          message: `defaultFallbackUrl ${problem}`,
        });
      }
    }
    if ((ld.appleTeamId !== null) !== (ld.appleBundleIds.length > 0)) {
      issues.push({
        path: "resources.linkDomain.appleTeamId",
        severity: "error",
        code: "apple_config_incomplete",
        message: "appleTeamId and appleBundleIds must be provided together",
      });
    }
    if ((ld.androidPackageName !== null) !== (ld.androidSha256Fingerprints.length > 0)) {
      issues.push({
        path: "resources.linkDomain.androidPackageName",
        severity: "error",
        code: "android_config_incomplete",
        message: "androidPackageName and androidSha256Fingerprints must be provided together",
      });
    }
  }

  if (res.cdp) {
    if (res.cdp.computedTraits) {
      checkUniqueKeys("resources.cdp.computedTraits", res.cdp.computedTraits.map((t) => t.key.trim()), issues);
    }
    if (res.cdp.lists) {
      checkUniqueKeys("resources.cdp.lists", res.cdp.lists.map((l) => l.name.trim()), issues);
    }
    if (res.cdp.audiences) {
      checkUniqueKeys("resources.cdp.audiences", res.cdp.audiences.map((a) => a.name.trim()), issues);
    }
    if (res.cdp.journeys) {
      checkUniqueKeys("resources.cdp.journeys", res.cdp.journeys.map((j) => j.name.trim()), issues);
      for (const journey of res.cdp.journeys) {
        checkJourneyWebhooks(journey, `resources.cdp.journeys.${journey.name}.graph.nodes`, issues);
      }
    }
  }

  if (issues.some((i) => i.severity === "error")) {
    return fail(issues, warnings);
  }

  const normalizedResources = normalizeResourcesV1(res);
  const content_sha256 = computeConnectionsConfigV1Hash(normalizedResources);
  const canonical: ConnectionsConfigV1Document = {
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    content_sha256,
    resources: normalizedResources,
  };

  if (cfg.content_sha256 && cfg.content_sha256 !== content_sha256) {
    warnings.push({
      path: "content_sha256",
      severity: "warning",
      code: "stale_content_hash",
      message: `content_sha256 differs from canonical digest ${content_sha256}`,
    });
  }

  return {
    valid: true,
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    canonical,
    content_sha256,
    revision: revisionForConnectionsConfigV1(canonical),
    issues,
    warnings,
  };
}

function deepMergeOverlayValue(base: unknown, patch: unknown, depth = 0): unknown {
  if (depth > MAX_CONFIG_DEPTH) {
    throw new ConnectionsConfigOverlayError(
      "config_too_deep",
      "overlay",
      `Overlay exceeds maximum nesting depth of ${MAX_CONFIG_DEPTH}`,
    );
  }
  if (patch === null || patch === undefined) return patch;
  if (isSecretRefObject(patch) || isSecretRefObject(base)) {
    return structuredClone(patch);
  }
  if (Array.isArray(patch) || !isPlainObject(patch) || !isPlainObject(base)) {
    return structuredClone(patch);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(base)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
    out[k] = structuredClone(v);
  }
  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) {
      throw new ConnectionsConfigOverlayError("forbidden_key", k, `Forbidden prototype key "${k}" in overlay`);
    }
    if (v === undefined) continue;
    out[k] = Object.hasOwn(out, k) ? deepMergeOverlayValue(out[k], v, depth + 1) : structuredClone(v);
  }
  return out;
}

function mergeKeyedResourceArray(
  baseItems: unknown,
  overlayItems: unknown,
  keyField: "name" | "key",
  path: string,
): unknown[] {
  if (!Array.isArray(overlayItems)) {
    throw new ConnectionsConfigOverlayError("invalid_overlay", path, `Overlay "${path}" must be an array`);
  }
  const baseList = Array.isArray(baseItems) ? baseItems : [];
  const merged = baseList.map((item) => structuredClone(item));
  const indexByKey = new Map<string, number>();

  for (let i = 0; i < merged.length; i++) {
    const item = merged[i];
    if (isPlainObject(item) && typeof item[keyField] === "string") {
      indexByKey.set((item[keyField] as string).trim(), i);
    }
  }

  const seenOverlayKeys = new Set<string>();
  for (let i = 0; i < overlayItems.length; i++) {
    const patch = overlayItems[i];
    if (!isPlainObject(patch)) {
      throw new ConnectionsConfigOverlayError("invalid_overlay", `${path}[${i}]`, `Overlay item "${path}[${i}]" must be an object`);
    }
    const rawKey = patch[keyField];
    if (typeof rawKey !== "string" || !rawKey.trim()) {
      throw new ConnectionsConfigOverlayError(
        "invalid_overlay",
        `${path}[${i}].${keyField}`,
        `Overlay item "${path}[${i}]" must define non-empty "${keyField}"`,
      );
    }
    const key = rawKey.trim();
    if (seenOverlayKeys.has(key)) {
      throw new ConnectionsConfigOverlayError(
        "duplicate_key",
        `${path}[${i}].${keyField}`,
        `Duplicate overlay key "${key}" in "${path}"`,
      );
    }
    seenOverlayKeys.add(key);
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      merged[existingIdx] = deepMergeOverlayValue(merged[existingIdx], patch);
    } else {
      indexByKey.set(key, merged.length);
      merged.push(structuredClone(patch));
    }
  }
  return merged;
}

const ALLOWED_OVERLAY_ROOT_KEYS = new Set(["schema", "schema_version", "resources"]);
const ALLOWED_OVERLAY_RESOURCE_KEYS = new Set(["sources", "destinations", "trackingPlans", "retlSyncs", "linkDomain", "cdp"]);
const ALLOWED_OVERLAY_CDP_KEYS = new Set(["idrPolicy", "dataGraph", "computedTraits", "lists", "audiences", "journeys"]);

/**
 * Merges a minimal environment overlay onto an `archway.connections.config.v1` base document.
 * Enforces strict prototype-key guards, deep merges singletons (`linkDomain`, `cdp.idrPolicy`, `cdp.dataGraph`),
 * atomically replaces `{ "$secretRef": ... }` objects, and performs keyed upsert merges on resource arrays.
 */
export function mergeConnectionsConfigOverlay(base: unknown, overlay: unknown): Record<string, unknown> {
  const baseTree = checkTreeBoundsAndKeys(base, "base");
  if (!baseTree.ok) {
    throw new ConnectionsConfigOverlayError(baseTree.code, baseTree.path, baseTree.message);
  }
  const overlayTree = checkTreeBoundsAndKeys(overlay, "overlay");
  if (!overlayTree.ok) {
    throw new ConnectionsConfigOverlayError(overlayTree.code, overlayTree.path, overlayTree.message);
  }
  if (!isPlainObject(base)) {
    throw new ConnectionsConfigOverlayError("invalid_base", "base", "Base config must be a JSON object");
  }
  if (!isPlainObject(overlay)) {
    throw new ConnectionsConfigOverlayError("invalid_overlay", "overlay", "Overlay must be a JSON object");
  }
  for (const key of Object.keys(overlay)) {
    if (!ALLOWED_OVERLAY_ROOT_KEYS.has(key)) {
      throw new ConnectionsConfigOverlayError("unknown_overlay_key", `overlay.${key}`, `Unknown overlay top-level key "${key}"`);
    }
  }
  if (overlay.schema !== undefined && overlay.schema !== CONNECTIONS_CONFIG_V1_SCHEMA_ID) {
    throw new ConnectionsConfigOverlayError(
      "invalid_overlay_schema",
      "overlay.schema",
      `Overlay schema must be "${CONNECTIONS_CONFIG_V1_SCHEMA_ID}"`,
    );
  }
  if (overlay.schema_version !== undefined && overlay.schema_version !== CONNECTIONS_CONFIG_V1_SCHEMA_VERSION) {
    throw new ConnectionsConfigOverlayError(
      "invalid_overlay_schema",
      "overlay.schema_version",
      `Overlay schema_version must be "${CONNECTIONS_CONFIG_V1_SCHEMA_VERSION}"`,
    );
  }

  const baseResources = isPlainObject(base.resources) ? structuredClone(base.resources) : {};
  const overlayResources = overlay.resources;
  if (overlayResources === undefined) {
    const { content_sha256: _ignored, ...rest } = base;
    return { ...structuredClone(rest), resources: baseResources };
  }
  if (!isPlainObject(overlayResources)) {
    throw new ConnectionsConfigOverlayError("invalid_overlay", "overlay.resources", "Overlay resources must be a JSON object");
  }

  const nextResources: Record<string, unknown> = { ...baseResources };
  for (const [section, patchVal] of Object.entries(overlayResources)) {
    if (!ALLOWED_OVERLAY_RESOURCE_KEYS.has(section)) {
      throw new ConnectionsConfigOverlayError(
        "unknown_overlay_key",
        `overlay.resources.${section}`,
        `Unknown overlay resources section "${section}"`,
      );
    }
    if (patchVal === undefined) continue;
    if (section === "sources" || section === "destinations" || section === "trackingPlans" || section === "retlSyncs") {
      nextResources[section] = mergeKeyedResourceArray(nextResources[section], patchVal, "name", `resources.${section}`);
    } else if (section === "linkDomain") {
      nextResources.linkDomain =
        patchVal === null ? null : deepMergeOverlayValue(nextResources.linkDomain, patchVal);
    } else if (section === "cdp") {
      if (!isPlainObject(patchVal)) {
        throw new ConnectionsConfigOverlayError("invalid_overlay", "overlay.resources.cdp", "Overlay cdp must be a JSON object");
      }
      const nextCdp: Record<string, unknown> = isPlainObject(nextResources.cdp)
        ? structuredClone(nextResources.cdp)
        : {};
      for (const [cdpKey, cdpVal] of Object.entries(patchVal)) {
        if (!ALLOWED_OVERLAY_CDP_KEYS.has(cdpKey)) {
          throw new ConnectionsConfigOverlayError(
            "unknown_overlay_key",
            `overlay.resources.cdp.${cdpKey}`,
            `Unknown overlay CDP section "${cdpKey}"`,
          );
        }
        if (cdpVal === undefined) continue;
        if (cdpKey === "computedTraits") {
          nextCdp.computedTraits = mergeKeyedResourceArray(nextCdp.computedTraits, cdpVal, "key", "resources.cdp.computedTraits");
        } else if (cdpKey === "lists" || cdpKey === "audiences" || cdpKey === "journeys") {
          nextCdp[cdpKey] = mergeKeyedResourceArray(nextCdp[cdpKey], cdpVal, "name", `resources.cdp.${cdpKey}`);
        } else if (cdpKey === "idrPolicy" || cdpKey === "dataGraph") {
          nextCdp[cdpKey] = cdpVal === null ? null : deepMergeOverlayValue(nextCdp[cdpKey], cdpVal);
        }
      }
      nextResources.cdp = nextCdp;
    }
  }

  const { content_sha256: _dropHash, ...baseWithoutHash } = base;
  return {
    ...structuredClone(baseWithoutHash),
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    resources: nextResources,
  };
}

function mergeKeyedItemsForEffective<T>(
  currentItems: readonly T[],
  desiredItems: readonly T[] | undefined,
  keyOf: (item: T) => string,
  prune: boolean,
): T[] {
  if (desiredItems === undefined) {
    return prune ? [] : [...currentItems];
  }
  if (prune) {
    return [...desiredItems].sort((a, b) => compareCodePoints(keyOf(a), keyOf(b)));
  }
  const merged = new Map<string, T>();
  for (const item of currentItems) merged.set(keyOf(item), item);
  for (const item of desiredItems) merged.set(keyOf(item), item);
  return [...merged.values()].sort((a, b) => compareCodePoints(keyOf(a), keyOf(b)));
}

/**
 * Computes the effective canonical post-apply configuration given `current`, `desired`, and `prune`.
 * When `prune: false`, omitted optional sections and unmanaged items in `current` are preserved intact.
 */
export function buildEffectiveConnectionsConfigV1(
  currentInput: ConnectionsConfigV1Document | ConnectionsConfigV1Input,
  desiredInput: ConnectionsConfigV1Document | ConnectionsConfigV1Input,
  prune = false,
): ConnectionsConfigV1Document {
  const current = canonicalizeConnectionsConfigV1(currentInput);
  const desired = canonicalizeConnectionsConfigV1(desiredInput);
  const cur = current.resources;
  const des = desired.resources;

  const sources =
    cur.sources !== undefined || des.sources !== undefined
      ? mergeKeyedItemsForEffective(cur.sources ?? [], des.sources, (s) => s.name, prune)
      : undefined;
  const destinations =
    cur.destinations !== undefined || des.destinations !== undefined
      ? mergeKeyedItemsForEffective(cur.destinations ?? [], des.destinations, (d) => d.name, prune)
      : undefined;
  const trackingPlans =
    cur.trackingPlans !== undefined || des.trackingPlans !== undefined
      ? mergeKeyedItemsForEffective(cur.trackingPlans ?? [], des.trackingPlans, (p) => p.name, prune)
      : undefined;
  const retlSyncs =
    cur.retlSyncs !== undefined || des.retlSyncs !== undefined
      ? mergeKeyedItemsForEffective(cur.retlSyncs ?? [], des.retlSyncs, (r) => r.name, prune)
      : undefined;

  let linkDomain: ConnectionsLinkDomainV1 | null | undefined;
  if (des.linkDomain !== undefined) {
    if (des.linkDomain === null) {
      linkDomain = prune ? null : (cur.linkDomain ?? null);
    } else {
      linkDomain = des.linkDomain;
    }
  } else if (cur.linkDomain !== undefined) {
    linkDomain = prune ? null : cur.linkDomain;
  }

  let cdp: ConnectionsCdpConfigV1 | undefined;
  if (cur.cdp !== undefined || des.cdp !== undefined) {
    const curCdp = cur.cdp;
    const desCdp = des.cdp;
    const nextCdp: {
      idrPolicy?: ConnectionsIdrPolicyV1;
      dataGraph?: Record<string, unknown> | null;
      computedTraits?: z.output<typeof CdpComputedTraitV1Schema>[];
      lists?: z.output<typeof CdpListSchema>[];
      audiences?: z.output<typeof CdpSegmentV1Schema>[];
      journeys?: Omit<z.output<typeof CdpJourneyV1Schema>, "observedStatus">[];
    } = {};

    if (desCdp?.idrPolicy !== undefined) nextCdp.idrPolicy = desCdp.idrPolicy;
    else if (curCdp?.idrPolicy !== undefined) nextCdp.idrPolicy = curCdp.idrPolicy;

    if (desCdp?.dataGraph !== undefined) nextCdp.dataGraph = desCdp.dataGraph;
    else if (curCdp?.dataGraph !== undefined) nextCdp.dataGraph = prune ? null : curCdp.dataGraph;

    if (curCdp?.computedTraits !== undefined || desCdp?.computedTraits !== undefined) {
      nextCdp.computedTraits = mergeKeyedItemsForEffective(
        curCdp?.computedTraits ?? [],
        desCdp?.computedTraits,
        (t) => t.key,
        prune,
      );
    }
    if (curCdp?.lists !== undefined || desCdp?.lists !== undefined) {
      nextCdp.lists = mergeKeyedItemsForEffective(curCdp?.lists ?? [], desCdp?.lists, (l) => l.name, prune);
    }
    if (curCdp?.audiences !== undefined || desCdp?.audiences !== undefined) {
      nextCdp.audiences = mergeKeyedItemsForEffective(
        curCdp?.audiences ?? [],
        desCdp?.audiences,
        (a) => a.name,
        prune,
      );
    }
    if (curCdp?.journeys !== undefined || desCdp?.journeys !== undefined) {
      nextCdp.journeys = mergeKeyedItemsForEffective(
        curCdp?.journeys ?? [],
        desCdp?.journeys,
        (j) => j.name,
        prune,
      );
    }
    cdp = nextCdp;
  }

  const effectiveResources: ConnectionsConfigV1Resources = {
    ...(sources !== undefined ? { sources } : {}),
    ...(destinations !== undefined ? { destinations } : {}),
    ...(trackingPlans !== undefined ? { trackingPlans } : {}),
    ...(retlSyncs !== undefined ? { retlSyncs } : {}),
    ...(linkDomain !== undefined ? { linkDomain } : {}),
    ...(cdp !== undefined ? { cdp } : {}),
  };

  const content_sha256 = computeConnectionsConfigV1Hash(effectiveResources);
  return {
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    content_sha256,
    resources: effectiveResources,
  };
}

const CONSENT_SCOPE_RANK: Readonly<Record<string, number>> = {
  denied: 0,
  unknown: 1,
  analytics: 2,
  marketing: 3,
};

const DEST_CONSENT_RANK: Readonly<Record<string, number>> = {
  marketing: 2,
  analytics: 1,
  none: 0,
};

function diffKeyedSectionV1<T>(
  section: string,
  currentItems: readonly T[],
  desiredItems: readonly T[] | undefined,
  keyOf: (item: T) => string,
  prune: boolean,
  changes: ConnectionsConfigV1DiffChange[],
  unmanaged: string[],
  warnings: string[],
): void {
  const curMap = new Map(currentItems.map((item) => [keyOf(item), item]));

  if (desiredItems === undefined) {
    for (const key of [...curMap.keys()].sort(compareCodePoints)) {
      const before = curMap.get(key)!;
      if (prune) {
        changes.push({ resource: `${section}.${key}`, section, key, action: "delete", before, after: null });
      } else {
        unmanaged.push(`${section}.${key}`);
      }
    }
    if (!prune && curMap.size > 0) {
      warnings.push(`${section} section omitted in config (${curMap.size} workspace resource(s) preserved)`);
    }
    return;
  }

  const desMap = new Map(desiredItems.map((item) => [keyOf(item), item]));
  const allKeys = [...new Set([...curMap.keys(), ...desMap.keys()])].sort(compareCodePoints);

  for (const key of allKeys) {
    const hasCur = curMap.has(key);
    const hasDes = desMap.has(key);
    const before = curMap.get(key);
    const after = desMap.get(key);
    const resource = `${section}.${key}`;

    if (!hasCur && hasDes) {
      changes.push({ resource, section, key, action: "create", before: null, after });
    } else if (hasCur && !hasDes) {
      if (prune) {
        changes.push({ resource, section, key, action: "delete", before, after: null });
      } else {
        unmanaged.push(resource);
        warnings.push(`${resource} exists in workspace but not in config (non-destructive apply preserves it)`);
      }
    } else if (canonicalJsonV1(before) !== canonicalJsonV1(after)) {
      changes.push({ resource, section, key, action: "update", before, after });
    } else {
      changes.push({ resource, section, key, action: "unchanged", before, after });
    }
  }
}

export function diffConnectionsConfigV1(
  currentInput: ConnectionsConfigV1Document | ConnectionsConfigV1Input,
  desiredInput: ConnectionsConfigV1Document | ConnectionsConfigV1Input,
  options: { readonly prune?: boolean } = {},
): ConnectionsConfigV1DiffPlan {
  const prune = options.prune === true;
  const current = canonicalizeConnectionsConfigV1(currentInput);
  const desired = canonicalizeConnectionsConfigV1(desiredInput);
  const effectiveDesired = buildEffectiveConnectionsConfigV1(current, desired, prune);

  const cur = current.resources;
  const des = desired.resources;

  const changes: ConnectionsConfigV1DiffChange[] = [];
  const unmanaged: string[] = [];
  const warnings: string[] = [];

  diffKeyedSectionV1("sources", cur.sources ?? [], des.sources, (s) => s.name, prune, changes, unmanaged, warnings);
  diffKeyedSectionV1(
    "destinations",
    cur.destinations ?? [],
    des.destinations,
    (d) => d.name,
    prune,
    changes,
    unmanaged,
    warnings,
  );
  diffKeyedSectionV1(
    "trackingPlans",
    cur.trackingPlans ?? [],
    des.trackingPlans,
    (p) => p.name,
    prune,
    changes,
    unmanaged,
    warnings,
  );
  diffKeyedSectionV1(
    "retlSyncs",
    cur.retlSyncs ?? [],
    des.retlSyncs,
    (r) => r.name,
    prune,
    changes,
    unmanaged,
    warnings,
  );

  // linkDomain singleton
  const curLink = cur.linkDomain ?? null;
  if (des.linkDomain !== undefined) {
    if (des.linkDomain === null) {
      if (curLink !== null) {
        if (prune) {
          changes.push({
            resource: "linkDomain.workspace",
            section: "linkDomain",
            key: "workspace",
            action: "delete",
            before: curLink,
            after: null,
          });
        } else {
          unmanaged.push("linkDomain.workspace");
          warnings.push("linkDomain.workspace exists in workspace but is null in config (non-destructive apply preserves it)");
        }
      }
    } else if (curLink === null) {
      changes.push({
        resource: "linkDomain.workspace",
        section: "linkDomain",
        key: "workspace",
        action: "create",
        before: null,
        after: des.linkDomain,
      });
    } else if (canonicalJsonV1(curLink) !== canonicalJsonV1(des.linkDomain)) {
      changes.push({
        resource: "linkDomain.workspace",
        section: "linkDomain",
        key: "workspace",
        action: "update",
        before: curLink,
        after: des.linkDomain,
      });
    } else {
      changes.push({
        resource: "linkDomain.workspace",
        section: "linkDomain",
        key: "workspace",
        action: "unchanged",
        before: curLink,
        after: des.linkDomain,
      });
    }
  } else if (curLink !== null) {
    if (prune) {
      changes.push({
        resource: "linkDomain.workspace",
        section: "linkDomain",
        key: "workspace",
        action: "delete",
        before: curLink,
        after: null,
      });
    } else {
      unmanaged.push("linkDomain.workspace");
      warnings.push("linkDomain section omitted in config (workspace link domain preserved)");
    }
  }

  // Optional CDP section
  if (cur.cdp !== undefined || des.cdp !== undefined) {
    const curCdp = cur.cdp;
    const desCdp = des.cdp;

    if (desCdp?.idrPolicy !== undefined) {
      const same = curCdp?.idrPolicy !== undefined && canonicalJsonV1(curCdp.idrPolicy) === canonicalJsonV1(desCdp.idrPolicy);
      changes.push({
        resource: "cdp.idrPolicy.workspace",
        section: "cdp.idrPolicy",
        key: "workspace",
        action: same ? "unchanged" : "update",
        before: curCdp?.idrPolicy ?? null,
        after: desCdp.idrPolicy,
      });
    }

    if (desCdp?.dataGraph !== undefined) {
      const curGraph = curCdp?.dataGraph ?? null;
      const same = canonicalJsonV1(curGraph) === canonicalJsonV1(desCdp.dataGraph);
      changes.push({
        resource: "cdp.dataGraph.workspace",
        section: "cdp.dataGraph",
        key: "workspace",
        action: same ? "unchanged" : "update",
        before: curGraph,
        after: desCdp.dataGraph,
      });
    } else if (prune && curCdp?.dataGraph) {
      changes.push({
        resource: "cdp.dataGraph.workspace",
        section: "cdp.dataGraph",
        key: "workspace",
        action: "update",
        before: curCdp.dataGraph,
        after: null,
      });
    }

    diffKeyedSectionV1(
      "cdp.computedTraits",
      curCdp?.computedTraits ?? [],
      desCdp?.computedTraits,
      (t) => t.key,
      prune,
      changes,
      unmanaged,
      warnings,
    );
    diffKeyedSectionV1(
      "cdp.lists",
      curCdp?.lists ?? [],
      desCdp?.lists,
      (l) => l.name,
      prune,
      changes,
      unmanaged,
      warnings,
    );
    diffKeyedSectionV1(
      "cdp.audiences",
      curCdp?.audiences ?? [],
      desCdp?.audiences,
      (a) => a.name,
      prune,
      changes,
      unmanaged,
      warnings,
    );
    diffKeyedSectionV1(
      "cdp.journeys",
      curCdp?.journeys ?? [],
      desCdp?.journeys,
      (j) => j.name,
      prune,
      changes,
      unmanaged,
      warnings,
    );
  }

  let create = 0;
  let update = 0;
  let del = 0;
  let unchanged = 0;
  for (const change of changes) {
    if (change.action === "create") create += 1;
    else if (change.action === "update") update += 1;
    else if (change.action === "delete") del += 1;
    else unchanged += 1;
  }

  const has_changes = create + update + del > 0;
  const reasons: string[] = [];
  let riskLevel: ConnectionsConfigV1RiskLevel = has_changes ? "low" : "none";
  const elevate = (next: "medium" | "high", reason: string) => {
    reasons.push(reason);
    if (next === "high") riskLevel = "high";
    else if (riskLevel !== "high") riskLevel = "medium";
  };

  for (const change of changes) {
    if (change.action === "unchanged") continue;

    if (change.section === "sources" && change.action === "update") {
      const before = change.before as ConnectionsSourceV1;
      const after = change.after as ConnectionsSourceV1;
      if ((CONSENT_SCOPE_RANK[after.defaultConsentScope] ?? 0) > (CONSENT_SCOPE_RANK[before.defaultConsentScope] ?? 0)) {
        elevate(
          "high",
          `sources.${change.key} widens defaultConsentScope from "${before.defaultConsentScope}" to "${after.defaultConsentScope}"`,
        );
      }
    }

    if (change.section === "destinations" && (change.action === "create" || change.action === "update")) {
      const before = change.before as ConnectionsDestinationV1 | null;
      const after = change.after as ConnectionsDestinationV1;
      if (before) {
        const prevRank = DEST_CONSENT_RANK[before.consentCategory ?? "none"] ?? 0;
        const nextRank = DEST_CONSENT_RANK[after.consentCategory ?? "none"] ?? 0;
        if (nextRank < prevRank) {
          elevate(
            "high",
            `destinations.${change.key} weakens consentCategory from "${before.consentCategory ?? "adapter default"}" to "${after.consentCategory ?? "adapter default"}"`,
          );
        }
      }
      const wasLive = Boolean(before && before.enabled && !before.testMode);
      const isLive = after.enabled && !after.testMode;
      if (isLive && !wasLive) {
        elevate("high", `destinations.${change.key} enables live non-testMode delivery`);
      }
    }

    if (change.section === "trackingPlans" && (change.action === "create" || change.action === "update")) {
      const after = change.after as ConnectionsTrackingPlanV1;
      const modes = [after.enforcementMode, ...(after.rules.sources ?? []).map((source) => source.enforcement_mode)];
      if (modes.includes("drop")) {
        elevate("high", `trackingPlans.${change.key} uses enforcementMode "drop"`);
      } else if (modes.includes("quarantine")) {
        elevate("medium", `trackingPlans.${change.key} uses enforcementMode "quarantine"`);
      }
    }

    if (change.section === "retlSyncs" && (change.action === "create" || change.action === "update")) {
      const before = change.before as ConnectionsRetlSyncV1 | null;
      const after = change.after as ConnectionsRetlSyncV1;
      if (
        before &&
        (CONSENT_SCOPE_RANK[after.defaultConsentScope] ?? 0) > (CONSENT_SCOPE_RANK[before.defaultConsentScope] ?? 0)
      ) {
        elevate(
          "high",
          `retlSyncs.${change.key} widens defaultConsentScope from "${before.defaultConsentScope}" to "${after.defaultConsentScope}"`,
        );
      }
      if (before?.dependsOn && before.dependsOn !== after.dependsOn) {
        elevate("medium", `retlSyncs.${change.key} changes a run prerequisite`);
      }
      if (after.enabled && !before?.enabled) {
        elevate("medium", `retlSyncs.${change.key} enables scheduled Reverse ETL ingestion`);
      }
    }

    if (change.section === "linkDomain") {
      const before = change.before as ConnectionsLinkDomainV1 | null;
      const after = change.after as ConnectionsLinkDomainV1 | null;
      if ((before?.customDomain ?? null) !== (after?.customDomain ?? null)) {
        elevate(
          "high",
          `linkDomain.customDomain changed from "${before?.customDomain ?? "none"}" to "${after?.customDomain ?? "none"}" (resets domain verification)`,
        );
      } else {
        elevate("medium", "linkDomain app association or fallback settings changed");
      }
    }

    if (change.section === "cdp.idrPolicy" && change.action === "update") {
      const before = change.before as ConnectionsIdrPolicyV1 | null;
      const after = change.after as ConnectionsIdrPolicyV1;
      if (before?.strictAuth === true && after.strictAuth === false) {
        elevate("high", "cdp.idrPolicy disables strictAuth identity resolution guard");
      }
    }

    if (change.section === "cdp.dataGraph" && change.action === "update") {
      elevate("medium", "cdp.dataGraph schema graph change requires trait/audience re-materialization");
    }
  }

  if (del > 0) {
    elevate("high", `prune deletes ${del} unmanaged resource(s)`);
  }

  const current_revision = revisionForConnectionsConfigV1(current);
  const desired_revision = revisionForConnectionsConfigV1(effectiveDesired);
  const plan_hash = `sha256:${sha256HexString(
    canonicalJsonV1({
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      current_revision,
      desired_revision,
      prune,
      changes: changes
        .filter((c) => c.action !== "unchanged")
        .map(({ resource, section, key, action, before, after }) => ({
          resource,
          section,
          key,
          action,
          before: before ?? null,
          after: after ?? null,
        })),
    }),
  )}`;

  unmanaged.sort(compareCodePoints);

  return {
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    current_revision,
    desired_revision,
    plan_hash,
    prune,
    has_changes,
    summary: { create, update, delete: del, unchanged },
    risk: { level: riskLevel, reasons },
    changes,
    unmanaged,
    warnings,
  };
}

/** Emits a Draft 2020-12 JSON Schema for `archway.connections.config.v1` with zero external dependencies. */
export function getConnectionsConfigJsonSchema(): Record<string, unknown> {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: CONNECTIONS_CONFIG_V1_SCHEMA_URI,
    title: "Archway Connections Declarative Configuration (archway.connections.config.v1)",
    type: "object",
    additionalProperties: false,
    required: ["schema", "schema_version", "resources"],
    $defs: {
      SecretRef: {
        type: "object",
        additionalProperties: false,
        required: ["$secretRef"],
        properties: {
          $secretRef: {
            type: "string",
            pattern: SECRET_REF_PATTERN.source,
            description:
              "Structured secret locator (env:, custody:, vault:, doppler:, connect:, kms:, or aws-sm:). Raw secrets are rejected.",
          },
        },
      },
      NullableSecretRef: {
        anyOf: [{ $ref: "#/$defs/SecretRef" }, { type: "null" }],
      },
      ConsentScope: {
        type: "string",
        enum: ["marketing", "analytics", "denied", "unknown"],
      },
      EventFilter: {
        type: "object",
        additionalProperties: false,
        properties: {
          sourceNames: { type: "array", minItems: 1, items: { type: "string", minLength: 1, maxLength: 133 } },
          include: { type: "array", items: { type: "string", minLength: 1, maxLength: 128 } },
          exclude: { type: "array", items: { type: "string", minLength: 1, maxLength: 128 } },
          when: { anyOf: [{ type: "string", minLength: 1, maxLength: 2048 }, { type: "object" }] },
        },
      },
      Source: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "name"],
        properties: {
          kind: { type: "string", enum: [...CONFIG_SOURCE_KINDS] },
          name: { type: "string", minLength: 1, maxLength: 128 },
          defaultConsentScope: { $ref: "#/$defs/ConsentScope" },
          environment: { type: "string", enum: ["test", "preview", "production"] },
          rateLimitPerMinute: { type: "integer", minimum: 1, maximum: MAX_SOURCE_RATE_LIMIT_PER_MINUTE },
          disabled: { type: "boolean" },
          observedKeyPrefix: { type: ["string", "null"] },
        },
      },
      Destination: {
        type: "object",
        additionalProperties: false,
        required: ["type", "name"],
        properties: {
          type: { type: "string", minLength: 1, maxLength: 64 },
          name: { type: "string", minLength: 1, maxLength: 128 },
          enabled: { type: "boolean" },
          config: { type: "object" },
          eventFilter: { $ref: "#/$defs/EventFilter" },
          consentCategory: { type: ["string", "null"], enum: ["marketing", "analytics", null] },
          testMode: { type: "boolean" },
          credentialRef: { $ref: "#/$defs/NullableSecretRef" },
          retryWindowHours: { type: "integer", minimum: 1, maximum: 336 },
          maxConcurrency: { type: ["integer", "null"], minimum: 1, maximum: 256 },
          requestsPerSecond: { type: ["number", "null"], exclusiveMinimum: 0, maximum: 10000 },
          observedNeedsReauth: { type: "boolean" },
          observedPausedReason: { type: ["string", "null"] },
        },
      },
      TrackingPlan: {
        type: "object",
        additionalProperties: false,
        required: ["name", "enforcementMode", "rules"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 80, pattern: TRACKING_PLAN_NAME_RE.source },
          status: { type: "string", enum: ["draft", "active", "disabled"] },
          enforcementMode: { type: "string", enum: ["observe", "quarantine", "drop"] },
          rules: {
            type: "object",
            additionalProperties: false,
            dependentRequired: { versions: ["sources"], sources: ["versions"] },
            properties: {
              allow_unlisted_events: { type: "boolean" },
              events: { type: "object" },
              versions: {
                type: "object", minProperties: 1, maxProperties: 20,
                propertyNames: { pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" },
                additionalProperties: {
                  type: "object", additionalProperties: false, required: ["events"],
                  properties: { allow_unlisted_events: { type: "boolean" }, events: { type: "object" } },
                },
              },
              sources: {
                type: "array", maxItems: 100,
                items: {
                  type: "object", additionalProperties: false, required: ["name", "version", "enforcement_mode"],
                  properties: {
                    name: { type: "string", minLength: 1, maxLength: 128 },
                    version: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" },
                    enforcement_mode: { type: "string", enum: ["observe", "quarantine", "drop"] },
                  },
                },
              },
            },
          },
        },
      },
      RetlSync: {
        type: "object",
        additionalProperties: false,
        required: ["name", "driver", "connectionRef", "querySql", "primaryKeyColumn"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 128 },
          enabled: { type: "boolean" },
          driver: { type: "string", enum: [...CONFIG_RETL_DRIVERS] },
          connectionRef: { $ref: "#/$defs/SecretRef" },
          querySql: { type: "string", minLength: 1, maxLength: 16384 },
          primaryKeyColumn: { type: "string", minLength: 1, maxLength: 128 },
          eventName: { type: "string", minLength: 1, maxLength: 128 },
          eventType: { type: "string", enum: ["track", "identify", "group"] },
          syncMode: { type: "string", enum: ["upsert", "insert_only", "diff"] },
          removedEventName: { type: ["string", "null"] },
          columnMapping: { type: "object" },
          defaultConsentScope: { $ref: "#/$defs/ConsentScope" },
          dependsOn: { type: "string", minLength: 1, maxLength: 128 },
          scheduleMinutes: { type: ["integer", "null"], minimum: 1, maximum: 10080 },
          observedLastRunStatus: { type: ["string", "null"], enum: ["ok", "error", "cancelled", null] },
        },
      },
      LinkDomain: {
        type: "object",
        additionalProperties: false,
        properties: {
          customDomain: { type: ["string", "null"], maxLength: 253 },
          brandName: { type: "string", minLength: 1, maxLength: 128 },
          appleTeamId: { type: ["string", "null"], maxLength: 32 },
          appleBundleIds: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 128 } },
          appleAppClipIds: { type: "array", maxItems: 16, items: { type: "string", minLength: 1, maxLength: 128 } },
          applePaths: { type: "array", maxItems: 64, items: { type: "string", minLength: 1, maxLength: 128 } },
          iosAppStoreUrl: { type: ["string", "null"], maxLength: 2048 },
          androidPackageName: { type: ["string", "null"], maxLength: 128 },
          androidSha256Fingerprints: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 128 } },
          defaultFallbackUrl: { type: ["string", "null"], maxLength: 2048 },
          observedDomainVerified: { type: "boolean" },
        },
      },
      CdpConfig: {
        type: "object",
        additionalProperties: false,
        properties: {
          idrPolicy: {
            type: "object",
            additionalProperties: false,
            properties: {
              strictAuth: { type: "boolean" },
              maxInstanceIds: { type: "integer", minimum: 1, maximum: 10000 },
              maxEmailHashes: { type: "integer", minimum: 1, maximum: 10000 },
              maxPhoneHashes: { type: "integer", minimum: 1, maximum: 10000 },
              denylistValues: { type: "array", maxItems: 1000, items: { type: "string", minLength: 1, maxLength: 512 } },
              enableAccountGraph: { type: "boolean" },
              enableHouseholdGraph: { type: "boolean" },
            },
          },
          dataGraph: { anyOf: [{ type: "object" }, { type: "null" }] },
          computedTraits: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["key", "name", "sourceKind", "aggregation", "window"],
              properties: {
                key: { type: "string", minLength: 1, maxLength: 64 },
                name: { type: "string", minLength: 1, maxLength: 128 },
                sourceKind: { type: "string", enum: ["events", "data_graph"] },
                eventName: { type: ["string", "null"] },
                entityName: { type: ["string", "null"] },
                propertyPath: { type: ["string", "null"], maxLength: 74 },
                aggregation: {
                  type: "string",
                  enum: ["count", "sum", "avg", "min", "max", "first", "last", "most_frequent", "exists"],
                },
                window: { type: "string", enum: ["7d", "30d", "90d", "365d", "lifetime"] },
                filterJson: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    conditions: {
                      type: "array",
                      maxItems: 20,
                      items: {
                        type: "object",
                        additionalProperties: false,
                        required: ["field", "op"],
                        properties: {
                          field: { type: "string", minLength: 1, maxLength: 74 },
                          op: { type: "string", enum: ["eq", "neq", "gt", "gte", "lt", "lte", "exists", "not_exists"] },
                          value: { type: ["string", "number", "boolean"] },
                        },
                      },
                    },
                  },
                },
                enabled: { type: "boolean" },
              },
            },
          },
          lists: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name"],
              properties: {
                name: { type: "string", minLength: 1, maxLength: 200 },
                description: { type: ["string", "null"], maxLength: 1000 },
              },
            },
          },
          audiences: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "ir"],
              properties: {
                name: { type: "string", minLength: 1, maxLength: 200 },
                ir: {
                  type: "object",
                  additionalProperties: false,
                  required: ["version", "root"],
                  properties: {
                    version: { const: "audience-ir/1" },
                    workspaceId: { type: "string", minLength: 1, maxLength: 128 },
                    parentModel: { type: "string", minLength: 1, maxLength: 64 },
                    root: { type: "object" },
                  },
                },
                holdoutPct: { type: "integer", minimum: 0, maximum: 50 },
                holdoutSalt: { type: ["string", "null"], minLength: 1, maxLength: 128 },
              },
            },
          },
          journeys: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "graph"],
              properties: {
                name: { type: "string", minLength: 1, maxLength: 200 },
                graph: {
                  type: "object",
                  additionalProperties: false,
                  required: ["entryNodeId", "nodes"],
                  properties: {
                    journeyId: { type: "string", minLength: 1, maxLength: 128 },
                    versionId: { type: "string", minLength: 1, maxLength: 128 },
                    versionNum: { type: "integer", minimum: 1 },
                    entryNodeId: { type: "string", minLength: 1, maxLength: 128 },
                    nodes: { type: "array", minItems: 1, maxItems: 200, items: { type: "object" } },
                    exitRules: { type: "array", maxItems: 50, items: { type: "object" } },
                  },
                },
                observedStatus: { type: "string", enum: ["draft", "active", "paused", "archived"] },
              },
            },
          },
        },
      },
    },
    properties: {
      schema: { const: CONNECTIONS_CONFIG_V1_SCHEMA_ID },
      schema_version: { const: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION },
      content_sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
      resources: {
        type: "object",
        additionalProperties: false,
        properties: {
          sources: { type: "array", items: { $ref: "#/$defs/Source" } },
          destinations: { type: "array", items: { $ref: "#/$defs/Destination" } },
          trackingPlans: { type: "array", items: { $ref: "#/$defs/TrackingPlan" } },
          retlSyncs: { type: "array", items: { $ref: "#/$defs/RetlSync" } },
          linkDomain: { anyOf: [{ $ref: "#/$defs/LinkDomain" }, { type: "null" }] },
          cdp: { $ref: "#/$defs/CdpConfig" },
        },
      },
    },
  };
}

export type ConnectionsMcpToolSpec = {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly approvalRequired: boolean;
  readonly inputSchema: Record<string, unknown>;
};

export type ConnectionsMcpManifest = {
  readonly schema: "archway.mcp.v1";
  readonly server: {
    readonly name: "archway-connections";
    readonly version: string;
    readonly configSchema: typeof CONNECTIONS_CONFIG_V1_SCHEMA_ID;
  };
  readonly tools: readonly ConnectionsMcpToolSpec[];
};

export const CONNECTIONS_MCP_CONFIG_TOOLS: readonly ConnectionsMcpToolSpec[] = Object.freeze([
  {
    name: "connections_config_schema",
    description: "Return the Draft 2020-12 JSON Schema for archway.connections.config.v1.",
    readOnly: true,
    approvalRequired: false,
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "connections_config_export",
    description:
      "Export canonical archway.connections.config.v1 workspace configuration JSON with deterministic content_sha256 and revision.",
    readOnly: true,
    approvalRequired: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspace"],
      properties: {
        workspace: { type: "string", description: "Workspace slug or UUID" },
      },
    },
  },
  {
    name: "connections_config_validate",
    description:
      "Validate an archway.connections.config.v1 (or legacy archway.connections.config/1) document with an optional overlay and zero side effects.",
    readOnly: true,
    approvalRequired: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["config"],
      properties: {
        config: { type: "object", description: "Config document to validate" },
        overlay: { type: "object", description: "Optional environment overlay to merge before validation" },
        workspace: { type: "string", description: "Optional workspace slug or UUID for live adapter and CDP schema validation" },
      },
    },
  },
  {
    name: "connections_config_diff",
    description:
      "Diff desired archway.connections.config.v1 configuration (plus optional overlay) against live workspace state, returning plan_hash and risk assessment.",
    readOnly: true,
    approvalRequired: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspace", "config"],
      properties: {
        workspace: { type: "string", description: "Workspace slug or UUID" },
        config: { type: "object", description: "Desired config document" },
        overlay: { type: "object", description: "Optional environment overlay" },
        prune: { type: "boolean", default: false, description: "Include safe deletes of unmanaged resources" },
      },
    },
  },
  {
    name: "connections_config_apply",
    description:
      "Preview (dry_run=true default) or transactionally apply archway.connections.config.v1. Live apply requires dry_run=false, confirm=true, matching plan_hash, and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.",
    readOnly: false,
    approvalRequired: true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["workspace", "config"],
      properties: {
        workspace: { type: "string", description: "Workspace slug or UUID" },
        config: { type: "object", description: "Desired config document" },
        overlay: { type: "object", description: "Optional environment overlay" },
        dry_run: { type: "boolean", default: true },
        prune: { type: "boolean", default: false },
        confirm: { type: "boolean", default: false },
        plan_hash: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
        expected_revision: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
        idempotency_key: { type: "string", minLength: 1, maxLength: 256 },
      },
    },
  },
  {
    name: "connections_permissions_audit",
    description:
      "Audit an agent pack directory's permissions.json (default-deny, known allowlist, zero wildcards, apply approval gates) and mcp.json.",
    readOnly: true,
    approvalRequired: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["dir"],
      properties: {
        dir: { type: "string", minLength: 1, description: "Path to agent-pack directory" },
      },
    },
  },
  {
    name: "connections_pack_verify",
    description:
      "Verify an Archway Connections agent pack directory for zero symlinks, manifest SHA-256 + byte-size integrity, valid config + overlays, SKILL.md tool subset, permissions audit, and eval cases.",
    readOnly: true,
    approvalRequired: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["dir"],
      properties: {
        dir: { type: "string", minLength: 1, description: "Path to agent-pack directory" },
      },
    },
  },
]);

export function buildConnectionsMcpManifest(options: { readonly version?: string } = {}): ConnectionsMcpManifest {
  return {
    schema: "archway.mcp.v1",
    server: {
      name: "archway-connections",
      version: options.version ?? "0.2.0",
      configSchema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    },
    tools: CONNECTIONS_MCP_CONFIG_TOOLS,
  };
}
