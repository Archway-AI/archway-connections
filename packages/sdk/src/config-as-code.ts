import { createHash } from "node:crypto";
import { ConsentScope, EventName, firstUnstorable } from "@archwayai/connections-spec";
import { z } from "zod";
import { FilterInputSchema } from "./filter.ts";
import type { FilterNode } from "./filter.ts";
import { MoneyMappingSchema } from "./money.ts";
import { validateExternalWarehouseSql, validateReadOnlySql } from "./sql-guard.ts";
import { isBlockedHostname } from "./ssrf.ts";
import { searchParamNames } from "./search-param-names.ts";

export const CONNECTIONS_CONFIG_SCHEMA_VERSION = "archway.connections.config/1" as const;
export const DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE = 60_000;
export const MAX_SOURCE_RATE_LIMIT_PER_MINUTE = 10_000_000;

export const CONFIG_SOURCE_KINDS = [
  "http",
  "engine",
  "pixel",
  "shopify",
  "stripe",
  "zendesk",
  "gorgias",
  "appsflyer",
  "adjust",
  "branch",
  "airbridge",
  "connector_stripe",
  "connector_hubspot",
  "connector_recharge",
  "connector_klaviyo",
  "connector_attentive",
  "connector_gorgias",
  "connector_skio",
  "connector_loop_subscriptions",
  "connector_okendo",
  "connector_yotpo",
  "connector_smile_loyalty",
  "connector_meta_lead_ads",
  "connector_tiktok_lead_ads",
] as const;

export const CONFIG_RETL_DRIVERS = [
  "postgres",
  "clickhouse",
  "bigquery",
  "snowflake",
  "databricks",
] as const;

const MAX_CONFIG_DEPTH = 32;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CREDENTIAL_REF_RE = /^[A-Za-z0-9_-]{1,128}$/;
const CUSTOM_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const TRACKING_PLAN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;
const IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const PROPERTY_NAME_RE = /^[a-z_][a-z0-9_]{0,63}$/i;

const FORBIDDEN_SECRET_KEY_RE =
  /^(?:api_?key|project_?api_?key|private_?api_?key|api_?secret|access_?token|client_?secret|private_?key|signing_?secret|hmac_?secret|write_?key|password|passwd|secret|bearer_?token|auth_?token|refresh_?token|bot_?token|sealed_?credentials|webhook_?secret|service_?account_?key|x-api-key|authorization|cookie)$/i;

const FORBIDDEN_SECRET_VALUE_RE =
  /(?:^|\b)(?:re_[A-Za-z0-9]{12,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9]{12,}|wk_[A-Za-z0-9_-]{12,}|phc_[A-Za-z0-9_-]{12,}|pat-[A-Za-z0-9_-]{12,}|shpss_[A-Za-z0-9_-]{12,}|shpat_[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|v[12]\.[A-Za-z0-9+/=_-]{12,}\.[A-Za-z0-9+/=_-]{16,}\.[A-Za-z0-9+/=_-]+)|\.(?<=\beyJ[A-Za-z0-9_-]{10,}\.)[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;

export class ConfigSecretRejectedError extends Error {
  readonly fieldPath: string;

  constructor(fieldPath: string, message?: string) {
    super(message ?? `Raw secret detected at "${fieldPath}"; use credentialRef or environment provisioning instead.`);
    this.name = "ConfigSecretRejectedError";
    this.fieldPath = fieldPath;
  }
}

const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const safeColName = z
  .string()
  .min(1)
  .max(128)
  .refine((k) => !FORBIDDEN_OBJECT_KEYS.has(k), "forbidden column name");

const safeMapKey = z
  .string()
  .min(1)
  .max(64)
  .refine((k) => !FORBIDDEN_OBJECT_KEYS.has(k), "forbidden key name");

const safeIdentifier = z
  .string()
  .regex(IDENTIFIER_RE, "must be a lowercase snake_case identifier")
  .refine((k) => !FORBIDDEN_OBJECT_KEYS.has(k), "forbidden identifier");

const trackingPrimitive = z.union([z.string().max(128), z.number().finite(), z.boolean(), z.null()]);
const trackingPropertyType = z.enum(["string", "boolean", "number", "integer", "null"]);
const trackingPropertyName = z
  .string()
  .regex(PROPERTY_NAME_RE)
  .refine((n) => !Object.hasOwn(Object.prototype, n));

export function matchesTrackingPropertyType(value: unknown, type: z.infer<typeof trackingPropertyType>): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isSafeInteger(value);
    default:
      return typeof value === type;
  }
}

const TrackingPropertyRuleSchema = z
  .strictObject({
    type: trackingPropertyType.optional(),
    required: z.boolean().default(false),
    required_if: z.strictObject({ property: trackingPropertyName, equals: trackingPrimitive }).optional(),
    enum: z.array(trackingPrimitive).min(1).max(20).optional(),
  })
  .refine(
    ({ type, enum: values }) => !type || !values || values.every((value) => matchesTrackingPropertyType(value, type)),
    "enum values must match the declared property type",
  );

const TrackingEventRuleSchema = z.strictObject({
  max_per_minute: z.number().int().min(1).max(MAX_SOURCE_RATE_LIMIT_PER_MINUTE).optional(),
  strip_unknown_properties: z.boolean().default(false),
  properties: z.record(trackingPropertyName, TrackingPropertyRuleSchema).default({}),
}).refine(({ properties }) => {
  const entries = Object.entries(properties);
  return entries.length <= 50 && entries.every(([name, rule]) => {
    const when = rule.required_if;
    if (!when) return true;
    if (rule.required || name === when.property || !Object.hasOwn(properties, when.property)) return false;
    return properties[when.property]?.enum?.includes(when.equals) === true;
  });
}, "Use at most 50 fields and required_if only with another field's declared enum value");

const trackingEvents = z.record(
  EventName.refine((name) => !Object.hasOwn(Object.prototype, name)),
  TrackingEventRuleSchema,
).refine((events) => Object.keys(events).length <= 100);
const trackingVersion = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
  .refine((name) => !Object.hasOwn(Object.prototype, name) && name !== "prototype");
const trackingContract = z.strictObject({
  allow_unlisted_events: z.boolean().default(true),
  events: trackingEvents,
});

export const ConnectionsTrackingRulesSchema = trackingContract.extend({
  events: trackingEvents.default({}),
  versions: z.record(trackingVersion, trackingContract)
    .refine((versions) => Object.keys(versions).length > 0 && Object.keys(versions).length <= 20).optional(),
  sources: z.array(z.strictObject({
    name: z.string().min(1).max(128).refine((name) => name === name.trim()),
    version: trackingVersion,
    enforcement_mode: z.enum(["observe", "quarantine", "drop"]),
  })).max(100).optional(),
}).refine(({ sources, versions }) => {
  if (!sources || !versions) return !sources && !versions;
  return new Set(sources.map((s) => s.name)).size === sources.length
    && sources.every((s) => Object.hasOwn(versions, s.version));
}, "Bind each named source once and only to a declared contract version");

export const TrackingRulesDocumentSchema = ConnectionsTrackingRulesSchema.safeExtend({ events: trackingEvents });

export const ConnectionsRetlColumnMappingSchema = z.strictObject({
  user_id: safeColName.optional(),
  instance_id: safeColName.optional(),
  group_id: safeColName.optional(),
  email: safeColName.optional(),
  phone: safeColName.optional(),
  first_name: safeColName.optional(),
  last_name: safeColName.optional(),
  city: safeColName.optional(),
  region: safeColName.optional(),
  postal_code: safeColName.optional(),
  country: safeColName.optional(),
  consent_scope: safeColName.optional(),
  traits: z.record(safeMapKey, safeColName).optional(),
  properties: z.record(safeMapKey, safeColName).optional(),
});

const RETL_SOURCE_PREFIX = "retl:";
const sourceReferenceName = z.string().trim().min(1).superRefine((name, ctx) => {
  const maximum = 128 + (name.startsWith(RETL_SOURCE_PREFIX) ? RETL_SOURCE_PREFIX.length : 0);
  if (name.length > maximum) {
    ctx.addIssue({ code: "too_big", origin: "string", maximum, inclusive: true });
  }
});

const EventFilterConfigSchema = z
  .strictObject({
    sourceNames: z.array(sourceReferenceName).min(1).optional(),
    include: z.array(z.string().min(1).max(128)).optional(),
    exclude: z.array(z.string().min(1).max(128)).optional(),
    when: FilterInputSchema.optional(),
  })
  .default({});

const CdpTraitFilterSchema = z.strictObject({
  field: z.string().min(1).max(74),
  op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "exists", "not_exists"]),
  value: z.union([z.string().max(1024), z.number().finite(), z.boolean()]).optional(),
});

function isListText(value: string): boolean {
  return !firstUnstorable(value) && !FORBIDDEN_SECRET_VALUE_RE.test(value) && !containsUrlCredential(value);
}

export const CdpListSchema = z.strictObject({
  name: z.string().trim().min(1).max(200).refine(isListText),
  description: z.string().trim().min(1).max(1000).refine(isListText).nullable().default(null),
});

const CdpSegmentSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  ir: z.record(z.string(), z.unknown()),
  holdoutPct: z.number().int().min(0).max(50).default(0),
  holdoutSalt: z.string().min(1).max(128).nullable().default(null),
});

const CdpJourneySchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  graph: z.record(z.string(), z.unknown()),
});

export const ConnectionsAssetSchema = z.discriminatedUnion("schemaVersion", [
  z.strictObject({ schemaVersion: z.literal("archway.segment/1"), segment: CdpSegmentSchema }),
  z.strictObject({ schemaVersion: z.literal("archway.list/1"), list: CdpListSchema }),
  z.strictObject({ schemaVersion: z.literal("archway.journey/1"), journey: CdpJourneySchema }),
]);

export type ConnectionsAsset = z.output<typeof ConnectionsAssetSchema>;
export type ConnectionsAssetInput = z.input<typeof ConnectionsAssetSchema>;

export const ConnectionsCdpConfigSchema = z.strictObject({
  idrPolicy: z
    .strictObject({
      strictAuth: z.boolean().default(false),
      maxInstanceIds: z.number().int().min(1).max(10_000).default(50),
      maxEmailHashes: z.number().int().min(1).max(10_000).default(10),
      maxPhoneHashes: z.number().int().min(1).max(10_000).default(10),
      denylistValues: z.array(z.string().trim().min(1).max(512)).max(1000).default([]),
      enableAccountGraph: z.boolean().default(true),
      enableHouseholdGraph: z.boolean().default(false),
    })
    .optional(),
  dataGraph: z.record(z.string(), z.unknown()).nullable().optional(),
  computedTraits: z
    .array(
      z.strictObject({
        key: safeIdentifier,
        name: z.string().trim().min(1).max(128),
        sourceKind: z.enum(["events", "data_graph"]),
        eventName: EventName.nullable().optional().default(null),
        entityName: safeIdentifier.nullable().optional().default(null),
        propertyPath: z.string().min(1).max(74).nullable().optional().default(null),
        aggregation: z.enum(["count", "sum", "avg", "min", "max", "first", "last", "most_frequent", "exists"]),
        window: z.enum(["7d", "30d", "90d", "365d", "lifetime"]),
        filterJson: z.strictObject({ conditions: z.array(CdpTraitFilterSchema).max(20).optional() }).default({}),
        enabled: z.boolean().default(true),
      }),
    )
    .default([]),
  lists: z.array(CdpListSchema).optional(),
  audiences: z.array(CdpSegmentSchema).default([]),
  journeys: z.array(CdpJourneySchema.extend({
    observedStatus: z.enum(["draft", "active", "paused", "archived"]).optional(),
  })).default([]),
});

export const ConnectionsWorkspaceConfigSchema = z.strictObject({
  schemaVersion: z.literal(CONNECTIONS_CONFIG_SCHEMA_VERSION),
  sources: z
    .array(
      z.strictObject({
        kind: z.enum(CONFIG_SOURCE_KINDS),
        name: z.string().trim().min(1).max(128),
        defaultConsentScope: ConsentScope.default("unknown"),
        environment: z.enum(["test", "preview", "production"]).default("production"),
        rateLimitPerMinute: z.number().int().min(1).max(MAX_SOURCE_RATE_LIMIT_PER_MINUTE).default(DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE),
        disabled: z.boolean().default(false),
        observedKeyPrefix: z.string().nullable().optional(),
      }),
    )
    .default([]),
  destinations: z
    .array(
      z.strictObject({
        type: z.string().trim().min(1).max(64),
        name: z.string().trim().min(1).max(128),
        enabled: z.boolean().default(false),
        config: z.record(z.string(), z.unknown()).default({}),
        eventFilter: EventFilterConfigSchema,
        consentCategory: z.enum(["marketing", "analytics"]).nullable().default(null),
        testMode: z.boolean().default(false),
        credentialRef: z.string().regex(CREDENTIAL_REF_RE).nullable().default(null),
        retryWindowHours: z.number().int().min(1).max(24 * 14).default(24),
        maxConcurrency: z.number().int().min(1).max(256).nullable().optional().default(null),
        requestsPerSecond: z.number().positive().max(10_000).nullable().optional().default(null),
        observedNeedsReauth: z.boolean().optional(),
        observedPausedReason: z.string().nullable().optional(),
      }),
    )
    .default([]),
  trackingPlans: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(80).regex(TRACKING_PLAN_NAME_RE),
        status: z.enum(["draft", "active", "disabled"]).default("draft"),
        enforcementMode: z.enum(["observe", "quarantine", "drop"]),
        rules: ConnectionsTrackingRulesSchema,
      }),
    )
    .default([]),
  retlSyncs: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1).max(128),
        enabled: z.boolean().default(false),
        driver: z.enum(CONFIG_RETL_DRIVERS),
        connectionRef: z.string().regex(CREDENTIAL_REF_RE),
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
      }),
    )
    .default([]),
  linkDomain: z
    .strictObject({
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
    })
    .nullable()
    .optional()
    .default(null),
  cdp: ConnectionsCdpConfigSchema.optional(),
});

export type ConnectionsWorkspaceConfig = z.output<typeof ConnectionsWorkspaceConfigSchema>;
export type ConnectionsWorkspaceConfigInput = z.input<typeof ConnectionsWorkspaceConfigSchema>;

export interface ConnectionsConfigValidationIssue {
  readonly path: string;
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
}

export interface ConnectionsConfigValidationResult {
  readonly valid: boolean;
  readonly normalized: ConnectionsWorkspaceConfig | null;
  readonly digest: string | null;
  readonly issues: readonly ConnectionsConfigValidationIssue[];
}

type InvalidConfig = {
  readonly valid: false;
  readonly normalized: null;
  readonly digest: null;
  readonly issues: readonly ConnectionsConfigValidationIssue[];
};

export type ConnectionsAssetValidationResult =
  | InvalidConfig
  | {
      readonly valid: true;
      readonly normalized: ConnectionsAsset;
      readonly digest: string;
      readonly issues: readonly ConnectionsConfigValidationIssue[];
    };

export interface ConnectionsConfigValidateOptions {
  readonly skipAdapterUrlChecks?: boolean;
}

export type ConnectionsConfigDiffAction = "create" | "update" | "unchanged";

export interface ConnectionsConfigDiffItem {
  readonly section: string;
  readonly key: string;
  readonly action: ConnectionsConfigDiffAction;
}

export interface ConnectionsConfigDiffResult {
  readonly inSync: boolean;
  readonly currentDigest: string;
  readonly desiredDigest: string;
  readonly counts: {
    readonly create: number;
    readonly update: number;
    readonly unchanged: number;
  };
  readonly changes: readonly ConnectionsConfigDiffItem[];
  readonly warnings: readonly string[];
}

function checkTreeBoundsAndKeys(
  root: unknown,
): { readonly ok: true } | { readonly ok: false; readonly code: "config_too_deep" | "forbidden_key" | "non_json_value"; readonly path: string; readonly message: string } {
  const stack: { value: unknown; path: string; depth: number }[] = [{ value: root, path: "config", depth: 0 }];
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
    if (typeof value === "bigint" || typeof value === "symbol" || typeof value === "function" ||
        (typeof value === "number" && !Number.isFinite(value))) {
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

function stableSortValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_CONFIG_DEPTH) {
    throw new Error(`Configuration exceeds maximum nesting depth of ${MAX_CONFIG_DEPTH}`);
  }
  if (Array.isArray(value)) return value.map((v) => stableSortValue(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort(compareCodePoints)) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = stableSortValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(stableSortValue(value));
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

type AssetScope = "workspace" | "portable";
const CREDENTIAL_QUERY_SUFFIX = /(?:^|[_-])(?:auth|token|sig|signature|jwt|(?:api|access|private|secret|signing|write|clickhouse)[_-]key)$/i;

function containsUrlCredential(value: string, scope: AssetScope = "portable"): boolean {
  if (!/^\s*https?:/i.test(value)) return false;
  const url = URL.parse(value);
  if (!url) return false;
  if (url.username || url.password) return true;
  for (const key of searchParamNames(url)) {
    if (isAssetSecretKey(key) || CREDENTIAL_QUERY_SUFFIX.test(key)) return true;
    // Existing workspace URLs may use public parameters such as key or sort_key.
    if (scope === "portable" && /(?:^|[_-])key$/i.test(key)) return true;
  }
  return false;
}

function isAssetSecretKey(key: string): boolean {
  return FORBIDDEN_SECRET_KEY_RE.test(key) || /^(?:credentials|token)$/i.test(key);
}

function fieldName(field: unknown): string {
  return typeof field === "string" ? field.split(".").filter(Boolean).at(-1)?.trim() ?? "" : "";
}

function hasKeyedLiteral(record: Record<string, unknown>, matches: (key: string) => boolean): boolean {
  return record.value != null && [record.property, record.trait, record.key, record.field].some(field => matches(fieldName(field)));
}

export function assertNoRawSecretsInConfig(config: unknown): void {
  const stack: { value: unknown; path: string; depth: number; asset?: AssetScope }[] = [
    { value: config, path: "config", depth: 0 },
  ];
  while (stack.length > 0) {
    const { value, path, depth, asset } = stack.pop()!;
    if (depth > MAX_CONFIG_DEPTH) {
      throw new ConfigSecretRejectedError(path, `Configuration exceeds maximum nesting depth of ${MAX_CONFIG_DEPTH}`);
    }
    if (typeof value === "string") {
      if (FORBIDDEN_SECRET_VALUE_RE.test(value) || (asset && containsUrlCredential(value, asset))) {
        throw new ConfigSecretRejectedError(path);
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
        if (asset ? isAssetSecretKey(k) : FORBIDDEN_SECRET_KEY_RE.test(k)) {
          throw new ConfigSecretRejectedError(`${path}.${k}`);
        }
        let childAsset = asset;
        if ((depth === 0 && ["list", "segment", "journey"].includes(k)) || (path === "config.cdp" && k === "lists")) {
          childAsset = "portable";
        } else if (path === "config.cdp" && (k === "audiences" || k === "journeys")) {
          childAsset = "workspace";
        }
        stack.push({ value: v, path: `${path}.${k}`, depth: depth + 1, asset: childAsset });
      }
    }
  }
}

function normalizeEventFilter(
  filter: ConnectionsWorkspaceConfig["destinations"][number]["eventFilter"],
) {
  const out: typeof filter = {};
  if (filter.sourceNames) out.sourceNames = [...new Set(filter.sourceNames)].sort(compareCodePoints);
  if (filter.include && filter.include.length > 0) out.include = [...new Set(filter.include)].sort(compareCodePoints);
  if (filter.exclude && filter.exclude.length > 0) out.exclude = [...new Set(filter.exclude)].sort(compareCodePoints);
  if (filter.when) out.when = stableSortValue(filter.when) as FilterNode;
  return out;
}

function normalizeList(list: z.output<typeof CdpListSchema>) {
  return { name: list.name.trim(), description: list.description?.trim() ?? null };
}

function normalizeSegment(segment: z.output<typeof CdpSegmentSchema>) {
  return {
    name: segment.name.trim(),
    ir: stableSortValue(stripKeys(segment.ir, ["workspaceId"])) as Record<string, unknown>,
    holdoutPct: segment.holdoutPct,
    holdoutSalt: segment.holdoutSalt ?? null,
  };
}

function normalizeJourney(journey: z.output<typeof CdpJourneySchema>) {
  return {
    name: journey.name.trim(),
    graph: stableSortValue(stripKeys(journey.graph, ["journeyId", "versionId", "versionNum"])) as Record<string, unknown>,
  };
}

function normalizeCdpConfig(
  cdp: NonNullable<ConnectionsWorkspaceConfig["cdp"]>,
): NonNullable<ConnectionsWorkspaceConfig["cdp"]> {
  return {
    ...(cdp.idrPolicy
      ? {
          idrPolicy: {
            strictAuth: cdp.idrPolicy.strictAuth,
            maxInstanceIds: cdp.idrPolicy.maxInstanceIds,
            maxEmailHashes: cdp.idrPolicy.maxEmailHashes,
            maxPhoneHashes: cdp.idrPolicy.maxPhoneHashes,
            denylistValues: [...new Set(cdp.idrPolicy.denylistValues.map((v) => v.trim()))].sort(compareCodePoints),
            enableAccountGraph: cdp.idrPolicy.enableAccountGraph,
            enableHouseholdGraph: cdp.idrPolicy.enableHouseholdGraph,
          },
        }
      : {}),
    ...(cdp.dataGraph !== undefined
      ? {
          dataGraph: cdp.dataGraph ? (stableSortValue(cdp.dataGraph) as Record<string, unknown>) : null,
        }
      : {}),
    computedTraits: [...cdp.computedTraits]
      .map((t) => ({
        key: t.key.trim(),
        name: t.name.trim(),
        sourceKind: t.sourceKind,
        eventName: t.eventName ?? null,
        entityName: t.entityName ?? null,
        propertyPath: t.propertyPath ?? null,
        aggregation: t.aggregation,
        window: t.window,
        filterJson: stableSortValue(t.filterJson ?? {}) as { conditions?: z.output<typeof CdpTraitFilterSchema>[] },
        enabled: t.enabled,
      }))
      .sort((a, b) => compareCodePoints(a.key, b.key)),
    ...(cdp.lists?.length
      ? { lists: cdp.lists.map(normalizeList).sort((a, b) => compareCodePoints(a.name, b.name)) }
      : {}),
    audiences: cdp.audiences.map(normalizeSegment).sort((a, b) => compareCodePoints(a.name, b.name)),
    journeys: cdp.journeys.map(normalizeJourney).sort((a, b) => compareCodePoints(a.name, b.name)),
  };
}

export function normalizeConnectionsConfig(config: ConnectionsWorkspaceConfig): ConnectionsWorkspaceConfig {
  return {
    schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION,
    sources: [...config.sources]
      .map((s) => ({
        kind: s.kind,
        name: s.name.trim(),
        defaultConsentScope: s.defaultConsentScope,
        environment: s.environment,
        rateLimitPerMinute: s.rateLimitPerMinute,
        disabled: s.disabled,
      }))
      .sort((a, b) => compareCodePoints(a.name, b.name)),
    destinations: [...config.destinations]
      .map((d) => ({
        type: d.type.trim(),
        name: d.name.trim(),
        enabled: d.enabled,
        config: stableSortValue(d.config) as Record<string, unknown>,
        eventFilter: normalizeEventFilter(d.eventFilter),
        consentCategory: d.consentCategory ?? null,
        testMode: d.testMode,
        credentialRef: d.credentialRef ? d.credentialRef.trim() : null,
        retryWindowHours: d.retryWindowHours,
        maxConcurrency: d.maxConcurrency ?? null,
        requestsPerSecond: d.requestsPerSecond ?? null,
      }))
      .sort((a, b) => compareCodePoints(a.name, b.name)),
    trackingPlans: [...config.trackingPlans]
      .map((p) => ({
        name: p.name.trim(),
        status: p.status,
        enforcementMode: p.enforcementMode,
        rules: stableSortValue(p.rules) as z.output<typeof ConnectionsTrackingRulesSchema>,
      }))
      .sort((a, b) => compareCodePoints(a.name, b.name)),
    retlSyncs: [...config.retlSyncs]
      .map((r) => ({
        name: r.name.trim(),
        enabled: r.enabled,
        driver: r.driver,
        connectionRef: r.connectionRef.trim(),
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
      .sort((a, b) => compareCodePoints(a.name, b.name)),
    linkDomain: config.linkDomain
      ? {
          customDomain: config.linkDomain.customDomain ? normalizeDomain(config.linkDomain.customDomain) : null,
          brandName: config.linkDomain.brandName.trim(),
          appleTeamId: config.linkDomain.appleTeamId ? config.linkDomain.appleTeamId.trim().toUpperCase() : null,
          appleBundleIds: [...new Set(config.linkDomain.appleBundleIds.map((v) => v.trim()))].sort(compareCodePoints),
          appleAppClipIds: [...new Set(config.linkDomain.appleAppClipIds.map((v) => v.trim()))].sort(compareCodePoints),
          applePaths: [...config.linkDomain.applePaths.map((v) => v.trim())],
          iosAppStoreUrl: config.linkDomain.iosAppStoreUrl ? canonicalizeUrl(config.linkDomain.iosAppStoreUrl) : null,
          androidPackageName: config.linkDomain.androidPackageName ? config.linkDomain.androidPackageName.trim() : null,
          androidSha256Fingerprints: [
            ...new Set(config.linkDomain.androidSha256Fingerprints.map((v) => v.trim().toUpperCase())),
          ].sort(compareCodePoints),
          defaultFallbackUrl: config.linkDomain.defaultFallbackUrl ? canonicalizeUrl(config.linkDomain.defaultFallbackUrl) : null,
        }
      : null,
    ...(config.cdp ? { cdp: normalizeCdpConfig(config.cdp) } : {}),
  };
}

/** Computes a deterministic SHA-256 digest over a normalized portable Connections config, ignoring volatile observed* fields. */
export function computeConnectionsConfigDigest(config: ConnectionsWorkspaceConfig): string {
  return createHash("sha256").update(canonicalJson(normalizeConnectionsConfig(config)), "utf8").digest("hex");
}

export function checkRetlDependencies(
  syncs: readonly { name: string; dependsOn?: string }[],
  issues: ConnectionsConfigValidationIssue[],
  path: string,
) {
  const parents = new Map(syncs.map(s => [s.name, s.dependsOn]));
  const checked = new Set<string>();
  for (const sync of syncs) {
    const branch = new Set<string>();
    let name: string | undefined = sync.name;
    while (name && !checked.has(name)) {
      if (!parents.has(name) || branch.has(name)) {
        issues.push({
          path: `${path}.${sync.name}.dependsOn`, severity: "error", code: "invalid_retl_dependency",
          message: "Include every prerequisite in retlSyncs and remove dependency cycles.",
        });
        break;
      }
      branch.add(name);
      name = parents.get(name);
    }
    for (const key of branch) checked.add(key);
  }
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

function parsePortableConfig<T>(raw: unknown, schema: z.ZodType<T>): InvalidConfig | { valid: true; data: T } {
  const treeCheck = checkTreeBoundsAndKeys(raw);
  if (!treeCheck.ok) {
    return {
      valid: false,
      normalized: null,
      digest: null,
      issues: [
        {
          path: treeCheck.path,
          severity: "error",
          code: treeCheck.code,
          message: treeCheck.message,
        },
      ],
    };
  }

  const unstorable = firstUnstorable(raw);
  if (unstorable) {
    return {
      valid: false,
      normalized: null,
      digest: null,
      issues: [
        {
          path: unstorable.path || "config",
          severity: "error",
          code: "unstorable_value",
          message: unstorable.message,
        },
      ],
    };
  }

  try {
    assertNoRawSecretsInConfig(raw);
  } catch (err) {
    if (err instanceof ConfigSecretRejectedError) {
      return {
        valid: false,
        normalized: null,
        digest: null,
        issues: [
          {
            path: err.fieldPath,
            severity: "error",
            code: "raw_secret_forbidden",
            message: err.message,
          },
        ],
      };
    }
    throw err;
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      valid: false,
      normalized: null,
      digest: null,
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join(".") || "config",
        severity: "error" as const,
        code: i.code,
        message: i.message,
      })),
    };
  }

  return { valid: true, data: parsed.data };
}

function checkJourneyWebhooks(
  journey: z.output<typeof CdpJourneySchema>,
  path: string,
  issues: ConnectionsConfigValidationIssue[],
): void {
  const nodes = journey.graph.nodes;
  if (!Array.isArray(nodes)) return;
  for (const node of nodes) {
    if (node?.type !== "webhook" || typeof node.url !== "string") continue;
    const problem = validatePublicHttpsUrl(node.url);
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

const PROFILE_FIELD = /^(?:id|uid|(?:profile|customer|user|external|instance|client|anonymous|device|session|person|contact)_?id|(?:email|phone|mobile)(?:_?(?:address|number|hash|sha256))?)$/i;

function isPrivateField(key: string): boolean {
  return PROFILE_FIELD.test(key) || isAssetSecretKey(key);
}

function hasPrivateLiteral(value: unknown, inLiteral = false): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(item => hasPrivateLiteral(item, inLiteral));
  const record = value as Record<string, unknown>;
  if (hasKeyedLiteral(record, isPrivateField)) return true;
  return Object.entries(record).some(([key, item]) => {
    if (inLiteral && item != null && isPrivateField(fieldName(key))) return true;
    return hasPrivateLiteral(item, inLiteral || key === "value");
  });
}

export function validateConnectionsAsset(raw: unknown): ConnectionsAssetValidationResult {
  const parsed = parsePortableConfig(raw, ConnectionsAssetSchema);
  if (!parsed.valid) return parsed;
  const asset = parsed.data;
  if (hasPrivateLiteral(asset)) {
    return {
      valid: false,
      normalized: null,
      digest: null,
      issues: [{ path: "asset", severity: "error", code: "private_literal", message: "Portable assets cannot contain identity or credential literals" }],
    };
  }
  const issues: ConnectionsConfigValidationIssue[] = [];
  let normalized: ConnectionsAsset;
  switch (asset.schemaVersion) {
    case "archway.segment/1":
      normalized = { schemaVersion: asset.schemaVersion, segment: normalizeSegment(asset.segment) };
      break;
    case "archway.list/1":
      normalized = { schemaVersion: asset.schemaVersion, list: normalizeList(asset.list) };
      break;
    case "archway.journey/1":
      checkJourneyWebhooks(asset.journey, "journey.graph.nodes", issues);
      if (issues.length) return { valid: false, normalized: null, digest: null, issues };
      normalized = { schemaVersion: asset.schemaVersion, journey: normalizeJourney(asset.journey) };
      break;
  }
  const digest = createHash("sha256").update(canonicalJson(normalized), "utf8").digest("hex");
  return { valid: true, normalized, digest, issues };
}

export function validateConnectionsConfig(
  raw: unknown,
  options: ConnectionsConfigValidateOptions = {},
): ConnectionsConfigValidationResult {
  const parsed = parsePortableConfig(raw, ConnectionsWorkspaceConfigSchema);
  if (!parsed.valid) return parsed;
  const issues: ConnectionsConfigValidationIssue[] = [];
  const cfg = parsed.data;

  checkUniqueKeys("sources", cfg.sources.map((s) => s.name.trim()), issues);
  for (const s of cfg.sources) {
    const trimmed = s.name.trim();
    if (trimmed.startsWith("__archway_") || trimmed.startsWith(RETL_SOURCE_PREFIX)) {
      issues.push({
        path: `sources.${trimmed}.name`,
        severity: "error",
        code: "reserved_source_name",
        message: `Source name "${trimmed}" uses a reserved system prefix ("__archway_" or "retl:")`,
      });
    }
  }

  checkUniqueKeys("destinations", cfg.destinations.map((d) => d.name.trim()), issues);
  checkUniqueKeys("trackingPlans", cfg.trackingPlans.map((p) => p.name.trim()), issues);
  checkUniqueKeys("retlSyncs", cfg.retlSyncs.map((r) => r.name.trim()), issues);

  const activePlans = cfg.trackingPlans.filter((p) => p.status === "active");
  if (activePlans.length > 1) {
    issues.push({
      path: "trackingPlans",
      severity: "error",
      code: "multiple_active_tracking_plans",
      message: "At most one tracking plan can be active per workspace",
    });
  }

  for (const dest of cfg.destinations) {
    if (dest.type === "segment" && ("url" in dest.config || "host" in dest.config || "endpoint" in dest.config)) {
      issues.push({
        path: `destinations.${dest.name}.config`,
        severity: "error",
        code: "unsafe_destination_url",
        message: "Segment endpoints are fixed by region",
      });
    }
    if ("money" in dest.config && !MoneyMappingSchema.safeParse(dest.config.money).success) {
      issues.push({
        path: `destinations.${dest.name}.config.money`,
        severity: "error",
        code: "invalid_destination_config",
        message: "Invalid purchase or refund amount selection",
      });
    }
  }

  if (!options.skipAdapterUrlChecks) {
    for (const dest of cfg.destinations) {
      if (dest.type === "webhook" && typeof dest.config.url === "string") {
        const problem = validatePublicHttpsUrl(dest.config.url);
        if (problem) {
          issues.push({
            path: `destinations.${dest.name}.config.url`,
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
            path: `destinations.${dest.name}.config.host`,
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
            path: `destinations.${dest.name}.config.url`,
            severity: "error",
            code: "unsafe_destination_url",
            message: `ClickHouse destination URL ${problem}`,
          });
        }
      }
    }
  }

  checkRetlDependencies(cfg.retlSyncs, issues, "retlSyncs");
  for (const sync of cfg.retlSyncs) {
    const sqlCheck =
      sync.driver === "postgres" || sync.driver === "clickhouse"
        ? validateReadOnlySql(sync.querySql)
        : validateExternalWarehouseSql(sync.querySql);
    if (!sqlCheck.ok) {
      issues.push({
        path: `retlSyncs.${sync.name}.querySql`,
        severity: "error",
        code: "invalid_retl_sql",
        message: sqlCheck.error,
      });
    }
    if (sync.syncMode === "diff" && !sync.removedEventName) {
      issues.push({
        path: `retlSyncs.${sync.name}.removedEventName`,
        severity: "error",
        code: "missing_removed_event_name",
        message: `Reverse ETL sync "${sync.name}" in diff mode requires removedEventName`,
      });
    }
  }

  if (cfg.linkDomain) {
    const ld = cfg.linkDomain;
    if (ld.customDomain !== null) {
      const normalized = normalizeDomain(ld.customDomain);
      if (!CUSTOM_DOMAIN_RE.test(normalized) || isBlockedHostname(normalized)) {
        issues.push({
          path: "linkDomain.customDomain",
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
          path: "linkDomain.iosAppStoreUrl",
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
          path: "linkDomain.defaultFallbackUrl",
          severity: "error",
          code: "unsafe_link_url",
          message: `defaultFallbackUrl ${problem}`,
        });
      }
    }
    if ((ld.appleTeamId !== null) !== (ld.appleBundleIds.length > 0)) {
      issues.push({
        path: "linkDomain.appleTeamId",
        severity: "error",
        code: "apple_config_incomplete",
        message: "appleTeamId and appleBundleIds must be provided together",
      });
    }
    if ((ld.androidPackageName !== null) !== (ld.androidSha256Fingerprints.length > 0)) {
      issues.push({
        path: "linkDomain.androidPackageName",
        severity: "error",
        code: "android_config_incomplete",
        message: "androidPackageName and androidSha256Fingerprints must be provided together",
      });
    }
  }

  if (cfg.cdp) {
    checkUniqueKeys("cdp.computedTraits", cfg.cdp.computedTraits.map((t) => t.key.trim()), issues);
    checkUniqueKeys("cdp.lists", (cfg.cdp.lists ?? []).map((list) => list.name), issues);
    checkUniqueKeys("cdp.audiences", cfg.cdp.audiences.map((a) => a.name.trim()), issues);
    checkUniqueKeys("cdp.journeys", cfg.cdp.journeys.map((j) => j.name.trim()), issues);

    for (const journey of cfg.cdp.journeys) {
      checkJourneyWebhooks(journey, `cdp.journeys.${journey.name}.graph.nodes`, issues);
    }
  }

  const hasErrors = issues.some((i) => i.severity === "error");
  if (hasErrors) {
    return { valid: false, normalized: null, digest: null, issues };
  }

  const normalized = normalizeConnectionsConfig(cfg);
  return {
    valid: true,
    normalized,
    digest: computeConnectionsConfigDigest(normalized),
    issues,
  };
}

function diffKeyedSection<T>(
  section: string,
  currentItems: readonly T[],
  desiredItems: readonly T[],
  keyOf: (item: T) => string,
  changes: ConnectionsConfigDiffItem[],
  warnings: string[],
): void {
  const curMap = new Map(currentItems.map((item) => [keyOf(item), canonicalJson(item)]));
  const desMap = new Map(desiredItems.map((item) => [keyOf(item), canonicalJson(item)]));

  for (const [key, desiredJson] of desMap) {
    const curJson = curMap.get(key);
    if (curJson === undefined) {
      changes.push({ section, key, action: "create" });
    } else if (curJson !== desiredJson) {
      changes.push({ section, key, action: "update" });
    } else {
      changes.push({ section, key, action: "unchanged" });
    }
  }

  for (const key of curMap.keys()) {
    if (!desMap.has(key)) {
      warnings.push(`${section}.${key} exists in workspace but not in config (non-destructive apply preserves it)`);
    }
  }
}

export function diffConnectionsConfigs(
  currentRaw: ConnectionsWorkspaceConfig,
  desiredRaw: ConnectionsWorkspaceConfig,
): ConnectionsConfigDiffResult {
  const current = normalizeConnectionsConfig(currentRaw);
  const desired = normalizeConnectionsConfig(desiredRaw);
  const changes: ConnectionsConfigDiffItem[] = [];
  const warnings: string[] = [];

  diffKeyedSection("sources", current.sources, desired.sources, (s) => s.name, changes, warnings);
  diffKeyedSection("destinations", current.destinations, desired.destinations, (d) => d.name, changes, warnings);
  diffKeyedSection("trackingPlans", current.trackingPlans, desired.trackingPlans, (p) => p.name, changes, warnings);
  diffKeyedSection("retlSyncs", current.retlSyncs, desired.retlSyncs, (r) => r.name, changes, warnings);

  if (desired.linkDomain !== null) {
    if (current.linkDomain === null) {
      changes.push({ section: "linkDomain", key: "workspace", action: "create" });
    } else {
      changes.push({
        section: "linkDomain",
        key: "workspace",
        action: canonicalJson(current.linkDomain) === canonicalJson(desired.linkDomain) ? "unchanged" : "update",
      });
    }
  } else if (current.linkDomain !== null) {
    warnings.push("linkDomain.workspace exists in workspace but is null in config (non-destructive apply preserves it)");
  }

  if (desired.cdp) {
    const curCdp = current.cdp;
    if (desired.cdp.idrPolicy) {
      const same = curCdp?.idrPolicy && canonicalJson(curCdp.idrPolicy) === canonicalJson(desired.cdp.idrPolicy);
      changes.push({ section: "cdp.idrPolicy", key: "workspace", action: same ? "unchanged" : "update" });
    }
    if (desired.cdp.dataGraph !== undefined) {
      const curGraph = curCdp?.dataGraph ?? null;
      const same = canonicalJson(curGraph) === canonicalJson(desired.cdp.dataGraph);
      changes.push({ section: "cdp.dataGraph", key: "workspace", action: same ? "unchanged" : "update" });
    }
    diffKeyedSection(
      "cdp.computedTraits",
      curCdp?.computedTraits ?? [],
      desired.cdp.computedTraits,
      (t) => t.key,
      changes,
      warnings,
    );
    diffKeyedSection(
      "cdp.lists",
      curCdp?.lists ?? [],
      desired.cdp.lists ?? [],
      (list) => list.name,
      changes,
      warnings,
    );
    diffKeyedSection(
      "cdp.audiences",
      curCdp?.audiences ?? [],
      desired.cdp.audiences,
      (a) => a.name,
      changes,
      warnings,
    );
    diffKeyedSection(
      "cdp.journeys",
      curCdp?.journeys ?? [],
      desired.cdp.journeys,
      (j) => j.name,
      changes,
      warnings,
    );
  } else if (current.cdp) {
    warnings.push("cdp section exists in workspace but is omitted in config (non-destructive apply preserves it)");
  }

  let create = 0;
  let update = 0;
  let unchanged = 0;
  for (const c of changes) {
    if (c.action === "create") create += 1;
    else if (c.action === "update") update += 1;
    else unchanged += 1;
  }

  return {
    inSync: create === 0 && update === 0,
    currentDigest: computeConnectionsConfigDigest(current),
    desiredDigest: computeConnectionsConfigDigest(desired),
    counts: { create, update, unchanged },
    changes,
    warnings,
  };
}
