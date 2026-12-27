import { createHash, randomUUID } from "node:crypto";
import { isPlainRecord } from "./plain-record.ts";
import {
  assertAudienceIrBounds,
  AudienceCompileError,
  AudienceIRSchema,
  classifyPortabilityTier,
  DEFAULT_COMMERCE_SCHEMA_GRAPH,
  DEFAULT_IDENTITY_POLICY,
  JourneyGraphSchema,
  PostgresWarehouseDriver,
  SCORE_KEYS,
  validateJourneyGraph,
} from "@archwayai/connections-cdp";
import type { AudienceIR, JourneyGraph, SchemaColumn, SchemaGraph } from "@archwayai/connections-cdp";
import {
  buildAndroidAssetLinks,
  buildAppleAppSiteAssociation,
  validateSafeLinkUrl,
} from "@archwayai/connections-links";
import {
  assertConfigSchemaAndVersion,
  assertNoAdapterSecrets,
  assertNoRawSecretsInConfig,
  assertNoRawSecretsInConfigV1,
  assertPlanPreconditions,
  assertValidTenantContext,
  canonicalizeConnectionsConfigV1,
  canonicalJsonV1,
  checkConnectionsConfigTreeBounds,
  computeConnectionsConfigDigest,
  CONFIG_ADAPTER_CONTRACT_VERSION,
  CONFIG_V1_REVISION_PATTERN,
  ConfigAdapterError,
  ConfigSecretRejectedError,
  CONNECTIONS_CONFIG_SCHEMA_VERSION,
  CONNECTIONS_CONFIG_V1_SCHEMA_ID,
  CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
  ConnectionsConfigOverlayError,
  dbRefToSecretRef,
  diffConnectionsConfigs,
  diffConnectionsConfigV1,
  mergeConnectionsConfigOverlay,
  normalizeConnectionsConfig,
  parseTransformSpec,
  revisionForConnectionsConfigV1,
  secretRefToDbRef,
  validateConnectionsConfig,
  validateConnectionsConfigV1,
} from "@archwayai/connections-sdk";
import type {
  ApplyResult,
  CdpAudienceIrV1,
  CdpJourneyGraphV1,
  ConfigAdapter,
  ConfigAdapterBinding,
  ConfigAdapterErrorCode,
  ConfigApplyOptions,
  ConfigPlanEnvelope,
  ConfigPlanOptions,
  ConnectionsCdpConfigV1,
  ConnectionsConfigDiffResult,
  ConnectionsConfigV1DiffPlan,
  ConnectionsConfigV1Document,
  ConnectionsConfigV1Resources,
  ConnectionsConfigValidationIssue,
  ConnectionsConfigValidationResult,
  ConnectionsDestinationV1,
  ConnectionsLinkDomainV1,
  ConnectionsTrackingPlanV1,
  ConnectionsWorkspaceConfig,
  SecretRef,
  TenantContext,
} from "@archwayai/connections-sdk";
import { and, eq, ne, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { dependencyConflict, guardRetlEdit } from "./retl/dependencies.ts";
import { currentRlsScope, runWithWorkspaceScope } from "./db/client.ts";
import { preserveMoney, supportsMoney } from "./admin/destination-money.ts";
import {
  changeDestinations, checkPatch, checkRouteChange, destinationFilter, validateRouteOwnership, type Route,
} from "./admin/segment-bridge.ts";
import { planWorkspaceAudiences } from "./cdp/audience-plan.ts";
import type { SavedAudienceRow } from "./cdp/audience-plan.ts";
import { buildSource, invalidateTrait, TraitDefinitionError, TraitDefinitionSchema, upsertTrait } from "./cdp/computed-traits.ts";
import { loadDataGraph, materializerLockKey, readDataGraphRow, validateDataGraph, validateDataGraphStorage } from "./cdp/data-graph.ts";
import { listTrackingPlans, MAX_TRACKING_PLANS, putTrackingPlan } from "./contracts/plans.ts";
import { parseTrackingPlan } from "./contracts/rules.ts";
import { configApplyReceipts, destinations, linkDomainConfigs, retlSyncs, sources, trackingPlans } from "./db/schema.ts";
import type { Deps } from "./deps.ts";
import { nowOf } from "./deps.ts";
import { canonicalUuid } from "./lifecycle.ts";
import { canonicalJson } from "./retl/runner.ts";

const PLACEHOLDER_UUID = "00000000-0000-4000-8000-000000000001";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUDIENCE_REF_NAME_PREFIX = "name:";

export class ConfigExportSecretError extends Error {
  readonly fieldPath: string;

  constructor(fieldPath: string, message: string) {
    super(message);
    this.name = "ConfigExportSecretError";
    this.fieldPath = fieldPath;
  }
}

export interface ConnectionsConfigExportResult {
  readonly config: ConnectionsWorkspaceConfig;
  readonly digest: string;
  readonly cdp_enabled: boolean;
}

export interface ConnectionsConfigApplyResult {
  readonly applied: boolean;
  readonly dryRun: boolean;
  readonly beforeDigest: string;
  readonly afterDigest: string;
  readonly diff: ConnectionsConfigDiffResult;
  readonly appliedCounts: Readonly<Record<string, number>>;
  readonly warnings: readonly string[];
}

export type ServerConfigValidationResult =
  | { readonly ok: true; readonly normalized: ConnectionsWorkspaceConfig; readonly validation: ConnectionsConfigValidationResult }
  | { readonly ok: false; readonly cdpDisabled: true }
  | { readonly ok: false; readonly cdpDisabled: false; readonly validation: ConnectionsConfigValidationResult };

function adapterOf(deps: Deps, type: string) {
  return Object.hasOwn(deps.adapters, type) ? deps.adapters[type] : undefined;
}

function invalidSourceReference(): never {
  throw new HTTPException(409, { res: Response.json({ error: "invalid_source_reference" }, { status: 409 }) });
}

// PostgreSQL btrim(name) only strips spaces. Use the same characters as String.trim() on export.
const trimCharacters = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
export const trimmedCdpName = sql`btrim(name, ${trimCharacters})`;

function indexByTrimmedKey<T>(
  rows: readonly T[],
  keyOf: (row: T) => string,
): { readonly byKey: Map<string, T>; readonly ambiguous: Set<string> } {
  const byKey = new Map<string, T>();
  const ambiguous = new Set<string>();
  for (const row of rows) {
    const key = keyOf(row).trim();
    if (byKey.has(key)) {
      ambiguous.add(key);
    } else {
      byKey.set(key, row);
    }
  }
  return { byKey, ambiguous };
}

// Bind only after all syncs exist. Both config writers hold the workspace lock here.
async function bindRetlDependencies(
  tx: Deps, workspaceId: string, desired: readonly { name: string; dependsOn?: string }[],
  before: ReadonlyMap<string, { dependsOnSyncId: string | null }>,
) {
  const linked = desired.filter(s => s.dependsOn || before.get(s.name)?.dependsOnSyncId);
  if (!linked.length) return;
  const stored = indexByTrimmedKey(
    await tx.db.select({ id: retlSyncs.id, name: retlSyncs.name, parent: retlSyncs.dependsOnSyncId })
      .from(retlSyncs).where(eq(retlSyncs.workspaceId, workspaceId)),
    row => row.name,
  );
  const lookup = (name: string) => {
    const row = stored.byKey.get(name);
    if (!row || stored.ambiguous.has(name)) dependencyConflict();
    return row;
  };
  const links: { id: string; parent: string | null }[] = [];
  for (const sync of linked) {
    const row = lookup(sync.name);
    const parent = sync.dependsOn ? lookup(sync.dependsOn).id : null;
    if (row.parent !== parent) links.push({ id: row.id, parent });
  }
  if (!links.length) return;
  const updated = await tx.db.execute(sql`
    UPDATE retl_syncs r SET depends_on_sync_id = edge.parent
      FROM jsonb_to_recordset(${JSON.stringify(links)}::jsonb) AS edge(id uuid, parent uuid)
     WHERE r.id = edge.id AND r.workspace_id = ${workspaceId}::uuid AND r.running_token IS NULL`);
  if (updated.rowCount !== links.length) dependencyConflict();
}

function rewriteAudienceConditionRefs(
  node: unknown,
  mapAudienceId: (audienceId: string) => string,
): unknown {
  if (!node || typeof node !== "object" || Array.isArray(node)) return node;
  const rec = node as Record<string, unknown>;
  if (rec.kind === "audience_ref" && typeof rec.audienceId === "string") {
    return { ...rec, audienceId: mapAudienceId(rec.audienceId) };
  }
  if (rec.kind === "group" && Array.isArray(rec.children)) {
    return { ...rec, children: rec.children.map((child) => rewriteAudienceConditionRefs(child, mapAudienceId)) };
  }
  if (rec.kind === "relation" && rec.where !== undefined) {
    return { ...rec, where: rewriteAudienceConditionRefs(rec.where, mapAudienceId) };
  }
  return rec;
}

export function rewriteAudienceIrRefs(
  ir: Record<string, unknown>,
  mapAudienceId: (audienceId: string) => string,
): Record<string, unknown> {
  if (!("root" in ir)) return ir;
  return { ...ir, root: rewriteAudienceConditionRefs(ir.root, mapAudienceId) };
}

type DeclaredTraitInput = {
  readonly key: string;
  readonly sourceKind: "events" | "data_graph";
  readonly entityName: string | null;
  readonly aggregation: string;
  readonly propertyPath: string | null;
  readonly enabled: boolean;
};

function withDeclaredTraits(
  baseSnapshot: { readonly graph: SchemaGraph; readonly isDefault: boolean },
  declaredTraits: readonly DeclaredTraitInput[],
): SchemaGraph {
  const { graph, isDefault } = baseSnapshot;
  if (!isDefault) return graph;
  const traits: Record<string, SchemaColumn> = { ...graph.traits };
  for (const name of SCORE_KEYS) {
    const valueType = name === "rfm_segment" || name === "engagement_status" ? "string"
      : name === "send_time_distribution" ? "jsonb" : "number";
    traits[name] = { name, valueType, privacy: "sync_blocked" };
  }
  for (const t of declaredTraits) {
    if (!t.enabled) continue;
    const fields = t.sourceKind === "events" ? graph.eventProperties : graph.models[t.entityName ?? ""]?.columns;
    const property = t.propertyPath?.split(".").at(-1);
    const valueType = t.aggregation === "exists" ? "boolean"
      : ["count", "sum", "avg"].includes(t.aggregation) ? "number"
        : property && fields?.[property]?.valueType;
    if (valueType) traits[t.key] = { name: t.key, valueType, privacy: "sync_blocked" };
  }
  return { ...graph, traits };
}

function linkAssociationKey(ld: {
  customDomain: string | null;
  appleTeamId: string | null;
  appleBundleIds: readonly string[];
  appleAppClipIds: readonly string[];
  applePaths: readonly string[];
  androidPackageName: string | null;
  androidSha256Fingerprints: readonly string[];
}): string {
  return canonicalJson({
    customDomain: ld.customDomain,
    appleTeamId: ld.appleTeamId,
    appleBundleIds: [...ld.appleBundleIds].sort(),
    appleAppClipIds: [...ld.appleAppClipIds].sort(),
    applePaths: [...ld.applePaths],
    androidPackageName: ld.androidPackageName,
    androidSha256Fingerprints: [...ld.androidSha256Fingerprints].map((f) => f.toUpperCase()).sort(),
  });
}

type CdpConfigSnapshot = {
  policy: {
    strict_auth: boolean;
    max_instance_ids: number;
    max_email_hashes: number;
    max_phone_hashes: number;
    denylist_values: string[];
    enable_account_graph: boolean;
    enable_household_graph: boolean;
  } | null;
  graph_row: { version: number; graph_json: unknown } | null;
  traits: Array<{
    key: string;
    name: string;
    source_kind: "events" | "data_graph";
    event_name: string | null;
    entity_name: string | null;
    property_path: string | null;
    aggregation: "count" | "sum" | "avg" | "min" | "max" | "first" | "last" | "most_frequent" | "exists";
    window: "7d" | "30d" | "90d" | "365d" | "lifetime";
    filter_json: Record<string, unknown>;
    enabled: boolean;
  }>;
  audiences: Array<{
    audience_id: string;
    name: string;
    ir_json: Record<string, unknown>;
    holdout_pct: number;
    holdout_salt: string | null;
  }>;
  lists: Array<{ name: string; description: string | null }>;
  journeys: Array<{
    name: string;
    status: "draft" | "active" | "paused" | "archived";
    graph_json: Record<string, unknown> | null;
  }>;
};

/** Loads all six CDP config-as-code tables in ONE Postgres query so export/diff avoid 6 serial RTTs and duplicate reads. */
async function loadCdpConfigSnapshot(deps: Deps, workspaceId: string): Promise<CdpConfigSnapshot> {
  const res = await deps.db.execute<CdpConfigSnapshot>(sql`
    SELECT
      (SELECT jsonb_build_object(
        'strict_auth', strict_auth, 'max_instance_ids', max_instance_ids, 'max_email_hashes', max_email_hashes,
        'max_phone_hashes', max_phone_hashes, 'denylist_values', denylist_values,
        'enable_account_graph', enable_account_graph, 'enable_household_graph', enable_household_graph
      ) FROM cdp_idr_policies WHERE workspace_id = ${workspaceId}::uuid LIMIT 1) AS policy,
      (SELECT jsonb_build_object('version', version, 'graph_json', graph_json)
       FROM cdp_data_graphs WHERE workspace_id = ${workspaceId}::uuid LIMIT 1) AS graph_row,
      coalesce((SELECT jsonb_agg(r) FROM (
        SELECT key, name, source_kind, event_name, entity_name, property_path, aggregation, "window", filter_json, enabled
        FROM cdp_computed_traits WHERE workspace_id = ${workspaceId}::uuid ORDER BY key
      ) r), '[]'::jsonb) AS traits,
      coalesce((SELECT jsonb_agg(r) FROM (
        SELECT audience_id, name, ir_json, holdout_pct, holdout_salt
        FROM cdp_audiences WHERE workspace_id = ${workspaceId}::uuid ORDER BY name
      ) r), '[]'::jsonb) AS audiences,
      coalesce((SELECT jsonb_agg(r) FROM (
        SELECT name, description FROM cdp_lists WHERE workspace_id = ${workspaceId}::uuid ORDER BY name
      ) r), '[]'::jsonb) AS lists,
      coalesce((SELECT jsonb_agg(r) FROM (
        SELECT j.name, j.status, lv.graph_json
        FROM journeys j
        LEFT JOIN LATERAL (
          SELECT v.graph_json
          FROM journey_versions v
          WHERE v.workspace_id = j.workspace_id AND v.journey_id = j.journey_id
          ORDER BY v.version_num DESC
          LIMIT 1
        ) lv ON true
        WHERE j.workspace_id = ${workspaceId}::uuid
        ORDER BY j.name
      ) r), '[]'::jsonb) AS journeys
  `);
  const row = res.rows[0];
  return {
    policy: row?.policy ?? null,
    graph_row: row?.graph_row ?? null,
    traits: row?.traits ?? [],
    audiences: row?.audiences ?? [],
    lists: row?.lists ?? [],
    journeys: row?.journeys ?? [],
  };
}

export async function exportWorkspaceConfig(
  deps: Deps,
  workspaceId: string,
): Promise<ConnectionsConfigExportResult> {
  return runWithWorkspaceScope(workspaceId, async () => (await readWorkspaceConfig(deps, workspaceId, "export")).exported);
}

type CoreConfigSnapshot = {
  sources: Array<{
    id: string;
    kind: typeof sources.$inferSelect.kind;
    name: string;
    default_consent_scope: typeof sources.$inferSelect.defaultConsentScope;
    environment: typeof sources.$inferSelect.environment;
    rate_limit_per_minute: number;
    disabled_at: string | null;
    key_prefix: string | null;
  }>;
  destinations: Array<{
    id: string;
    retired: boolean;
    type: string;
    name: string;
    enabled: boolean;
    config: Record<string, unknown>;
    event_filter: typeof destinations.$inferSelect.eventFilter;
    consent_category: typeof destinations.$inferSelect.consentCategory;
    test_mode: boolean;
    credential_ref: string | null;
    retry_window_hours: number;
    max_concurrency: number | null;
    requests_per_second: number | null;
    needs_reauth_at: string | null;
    paused_reason: string | null;
  }>;
  tracking_plans: Array<{
    name: string;
    status: typeof trackingPlans.$inferSelect.status;
    enforcement_mode: typeof trackingPlans.$inferSelect.enforcementMode;
    rules_json: unknown;
  }>;
  retl_syncs: Array<{
    source_id: string;
    name: string;
    enabled: boolean;
    driver: typeof retlSyncs.$inferSelect.driver;
    connection_ref: string;
    query_sql: string;
    primary_key_column: string;
    event_name: string;
    event_type: typeof retlSyncs.$inferSelect.eventType;
    sync_mode: typeof retlSyncs.$inferSelect.syncMode;
    removed_event_name: string | null;
    column_mapping: typeof retlSyncs.$inferSelect.columnMapping;
    default_consent_scope: typeof retlSyncs.$inferSelect.defaultConsentScope;
    depends_on: string | null;
    schedule_minutes: typeof retlSyncs.$inferSelect.scheduleMinutes;
    last_run_status: typeof retlSyncs.$inferSelect.lastRunStatus;
  }>;
  link_domain: {
    custom_domain: typeof linkDomainConfigs.$inferSelect.customDomain;
    brand_name: typeof linkDomainConfigs.$inferSelect.brandName;
    apple_team_id: typeof linkDomainConfigs.$inferSelect.appleTeamId;
    apple_bundle_ids: typeof linkDomainConfigs.$inferSelect.appleBundleIds;
    apple_app_clip_ids: typeof linkDomainConfigs.$inferSelect.appleAppClipIds;
    apple_paths: typeof linkDomainConfigs.$inferSelect.applePaths;
    ios_app_store_url: typeof linkDomainConfigs.$inferSelect.iosAppStoreUrl;
    android_package_name: typeof linkDomainConfigs.$inferSelect.androidPackageName;
    android_sha256_fingerprints: typeof linkDomainConfigs.$inferSelect.androidSha256Fingerprints;
    default_fallback_url: typeof linkDomainConfigs.$inferSelect.defaultFallbackUrl;
    domain_verified_at: string | null;
  } | null;
};

/** Loads all five core config-as-code tables in ONE single SQL query (safe both on pool and inside single-client transactions). */
async function loadCoreConfigSnapshot(deps: Deps, workspaceId: string): Promise<CoreConfigSnapshot> {
  const res = await deps.db.execute<CoreConfigSnapshot>(sql`
    SELECT
      coalesce((SELECT jsonb_agg(r) FROM (
        SELECT id, kind, name, default_consent_scope, environment, rate_limit_per_minute, disabled_at, key_prefix
        FROM sources WHERE workspace_id = ${workspaceId}::uuid
      ) r), '[]'::jsonb) AS sources,
      coalesce((SELECT jsonb_agg(r) FROM (
        SELECT id, type, name, enabled, config, event_filter, consent_category, test_mode, credential_ref,
               NOT enabled AND test_mode AND type = 'klaviyo' AND event_filter->>'rehearsal' = 'warehouse'
               AND EXISTS (
                 SELECT 1 FROM retl_sync_retirements r
                 WHERE r.workspace_id = d.workspace_id AND r.destination_id = d.id
                   AND d.event_filter->'source_ids' = jsonb_build_array(r.source_id)
               ) AS retired,
               retry_window_hours, max_concurrency, requests_per_second, needs_reauth_at, paused_reason
        FROM destinations d WHERE workspace_id = ${workspaceId}::uuid
      ) r), '[]'::jsonb) AS destinations,
      coalesce((SELECT jsonb_agg(r) FROM (
        SELECT name, status, enforcement_mode, rules_json
        FROM tracking_plans WHERE workspace_id = ${workspaceId}::uuid
        ORDER BY updated_at DESC, id DESC LIMIT ${MAX_TRACKING_PLANS}
      ) r), '[]'::jsonb) AS tracking_plans,
      coalesce((SELECT jsonb_agg(r) FROM (
        SELECT source_id, name, enabled, driver, connection_ref, query_sql, primary_key_column, event_name,
               event_type, sync_mode, removed_event_name, column_mapping, default_consent_scope, schedule_minutes, last_run_status,
               (SELECT parent.name FROM retl_syncs parent WHERE parent.workspace_id = r.workspace_id AND parent.id = r.depends_on_sync_id) AS depends_on
        FROM retl_syncs r WHERE workspace_id = ${workspaceId}::uuid
      ) r), '[]'::jsonb) AS retl_syncs,
      (SELECT row_to_json(ld) FROM (
        SELECT custom_domain, brand_name, apple_team_id, apple_bundle_ids, apple_app_clip_ids, apple_paths,
               ios_app_store_url, android_package_name, android_sha256_fingerprints, default_fallback_url, domain_verified_at
        FROM link_domain_configs WHERE workspace_id = ${workspaceId}::uuid LIMIT 1
      ) ld) AS link_domain
  `);
  const row = res.rows[0];
  for (const route of row?.destinations ?? []) {
    if (route.event_filter.rehearsal !== "warehouse" || Object.keys(route.config).length) continue;
    const defaults = adapterOf(deps, route.type)?.configSchema.safeParse({});
    if (defaults?.success) route.config = defaults.data as Record<string, unknown>;
  }
  return {
    sources: row?.sources ?? [],
    destinations: row?.destinations ?? [],
    tracking_plans: row?.tracking_plans ?? [],
    retl_syncs: row?.retl_syncs ?? [],
    link_domain: row?.link_domain ?? null,
  };
}

async function readWorkspaceConfig(deps: Deps, workspaceId: string, purpose: "export" | "plan", preloadedCdp?: CdpConfigSnapshot) {
  const core = await loadCoreConfigSnapshot(deps, workspaceId);
  const cdpSnapshot = deps.cdpEnabled ? (preloadedCdp ?? (await loadCdpConfigSnapshot(deps, workspaceId))) : undefined;
  const sourceRows = core.sources;
  // Keep retired names reserved in checkRehearsalChanges, outside the portable configuration.
  const destRows = core.destinations.filter(d => !d.retired).map((d) => ({
    id: d.id,
    type: d.type,
    name: d.name,
    enabled: d.enabled,
    config: d.config,
    eventFilter: d.event_filter,
    consentCategory: d.consent_category,
    testMode: d.test_mode,
    credentialRef: d.credential_ref,
    retryWindowHours: d.retry_window_hours,
    maxConcurrency: d.max_concurrency,
    requestsPerSecond: d.requests_per_second,
    needsReauthAt: d.needs_reauth_at,
    pausedReason: d.paused_reason,
  }));
  const planRows = core.tracking_plans;
  const retlRows = core.retl_syncs;
  const ld = core.link_domain;

  const exportedSources: ConnectionsWorkspaceConfig["sources"] = [];
  for (const s of sourceRows) {
    if (s.kind === "reverse_etl" || s.name.startsWith("__archway_")) continue;
    exportedSources.push({
      kind: s.kind,
      name: s.name,
      defaultConsentScope: s.default_consent_scope,
      environment: s.environment,
      rateLimitPerMinute: s.rate_limit_per_minute,
      disabled: s.disabled_at !== null,
      observedKeyPrefix: s.key_prefix,
    });
  }

  const syncNames = new Map(retlRows.map(sync => [sync.source_id, `retl:${sync.name.trim()}`]));
  const sourceRefs = sourceRows.map(({ id, name, kind }) => ({ id, kind, name: syncNames.get(id) ?? name.trim() }));
  const unbound = new Set(sourceRefs
    .filter(s => s.kind === "reverse_etl" && !syncNames.has(s.id))
    .map(s => s.name));
  const sourceNames = new Map(sourceRefs.map(s => [s.id, s.name]));
  const available = indexByTrimmedKey(sourceRefs, s => s.name);
  const portableName = (id: string) => {
    const name = sourceNames.get(id);
    if (!name || available.ambiguous.has(name)) invalidSourceReference();
    // A deleted sync's source includes a local ID. Planning must still see the old binding to replace it.
    if (purpose === "export" && name.startsWith("retl:") && unbound.has(name)) invalidSourceReference();
    return name;
  };
  const exportedDestinations: ConnectionsWorkspaceConfig["destinations"] = destRows.map((d) => ({
    type: d.type,
    name: d.name,
    enabled: d.enabled,
    config: d.config,
    eventFilter: {
      ...d.eventFilter,
      ...(d.eventFilter.source_ids && { sourceNames: d.eventFilter.source_ids.map(portableName) }),
    },
    consentCategory: d.consentCategory,
    testMode: d.testMode,
    credentialRef: d.credentialRef,
    retryWindowHours: d.retryWindowHours,
    maxConcurrency: d.maxConcurrency,
    requestsPerSecond: d.requestsPerSecond,
    observedNeedsReauth: d.needsReauthAt !== null,
    observedPausedReason: d.pausedReason,
  }));

  const exportedPlans: ConnectionsWorkspaceConfig["trackingPlans"] = planRows.map((p) => ({
    name: p.name,
    status: p.status,
    enforcementMode: p.enforcement_mode,
    rules: p.rules_json as ConnectionsWorkspaceConfig["trackingPlans"][number]["rules"],
  }));

  const exportedRetl: ConnectionsWorkspaceConfig["retlSyncs"] = retlRows.map((r) => ({
    name: r.name,
    enabled: r.enabled,
    driver: r.driver,
    connectionRef: r.connection_ref,
    querySql: r.query_sql,
    primaryKeyColumn: r.primary_key_column,
    eventName: r.event_name,
    eventType: r.event_type,
    syncMode: r.sync_mode,
    removedEventName: r.removed_event_name,
    columnMapping: r.column_mapping,
    defaultConsentScope: r.default_consent_scope,
    scheduleMinutes: r.schedule_minutes,
    ...(r.depends_on && { dependsOn: r.depends_on.trim() }),
    observedLastRunStatus: r.last_run_status,
  }));

  const exportedLinkDomain: ConnectionsWorkspaceConfig["linkDomain"] = ld
    ? {
        customDomain: ld.custom_domain,
        brandName: ld.brand_name,
        appleTeamId: ld.apple_team_id,
        appleBundleIds: ld.apple_bundle_ids,
        appleAppClipIds: ld.apple_app_clip_ids,
        applePaths: ld.apple_paths,
        iosAppStoreUrl: ld.ios_app_store_url,
        androidPackageName: ld.android_package_name,
        androidSha256Fingerprints: ld.android_sha256_fingerprints,
        defaultFallbackUrl: ld.default_fallback_url,
        observedDomainVerified: ld.domain_verified_at !== null,
      }
    : null;

  let exportedCdp: ConnectionsWorkspaceConfig["cdp"] | undefined;
  const journeyStatusByName = new Map<string, "draft" | "active" | "paused" | "archived">();

  if (deps.cdpEnabled && cdpSnapshot) {
    const policy = cdpSnapshot.policy ?? DEFAULT_IDENTITY_POLICY;
    const graphSnapshot = readDataGraphRow(cdpSnapshot.graph_row ?? undefined);
    const audienceNameById = new Map(
      cdpSnapshot.audiences.map((a) => [canonicalUuid(a.audience_id), a.name.trim()]),
    );

    const exportedJourneys: NonNullable<ConnectionsWorkspaceConfig["cdp"]>["journeys"] = [];
    for (const j of cdpSnapshot.journeys) {
      if (!j.graph_json) continue;
      journeyStatusByName.set(j.name.trim(), j.status);
      exportedJourneys.push({
        name: j.name,
        graph: j.graph_json,
        observedStatus: j.status,
      });
    }

    exportedCdp = {
      idrPolicy: {
        strictAuth: policy.strict_auth,
        maxInstanceIds: policy.max_instance_ids,
        maxEmailHashes: policy.max_email_hashes,
        maxPhoneHashes: policy.max_phone_hashes,
        denylistValues: [...policy.denylist_values],
        enableAccountGraph: policy.enable_account_graph,
        enableHouseholdGraph: policy.enable_household_graph,
      },
      dataGraph: graphSnapshot.isDefault ? null : (graphSnapshot.graph as unknown as Record<string, unknown>),
      computedTraits: cdpSnapshot.traits.map((t) => ({
        key: t.key,
        name: t.name,
        sourceKind: t.source_kind,
        eventName: t.event_name,
        entityName: t.entity_name,
        propertyPath: t.property_path,
        aggregation: t.aggregation,
        window: t.window,
        filterJson: t.filter_json as NonNullable<ConnectionsWorkspaceConfig["cdp"]>["computedTraits"][number]["filterJson"],
        enabled: t.enabled,
      })),
      audiences: cdpSnapshot.audiences.map((a) => ({
        name: a.name,
        ir: rewriteAudienceIrRefs(a.ir_json, (id) => {
          if (!UUID_RE.test(id)) return id;
          const refName = audienceNameById.get(canonicalUuid(id));
          return refName ? `${AUDIENCE_REF_NAME_PREFIX}${refName}` : id;
        }),
        holdoutPct: Number(a.holdout_pct ?? 0),
        holdoutSalt: a.holdout_salt,
      })),
      lists: cdpSnapshot.lists,
      journeys: exportedJourneys,
    };
  }

  const normalized = normalizeConnectionsConfig({
    schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION,
    sources: exportedSources,
    destinations: exportedDestinations,
    trackingPlans: exportedPlans,
    retlSyncs: exportedRetl,
    linkDomain: exportedLinkDomain,
    ...(exportedCdp ? { cdp: exportedCdp } : {}),
  });

  try {
    assertNoRawSecretsInConfig(normalized);
  } catch (err) {
    if (err instanceof ConfigSecretRejectedError) {
      throw new ConfigExportSecretError(err.fieldPath, err.message);
    }
    throw err;
  }

  const sourcePrefixByName = new Map(exportedSources.map((s) => [s.name.trim(), s.observedKeyPrefix ?? null]));
  const destMetaByName = new Map(
    exportedDestinations.map((d) => [
      d.name.trim(),
      { observedNeedsReauth: d.observedNeedsReauth, observedPausedReason: d.observedPausedReason },
    ]),
  );
  const retlStatusByName = new Map(exportedRetl.map((r) => [r.name.trim(), r.observedLastRunStatus ?? null]));

  const configWithObserved: ConnectionsWorkspaceConfig = {
    ...normalized,
    sources: normalized.sources.map((s) => ({
      ...s,
      observedKeyPrefix: sourcePrefixByName.get(s.name) ?? null,
    })),
    destinations: normalized.destinations.map((d) => ({
      ...d,
      ...(destMetaByName.get(d.name) ?? {}),
    })),
    retlSyncs: normalized.retlSyncs.map((r) => ({
      ...r,
      observedLastRunStatus: retlStatusByName.get(r.name) ?? null,
    })),
    linkDomain: normalized.linkDomain
      ? {
          ...normalized.linkDomain,
          observedDomainVerified: exportedLinkDomain?.observedDomainVerified ?? false,
        }
      : null,
    ...(normalized.cdp
      ? {
          cdp: {
            ...normalized.cdp,
            journeys: normalized.cdp.journeys.map((j) => ({
              ...j,
              ...(journeyStatusByName.has(j.name) ? { observedStatus: journeyStatusByName.get(j.name) } : {}),
            })),
          },
        }
      : {}),
  };

  return {
    core,
    available,
    unbound,
    destRows,
    exported: {
      config: configWithObserved,
      digest: computeConnectionsConfigDigest(normalized),
      cdp_enabled: Boolean(deps.cdpEnabled),
    },
  };
}

export async function validateWorkspaceConfigForServer(
  deps: Deps,
  raw: unknown,
  workspaceId?: string,
  preloadedCdp?: CdpConfigSnapshot,
): Promise<ServerConfigValidationResult & { readonly cdpSnapshot?: CdpConfigSnapshot }> {
  const run = async (): Promise<ServerConfigValidationResult & { readonly cdpSnapshot?: CdpConfigSnapshot }> => {
  const offline = validateConnectionsConfig(raw, { skipAdapterUrlChecks: true });
  if (!offline.valid || !offline.normalized) {
    return { ok: false, cdpDisabled: false, validation: offline };
  }

  const normalized = offline.normalized;
  if (normalized.cdp && !deps.cdpEnabled) {
    return { ok: false, cdpDisabled: true };
  }

  const issues: ConnectionsConfigValidationIssue[] = [...offline.issues];
  const normalizedDestinations: ConnectionsWorkspaceConfig["destinations"] = [];

  for (const dest of normalized.destinations) {
    const adapter = adapterOf(deps, dest.type);
    if (!adapter) {
      issues.push({
        path: `destinations.${dest.name}.type`,
        severity: "error",
        code: "unknown_destination_type",
        message: `Unknown destination adapter type "${dest.type}"`,
      });
      continue;
    }
    if (Object.hasOwn(dest.config, "money") && !supportsMoney(adapter)) {
      issues.push({
        path: `destinations.${dest.name}.config.money`,
        severity: "error",
        code: "unsupported_money_destination",
        message: "This destination does not support amount selection",
      });
      continue;
    }
    const hasTransform = Object.hasOwn(dest.config, "transform") && dest.config.transform !== undefined;
    let normalizedTransform: unknown;
    if (hasTransform) {
      const parsedTransform = parseTransformSpec(dest.config.transform);
      if (!parsedTransform.ok) {
        for (const issue of parsedTransform.issues) {
          issues.push({
            path: `destinations.${dest.name}.config.transform.${issue.path}`,
            severity: "error",
            code: "invalid_destination_config",
            message: issue.message,
          });
        }
        continue;
      }
      normalizedTransform = parsedTransform.spec;
    }
    const { transform: _ignoredTransform, ...adapterConfigRaw } = dest.config;
    const parsedCfg = adapter.configSchema.safeParse(adapterConfigRaw);
    if (!parsedCfg.success) {
      for (const issue of parsedCfg.error.issues) {
        issues.push({
          path: `destinations.${dest.name}.config${issue.path.length ? `.${issue.path.join(".")}` : ""}`,
          severity: "error",
          code: "invalid_destination_config",
          message: issue.message,
        });
      }
      continue;
    }
    const problem = adapter.configProblem?.(parsedCfg.data as never);
    if (problem) {
      issues.push({
        path: `destinations.${dest.name}.config`,
        severity: "error",
        code: "invalid_destination_config",
        message: problem,
      });
      continue;
    }
    const normalizedData = parsedCfg.data as Record<string, unknown>;
    normalizedDestinations.push({
      ...dest,
      config: hasTransform ? { ...normalizedData, transform: normalizedTransform } : normalizedData,
    });
  }

  const normalizedPlans: ConnectionsWorkspaceConfig["trackingPlans"] = [];
  for (const plan of normalized.trackingPlans) {
    const parsedPlan = parseTrackingPlan({
      name: plan.name,
      status: plan.status,
      enforcement_mode: plan.enforcementMode,
      rules: plan.rules,
    });
    if (!parsedPlan) {
      issues.push({
        path: `trackingPlans.${plan.name}`,
        severity: "error",
        code: "invalid_tracking_plan",
        message: `Tracking plan "${plan.name}" failed strict contract validation`,
      });
      continue;
    }
    normalizedPlans.push({
      ...plan,
      rules: parsedPlan.rules as ConnectionsWorkspaceConfig["trackingPlans"][number]["rules"],
    });
  }

  let normalizedLinkDomain: ConnectionsWorkspaceConfig["linkDomain"] = normalized.linkDomain;
  if (normalized.linkDomain) {
    const ld = normalized.linkDomain;
    let iosAppStoreUrl = ld.iosAppStoreUrl;
    let defaultFallbackUrl = ld.defaultFallbackUrl;
    if (ld.iosAppStoreUrl !== null) {
      const check = validateSafeLinkUrl(ld.iosAppStoreUrl);
      if (!check.ok) {
        issues.push({
          path: "linkDomain.iosAppStoreUrl",
          severity: "error",
          code: check.error,
          message: `Invalid iosAppStoreUrl: ${check.error}`,
        });
      } else {
        iosAppStoreUrl = check.url;
      }
    }
    if (ld.defaultFallbackUrl !== null) {
      const check = validateSafeLinkUrl(ld.defaultFallbackUrl);
      if (!check.ok) {
        issues.push({
          path: "linkDomain.defaultFallbackUrl",
          severity: "error",
          code: check.error,
          message: `Invalid defaultFallbackUrl: ${check.error}`,
        });
      } else {
        defaultFallbackUrl = check.url;
      }
    }
    if (ld.appleTeamId && ld.appleBundleIds.length > 0) {
      try {
        buildAppleAppSiteAssociation({
          teamId: ld.appleTeamId,
          bundleIds: ld.appleBundleIds,
          appClipIds: ld.appleAppClipIds,
          paths: ld.applePaths,
        });
      } catch (err) {
        issues.push({
          path: "linkDomain.appleTeamId",
          severity: "error",
          code: "invalid_apple_config",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (ld.androidPackageName && ld.androidSha256Fingerprints.length > 0) {
      try {
        buildAndroidAssetLinks({
          packageName: ld.androidPackageName,
          sha256CertFingerprints: ld.androidSha256Fingerprints,
        });
      } catch (err) {
        issues.push({
          path: "linkDomain.androidPackageName",
          severity: "error",
          code: "invalid_android_config",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    normalizedLinkDomain = {
      ...ld,
      iosAppStoreUrl,
      defaultFallbackUrl,
    };
  }

  let normalizedCdp: ConnectionsWorkspaceConfig["cdp"] | undefined;
  let loadedCdpSnapshot: CdpConfigSnapshot | undefined = preloadedCdp;
  if (normalized.cdp) {
    if (workspaceId && !loadedCdpSnapshot) {
      loadedCdpSnapshot = await loadCdpConfigSnapshot(deps, workspaceId);
    }
    const currentGraphSnapshot: { graph: SchemaGraph; version: number; isDefault: boolean } =
      loadedCdpSnapshot
        ? readDataGraphRow(loadedCdpSnapshot.graph_row ?? undefined)
        : { graph: DEFAULT_COMMERCE_SCHEMA_GRAPH, version: 0, isDefault: true };
    let targetGraphSnapshot = currentGraphSnapshot;
    let normalizedDataGraph: Record<string, unknown> | null | undefined = normalized.cdp.dataGraph;

    if (normalized.cdp.dataGraph === null) {
      targetGraphSnapshot = { graph: DEFAULT_COMMERCE_SCHEMA_GRAPH, version: 0, isDefault: true };
      normalizedDataGraph = null;
    } else if (normalized.cdp.dataGraph) {
      const graphCheck = validateDataGraph(normalized.cdp.dataGraph);
      if (!graphCheck.success) {
        issues.push({
          path: "cdp.dataGraph",
          severity: "error",
          code: "invalid_data_graph",
          message: graphCheck.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") || "Invalid Data Graph",
        });
      } else if (!graphCheck.isDefault && !(await validateDataGraphStorage(deps.db, graphCheck.graph))) {
        issues.push({
          path: "cdp.dataGraph",
          severity: "error",
          code: "invalid_data_graph_storage",
          message: "Data Graph references unsupported or mismatched PostgreSQL storage tables/columns",
        });
      } else {
        targetGraphSnapshot = { graph: graphCheck.graph, version: 0, isDefault: graphCheck.isDefault };
        normalizedDataGraph = graphCheck.isDefault
          ? null
          : (graphCheck.graph as unknown as Record<string, unknown>);
      }
    }

    const graphReplacing =
      normalized.cdp.dataGraph !== undefined &&
      canonicalJson(currentGraphSnapshot.graph) !== canonicalJson(targetGraphSnapshot.graph);

    const nowIso = nowOf(deps).toISOString();
    for (const trait of normalized.cdp.computedTraits) {
      const parsedTrait = TraitDefinitionSchema.safeParse({
        key: trait.key,
        name: trait.name,
        source_kind: trait.sourceKind,
        event_name: trait.eventName,
        entity_name: trait.entityName,
        property_path: trait.propertyPath,
        aggregation: trait.aggregation,
        window: trait.window,
        filter_json: trait.filterJson,
        enabled: trait.enabled,
      });
      if (!parsedTrait.success) {
        issues.push({
          path: `cdp.computedTraits.${trait.key}`,
          severity: "error",
          code: "invalid_trait_definition",
          message: parsedTrait.error.issues.map((i) => i.message).join("; "),
        });
        continue;
      }
      if (!parsedTrait.data.enabled) continue;
      try {
        buildSource(targetGraphSnapshot, parsedTrait.data, nowIso);
      } catch (err) {
        if (err instanceof TraitDefinitionError) {
          issues.push({
            path: `cdp.computedTraits.${trait.key}`,
            severity: "error",
            code: "invalid_trait_definition",
            message: err.message,
          });
        } else {
          throw err;
        }
      }
    }

    const mergedTraitsByKey = new Map<string, DeclaredTraitInput>();
    if (loadedCdpSnapshot && !graphReplacing) {
      for (const row of loadedCdpSnapshot.traits) {
        if (!row.enabled) continue;
        mergedTraitsByKey.set(row.key, {
          key: row.key,
          sourceKind: row.source_kind,
          entityName: row.entity_name,
          aggregation: row.aggregation,
          propertyPath: row.property_path,
          enabled: row.enabled,
        });
      }
    }
    for (const t of normalized.cdp.computedTraits) {
      if (t.enabled) {
        mergedTraitsByKey.set(t.key, t);
      } else {
        mergedTraitsByKey.delete(t.key);
      }
    }
    const compileGraph = withDeclaredTraits(targetGraphSnapshot, [...mergedTraitsByKey.values()]);

    const knownAudienceNames = new Set(normalized.cdp.audiences.map((a) => a.name.trim()));
    const ambiguousAudienceNames = new Set<string>();
    if (loadedCdpSnapshot) {
      const existingNames = indexByTrimmedKey(loadedCdpSnapshot.audiences, row => row.name);
      for (const name of existingNames.byKey.keys()) knownAudienceNames.add(name);
      for (const name of existingNames.ambiguous) ambiguousAudienceNames.add(name);
    }

    const normalizedAudiences: NonNullable<ConnectionsWorkspaceConfig["cdp"]>["audiences"] = [];
    for (const aud of normalized.cdp.audiences) {
      const candidate = { ...aud.ir, workspaceId: workspaceId ?? PLACEHOLDER_UUID };
      try {
        assertAudienceIrBounds(candidate);
      } catch (err) {
        issues.push({
          path: `cdp.audiences.${aud.name}.ir`,
          severity: "error",
          code: "invalid_audience_ir",
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      const parsedIr = AudienceIRSchema.safeParse(candidate);
      if (!parsedIr.success) {
        issues.push({
          path: `cdp.audiences.${aud.name}.ir`,
          severity: "error",
          code: "invalid_audience_ir",
          message: parsedIr.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        });
        continue;
      }

      const unresolvedRefs: string[] = [];
      const resolvedForCompile = rewriteAudienceIrRefs(
        parsedIr.data as unknown as Record<string, unknown>,
        (id) => {
          if (!id.startsWith(AUDIENCE_REF_NAME_PREFIX)) return id;
          const refName = id.slice(AUDIENCE_REF_NAME_PREFIX.length).trim();
          if (!refName || !knownAudienceNames.has(refName) || ambiguousAudienceNames.has(refName)) {
            unresolvedRefs.push(refName || id);
            return id;
          }
          return PLACEHOLDER_UUID;
        },
      );
      if (unresolvedRefs.length > 0) {
        issues.push({
          path: `cdp.audiences.${aud.name}.ir`,
          severity: "error",
          code: "unresolved_audience_ref",
          message: `Audience "${aud.name}" references unknown audience(s): ${unresolvedRefs.join(", ")}`,
        });
        continue;
      }

      try {
        new PostgresWarehouseDriver().compileAudience(resolvedForCompile as unknown as AudienceIR, compileGraph, {
          context: "internal_personalization",
          nowIso,
          reconcileConsentWithdrawals: true,
        });
      } catch (err) {
        if (err instanceof AudienceCompileError) {
          issues.push({
            path: `cdp.audiences.${aud.name}.ir`,
            severity: "error",
            code: "invalid_audience_ir",
            message: err.message,
          });
          continue;
        }
        throw err;
      }
      normalizedAudiences.push({
        ...aud,
        ir: parsedIr.data as unknown as Record<string, unknown>,
      });
    }

    const normalizedJourneys: NonNullable<ConnectionsWorkspaceConfig["cdp"]>["journeys"] = [];
    for (const journey of normalized.cdp.journeys) {
      const candidate = {
        ...journey.graph,
        journeyId: PLACEHOLDER_UUID,
        versionId: PLACEHOLDER_UUID,
        versionNum: 1,
      };
      const parsedGraph = JourneyGraphSchema.safeParse(candidate);
      if (!parsedGraph.success) {
        issues.push({
          path: `cdp.journeys.${journey.name}.graph`,
          severity: "error",
          code: "invalid_journey_graph",
          message: parsedGraph.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        });
        continue;
      }
      try {
        validateJourneyGraph(parsedGraph.data);
      } catch (err) {
        issues.push({
          path: `cdp.journeys.${journey.name}.graph`,
          severity: "error",
          code: "invalid_journey_graph",
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      normalizedJourneys.push({
        ...journey,
        graph: parsedGraph.data as unknown as Record<string, unknown>,
      });
    }

    normalizedCdp = {
      ...normalized.cdp,
      ...(normalizedDataGraph !== undefined ? { dataGraph: normalizedDataGraph } : {}),
      audiences: normalizedAudiences,
      journeys: normalizedJourneys,
    };
  }

  if (issues.some((i) => i.severity === "error")) {
    return {
      ok: false,
      cdpDisabled: false,
      validation: { valid: false, normalized: null, digest: null, issues },
    };
  }

  const serverNormalized = normalizeConnectionsConfig({
    ...normalized,
    destinations: normalizedDestinations,
    trackingPlans: normalizedPlans,
    linkDomain: normalizedLinkDomain,
    ...(normalizedCdp ? { cdp: normalizedCdp } : {}),
  });

  return {
    ok: true,
    normalized: serverNormalized,
    cdpSnapshot: loadedCdpSnapshot,
    validation: {
      valid: true,
      normalized: serverNormalized,
      digest: computeConnectionsConfigDigest(serverNormalized),
      issues,
    },
  };
  };
  return workspaceId ? runWithWorkspaceScope(workspaceId, run) : run();
}

type ConfigDestination = ConnectionsWorkspaceConfig["destinations"][number];

function configuredFilter(dest: ConfigDestination, now: Date, sourceId: (name: string) => string, existing?: Route) {
  const { sourceNames, ...predicates } = dest.eventFilter;
  return destinationFilter(dest.type, dest.enabled, now, {
    ...predicates, source_ids: sourceNames?.map(sourceId),
  }, existing?.eventFilter);
}

function environmentBinding(ref: string | SecretRef | null) {
  const value = typeof ref === "string" ? ref : secretRefToDbRef(ref);
  return value?.replace(/^env:/, "").toUpperCase().replaceAll("-", "_");
}

function checkRehearsalChanges(
  core: CoreConfigSnapshot,
  desired: ConnectionsWorkspaceConfig | ConnectionsConfigV1Resources,
  changes: ConnectionsConfigDiffResult["changes"] | ConnectionsConfigV1DiffPlan["changes"],
) {
  const actions = new Map(changes.filter(c => c.action !== "unchanged").map(c => [c.section + ":" + c.key, c.action]));
  if (!actions.size) return;
  function conflict(): never {
    throw new HTTPException(409, { res: Response.json({ error: "use_rehearsal_controls" }, { status: 409 }) });
  }
  const pixels = new Set<string>();
  const routeBindings = new Map<string, string | undefined>();
  for (const route of core.destinations) {
    routeBindings.set(route.name.trim(), environmentBinding(route.credential_ref));
    if (!route.event_filter.rehearsal) continue;
    if (actions.has("destinations:" + route.name.trim())) conflict();
    if (route.event_filter.rehearsal === "website") {
      for (const id of route.event_filter.source_ids ?? []) pixels.add(id);
    }
  }
  const testSources = new Set(core.sources.filter(s => s.environment === "test").map(s => s.id));
  const testSyncs = new Set<string>();
  const syncBindings = new Map<string, string | undefined>();
  for (const sync of core.retl_syncs) {
    syncBindings.set(sync.name.trim(), environmentBinding(sync.connection_ref));
    if (testSources.has(sync.source_id)) {
      testSyncs.add(sync.name.trim());
      if (actions.has("retlSyncs:" + sync.name.trim())) conflict();
    }
  }
  if (pixels.size) {
    const pixelNames = new Set(core.sources.filter(s => pixels.has(s.id)).map(s => s.name.trim()));
    for (const name of pixelNames) if (actions.get("sources:" + name) === "delete") conflict();
    for (const source of desired.sources ?? []) {
      if (!actions.has("sources:" + source.name)) continue;
      if (source.environment === "production") conflict();
      if (pixelNames.has(source.name) && (source.environment !== "test" || source.defaultConsentScope === "marketing")) conflict();
    }
  }
  for (const sync of desired.retlSyncs ?? []) {
    const action = actions.get("retlSyncs:" + sync.name);
    if (!action) continue;
    if (sync.dependsOn && testSyncs.has(sync.dependsOn)) conflict();
    if (pixels.size && action === "create") conflict();
    const ref = environmentBinding(sync.connectionRef);
    if (ref === "TEST_WAREHOUSE" && syncBindings.get(sync.name) !== ref) conflict();
  }
  for (const dest of desired.destinations ?? []) {
    if (!actions.has("destinations:" + dest.name)) continue;
    const ref = environmentBinding(dest.credentialRef);
    if (routeBindings.get(dest.name) === ref) continue;
    if (dest.type === "klaviyo" && (ref === "TEST_KLAVIYO" || ref === "WEBSITE_TEST_KLAVIYO")) conflict();
    if (dest.type === "segment" && ref === "WEBSITE_TEST_SEGMENT") conflict();
  }
}

export async function diffWorkspaceConfig(
  deps: Deps,
  workspaceId: string,
  desiredRaw: unknown,
): Promise<
  | {
      readonly ok: true;
      readonly diff: ConnectionsConfigDiffResult;
      readonly validation: ConnectionsConfigValidationResult;
      readonly normalized: ConnectionsWorkspaceConfig;
    }
  | { readonly ok: false; readonly cdpDisabled: true }
  | { readonly ok: false; readonly cdpDisabled: false; readonly validation: ConnectionsConfigValidationResult }
> {
  return runWithWorkspaceScope(workspaceId, async () => {
  const checked = await validateWorkspaceConfigForServer(deps, desiredRaw, workspaceId);
  if (!checked.ok) return checked;
  const { exported: { config: current }, available, unbound, destRows, core } = await readWorkspaceConfig(deps, workspaceId, "plan", checked.cdpSnapshot);
  const existing = indexByTrimmedKey(current.destinations, d => d.name);

  // Preview-only keys let new routes share a source without allocating or exposing database IDs.
  for (const { name, kind } of checked.normalized.sources) {
    if (!available.byKey.has(name)) available.byKey.set(name, { name, kind, id: `new:${name}` });
  }
  for (const sync of checked.normalized.retlSyncs) {
    const name = `retl:${sync.name}`;
    const source = available.byKey.get(name);
    if (unbound.has(name) || (source && source.kind !== "reverse_etl")) invalidSourceReference();
    if (!source) available.byKey.set(name, { name, kind: "reverse_etl", id: `new:${name}` });
  }
  const sourceId = (name: string) => {
    const source = available.byKey.get(name);
    if (!source || available.ambiguous.has(name) || unbound.has(name) || name.startsWith("__archway_")) invalidSourceReference();
    if (name.startsWith("retl:") && source.kind !== "reverse_etl") invalidSourceReference();
    return source.id;
  };
  const eligible = new Set([...available.byKey.values()]
    .filter(s => s.kind === "http" || s.kind === "pixel").map(s => s.id));
  const normalized = {
    ...checked.normalized,
    destinations: checked.normalized.destinations.map(dest => {
      const before = existing.byKey.get(dest.name);
      const updating = before?.type === dest.type && !existing.ambiguous.has(dest.name);
      const sourceNames = dest.eventFilter.sourceNames ?? (updating ? before.eventFilter.sourceNames : undefined);
      return {
        ...dest,
        config: updating ? preserveMoney(before, dest.config) : dest.config,
        eventFilter: { ...dest.eventFilter, ...(sourceNames && { sourceNames }) },
      };
    }),
  };

  // Apply leaves omitted destinations intact. Check ownership on the final set, independent of manifest order.
  const currentRoutes = indexByTrimmedKey(destRows, d => d.name);
  const projected = new Map<string, Route>(destRows.map(d => [d.id, d]));
  const now = nowOf(deps);
  for (const dest of normalized.destinations) {
    const before = currentRoutes.byKey.get(dest.name);
    const eventFilter = configuredFilter(dest, now, sourceId, before);
    const ids = eventFilter.source_ids;
    if (dest.type === "segment" && (ids?.length !== 1 || !eligible.has(ids[0]!))) invalidSourceReference();
    if (currentRoutes.ambiguous.has(dest.name) || (before && before.type !== dest.type)) continue;
    const id = before?.id ?? `new:${dest.name}`;
    const route = { ...dest, id, eventFilter };
    if (before) checkRouteChange(before, route);
    projected.set(id, route);
  }
  validateRouteOwnership([...projected.values()], eligible);
  const diff = diffConnectionsConfigs(current, normalized);
  checkRehearsalChanges(core, normalized, diff.changes);
  return { ok: true, diff, validation: { ...checked.validation, normalized, digest: diff.desiredDigest }, normalized };
  });
}

export type ConfigAuditActor = {
  readonly actorKind: "person" | "system";
  readonly actorId: string;
};

/** Applies a validated declarative Connections config idempotently in one serialized workspace transaction; never fabricates/exposes raw secrets, never forges link domain verification, and never auto-activates new journeys or mutates active journey versions. */
export async function applyWorkspaceConfig(
  deps: Deps,
  workspaceId: string,
  desiredRaw: unknown,
  options: { readonly dryRun?: boolean; readonly auditActor?: ConfigAuditActor } = {},
): Promise<
  | { readonly ok: true; readonly result: ConnectionsConfigApplyResult }
  | { readonly ok: false; readonly cdpDisabled: true }
  | { readonly ok: false; readonly cdpDisabled: false; readonly validation: ConnectionsConfigValidationResult }
> {
  return runWithWorkspaceScope(workspaceId, async () => {
  if (options.dryRun === true) {
    const diffed = await diffWorkspaceConfig(deps, workspaceId, desiredRaw);
    if (!diffed.ok) return diffed;
    return {
      ok: true,
      result: {
        applied: false,
        dryRun: true,
        beforeDigest: diffed.diff.currentDigest,
        afterDigest: diffed.diff.currentDigest,
        diff: diffed.diff,
        appliedCounts: {},
        warnings: [...diffed.diff.warnings],
      },
    };
  }

  return changeDestinations(deps, workspaceId, async (tx, currentDestinations) => {
    if (tx.cdpEnabled) {
      await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${materializerLockKey(workspaceId)}, 0))`);
    }

    const diffed = await diffWorkspaceConfig(tx, workspaceId, desiredRaw);
    if (!diffed.ok) return diffed;

    const desired = diffed.normalized;
    const warnings = [...diffed.diff.warnings];
    const now = nowOf(tx);
    const nowIso = now.toISOString();
    const actionByKey = new Map(diffed.diff.changes.map((c) => [`${c.section}:${c.key}`, c.action]));
    const appliedCounts: Record<string, number> = {
      sources: 0,
      destinations: 0,
      trackingPlans: 0,
      retlSyncs: 0,
      linkDomain: 0,
      cdpIdrPolicy: 0,
      cdpDataGraph: 0,
      cdpComputedTraits: 0,
      cdpLists: 0,
      cdpAudiences: 0,
      cdpJourneys: 0,
    };

    const existingSources = indexByTrimmedKey(
      await tx.db.select().from(sources).where(eq(sources.workspaceId, workspaceId)),
      (s) => s.name,
    );
    const sourceIds = new Map([...existingSources.byKey].map(([name, source]) => [name, source.id]));
    for (const src of desired.sources) {
      const action = actionByKey.get(`sources:${src.name}`);
      if (existingSources.ambiguous.has(src.name)) {
        warnings.push(`sources.${src.name}: skipped ambiguous whitespace-colliding source names in workspace`);
        continue;
      }
      if (action === "create") {
        const id = randomUUID();
        sourceIds.set(src.name, id);
        await tx.db.insert(sources).values({
          id,
          workspaceId,
          kind: src.kind,
          name: src.name,
          keyPrefix: null,
          keyHash: null,
          hmacSecretSealed: null,
          defaultConsentScope: src.defaultConsentScope,
          environment: src.environment,
          rateLimitPerMinute: src.rateLimitPerMinute,
          disabledAt: src.disabled ? now : null,
        });
        warnings.push(
          `sources.${src.name}: created unprovisioned (${src.kind}); call POST /admin/v1/workspaces/:ws/sources/:id/credentials before ingesting`,
        );
        appliedCounts.sources! += 1;
      } else if (action === "update") {
        const existing = existingSources.byKey.get(src.name);
        if (existing) {
          if (existing.kind !== src.kind) {
            warnings.push(`sources.${src.name}: cannot change source kind from "${existing.kind}" to "${src.kind}" in place`);
            continue;
          }
          await tx.db
            .update(sources)
            .set({
              name: src.name,
              defaultConsentScope: src.defaultConsentScope,
              environment: src.environment,
              rateLimitPerMinute: src.rateLimitPerMinute,
              disabledAt: src.disabled ? existing.disabledAt ?? now : null,
            })
            .where(and(eq(sources.id, existing.id), eq(sources.workspaceId, workspaceId)));
          appliedCounts.sources! += 1;
        }
      }
    }

    const existingRetl = indexByTrimmedKey(
      await tx.db.select().from(retlSyncs).where(eq(retlSyncs.workspaceId, workspaceId)),
      (r) => r.name,
    );
    for (const [name, sync] of existingRetl.byKey) {
      if (!existingRetl.ambiguous.has(name)) sourceIds.set(`retl:${name}`, sync.sourceId);
    }
    for (const sync of desired.retlSyncs) {
      const action = actionByKey.get(`retlSyncs:${sync.name}`);
      if (existingRetl.ambiguous.has(sync.name)) {
        warnings.push(`retlSyncs.${sync.name}: skipped ambiguous whitespace-colliding Reverse ETL sync names in workspace`);
        continue;
      }
      if (action === "create") {
        const [src] = await tx.db
          .insert(sources)
          .values({
            workspaceId,
            kind: "reverse_etl",
            name: `retl:${sync.name}`,
            defaultConsentScope: sync.defaultConsentScope,
            environment: "production",
          })
          .returning();
        sourceIds.set(src!.name, src!.id);
        await tx.db.insert(retlSyncs).values({
          workspaceId,
          sourceId: src!.id,
          name: sync.name,
          enabled: sync.enabled,
          driver: sync.driver,
          connectionRef: sync.connectionRef,
          querySql: sync.querySql,
          primaryKeyColumn: sync.primaryKeyColumn,
          eventName: sync.eventName,
          eventType: sync.eventType,
          syncMode: sync.syncMode,
          removedEventName: sync.removedEventName,
          columnMapping: sync.columnMapping,
          defaultConsentScope: sync.defaultConsentScope,
          scheduleMinutes: sync.scheduleMinutes,
          updatedAt: now,
        });
        appliedCounts.retlSyncs! += 1;
      } else if (action === "update") {
        const existing = existingRetl.byKey.get(sync.name);
        if (existing) {
          const { edit } = await guardRetlEdit(tx.db, workspaceId, existing.id, sync.enabled, now);
          await tx.db
            .update(sources)
            .set({ name: `retl:${sync.name}`, defaultConsentScope: sync.defaultConsentScope })
            .where(eq(sources.id, existing.sourceId));
          await tx.db
            .update(retlSyncs)
            .set({
              name: sync.name,
              enabled: sync.enabled,
              driver: sync.driver,
              connectionRef: sync.connectionRef,
              querySql: sync.querySql,
              primaryKeyColumn: sync.primaryKeyColumn,
              eventName: sync.eventName,
              eventType: sync.eventType,
              syncMode: sync.syncMode,
              removedEventName: sync.removedEventName,
              columnMapping: sync.columnMapping,
              defaultConsentScope: sync.defaultConsentScope,
              scheduleMinutes: sync.scheduleMinutes,
              ...edit,
            })
            .where(and(eq(retlSyncs.id, existing.id), eq(retlSyncs.workspaceId, workspaceId)));
          appliedCounts.retlSyncs! += 1;
        }
      }
    }

    await bindRetlDependencies(tx, workspaceId, desired.retlSyncs, existingRetl.byKey);

    const existingDests = indexByTrimmedKey(currentDestinations, d => d.name);
    const sourceId = (name: string) => {
      const id = sourceIds.get(name);
      if (!id || existingSources.ambiguous.has(name)) invalidSourceReference();
      return id;
    };
    for (const dest of desired.destinations) {
      const action = actionByKey.get(`destinations:${dest.name}`);
      if (action !== "create" && action !== "update") continue;
      if (existingDests.ambiguous.has(dest.name)) {
        warnings.push(`destinations.${dest.name}: skipped ambiguous whitespace-colliding destination names in workspace`);
        continue;
      }
      const existing = existingDests.byKey.get(dest.name);
      const eventFilter = configuredFilter(dest, now, sourceId, existing);
      const adapter = adapterOf(tx, dest.type)!;
      const { transform: destTransform, ...destAdapterCfg } = dest.config;
      const parsedBase = adapter.configSchema.parse(destAdapterCfg) as Record<string, unknown>;
      const parsedConfig = Object.hasOwn(dest.config, "transform") && destTransform !== undefined
        ? { ...parsedBase, transform: destTransform }
        : parsedBase;
      if (action === "create") {
        await tx.db.insert(destinations).values({
          workspaceId,
          type: dest.type,
          name: dest.name,
          enabled: dest.enabled,
          config: parsedConfig,
          eventFilter,
          consentCategory: dest.consentCategory,
          testMode: dest.testMode,
          credentialRef: dest.credentialRef,
          retryWindowHours: dest.retryWindowHours,
          maxConcurrency: dest.maxConcurrency,
          requestsPerSecond: dest.requestsPerSecond,
          updatedAt: now,
        });
        appliedCounts.destinations! += 1;
      } else {
        if (existing) {
          if (existing.type !== dest.type) {
            warnings.push(`destinations.${dest.name}: cannot change destination type from "${existing.type}" to "${dest.type}" in place`);
            continue;
          }
          const credChanged = existing.credentialRef !== dest.credentialRef;
          const [updated] = await tx.db
            .update(destinations)
            .set({
              name: dest.name,
              enabled: dest.enabled,
              config: parsedConfig,
              eventFilter,
              consentCategory: dest.consentCategory,
              testMode: dest.testMode,
              credentialRef: dest.credentialRef,
              retryWindowHours: dest.retryWindowHours,
              maxConcurrency: dest.maxConcurrency,
              requestsPerSecond: dest.requestsPerSecond,
              ...(credChanged ? { needsReauthAt: null } : {}),
              updatedAt: now,
            })
            .where(and(eq(destinations.id, existing.id), eq(destinations.workspaceId, workspaceId)))
            .returning();
          await checkPatch(tx, existing, updated!);
          appliedCounts.destinations! += 1;
        }
      }
    }

    const existingPlans = indexByTrimmedKey(await listTrackingPlans(tx, workspaceId), (p) => p.name);
    const orderedPlans = [...desired.trackingPlans].sort((a, b) =>
      a.status === "active" && b.status !== "active" ? 1 : a.status !== "active" && b.status === "active" ? -1 : a.name.localeCompare(b.name),
    );
    for (const plan of orderedPlans) {
      const action = actionByKey.get(`trackingPlans:${plan.name}`);
      if (action !== "create" && action !== "update") continue;
      if (existingPlans.ambiguous.has(plan.name)) {
        warnings.push(`trackingPlans.${plan.name}: skipped ambiguous whitespace-colliding tracking plan names in workspace`);
        continue;
      }
      const storedPlanName = existingPlans.byKey.get(plan.name)?.name ?? plan.name;
      const parsed = parseTrackingPlan({
        name: storedPlanName,
        status: plan.status,
        enforcement_mode: plan.enforcementMode,
        rules: plan.rules,
      });
      if (!parsed) {
        warnings.push(`trackingPlans.${plan.name}: skipped invalid tracking plan`);
        continue;
      }
      const saved = await putTrackingPlan(tx, workspaceId, parsed);
      if (saved) {
        appliedCounts.trackingPlans! += 1;
      } else {
        warnings.push(`trackingPlans.${plan.name}: workspace tracking plan limit reached`);
      }
    }

    const linkAction = actionByKey.get("linkDomain:workspace");
    if (desired.linkDomain && (linkAction === "create" || linkAction === "update")) {
      const ld = desired.linkDomain;
      const domainOwner = ld.customDomain
        ? await tx.db
            .select({ workspaceId: linkDomainConfigs.workspaceId })
            .from(linkDomainConfigs)
            .where(and(eq(linkDomainConfigs.customDomain, ld.customDomain), ne(linkDomainConfigs.workspaceId, workspaceId)))
            .limit(1)
        : [];
      if (domainOwner.length > 0) {
        warnings.push(`linkDomain.workspace: customDomain "${ld.customDomain}" is already claimed by another workspace`);
      } else {
        const [existingLink] = await tx.db
          .select()
          .from(linkDomainConfigs)
          .where(eq(linkDomainConfigs.workspaceId, workspaceId))
          .limit(1);
        const associationsUnchanged =
          existingLink !== undefined && linkAssociationKey(existingLink) === linkAssociationKey(ld);
        await tx.db
          .insert(linkDomainConfigs)
          .values({
            workspaceId,
            customDomain: ld.customDomain,
            brandName: ld.brandName,
            appleTeamId: ld.appleTeamId,
            appleBundleIds: ld.appleBundleIds,
            appleAppClipIds: ld.appleAppClipIds,
            applePaths: ld.applePaths,
            iosAppStoreUrl: ld.iosAppStoreUrl,
            androidPackageName: ld.androidPackageName,
            androidSha256Fingerprints: ld.androidSha256Fingerprints,
            defaultFallbackUrl: ld.defaultFallbackUrl,
            domainVerifiedAt: null,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: linkDomainConfigs.workspaceId,
            set: {
              customDomain: ld.customDomain,
              brandName: ld.brandName,
              appleTeamId: ld.appleTeamId,
              appleBundleIds: ld.appleBundleIds,
              appleAppClipIds: ld.appleAppClipIds,
              applePaths: ld.applePaths,
              iosAppStoreUrl: ld.iosAppStoreUrl,
              androidPackageName: ld.androidPackageName,
              androidSha256Fingerprints: ld.androidSha256Fingerprints,
              defaultFallbackUrl: ld.defaultFallbackUrl,
              domainVerifiedAt: associationsUnchanged ? existingLink.domainVerifiedAt : null,
              updatedAt: now,
            },
          });
        appliedCounts.linkDomain! += 1;
      }
    }

    if (tx.cdpEnabled && desired.cdp) {
      if (desired.cdp.idrPolicy && actionByKey.get("cdp.idrPolicy:workspace") === "update") {
        const p = desired.cdp.idrPolicy;
        const merged = {
          ...DEFAULT_IDENTITY_POLICY,
          strict_auth: p.strictAuth,
          max_instance_ids: p.maxInstanceIds,
          max_email_hashes: p.maxEmailHashes,
          max_phone_hashes: p.maxPhoneHashes,
          denylist_values: p.denylistValues,
          enable_account_graph: p.enableAccountGraph,
          enable_household_graph: p.enableHouseholdGraph,
        };
        await tx.db.execute(sql`
          INSERT INTO cdp_idr_policies
            (workspace_id, strict_auth, max_instance_ids, max_email_hashes, max_phone_hashes, denylist_values, enable_account_graph, enable_household_graph)
          VALUES (${workspaceId}::uuid, ${merged.strict_auth}, ${merged.max_instance_ids}, ${merged.max_email_hashes},
            ${merged.max_phone_hashes}, ${JSON.stringify(merged.denylist_values)}::jsonb,
            ${merged.enable_account_graph}, ${merged.enable_household_graph})
          ON CONFLICT (workspace_id) DO UPDATE SET
            strict_auth = EXCLUDED.strict_auth,
            max_instance_ids = EXCLUDED.max_instance_ids,
            max_email_hashes = EXCLUDED.max_email_hashes,
            max_phone_hashes = EXCLUDED.max_phone_hashes,
            denylist_values = EXCLUDED.denylist_values,
            enable_account_graph = EXCLUDED.enable_account_graph,
            enable_household_graph = EXCLUDED.enable_household_graph,
            updated_at = now()
        `);
        appliedCounts.cdpIdrPolicy! += 1;
      }

      let dataGraphChanged = false;
      if (desired.cdp.dataGraph !== undefined && actionByKey.get("cdp.dataGraph:workspace") === "update") {
        const graphCheck = desired.cdp.dataGraph === null
          ? { success: true as const, graph: DEFAULT_COMMERCE_SCHEMA_GRAPH, isDefault: true }
          : validateDataGraph(desired.cdp.dataGraph);
        if (graphCheck.success && (graphCheck.isDefault || (await validateDataGraphStorage(tx.db, graphCheck.graph)))) {
          const prev = await loadDataGraph(tx.db, workspaceId, false);
          dataGraphChanged = canonicalJson(prev.graph) !== canonicalJson(graphCheck.graph);
          const updatedBy = options.auditActor?.actorId ?? "config_apply";
          await tx.db.execute(sql`
            INSERT INTO cdp_data_graphs (workspace_id, version, graph_json, updated_at, updated_by, audiences_ready)
            VALUES (${workspaceId}::uuid, 1, ${JSON.stringify(graphCheck.graph)}::jsonb, ${nowIso}::timestamptz, ${updatedBy}, ${!dataGraphChanged})
            ON CONFLICT (workspace_id) DO UPDATE SET
              version = cdp_data_graphs.version + 1,
              graph_json = EXCLUDED.graph_json,
              updated_at = EXCLUDED.updated_at,
              updated_by = EXCLUDED.updated_by,
              audiences_ready = cdp_data_graphs.audiences_ready AND EXCLUDED.audiences_ready
          `);
          if (dataGraphChanged) {
            await tx.db.execute(sql`UPDATE cdp_computed_traits SET enabled = false, updated_at = now() WHERE workspace_id = ${workspaceId}::uuid AND enabled`);
            await tx.db.execute(sql`
              WITH stale AS (
                DELETE FROM cdp_profile_computed_traits WHERE workspace_id = ${workspaceId}::uuid RETURNING profile_id, trait_key
              ), keys AS (
                SELECT profile_id, array_agg(trait_key) AS names FROM stale GROUP BY profile_id
              )
              UPDATE cdp_profiles p SET traits_cache = p.traits_cache - keys.names FROM keys
              WHERE p.workspace_id = ${workspaceId}::uuid AND p.profile_id = keys.profile_id
            `);
            const definitions = await tx.db.execute<SavedAudienceRow>(sql`
              SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id = ${workspaceId}::uuid
            `);
            const effective = await loadDataGraph(tx.db, workspaceId);
            const plan = planWorkspaceAudiences(definitions.rows, effective.graph, workspaceId, nowIso);
            const validIds = plan.filter((a) => a.compiled).map((a) => a.audienceId);
            await tx.db.execute(sql`
              UPDATE cdp_audiences SET graph_usable = audience_id = ANY(${sql.param(validIds)}::uuid[])
              WHERE workspace_id = ${workspaceId}::uuid AND graph_usable <> (audience_id = ANY(${sql.param(validIds)}::uuid[]))
            `);
            await tx.db.execute(sql`
              UPDATE cdp_profiles
              SET previous_audiences_cache = coalesce(previous_audiences_cache, audiences_cache), audiences_cache = '{}'::jsonb
              WHERE workspace_id = ${workspaceId}::uuid AND audiences_cache <> '{}'::jsonb
            `);
            await tx.db.execute(sql`
              SELECT cdp_revoke_members(${workspaceId}, ARRAY(
                SELECT DISTINCT profile_id FROM cdp_sync_members WHERE workspace_id = ${workspaceId}::uuid
              ), ${nowIso})
            `);
          }
          appliedCounts.cdpDataGraph! += 1;
        }
      }

      for (const trait of desired.cdp.computedTraits) {
        const action = actionByKey.get(`cdp.computedTraits:${trait.key}`);
        if (!dataGraphChanged && action !== "create" && action !== "update") continue;
        const parsed = TraitDefinitionSchema.parse({
          key: trait.key,
          name: trait.name,
          source_kind: trait.sourceKind,
          event_name: trait.eventName,
          entity_name: trait.entityName,
          property_path: trait.propertyPath,
          aggregation: trait.aggregation,
          window: trait.window,
          filter_json: trait.filterJson,
          enabled: trait.enabled,
        });
        try {
          await upsertTrait(tx, workspaceId, parsed, { allowDisabledUncompiled: true });
          appliedCounts.cdpComputedTraits! += 1;
        } catch (err) {
          if (err instanceof TraitDefinitionError) {
            warnings.push(`cdp.computedTraits.${trait.key}: skipped (${err.message})`);
          } else {
            throw err;
          }
        }
      }

      await applyCdpAssets(tx, workspaceId, desired.cdp, {
        actionByKey,
        nowIso,
        warnings,
        appliedCounts,
        ...(options.auditActor ? { auditActor: options.auditActor } : {}),
      });
    }

    const { exported: { digest: afterDigest } } = await readWorkspaceConfig(tx, workspaceId, "plan");
    return {
      ok: true,
      result: {
        applied: true,
        dryRun: false,
        beforeDigest: diffed.diff.currentDigest,
        afterDigest,
        diff: diffed.diff,
        appliedCounts,
        warnings,
      },
    };
  });
  });
}

type AssetChanges = {
  createOnly?: boolean;
  actionByKey: ReadonlyMap<string, "create" | "update" | "delete" | "unchanged">;
  nowIso: string;
  warnings: string[];
  appliedCounts: Record<string, number>;
  auditActor?: ConfigAuditActor;
};

export async function applyCdpAssets(
  tx: Deps,
  workspaceId: string,
  cdp: NonNullable<ConnectionsWorkspaceConfig["cdp"]>,
  { actionByKey, nowIso, warnings, appliedCounts, createOnly, auditActor }: AssetChanges,
) {
  const run = async () => {
  const lists = cdp.lists?.filter(({ name }) => {
    const action = actionByKey.get(`cdp.lists:${name}`);
    return action === "create" || action === "update";
  });
  if (lists?.length) {
    const result = await tx.db.execute(sql`
      INSERT INTO cdp_lists (workspace_id, name, description, created_at, updated_at)
      SELECT ${workspaceId}::uuid, name, description, ${nowIso}::timestamptz, ${nowIso}::timestamptz
      FROM jsonb_to_recordset(${JSON.stringify(lists)}::jsonb) AS l(name text, description text)
      ON CONFLICT (workspace_id, name) DO UPDATE SET
        description = EXCLUDED.description, updated_at = EXCLUDED.updated_at
      WHERE ${!createOnly} AND cdp_lists.description IS DISTINCT FROM EXCLUDED.description
    `);
    appliedCounts.cdpLists = result.rowCount ?? 0;
  }

  if (cdp.audiences.length) {
    const existingAudIndex = indexByTrimmedKey(
      (
        await tx.db.execute<{ audience_id: string; name: string }>(sql`
          SELECT audience_id, name FROM cdp_audiences WHERE workspace_id = ${workspaceId}::uuid
        `)
      ).rows,
      (r) => r.name,
    );
    const targetAudienceIdByName = new Map<string, string>();
    for (const [key, row] of existingAudIndex.byKey) {
      targetAudienceIdByName.set(key, canonicalUuid(row.audience_id));
    }
    for (const aud of cdp.audiences) {
      if (!targetAudienceIdByName.has(aud.name)) {
        targetAudienceIdByName.set(aud.name, canonicalUuid(randomUUID()));
      }
    }

    const baseGraphSnapshot = await loadDataGraph(tx.db, workspaceId, false);
    const effectiveGraphSnapshot = await loadDataGraph(tx.db, workspaceId, true);
    const declaredTraitsRes = await tx.db.execute<{
      key: string;
      source_kind: "events" | "data_graph";
      entity_name: string | null;
      aggregation: string;
      property_path: string | null;
      enabled: boolean;
    }>(sql`
      SELECT key, source_kind, entity_name, aggregation, property_path, enabled
      FROM cdp_computed_traits
      WHERE workspace_id = ${workspaceId}::uuid AND enabled
    `);
    const pendingGraph = withDeclaredTraits(
      baseGraphSnapshot,
      declaredTraitsRes.rows.map((r) => ({
        key: r.key,
        sourceKind: r.source_kind,
        entityName: r.entity_name,
        aggregation: r.aggregation,
        propertyPath: r.property_path,
        enabled: r.enabled,
      })),
    );

    for (const aud of cdp.audiences) {
      const action = actionByKey.get(`cdp.audiences:${aud.name}`);
      if (action !== "create" && action !== "update") continue;
      if (existingAudIndex.ambiguous.has(aud.name)) {
        warnings.push(`cdp.audiences.${aud.name}: skipped ambiguous whitespace-colliding audience names in workspace`);
        continue;
      }
      const reboundIr = rewriteAudienceIrRefs(aud.ir, (id) => {
        if (!id.startsWith(AUDIENCE_REF_NAME_PREFIX)) return id;
        const refName = id.slice(AUDIENCE_REF_NAME_PREFIX.length).trim();
        return targetAudienceIdByName.get(refName) ?? id;
      });
      const parsedIr = AudienceIRSchema.parse({ ...reboundIr, workspaceId }) as AudienceIR;
      const tier = classifyPortabilityTier(parsedIr);
      const audienceId = targetAudienceIdByName.get(aud.name)!;
      let graphUsable = true;
      try {
        new PostgresWarehouseDriver().compileAudience(parsedIr, effectiveGraphSnapshot.graph, {
          context: "internal_personalization",
          nowIso,
          reconcileConsentWithdrawals: true,
        });
      } catch (err) {
        if (!(err instanceof AudienceCompileError)) throw err;
        try {
          new PostgresWarehouseDriver().compileAudience(parsedIr, pendingGraph, {
            context: "internal_personalization",
            nowIso,
            reconcileConsentWithdrawals: true,
          });
          graphUsable = false;
          warnings.push(
            `cdp.audiences.${aud.name}: saved pending trait computation; run cdp/traits/compute and cdp/materialize to activate`,
          );
        } catch (pendingErr) {
          if (pendingErr instanceof AudienceCompileError) {
            warnings.push(`cdp.audiences.${aud.name}: skipped (${pendingErr.message})`);
            continue;
          }
          throw pendingErr;
        }
      }
      await tx.db.execute(sql`
        INSERT INTO cdp_audiences (workspace_id, audience_id, name, portability_tier, ir_json, holdout_pct, holdout_salt, graph_usable, created_at, updated_at)
        VALUES (${workspaceId}::uuid, ${audienceId}::uuid, ${aud.name}, ${tier}, ${JSON.stringify(parsedIr)}::jsonb,
          ${aud.holdoutPct}, ${aud.holdoutSalt}, ${graphUsable}, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
        ON CONFLICT (workspace_id, audience_id) DO UPDATE SET
          name = EXCLUDED.name,
          portability_tier = EXCLUDED.portability_tier,
          ir_json = EXCLUDED.ir_json,
          holdout_pct = EXCLUDED.holdout_pct,
          holdout_salt = EXCLUDED.holdout_salt,
          graph_usable = EXCLUDED.graph_usable,
          updated_at = EXCLUDED.updated_at
      `);
      if (effectiveGraphSnapshot.version > 0) {
        await tx.db.execute(sql`
          UPDATE cdp_data_graphs SET audiences_ready = false WHERE workspace_id = ${workspaceId}::uuid AND audiences_ready
        `);
      }
      appliedCounts.cdpAudiences! += 1;
    }
  }

  for (const journey of cdp.journeys) {
    const action = actionByKey.get(`cdp.journeys:${journey.name}`);
    if (action !== "create" && action !== "update") continue;
    const lockedRes = await tx.db.execute<{ journey_id: string; name: string; status: string; active_version_id: string | null }>(sql`
      SELECT journey_id, name, status, active_version_id
      FROM journeys
      WHERE workspace_id = ${workspaceId}::uuid AND ${trimmedCdpName} = ${journey.name}
      FOR UPDATE
    `);
    if (lockedRes.rows.length > 1) {
      warnings.push(`cdp.journeys.${journey.name}: skipped ambiguous whitespace-colliding journey names in workspace`);
      continue;
    }
    const existing = lockedRes.rows[0];
    if (existing && createOnly) continue;
    if (existing && existing.status !== "draft" && !existing.active_version_id) {
      warnings.push(`cdp.journeys.${journey.name}: skipped update on non-draft journey with no active version`);
      continue;
    }
    const journeyId = existing ? canonicalUuid(existing.journey_id) : canonicalUuid(randomUUID());
    const maxRes = await tx.db.execute<{ max_num: number }>(sql`
      SELECT COALESCE(MAX(version_num), 0)::int AS max_num
      FROM journey_versions
      WHERE workspace_id = ${workspaceId}::uuid AND journey_id = ${journeyId}::uuid
    `);
    const nextVersionNum = Number(maxRes.rows[0]?.max_num ?? 0) + 1;
    const versionId = canonicalUuid(randomUUID());
    const boundGraph: JourneyGraph = JourneyGraphSchema.parse({
      ...journey.graph,
      journeyId,
      versionId,
      versionNum: nextVersionNum,
    });
    validateJourneyGraph(boundGraph);

    if (!existing) {
      await tx.db.execute(sql`
        INSERT INTO journeys (workspace_id, journey_id, name, status, active_version_id, created_at, updated_at)
        VALUES (${workspaceId}::uuid, ${journeyId}::uuid, ${journey.name}, 'draft', ${versionId}::uuid, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
      `);
    } else if (existing.status === "draft") {
      await tx.db.execute(sql`
        UPDATE journeys SET name = ${journey.name}, active_version_id = ${versionId}::uuid, updated_at = ${nowIso}::timestamptz
        WHERE workspace_id = ${workspaceId}::uuid AND journey_id = ${journeyId}::uuid AND status = 'draft'
      `);
    } else {
      await tx.db.execute(sql`
        UPDATE journeys SET name = ${journey.name}, updated_at = ${nowIso}::timestamptz
        WHERE workspace_id = ${workspaceId}::uuid AND journey_id = ${journeyId}::uuid
      `);
    }

    const actorKind = auditActor?.actorKind ?? "system";
    const actorId = auditActor?.actorId ?? "config_apply";
    await tx.db.execute(sql`
      INSERT INTO journey_versions (workspace_id, version_id, journey_id, version_num, graph_json, exit_rules, actor_kind, actor_id, published_at)
      VALUES (${workspaceId}::uuid, ${versionId}::uuid, ${journeyId}::uuid, ${nextVersionNum},
        ${JSON.stringify(boundGraph)}::jsonb, ${JSON.stringify(boundGraph.exitRules)}::jsonb, ${actorKind}, ${actorId},
        ${!existing || existing.status === "draft" ? nowIso : null}::timestamptz)
    `);

    const nodeIds = [...new Set(boundGraph.nodes.map((node) => node.id))];
    if (nodeIds.length > 0) {
      await tx.db.execute(sql`
        INSERT INTO journey_node_status (workspace_id, journey_id, node_id, status, updated_at)
        SELECT ${workspaceId}::uuid, ${journeyId}::uuid, u.node_id, 'draft', ${nowIso}::timestamptz
        FROM unnest(${sql.param(nodeIds)}::text[]) AS u(node_id)
        ON CONFLICT (workspace_id, journey_id, node_id) DO NOTHING
      `);
    }
    appliedCounts.cdpJourneys! += 1;
  }
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

// =================================================================================================
// Estate Config-as-Code v1 (`archway.connections.config.v1`) Engine + Durable Idempotency Receipts
// =================================================================================================

export class ConfigV1ApplyError extends Error {
  readonly status: 400 | 403 | 409;
  readonly code: string;

  constructor(status: 400 | 403 | 409, code: string, message: string) {
    super(message);
    this.name = "ConfigV1ApplyError";
    this.status = status;
    this.code = code;
  }
}

export interface ConnectionsConfigV1ExportResult {
  readonly schema: typeof CONNECTIONS_CONFIG_V1_SCHEMA_ID;
  readonly schema_version: typeof CONNECTIONS_CONFIG_V1_SCHEMA_VERSION;
  readonly revision: string;
  readonly content_sha256: string;
  readonly config: ConnectionsConfigV1Document;
  readonly cdp_enabled: boolean;
}

export type ServerConfigV1ValidationResult =
  | {
      readonly ok: true;
      readonly valid: true;
      readonly schema: typeof CONNECTIONS_CONFIG_V1_SCHEMA_ID;
      readonly schema_version: typeof CONNECTIONS_CONFIG_V1_SCHEMA_VERSION;
      readonly config: ConnectionsConfigV1Document;
      readonly content_sha256: string;
      readonly revision: string;
      readonly adapted_from?: typeof CONNECTIONS_CONFIG_SCHEMA_VERSION;
      readonly issues: readonly ConnectionsConfigValidationIssue[];
      readonly warnings: readonly ConnectionsConfigValidationIssue[];
      readonly cdpSnapshot?: CdpConfigSnapshot;
    }
  | { readonly ok: false; readonly cdpDisabled: true }
  | {
      readonly ok: false;
      readonly cdpDisabled: false;
      readonly valid: false;
      readonly schema: typeof CONNECTIONS_CONFIG_V1_SCHEMA_ID;
      readonly schema_version: typeof CONNECTIONS_CONFIG_V1_SCHEMA_VERSION;
      readonly content_sha256: null;
      readonly revision: null;
      readonly adapted_from?: typeof CONNECTIONS_CONFIG_SCHEMA_VERSION;
      readonly issues: readonly ConnectionsConfigValidationIssue[];
      readonly warnings: readonly ConnectionsConfigValidationIssue[];
    };

export interface ConnectionsConfigV1ApplyReceipt {
  readonly schema: typeof CONNECTIONS_CONFIG_V1_SCHEMA_ID;
  readonly schema_version: typeof CONNECTIONS_CONFIG_V1_SCHEMA_VERSION;
  readonly dry_run: boolean;
  readonly applied: boolean;
  readonly idempotent_replay: boolean;
  readonly previous_revision: string;
  readonly revision: string;
  readonly content_sha256: string;
  readonly plan_hash: string;
  readonly plan: ConnectionsConfigV1DiffPlan;
  readonly config: ConnectionsConfigV1Document;
  readonly rollback_snapshot: ConnectionsConfigV1Document;
  readonly applied_counts: Readonly<Record<string, number>>;
  readonly warnings: readonly string[];
  readonly adapted_from?: typeof CONNECTIONS_CONFIG_SCHEMA_VERSION;
}

function sha256V1(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function collectAudienceIrRefs(node: unknown, out: Set<string>, traits?: Set<string>): void {
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  const rec = node as Record<string, unknown>;
  if (rec.kind === "trait" && typeof rec.trait === "string") {
    traits?.add(rec.trait);
    return;
  }
  if (rec.kind === "audience_ref" && typeof rec.audienceId === "string") {
    out.add(rec.audienceId);
    return;
  }
  if (rec.kind === "group" && Array.isArray(rec.children)) {
    for (const child of rec.children) collectAudienceIrRefs(child, out, traits);
  }
  if (rec.kind === "relation" && rec.where !== undefined) {
    collectAudienceIrRefs(rec.where, out, traits);
  }
}

async function readWorkspaceConfigV1(
  deps: Deps,
  workspaceId: string,
  purpose: "export" | "plan",
  preloadedCdp?: CdpConfigSnapshot,
) {
  const core = await loadCoreConfigSnapshot(deps, workspaceId);
  const cdpSnapshot = deps.cdpEnabled ? (preloadedCdp ?? (await loadCdpConfigSnapshot(deps, workspaceId))) : undefined;
  const sourceRows = core.sources;
  const destRows = core.destinations.filter(d => !d.retired).map((d) => ({
    id: d.id,
    type: d.type,
    name: d.name,
    enabled: d.enabled,
    config: d.config,
    eventFilter: d.event_filter,
    consentCategory: d.consent_category,
    testMode: d.test_mode,
    credentialRef: d.credential_ref,
    retryWindowHours: d.retry_window_hours,
    maxConcurrency: d.max_concurrency,
    requestsPerSecond: d.requests_per_second,
    needsReauthAt: d.needs_reauth_at,
    pausedReason: d.paused_reason,
  }));
  const planRows = core.tracking_plans;
  const retlRows = core.retl_syncs;
  const ld = core.link_domain;

  const exportedSources: NonNullable<ConnectionsConfigV1Resources["sources"]>[number][] = [];
  for (const s of sourceRows) {
    if (s.kind === "reverse_etl" || s.name.startsWith("__archway_")) continue;
    exportedSources.push({
      kind: s.kind,
      name: s.name,
      defaultConsentScope: s.default_consent_scope,
      environment: s.environment,
      rateLimitPerMinute: s.rate_limit_per_minute,
      disabled: s.disabled_at !== null,
    });
  }

  const syncNames = new Map(retlRows.map((sync) => [sync.source_id, `retl:${sync.name.trim()}`]));
  const sourceRefs = sourceRows.map(({ id, name, kind }) => ({ id, kind, name: syncNames.get(id) ?? name.trim() }));
  const unbound = new Set(
    sourceRefs.filter((s) => s.kind === "reverse_etl" && !syncNames.has(s.id)).map((s) => s.name),
  );
  const sourceNames = new Map(sourceRefs.map((s) => [s.id, s.name]));
  const available = indexByTrimmedKey(sourceRefs, (s) => s.name);
  const portableName = (id: string) => {
    const name = sourceNames.get(id);
    if (!name || available.ambiguous.has(name)) invalidSourceReference();
    if (purpose === "export" && name.startsWith("retl:") && unbound.has(name)) invalidSourceReference();
    return name;
  };

  const exportedDestinations: ConnectionsDestinationV1[] = destRows.map((d) => {
    const { source_ids: sourceIds, segment_since: _since, handoff: _handoff, rehearsal: _rehearsal, ...predicates } = d.eventFilter;
    return {
      type: d.type,
      name: d.name,
      enabled: d.enabled,
      config: d.config,
      eventFilter: {
        ...predicates,
        ...(sourceIds ? { sourceNames: sourceIds.map(portableName) } : {}),
      },
      consentCategory: d.consentCategory,
      testMode: d.testMode,
      credentialRef: dbRefToSecretRef(d.credentialRef),
      retryWindowHours: d.retryWindowHours,
      maxConcurrency: d.maxConcurrency,
      requestsPerSecond: d.requestsPerSecond,
    };
  });

  const exportedPlans: ConnectionsTrackingPlanV1[] = planRows.map((p) => ({
    name: p.name,
    status: p.status,
    enforcementMode: p.enforcement_mode,
    rules: p.rules_json as ConnectionsTrackingPlanV1["rules"],
  }));

  const exportedRetl: NonNullable<ConnectionsConfigV1Resources["retlSyncs"]>[number][] = retlRows.map((r) => ({
    name: r.name,
    enabled: r.enabled,
    driver: r.driver,
    connectionRef: dbRefToSecretRef(r.connection_ref)!,
    querySql: r.query_sql,
    primaryKeyColumn: r.primary_key_column,
    eventName: r.event_name,
    eventType: r.event_type,
    syncMode: r.sync_mode,
    removedEventName: r.removed_event_name,
    columnMapping: r.column_mapping,
    defaultConsentScope: r.default_consent_scope,
    scheduleMinutes: r.schedule_minutes,
    ...(r.depends_on && { dependsOn: r.depends_on.trim() }),
  }));

  const exportedLinkDomain: ConnectionsLinkDomainV1 | null = ld
    ? {
        customDomain: ld.custom_domain,
        brandName: ld.brand_name,
        appleTeamId: ld.apple_team_id,
        appleBundleIds: ld.apple_bundle_ids,
        appleAppClipIds: ld.apple_app_clip_ids,
        applePaths: ld.apple_paths,
        iosAppStoreUrl: ld.ios_app_store_url,
        androidPackageName: ld.android_package_name,
        androidSha256Fingerprints: ld.android_sha256_fingerprints,
        defaultFallbackUrl: ld.default_fallback_url,
      }
    : null;

  let exportedCdp: ConnectionsCdpConfigV1 | undefined;
  if (deps.cdpEnabled && cdpSnapshot) {
    const policy = cdpSnapshot.policy ?? DEFAULT_IDENTITY_POLICY;
    const graphSnapshot = readDataGraphRow(cdpSnapshot.graph_row ?? undefined);
    const audienceNameById = new Map(
      cdpSnapshot.audiences.map((a) => [canonicalUuid(a.audience_id), a.name.trim()]),
    );

    exportedCdp = {
      idrPolicy: {
        strictAuth: policy.strict_auth,
        maxInstanceIds: policy.max_instance_ids,
        maxEmailHashes: policy.max_email_hashes,
        maxPhoneHashes: policy.max_phone_hashes,
        denylistValues: [...policy.denylist_values],
        enableAccountGraph: policy.enable_account_graph,
        enableHouseholdGraph: policy.enable_household_graph,
      },
      dataGraph: graphSnapshot.isDefault ? null : (graphSnapshot.graph as unknown as Record<string, unknown>),
      computedTraits: cdpSnapshot.traits.map((t) => ({
        key: t.key,
        name: t.name,
        sourceKind: t.source_kind,
        eventName: t.event_name,
        entityName: t.entity_name,
        propertyPath: t.property_path,
        aggregation: t.aggregation,
        window: t.window,
        filterJson: t.filter_json as NonNullable<ConnectionsCdpConfigV1["computedTraits"]>[number]["filterJson"],
        enabled: t.enabled,
      })),
      lists: cdpSnapshot.lists.map((l) => ({ name: l.name, description: l.description })),
      audiences: cdpSnapshot.audiences.map((a) => ({
        name: a.name,
        ir: rewriteAudienceIrRefs(a.ir_json, (id) => {
          if (!UUID_RE.test(id)) return id;
          const refName = audienceNameById.get(canonicalUuid(id));
          return refName ? `${AUDIENCE_REF_NAME_PREFIX}${refName}` : id;
        }) as CdpAudienceIrV1,
        holdoutPct: Number(a.holdout_pct ?? 0),
        holdoutSalt: a.holdout_salt,
      })),
      journeys: cdpSnapshot.journeys
        .filter((j) => j.graph_json !== null)
        .map((j) => ({
          name: j.name,
          graph: j.graph_json! as CdpJourneyGraphV1,
        })),
    };
  }

  const canonical = canonicalizeConnectionsConfigV1({
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    resources: {
      sources: exportedSources,
      destinations: exportedDestinations,
      trackingPlans: exportedPlans,
      retlSyncs: exportedRetl,
      linkDomain: exportedLinkDomain,
      ...(exportedCdp ? { cdp: exportedCdp } : {}),
    },
  });

  try {
    assertNoRawSecretsInConfigV1(canonical);
  } catch (err) {
    if (err instanceof ConfigSecretRejectedError) {
      throw new ConfigExportSecretError(err.fieldPath, err.message);
    }
    throw err;
  }

  return {
    core,
    cdpSnapshot,
    available,
    unbound,
    destRows,
    exported: {
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      revision: revisionForConnectionsConfigV1(canonical),
      content_sha256: canonical.content_sha256,
      config: canonical,
      cdp_enabled: Boolean(deps.cdpEnabled),
    } satisfies ConnectionsConfigV1ExportResult,
  };
}

export async function exportWorkspaceConfigV1(
  deps: Deps,
  workspaceId: string,
): Promise<ConnectionsConfigV1ExportResult> {
  return runWithWorkspaceScope(workspaceId, async () => (await readWorkspaceConfigV1(deps, workspaceId, "export")).exported);
}

export async function validateWorkspaceConfigV1(
  deps: Deps,
  raw: unknown,
  options: {
    readonly overlay?: unknown;
    readonly workspaceId?: string;
    readonly preloadedCdp?: CdpConfigSnapshot;
    readonly prune?: boolean;
    readonly throwOnPrunedTraitRef?: boolean;
  } = {},
): Promise<ServerConfigV1ValidationResult> {
  const run = async (): Promise<ServerConfigV1ValidationResult> => {
  let adaptedFrom: typeof CONNECTIONS_CONFIG_SCHEMA_VERSION | undefined;
  let candidate: unknown = raw;

  if (options.overlay !== undefined) {
    const overlayBounds = checkConnectionsConfigTreeBounds(options.overlay, "overlay");
    if (!overlayBounds.ok) {
      return {
        ok: false,
        cdpDisabled: false,
        valid: false,
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        content_sha256: null,
        revision: null,
        issues: [{ path: overlayBounds.path, severity: "error", code: overlayBounds.code, message: overlayBounds.message }],
        warnings: [],
      };
    }
    try {
      assertNoRawSecretsInConfigV1(options.overlay);
    } catch (err) {
      if (err instanceof ConfigSecretRejectedError) {
        return {
          ok: false,
          cdpDisabled: false,
          valid: false,
          schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
          schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
          content_sha256: null,
          revision: null,
          issues: [{ path: err.fieldPath.replace(/^config(?=\.|$)/, "overlay"), severity: "error", code: "raw_secret_forbidden", message: err.message }],
          warnings: [],
        };
      }
      throw err;
    }
    const baseChecked = validateConnectionsConfigV1(raw, { skipAdapterUrlChecks: true });
    adaptedFrom = baseChecked.adapted_from;
    if (!baseChecked.valid || !baseChecked.canonical) {
      return {
        ok: false,
        cdpDisabled: false,
        valid: false,
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        content_sha256: null,
        revision: null,
        ...(adaptedFrom ? { adapted_from: adaptedFrom } : {}),
        issues: baseChecked.issues,
        warnings: baseChecked.warnings,
      };
    }
    try {
      candidate = mergeConnectionsConfigOverlay(baseChecked.canonical, options.overlay);
    } catch (err) {
      if (err instanceof ConnectionsConfigOverlayError) {
        return {
          ok: false,
          cdpDisabled: false,
          valid: false,
          schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
          schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
          content_sha256: null,
          revision: null,
          ...(adaptedFrom ? { adapted_from: adaptedFrom } : {}),
          issues: [{ path: err.path, severity: "error", code: err.code, message: err.message }],
          warnings: [],
        };
      }
      throw err;
    }
  }

  const offline = validateConnectionsConfigV1(candidate, { skipAdapterUrlChecks: true });
  adaptedFrom = adaptedFrom ?? offline.adapted_from;
  if (!offline.valid || !offline.canonical) {
    return {
      ok: false,
      cdpDisabled: false,
      valid: false,
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      content_sha256: null,
      revision: null,
      ...(adaptedFrom ? { adapted_from: adaptedFrom } : {}),
      issues: offline.issues,
      warnings: offline.warnings,
    };
  }

  const res = offline.canonical.resources;
  if (res.cdp && !deps.cdpEnabled) {
    return { ok: false, cdpDisabled: true };
  }

  const issues: ConnectionsConfigValidationIssue[] = [...offline.issues];
  const warnings: ConnectionsConfigValidationIssue[] = [...offline.warnings];

  let normalizedDestinations: ConnectionsDestinationV1[] | undefined;
  if (res.destinations !== undefined) {
    normalizedDestinations = [];
    for (const dest of res.destinations) {
      const adapter = adapterOf(deps, dest.type);
      if (!adapter) {
        issues.push({
          path: `resources.destinations.${dest.name}.type`,
          severity: "error",
          code: "unknown_destination_type",
          message: `Unknown destination adapter type "${dest.type}"`,
        });
        continue;
      }
      if (Object.hasOwn(dest.config, "money") && !supportsMoney(adapter)) {
        issues.push({
          path: `resources.destinations.${dest.name}.config.money`,
          severity: "error",
          code: "unsupported_money_destination",
          message: "This destination does not support amount selection",
        });
        continue;
      }
      const hasTransform = Object.hasOwn(dest.config, "transform") && dest.config.transform !== undefined;
      let normalizedTransform: unknown;
      if (hasTransform) {
        const parsedTransform = parseTransformSpec(dest.config.transform);
        if (!parsedTransform.ok) {
          for (const issue of parsedTransform.issues) {
            issues.push({
              path: `resources.destinations.${dest.name}.config.transform.${issue.path}`,
              severity: "error",
              code: "invalid_destination_config",
              message: issue.message,
            });
          }
          continue;
        }
        normalizedTransform = parsedTransform.spec;
      }
      const { transform: _ignoredTransform, ...adapterConfigRaw } = dest.config;
      const parsedCfg = adapter.configSchema.safeParse(adapterConfigRaw);
      if (!parsedCfg.success) {
        for (const issue of parsedCfg.error.issues) {
          issues.push({
            path: `resources.destinations.${dest.name}.config${issue.path.length ? `.${issue.path.join(".")}` : ""}`,
            severity: "error",
            code: "invalid_destination_config",
            message: issue.message,
          });
        }
        continue;
      }
      const problem = adapter.configProblem?.(parsedCfg.data as never);
      if (problem) {
        issues.push({
          path: `resources.destinations.${dest.name}.config`,
          severity: "error",
          code: "invalid_destination_config",
          message: problem,
        });
        continue;
      }
      const normalizedData = parsedCfg.data as Record<string, unknown>;
      normalizedDestinations.push({
        ...dest,
        config: hasTransform ? { ...normalizedData, transform: normalizedTransform } : normalizedData,
      });
    }
  }

  let normalizedPlans: ConnectionsTrackingPlanV1[] | undefined;
  if (res.trackingPlans !== undefined) {
    normalizedPlans = [];
    for (const plan of res.trackingPlans) {
      const parsedPlan = parseTrackingPlan({
        name: plan.name,
        status: plan.status,
        enforcement_mode: plan.enforcementMode,
        rules: plan.rules,
      });
      if (!parsedPlan) {
        issues.push({
          path: `resources.trackingPlans.${plan.name}`,
          severity: "error",
          code: "invalid_tracking_plan",
          message: `Tracking plan "${plan.name}" failed strict contract validation`,
        });
        continue;
      }
      normalizedPlans.push({
        ...plan,
        rules: parsedPlan.rules as ConnectionsTrackingPlanV1["rules"],
      });
    }
  }

  let normalizedLinkDomain: ConnectionsLinkDomainV1 | null | undefined = res.linkDomain;
  if (res.linkDomain) {
    const ld = res.linkDomain;
    let iosAppStoreUrl = ld.iosAppStoreUrl;
    let defaultFallbackUrl = ld.defaultFallbackUrl;
    if (ld.iosAppStoreUrl !== null) {
      const check = validateSafeLinkUrl(ld.iosAppStoreUrl);
      if (!check.ok) {
        issues.push({
          path: "resources.linkDomain.iosAppStoreUrl",
          severity: "error",
          code: check.error,
          message: `Invalid iosAppStoreUrl: ${check.error}`,
        });
      } else {
        iosAppStoreUrl = check.url;
      }
    }
    if (ld.defaultFallbackUrl !== null) {
      const check = validateSafeLinkUrl(ld.defaultFallbackUrl);
      if (!check.ok) {
        issues.push({
          path: "resources.linkDomain.defaultFallbackUrl",
          severity: "error",
          code: check.error,
          message: `Invalid defaultFallbackUrl: ${check.error}`,
        });
      } else {
        defaultFallbackUrl = check.url;
      }
    }
    if (ld.appleTeamId && ld.appleBundleIds.length > 0) {
      try {
        buildAppleAppSiteAssociation({
          teamId: ld.appleTeamId,
          bundleIds: ld.appleBundleIds,
          appClipIds: ld.appleAppClipIds,
          paths: ld.applePaths,
        });
      } catch (err) {
        issues.push({
          path: "resources.linkDomain.appleTeamId",
          severity: "error",
          code: "invalid_apple_config",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (ld.androidPackageName && ld.androidSha256Fingerprints.length > 0) {
      try {
        buildAndroidAssetLinks({
          packageName: ld.androidPackageName,
          sha256CertFingerprints: ld.androidSha256Fingerprints,
        });
      } catch (err) {
        issues.push({
          path: "resources.linkDomain.androidPackageName",
          severity: "error",
          code: "invalid_android_config",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    normalizedLinkDomain = { ...ld, iosAppStoreUrl, defaultFallbackUrl };
  }

  let normalizedCdp: ConnectionsCdpConfigV1 | undefined;
  let loadedCdpSnapshot: CdpConfigSnapshot | undefined = options.preloadedCdp;
  if (res.cdp) {
    if (options.workspaceId && !loadedCdpSnapshot) {
      loadedCdpSnapshot = await loadCdpConfigSnapshot(deps, options.workspaceId);
    }
    const currentGraphSnapshot: { graph: SchemaGraph; version: number; isDefault: boolean } = loadedCdpSnapshot
      ? readDataGraphRow(loadedCdpSnapshot.graph_row ?? undefined)
      : { graph: DEFAULT_COMMERCE_SCHEMA_GRAPH, version: 0, isDefault: true };
    let targetGraphSnapshot = currentGraphSnapshot;
    let normalizedDataGraph: Record<string, unknown> | null | undefined = res.cdp.dataGraph;

    if (res.cdp.dataGraph === null) {
      targetGraphSnapshot = { graph: DEFAULT_COMMERCE_SCHEMA_GRAPH, version: 0, isDefault: true };
      normalizedDataGraph = null;
    } else if (res.cdp.dataGraph) {
      const graphCheck = validateDataGraph(res.cdp.dataGraph);
      if (!graphCheck.success) {
        issues.push({
          path: "resources.cdp.dataGraph",
          severity: "error",
          code: "invalid_data_graph",
          message: graphCheck.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") || "Invalid Data Graph",
        });
      } else if (!graphCheck.isDefault && !(await validateDataGraphStorage(deps.db, graphCheck.graph))) {
        issues.push({
          path: "resources.cdp.dataGraph",
          severity: "error",
          code: "invalid_data_graph_storage",
          message: "Data Graph references unsupported or mismatched PostgreSQL storage tables/columns",
        });
      } else {
        targetGraphSnapshot = { graph: graphCheck.graph, version: 0, isDefault: graphCheck.isDefault };
        normalizedDataGraph = graphCheck.isDefault ? null : (graphCheck.graph as unknown as Record<string, unknown>);
      }
    }

    const graphReplacing =
      res.cdp.dataGraph !== undefined &&
      canonicalJson(currentGraphSnapshot.graph) !== canonicalJson(targetGraphSnapshot.graph);
    const nowIso = nowOf(deps).toISOString();
    const declaredTraits = res.cdp.computedTraits ?? [];

    for (const trait of declaredTraits) {
      const parsedTrait = TraitDefinitionSchema.safeParse({
        key: trait.key,
        name: trait.name,
        source_kind: trait.sourceKind,
        event_name: trait.eventName,
        entity_name: trait.entityName,
        property_path: trait.propertyPath,
        aggregation: trait.aggregation,
        window: trait.window,
        filter_json: trait.filterJson,
        enabled: trait.enabled,
      });
      if (!parsedTrait.success) {
        issues.push({
          path: `resources.cdp.computedTraits.${trait.key}`,
          severity: "error",
          code: "invalid_trait_definition",
          message: parsedTrait.error.issues.map((i) => i.message).join("; "),
        });
        continue;
      }
      if (!parsedTrait.data.enabled) continue;
      try {
        buildSource(targetGraphSnapshot, parsedTrait.data, nowIso);
      } catch (err) {
        if (err instanceof TraitDefinitionError) {
          issues.push({
            path: `resources.cdp.computedTraits.${trait.key}`,
            severity: "error",
            code: "invalid_trait_definition",
            message: err.message,
          });
        } else {
          throw err;
        }
      }
    }

    const mergedTraitsByKey = new Map<string, DeclaredTraitInput>();
    const declaredTraitKeys = new Set(declaredTraits.map((t) => t.key));
    const prunedTraitKeys = new Set<string>();
    if (loadedCdpSnapshot && !graphReplacing) {
      for (const row of loadedCdpSnapshot.traits) {
        if (options.prune && !declaredTraitKeys.has(row.key)) {
          prunedTraitKeys.add(row.key);
          continue;
        }
        if (!row.enabled) continue;
        mergedTraitsByKey.set(row.key, {
          key: row.key,
          sourceKind: row.source_kind,
          entityName: row.entity_name,
          aggregation: row.aggregation,
          propertyPath: row.property_path,
          enabled: row.enabled,
        });
      }
    }
    for (const t of declaredTraits) {
      if (t.enabled) mergedTraitsByKey.set(t.key, t);
      else mergedTraitsByKey.delete(t.key);
    }
    const compileGraph = withDeclaredTraits(targetGraphSnapshot, [...mergedTraitsByKey.values()]);

    let normalizedAudiences: NonNullable<ConnectionsCdpConfigV1["audiences"]>[number][] | undefined;
    if (res.cdp.audiences !== undefined) {
      const knownAudienceNames = new Set(res.cdp.audiences.map((a) => a.name.trim()));
      const ambiguousAudienceNames = new Set<string>();
      if (loadedCdpSnapshot) {
        const existingNames = indexByTrimmedKey(loadedCdpSnapshot.audiences, (row) => row.name);
        for (const name of existingNames.byKey.keys()) knownAudienceNames.add(name);
        for (const name of existingNames.ambiguous) ambiguousAudienceNames.add(name);
      }
      normalizedAudiences = [];
      for (const aud of res.cdp.audiences) {
        const candidateIr = { ...aud.ir, workspaceId: options.workspaceId ?? PLACEHOLDER_UUID };
        try {
          assertAudienceIrBounds(candidateIr);
        } catch (err) {
          issues.push({
            path: `resources.cdp.audiences.${aud.name}.ir`,
            severity: "error",
            code: "invalid_audience_ir",
            message: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        const parsedIr = AudienceIRSchema.safeParse(candidateIr);
        if (!parsedIr.success) {
          issues.push({
            path: `resources.cdp.audiences.${aud.name}.ir`,
            severity: "error",
            code: "invalid_audience_ir",
            message: parsedIr.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
          });
          continue;
        }
        const unresolvedRefs: string[] = [];
        const resolvedForCompile = rewriteAudienceIrRefs(
          parsedIr.data as unknown as Record<string, unknown>,
          (id) => {
            if (!id.startsWith(AUDIENCE_REF_NAME_PREFIX)) return id;
            const refName = id.slice(AUDIENCE_REF_NAME_PREFIX.length).trim();
            if (!refName || !knownAudienceNames.has(refName) || ambiguousAudienceNames.has(refName)) {
              unresolvedRefs.push(refName || id);
              return id;
            }
            return PLACEHOLDER_UUID;
          },
        );
        if (unresolvedRefs.length > 0) {
          issues.push({
            path: `resources.cdp.audiences.${aud.name}.ir`,
            severity: "error",
            code: "unresolved_audience_ref",
            message: `Audience "${aud.name}" references unknown audience(s): ${unresolvedRefs.join(", ")}`,
          });
          continue;
        }
        if (options.prune && options.throwOnPrunedTraitRef && prunedTraitKeys.size > 0) {
          const referencedTraits = new Set<string>();
          collectAudienceIrRefs(parsedIr.data.root, new Set<string>(), referencedTraits);
          for (const traitKey of referencedTraits) {
            if (prunedTraitKeys.has(traitKey)) {
              throw new ConfigV1ApplyError(
                409,
                "PRUNE_REFUSED_REFERENCED_TRAIT",
                `Refusing to prune computed trait "${traitKey}" referenced by surviving audience "${aud.name}"`,
              );
            }
          }
        }
        try {
          new PostgresWarehouseDriver().compileAudience(resolvedForCompile as unknown as AudienceIR, compileGraph, {
            context: "internal_personalization",
            nowIso,
            reconcileConsentWithdrawals: true,
          });
        } catch (err) {
          if (err instanceof AudienceCompileError) {
            issues.push({
              path: `resources.cdp.audiences.${aud.name}.ir`,
              severity: "error",
              code: "invalid_audience_ir",
              message: err.message,
            });
            continue;
          }
          throw err;
        }
        normalizedAudiences.push({
          ...aud,
          ir: parsedIr.data as unknown as CdpAudienceIrV1,
        });
      }
    }

    let normalizedJourneys: NonNullable<ConnectionsCdpConfigV1["journeys"]>[number][] | undefined;
    if (res.cdp.journeys !== undefined) {
      normalizedJourneys = [];
      for (const journey of res.cdp.journeys) {
        const candidateGraph = {
          ...journey.graph,
          journeyId: PLACEHOLDER_UUID,
          versionId: PLACEHOLDER_UUID,
          versionNum: 1,
        };
        const parsedGraph = JourneyGraphSchema.safeParse(candidateGraph);
        if (!parsedGraph.success) {
          issues.push({
            path: `resources.cdp.journeys.${journey.name}.graph`,
            severity: "error",
            code: "invalid_journey_graph",
            message: parsedGraph.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
          });
          continue;
        }
        try {
          validateJourneyGraph(parsedGraph.data);
        } catch (err) {
          issues.push({
            path: `resources.cdp.journeys.${journey.name}.graph`,
            severity: "error",
            code: "invalid_journey_graph",
            message: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        normalizedJourneys.push({
          ...journey,
          graph: parsedGraph.data as unknown as CdpJourneyGraphV1,
        });
      }
    }

    normalizedCdp = {
      ...(res.cdp.idrPolicy !== undefined ? { idrPolicy: res.cdp.idrPolicy } : {}),
      ...(normalizedDataGraph !== undefined ? { dataGraph: normalizedDataGraph } : {}),
      ...(res.cdp.computedTraits !== undefined ? { computedTraits: res.cdp.computedTraits } : {}),
      ...(res.cdp.lists !== undefined ? { lists: res.cdp.lists } : {}),
      ...(normalizedAudiences !== undefined ? { audiences: normalizedAudiences } : {}),
      ...(normalizedJourneys !== undefined ? { journeys: normalizedJourneys } : {}),
    };
  }

  if (issues.some((i) => i.severity === "error")) {
    return {
      ok: false,
      cdpDisabled: false,
      valid: false,
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      content_sha256: null,
      revision: null,
      ...(adaptedFrom ? { adapted_from: adaptedFrom } : {}),
      issues,
      warnings,
    };
  }

  const serverNormalized = canonicalizeConnectionsConfigV1({
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    resources: {
      ...(res.sources !== undefined ? { sources: res.sources } : {}),
      ...(normalizedDestinations !== undefined ? { destinations: normalizedDestinations } : {}),
      ...(normalizedPlans !== undefined ? { trackingPlans: normalizedPlans } : {}),
      ...(res.retlSyncs !== undefined ? { retlSyncs: res.retlSyncs } : {}),
      ...(normalizedLinkDomain !== undefined ? { linkDomain: normalizedLinkDomain } : {}),
      ...(normalizedCdp !== undefined ? { cdp: normalizedCdp } : {}),
    },
  });

  return {
    ok: true,
    valid: true,
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    config: serverNormalized,
    content_sha256: serverNormalized.content_sha256,
    revision: revisionForConnectionsConfigV1(serverNormalized),
    ...(adaptedFrom ? { adapted_from: adaptedFrom } : {}),
    issues,
    warnings,
    cdpSnapshot: loadedCdpSnapshot,
  };
  };
  return options.workspaceId ? runWithWorkspaceScope(options.workspaceId, run) : run();
}

async function planWorkspaceConfigV1(
  deps: Deps,
  workspaceId: string,
  desiredRaw: unknown,
  options: { readonly overlay?: unknown; readonly prune?: boolean } = {},
) {
  const prune = options.prune === true;
  const checked = await validateWorkspaceConfigV1(deps, desiredRaw, {
    overlay: options.overlay,
    workspaceId,
    prune,
    throwOnPrunedTraitRef: prune,
  });
  if (!checked.ok) return checked;

  const state = await readWorkspaceConfigV1(deps, workspaceId, "plan", checked.cdpSnapshot);
  const current = state.exported.config;
  const { available, unbound, destRows, core, cdpSnapshot } = state;

  const existingDestsV1 = indexByTrimmedKey(current.resources.destinations ?? [], (d) => d.name);

  for (const { name, kind } of checked.config.resources.sources ?? []) {
    if (!available.byKey.has(name)) available.byKey.set(name, { name, kind, id: `new:${name}` });
  }
  for (const sync of checked.config.resources.retlSyncs ?? []) {
    const name = `retl:${sync.name}`;
    const source = available.byKey.get(name);
    if (unbound.has(name) || (source && source.kind !== "reverse_etl")) invalidSourceReference();
    if (!source) available.byKey.set(name, { name, kind: "reverse_etl", id: `new:${name}` });
  }

  const sourceId = (name: string) => {
    const source = available.byKey.get(name);
    if (!source || available.ambiguous.has(name) || unbound.has(name) || name.startsWith("__archway_")) {
      invalidSourceReference();
    }
    if (name.startsWith("retl:") && source.kind !== "reverse_etl") invalidSourceReference();
    return source.id;
  };

  const normalizedDesired = canonicalizeConnectionsConfigV1({
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    resources: {
      ...checked.config.resources,
      ...(checked.config.resources.destinations !== undefined
        ? {
            destinations: checked.config.resources.destinations.map((dest) => {
              const before = existingDestsV1.byKey.get(dest.name);
              const updating = before?.type === dest.type && !existingDestsV1.ambiguous.has(dest.name);
              const sourceNames = dest.eventFilter.sourceNames ?? (updating ? before.eventFilter.sourceNames : undefined);
              return {
                ...dest,
                config: updating ? preserveMoney(before, dest.config) : dest.config,
                eventFilter: { ...dest.eventFilter, ...(sourceNames ? { sourceNames } : {}) },
              };
            }),
          }
        : {}),
    },
  });

  const plan = diffConnectionsConfigV1(current, normalizedDesired, { prune });
  checkRehearsalChanges(core, normalizedDesired.resources, plan.changes);

  // Validate Segment route ownership and safe prune constraints
  const eligible = new Set(
    [...available.byKey.values()].filter((s) => s.kind === "http" || s.kind === "pixel").map((s) => s.id),
  );
  const currentRoutes = indexByTrimmedKey(destRows, (d) => d.name);
  const currentNonRetlSources = indexByTrimmedKey(
    core.sources.filter((s) => s.kind !== "reverse_etl" && !s.name.startsWith("__archway_")),
    (s) => s.name,
  );
  const currentRetlSyncs = indexByTrimmedKey(core.retl_syncs, (r) => r.name);
  const currentPlansIdx = indexByTrimmedKey(core.tracking_plans, (p) => p.name);
  const projected = new Map<string, Route>(destRows.map((d) => [d.id, d]));
  const deletedSourceIds = new Set<string>();

  if (prune) {
    for (const change of plan.changes) {
      if (change.action !== "delete") continue;
      if (change.section === "destinations") {
        if (currentRoutes.ambiguous.has(change.key)) {
          throw new ConfigV1ApplyError(
            409,
            "PRUNE_REFUSED_AMBIGUOUS_NAME",
            `Refusing to prune ambiguous whitespace-colliding destination "${change.key}"`,
          );
        }
        const row = currentRoutes.byKey.get(change.key);
        if (row) {
          if (row.type === "segment" && row.eventFilter.segment_since && !row.eventFilter.handoff?.empty) {
            throw new ConfigV1ApplyError(
              409,
              "PRUNE_REFUSED_UNHANDED_OFF_SEGMENT_RELAY",
              `Refusing to prune Segment relay "${row.name}" before completing segment-handoff`,
            );
          }
          if (row.eventFilter.handoff?.owner === "direct") {
            throw new ConfigV1ApplyError(
              409,
              "PRUNE_REFUSED_HANDOFF_ROUTE",
              `Refusing to prune direct handoff destination "${row.name}" while handoff ownership is active`,
            );
          }
          projected.delete(row.id);
        }
      } else if (change.section === "trackingPlans") {
        if (currentPlansIdx.ambiguous.has(change.key)) {
          throw new ConfigV1ApplyError(
            409,
            "PRUNE_REFUSED_AMBIGUOUS_NAME",
            `Refusing to prune ambiguous whitespace-colliding tracking plan "${change.key}"`,
          );
        }
      } else if (change.section === "sources") {
        if (currentNonRetlSources.ambiguous.has(change.key)) {
          throw new ConfigV1ApplyError(
            409,
            "PRUNE_REFUSED_AMBIGUOUS_NAME",
            `Refusing to prune ambiguous whitespace-colliding source "${change.key}"`,
          );
        }
        const src = currentNonRetlSources.byKey.get(change.key);
        if (src) {
          deletedSourceIds.add(src.id);
          eligible.delete(src.id);
        }
      } else if (change.section === "retlSyncs") {
        if (currentRetlSyncs.ambiguous.has(change.key)) {
          throw new ConfigV1ApplyError(
            409,
            "PRUNE_REFUSED_AMBIGUOUS_NAME",
            `Refusing to prune ambiguous whitespace-colliding Reverse ETL sync "${change.key}"`,
          );
        }
        const sync = currentRetlSyncs.byKey.get(change.key);
        if (sync) deletedSourceIds.add(sync.source_id);
      }
    }
  }

  const now = nowOf(deps);
  for (const dest of normalizedDesired.resources.destinations ?? []) {
    const before = currentRoutes.byKey.get(dest.name);
    const { sourceNames, ...predicates } = dest.eventFilter;
    const eventFilter = destinationFilter(
      dest.type,
      dest.enabled,
      now,
      { ...predicates, source_ids: sourceNames?.map(sourceId) },
      before?.eventFilter,
    );
    const ids = eventFilter.source_ids;
    if (dest.type === "segment" && (ids?.length !== 1 || !eligible.has(ids[0]!))) invalidSourceReference();
    if (currentRoutes.ambiguous.has(dest.name) || (before && before.type !== dest.type)) continue;
    const id = before?.id ?? `new:${dest.name}`;
    const route: Route = {
      id,
      type: dest.type,
      enabled: dest.enabled,
      testMode: dest.testMode,
      config: dest.config,
      credentialRef: secretRefToDbRef(dest.credentialRef),
      eventFilter,
    };
    if (before) checkRouteChange(before, route);
    projected.set(id, route);
  }

  if (deletedSourceIds.size > 0) {
    for (const route of projected.values()) {
      for (const sid of route.eventFilter.source_ids ?? []) {
        if (deletedSourceIds.has(sid)) {
          throw new ConfigV1ApplyError(
            409,
            "PRUNE_REFUSED_REFERENCED_SOURCE",
            `Refusing to prune source still referenced by destination "${route.id}"`,
          );
        }
      }
    }
  }

  validateRouteOwnership([...projected.values()], eligible);

  if (prune && deps.cdpEnabled && cdpSnapshot) {
    const existingJourneysIdx = indexByTrimmedKey(cdpSnapshot.journeys, (j) => j.name);
    const existingAudiencesIdx = indexByTrimmedKey(cdpSnapshot.audiences, (a) => a.name);
    const existingListsIdx = indexByTrimmedKey(cdpSnapshot.lists, (l) => l.name);

    const journeysToDelete = plan.changes
      .filter((c) => c.section === "cdp.journeys" && c.action === "delete")
      .map((c) => c.key);
    if (journeysToDelete.length > 0) {
      for (const name of journeysToDelete) {
        if (existingJourneysIdx.ambiguous.has(name)) {
          throw new ConfigV1ApplyError(
            409,
            "PRUNE_REFUSED_AMBIGUOUS_NAME",
            `Refusing to prune ambiguous whitespace-colliding journey "${name}"`,
          );
        }
        const matchingRows = cdpSnapshot.journeys.filter((j) => j.name.trim() === name);
        if (matchingRows.some((j) => j.status === "active")) {
          throw new ConfigV1ApplyError(
            409,
            "PRUNE_REFUSED_ACTIVE_JOURNEY",
            `Refusing to prune active journey "${name}"; pause or archive it before pruning`,
          );
        }
      }
      const openRuns = await deps.db.execute<{ name: string }>(sql`
        SELECT j.name
        FROM journey_runs r
        JOIN journeys j ON j.workspace_id = r.workspace_id AND j.journey_id = r.journey_id
        WHERE r.workspace_id = ${workspaceId}::uuid
          AND btrim(j.name, ${trimCharacters}) = ANY(${sql.param(journeysToDelete)}::text[])
          AND r.status IN ('running', 'waiting_time', 'waiting_event', 'waiting_delivery', 'awaiting_review')
        LIMIT 1
      `);
      if (openRuns.rows.length > 0) {
        throw new ConfigV1ApplyError(
          409,
          "PRUNE_REFUSED_ACTIVE_JOURNEY",
          `Refusing to prune journey "${openRuns.rows[0]!.name}" with active runs in progress`,
        );
      }
    }

    const listsToDelete = plan.changes
      .filter((c) => c.section === "cdp.lists" && c.action === "delete")
      .map((c) => c.key);
    for (const name of listsToDelete) {
      if (existingListsIdx.ambiguous.has(name)) {
        throw new ConfigV1ApplyError(
          409,
          "PRUNE_REFUSED_AMBIGUOUS_NAME",
          `Refusing to prune ambiguous whitespace-colliding list "${name}"`,
        );
      }
    }

    const audiencesToDelete = plan.changes
      .filter((c) => c.section === "cdp.audiences" && c.action === "delete")
      .map((c) => c.key);
    if (audiencesToDelete.length > 0) {
      for (const name of audiencesToDelete) {
        if (existingAudiencesIdx.ambiguous.has(name)) {
          throw new ConfigV1ApplyError(
            409,
            "PRUNE_REFUSED_AMBIGUOUS_NAME",
            `Refusing to prune ambiguous whitespace-colliding audience "${name}"`,
          );
        }
      }
      const deletedSet = new Set(audiencesToDelete);
      const deletedAudienceIds = cdpSnapshot.audiences
        .filter((a) => deletedSet.has(a.name.trim()))
        .map((a) => canonicalUuid(a.audience_id));
      const deletedIdSet = new Set(deletedAudienceIds);

      const survivingAudiences = normalizedDesired.resources.cdp?.audiences ?? [];
      for (const aud of survivingAudiences) {
        const refs = new Set<string>();
        if ("root" in aud.ir) collectAudienceIrRefs(aud.ir.root, refs);
        for (const ref of refs) {
          const refName = ref.startsWith(AUDIENCE_REF_NAME_PREFIX)
            ? ref.slice(AUDIENCE_REF_NAME_PREFIX.length).trim()
            : null;
          if ((refName && deletedSet.has(refName)) || (UUID_RE.test(ref) && deletedIdSet.has(canonicalUuid(ref)))) {
            throw new ConfigV1ApplyError(
              409,
              "PRUNE_REFUSED_REFERENCED_AUDIENCE",
              `Refusing to prune audience referenced by surviving audience "${aud.name}"`,
            );
          }
        }
      }
      if (deletedAudienceIds.length > 0) {
        const syncRefs = await deps.db.execute<{ audience_id: string }>(sql`
          SELECT audience_id FROM cdp_audience_syncs
          WHERE workspace_id = ${workspaceId}::uuid
            AND audience_id = ANY(${sql.param(deletedAudienceIds)}::uuid[])
          LIMIT 1
        `);
        if (syncRefs.rows.length > 0) {
          throw new ConfigV1ApplyError(
            409,
            "PRUNE_REFUSED_REFERENCED_AUDIENCE",
            "Refusing to prune audience referenced by an active cohort sync",
          );
        }
      }
    }

    const traitsToDelete = plan.changes
      .filter((c) => c.section === "cdp.computedTraits" && c.action === "delete")
      .map((c) => c.key);
    if (traitsToDelete.length > 0) {
      const deletedTraits = new Set(traitsToDelete);
      const survivingAudiences = normalizedDesired.resources.cdp?.audiences ?? [];
      for (const aud of survivingAudiences) {
        const traitRefs = new Set<string>();
        if ("root" in aud.ir) collectAudienceIrRefs(aud.ir.root, new Set<string>(), traitRefs);
        for (const traitKey of traitRefs) {
          if (deletedTraits.has(traitKey)) {
            throw new ConfigV1ApplyError(
              409,
              "PRUNE_REFUSED_REFERENCED_TRAIT",
              `Refusing to prune computed trait "${traitKey}" referenced by surviving audience "${aud.name}"`,
            );
          }
        }
      }
    }
  }

  return {
    ok: true as const,
    plan,
    current,
    desired: normalizedDesired,
    validation: checked,
    ...(checked.adapted_from ? { adapted_from: checked.adapted_from } : {}),
  };
}

export async function diffWorkspaceConfigV1(
  deps: Deps,
  workspaceId: string,
  desiredRaw: unknown,
  options: { readonly overlay?: unknown; readonly prune?: boolean } = {},
) {
  return runWithWorkspaceScope(workspaceId, () => planWorkspaceConfigV1(deps, workspaceId, desiredRaw, options));
}

/**
 * Applies an `archway.connections.config.v1` (or adapted legacy) configuration transactionally.
 * Defaults to `dryRun: true` and `prune: false`. Enforces `expectedRevision`, `expectedPlanHash`,
 * and durable PostgreSQL idempotency receipts (`config_apply_receipts`) inside one serialized transaction.
 */
export interface ConfigV1DestructiveAuthorization {
  readonly authorized: boolean;
}

export interface ConfigV1PlannedSnapshot {
  readonly plan: ConnectionsConfigV1DiffPlan;
  readonly desired: ConnectionsConfigV1Document;
  readonly current: ConnectionsConfigV1Document;
  readonly adaptedFrom?: typeof CONNECTIONS_CONFIG_SCHEMA_VERSION;
}

export async function applyWorkspaceConfigV1(
  deps: Deps,
  workspaceId: string,
  desiredRaw: unknown,
  options: {
    readonly overlay?: unknown;
    readonly dryRun?: boolean;
    readonly prune?: boolean;
    readonly expectedRevision?: string;
    readonly expectedPlanHash?: string;
    readonly idempotencyKey?: string;
    readonly auditActor?: ConfigAuditActor;
    readonly independentReview?: boolean;
    readonly destructiveAuthorization?: ConfigV1DestructiveAuthorization;
    readonly onPlanned?: (planned: ConfigV1PlannedSnapshot) => void;
  } = {},
): Promise<
  | { readonly ok: true; readonly receipt: ConnectionsConfigV1ApplyReceipt }
  | { readonly ok: false; readonly cdpDisabled: true }
  | Extract<ServerConfigV1ValidationResult, { readonly ok: false; readonly cdpDisabled: false }>
> {
  return runWithWorkspaceScope(workspaceId, async () => {
  const dryRun = options.dryRun !== false;
  const prune = options.prune === true;
  if (options.idempotencyKey !== undefined && !options.idempotencyKey.trim()) {
    throw new ConfigV1ApplyError(400, "INVALID_BODY", "idempotencyKey must be a non-empty string");
  }
  const idempotencyKey = options.idempotencyKey?.trim();

  const requireDestructiveAuthorization = (plan: ConnectionsConfigV1DiffPlan) => {
    if (plan.summary.delete > 0 && options.destructiveAuthorization?.authorized !== true) {
      throw new ConfigV1ApplyError(
        403,
        "DESTRUCTIVE_NOT_AUTHORIZED",
        "Destructive config apply requires an authorized person and explicit confirmation",
      );
    }
  };

  const preview = async () => {
    const planned = await planWorkspaceConfigV1(deps, workspaceId, desiredRaw, {
      overlay: options.overlay,
      prune,
    });
    if (!planned.ok) return planned;

    options.onPlanned?.({
      plan: planned.plan,
      desired: planned.desired,
      current: planned.current,
      ...(planned.adapted_from ? { adaptedFrom: planned.adapted_from } : {}),
    });

    if (options.expectedRevision !== undefined && options.expectedRevision !== planned.plan.current_revision) {
      throw new ConfigV1ApplyError(
        409,
        "REVISION_MISMATCH",
        "Expected config revision does not match the current workspace revision.",
      );
    }
    if (options.expectedPlanHash !== undefined && options.expectedPlanHash !== planned.plan.plan_hash) {
      throw new ConfigV1ApplyError(
        409,
        "PLAN_HASH_MISMATCH",
        "Expected config plan hash does not match the computed plan.",
      );
    }

    if (options.independentReview) requireDestructiveAuthorization(planned.plan);

    return {
      ok: true as const,
      receipt: {
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        dry_run: true,
        applied: false,
        idempotent_replay: false,
        previous_revision: planned.plan.current_revision,
        revision: planned.plan.current_revision,
        content_sha256: planned.current.content_sha256,
        plan_hash: planned.plan.plan_hash,
        plan: planned.plan,
        config: planned.current,
        rollback_snapshot: planned.current,
        applied_counts: {},
        warnings: [...planned.plan.warnings],
        ...(planned.adapted_from ? { adapted_from: planned.adapted_from } : {}),
      },
    };
  };
  if (dryRun && !options.independentReview) return preview();

  const desiredBounds = checkConnectionsConfigTreeBounds(desiredRaw, "config");
  if (!desiredBounds.ok) {
    return {
      ok: false,
      cdpDisabled: false,
      valid: false,
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      content_sha256: null,
      revision: null,
      issues: [{ path: desiredBounds.path, severity: "error", code: desiredBounds.code, message: desiredBounds.message }],
      warnings: [],
    };
  }
  if (options.overlay !== undefined) {
    const overlayBounds = checkConnectionsConfigTreeBounds(options.overlay, "overlay");
    if (!overlayBounds.ok) {
      return {
        ok: false,
        cdpDisabled: false,
        valid: false,
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        content_sha256: null,
        revision: null,
        issues: [{ path: overlayBounds.path, severity: "error", code: overlayBounds.code, message: overlayBounds.message }],
        warnings: [],
      };
    }
  }

  const desiredHash = sha256V1(canonicalJsonV1(desiredRaw));
  const overlayHash = options.overlay !== undefined ? sha256V1(canonicalJsonV1(options.overlay)) : "none";
  const requestFingerprint = sha256V1(
    canonicalJsonV1({
      workspaceId,
      desiredHash,
      overlayHash,
      prune,
      expectedRevision: options.expectedRevision ?? null,
      expectedPlanHash: options.expectedPlanHash ?? null,
      ...(options.destructiveAuthorization?.authorized && { authorizeDestructive: true }),
      ...(options.independentReview && { independentReview: { actor: options.auditActor?.actorId } }),
    }),
  );

  const replay = async (tx: Deps) => {
    if (!idempotencyKey) return;
    const [stored] = await tx.db
      .select()
      .from(configApplyReceipts)
      .where(and(eq(configApplyReceipts.workspaceId, workspaceId), eq(configApplyReceipts.idempotencyKey, idempotencyKey)))
      .limit(1);
    if (!stored) return;
    if (stored.requestFingerprint !== requestFingerprint) {
      throw new ConfigV1ApplyError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "Idempotency-Key was already used with a different request payload.",
      );
    }
    const receipt = stored.receiptJson as unknown as ConnectionsConfigV1ApplyReceipt;
    return { ok: true as const, receipt: { ...receipt, idempotent_replay: true } };
  };
  // An approved write may have committed even when the client never received the response.
  if (dryRun) return (await replay(deps)) ?? preview();

  return changeDestinations(deps, workspaceId, async (tx, currentDestinations) => {
    if (tx.cdpEnabled) {
      await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${materializerLockKey(workspaceId)}, 0))`);
    }

    const stored = await replay(tx);
    if (stored) return stored;

    const planned = await planWorkspaceConfigV1(tx, workspaceId, desiredRaw, {
      overlay: options.overlay,
      prune,
    });
    if (!planned.ok) return planned;

    options.onPlanned?.({
      plan: planned.plan,
      desired: planned.desired,
      current: planned.current,
      ...(planned.adapted_from ? { adaptedFrom: planned.adapted_from } : {}),
    });

    if (options.expectedRevision !== undefined && options.expectedRevision !== planned.plan.current_revision) {
      throw new ConfigV1ApplyError(
        409,
        "REVISION_MISMATCH",
        "Expected config revision does not match the current workspace revision.",
      );
    }
    if (options.expectedPlanHash !== undefined && options.expectedPlanHash !== planned.plan.plan_hash) {
      throw new ConfigV1ApplyError(
        409,
        "PLAN_HASH_MISMATCH",
        "Expected config plan hash does not match the computed plan.",
      );
    }
    requireDestructiveAuthorization(planned.plan);

    const desired = planned.desired.resources;
    const warnings = [...planned.plan.warnings];
    const now = nowOf(tx);
    const nowIso = now.toISOString();
    const actionByKey = new Map(planned.plan.changes.map((c) => [`${c.section}:${c.key}`, c.action]));
    const appliedCounts: Record<string, number> = {
      sources: 0,
      destinations: 0,
      trackingPlans: 0,
      retlSyncs: 0,
      linkDomain: 0,
      cdpIdrPolicy: 0,
      cdpDataGraph: 0,
      cdpComputedTraits: 0,
      cdpLists: 0,
      cdpAudiences: 0,
      cdpJourneys: 0,
      pruned: 0,
    };

    if (!planned.plan.has_changes) {
      const receipt: ConnectionsConfigV1ApplyReceipt = {
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        dry_run: false,
        applied: false,
        idempotent_replay: false,
        previous_revision: planned.plan.current_revision,
        revision: planned.plan.current_revision,
        content_sha256: planned.current.content_sha256,
        plan_hash: planned.plan.plan_hash,
        plan: planned.plan,
        config: planned.current,
        rollback_snapshot: planned.current,
        applied_counts: appliedCounts,
        warnings,
        ...(planned.adapted_from ? { adapted_from: planned.adapted_from } : {}),
      };
      if (idempotencyKey) {
        await tx.db.insert(configApplyReceipts).values({
          workspaceId,
          idempotencyKey,
          requestFingerprint,
          planHash: planned.plan.plan_hash,
          previousRevision: planned.plan.current_revision,
          revision: planned.plan.current_revision,
          receiptJson: receipt as unknown as Record<string, unknown>,
          createdAt: now,
        });
      }
      return { ok: true as const, receipt };
    }

    // 1. Sources (create / update)
    const existingSources = indexByTrimmedKey(
      await tx.db.select().from(sources).where(eq(sources.workspaceId, workspaceId)),
      (s) => s.name,
    );
    const sourceIds = new Map([...existingSources.byKey].map(([name, source]) => [name, source.id]));
    for (const src of desired.sources ?? []) {
      const action = actionByKey.get(`sources:${src.name}`);
      if (existingSources.ambiguous.has(src.name)) {
        warnings.push(`sources.${src.name}: skipped ambiguous whitespace-colliding source names in workspace`);
        continue;
      }
      if (action === "create") {
        const id = randomUUID();
        sourceIds.set(src.name, id);
        await tx.db.insert(sources).values({
          id,
          workspaceId,
          kind: src.kind,
          name: src.name,
          keyPrefix: null,
          keyHash: null,
          hmacSecretSealed: null,
          defaultConsentScope: src.defaultConsentScope,
          environment: src.environment,
          rateLimitPerMinute: src.rateLimitPerMinute,
          disabledAt: src.disabled ? now : null,
        });
        warnings.push(
          `sources.${src.name}: created unprovisioned (${src.kind}); call POST /admin/v1/workspaces/:ws/sources/:id/credentials before ingesting`,
        );
        appliedCounts.sources! += 1;
      } else if (action === "update") {
        const existing = existingSources.byKey.get(src.name);
        if (existing) {
          if (existing.kind !== src.kind) {
            warnings.push(`sources.${src.name}: cannot change source kind from "${existing.kind}" to "${src.kind}" in place`);
            continue;
          }
          await tx.db
            .update(sources)
            .set({
              name: src.name,
              defaultConsentScope: src.defaultConsentScope,
              environment: src.environment,
              rateLimitPerMinute: src.rateLimitPerMinute,
              disabledAt: src.disabled ? (existing.disabledAt ?? now) : null,
            })
            .where(and(eq(sources.id, existing.id), eq(sources.workspaceId, workspaceId)));
          appliedCounts.sources! += 1;
        }
      }
    }

    // 2. Reverse ETL syncs (create / update)
    const existingRetl = indexByTrimmedKey(
      await tx.db.select().from(retlSyncs).where(eq(retlSyncs.workspaceId, workspaceId)),
      (r) => r.name,
    );
    for (const [name, sync] of existingRetl.byKey) {
      if (!existingRetl.ambiguous.has(name)) sourceIds.set(`retl:${name}`, sync.sourceId);
    }
    for (const sync of desired.retlSyncs ?? []) {
      const action = actionByKey.get(`retlSyncs:${sync.name}`);
      if (existingRetl.ambiguous.has(sync.name)) {
        warnings.push(`retlSyncs.${sync.name}: skipped ambiguous whitespace-colliding Reverse ETL sync names in workspace`);
        continue;
      }
      const dbConnRef = secretRefToDbRef(sync.connectionRef) ?? sync.connectionRef.$secretRef;
      if (action === "create") {
        const [src] = await tx.db
          .insert(sources)
          .values({
            workspaceId,
            kind: "reverse_etl",
            name: `retl:${sync.name}`,
            defaultConsentScope: sync.defaultConsentScope,
            environment: "production",
          })
          .returning();
        sourceIds.set(src!.name, src!.id);
        await tx.db.insert(retlSyncs).values({
          workspaceId,
          sourceId: src!.id,
          name: sync.name,
          enabled: sync.enabled,
          driver: sync.driver,
          connectionRef: dbConnRef,
          querySql: sync.querySql,
          primaryKeyColumn: sync.primaryKeyColumn,
          eventName: sync.eventName,
          eventType: sync.eventType,
          syncMode: sync.syncMode,
          removedEventName: sync.removedEventName,
          columnMapping: sync.columnMapping,
          defaultConsentScope: sync.defaultConsentScope,
          scheduleMinutes: sync.scheduleMinutes,
          updatedAt: now,
        });
        appliedCounts.retlSyncs! += 1;
      } else if (action === "update") {
        const existing = existingRetl.byKey.get(sync.name);
        if (existing) {
          const { edit } = await guardRetlEdit(tx.db, workspaceId, existing.id, sync.enabled, now);
          await tx.db
            .update(sources)
            .set({ name: `retl:${sync.name}`, defaultConsentScope: sync.defaultConsentScope })
            .where(eq(sources.id, existing.sourceId));
          await tx.db
            .update(retlSyncs)
            .set({
              name: sync.name,
              enabled: sync.enabled,
              driver: sync.driver,
              connectionRef: dbConnRef,
              querySql: sync.querySql,
              primaryKeyColumn: sync.primaryKeyColumn,
              eventName: sync.eventName,
              eventType: sync.eventType,
              syncMode: sync.syncMode,
              removedEventName: sync.removedEventName,
              columnMapping: sync.columnMapping,
              defaultConsentScope: sync.defaultConsentScope,
              scheduleMinutes: sync.scheduleMinutes,
              ...edit,
            })
            .where(and(eq(retlSyncs.id, existing.id), eq(retlSyncs.workspaceId, workspaceId)));
          appliedCounts.retlSyncs! += 1;
        }
      }
    }

    await bindRetlDependencies(tx, workspaceId, desired.retlSyncs ?? [], existingRetl.byKey);

    // 3. Destinations (create / update, plus prune deletes BEFORE source pruning)
    const existingDests = indexByTrimmedKey(currentDestinations, (d) => d.name);
    const sourceId = (name: string) => {
      const id = sourceIds.get(name);
      if (!id || existingSources.ambiguous.has(name)) invalidSourceReference();
      return id;
    };
    for (const dest of desired.destinations ?? []) {
      const action = actionByKey.get(`destinations:${dest.name}`);
      if (action !== "create" && action !== "update") continue;
      if (existingDests.ambiguous.has(dest.name)) {
        warnings.push(`destinations.${dest.name}: skipped ambiguous whitespace-colliding destination names in workspace`);
        continue;
      }
      const existing = existingDests.byKey.get(dest.name);
      const { sourceNames, ...predicates } = dest.eventFilter;
      const eventFilter = destinationFilter(
        dest.type,
        dest.enabled,
        now,
        { ...predicates, source_ids: sourceNames?.map(sourceId) },
        existing?.eventFilter,
      );
      const adapter = adapterOf(tx, dest.type)!;
      const { transform: destTransform, ...destAdapterCfg } = dest.config;
      const parsedBase = adapter.configSchema.parse(destAdapterCfg) as Record<string, unknown>;
      const parsedConfig = Object.hasOwn(dest.config, "transform") && destTransform !== undefined
        ? { ...parsedBase, transform: destTransform }
        : parsedBase;
      const dbCredRef = secretRefToDbRef(dest.credentialRef);
      if (action === "create") {
        await tx.db.insert(destinations).values({
          workspaceId,
          type: dest.type,
          name: dest.name,
          enabled: dest.enabled,
          config: parsedConfig,
          eventFilter,
          consentCategory: dest.consentCategory,
          testMode: dest.testMode,
          credentialRef: dbCredRef,
          retryWindowHours: dest.retryWindowHours,
          maxConcurrency: dest.maxConcurrency,
          requestsPerSecond: dest.requestsPerSecond,
          updatedAt: now,
        });
        appliedCounts.destinations! += 1;
      } else if (existing) {
        if (existing.type !== dest.type) {
          warnings.push(`destinations.${dest.name}: cannot change destination type from "${existing.type}" to "${dest.type}" in place`);
          continue;
        }
        const credChanged = existing.credentialRef !== dbCredRef;
        const [updated] = await tx.db
          .update(destinations)
          .set({
            name: dest.name,
            enabled: dest.enabled,
            config: parsedConfig,
            eventFilter,
            consentCategory: dest.consentCategory,
            testMode: dest.testMode,
            credentialRef: dbCredRef,
            retryWindowHours: dest.retryWindowHours,
            maxConcurrency: dest.maxConcurrency,
            requestsPerSecond: dest.requestsPerSecond,
            ...(credChanged ? { needsReauthAt: null } : {}),
            updatedAt: now,
          })
          .where(and(eq(destinations.id, existing.id), eq(destinations.workspaceId, workspaceId)))
          .returning();
        await checkPatch(tx, existing, updated!);
        appliedCounts.destinations! += 1;
      }
    }

    if (prune) {
      for (const change of planned.plan.changes) {
        if (change.section === "destinations" && change.action === "delete") {
          if (existingDests.ambiguous.has(change.key)) {
            throw new ConfigV1ApplyError(
              409,
              "PRUNE_REFUSED_AMBIGUOUS_NAME",
              `Refusing to prune ambiguous whitespace-colliding destination "${change.key}"`,
            );
          }
          const existing = existingDests.byKey.get(change.key);
          if (existing) {
            await tx.db
              .delete(destinations)
              .where(and(eq(destinations.id, existing.id), eq(destinations.workspaceId, workspaceId)));
            appliedCounts.pruned! += 1;
          }
        }
      }
    }

    // 4. Tracking plans (prune deleted first so active unique index never collides)
    const existingPlans = indexByTrimmedKey(await listTrackingPlans(tx, workspaceId), (p) => p.name);
    if (prune) {
      for (const change of planned.plan.changes) {
        if (change.section === "trackingPlans" && change.action === "delete") {
          if (existingPlans.ambiguous.has(change.key)) {
            throw new ConfigV1ApplyError(
              409,
              "PRUNE_REFUSED_AMBIGUOUS_NAME",
              `Refusing to prune ambiguous whitespace-colliding tracking plan "${change.key}"`,
            );
          }
          const existing = existingPlans.byKey.get(change.key);
          if (existing) {
            await tx.db
              .delete(trackingPlans)
              .where(and(eq(trackingPlans.id, existing.id), eq(trackingPlans.workspaceId, workspaceId)));
            appliedCounts.pruned! += 1;
          }
        }
      }
    }
    const orderedPlans = [...(desired.trackingPlans ?? [])].sort((a, b) =>
      a.status === "active" && b.status !== "active" ? 1 : a.status !== "active" && b.status === "active" ? -1 : a.name.localeCompare(b.name),
    );
    for (const plan of orderedPlans) {
      const action = actionByKey.get(`trackingPlans:${plan.name}`);
      if (action !== "create" && action !== "update") continue;
      if (existingPlans.ambiguous.has(plan.name)) {
        warnings.push(`trackingPlans.${plan.name}: skipped ambiguous whitespace-colliding tracking plan names in workspace`);
        continue;
      }
      const storedPlanName = existingPlans.byKey.get(plan.name)?.name ?? plan.name;
      const parsed = parseTrackingPlan({
        name: storedPlanName,
        status: plan.status,
        enforcement_mode: plan.enforcementMode,
        rules: plan.rules,
      });
      if (!parsed) {
        warnings.push(`trackingPlans.${plan.name}: skipped invalid tracking plan`);
        continue;
      }
      const saved = await putTrackingPlan(tx, workspaceId, parsed);
      if (saved) appliedCounts.trackingPlans! += 1;
      else warnings.push(`trackingPlans.${plan.name}: workspace tracking plan limit reached`);
    }

    // 5. Link domain
    const linkAction = actionByKey.get("linkDomain:workspace");
    if (linkAction === "delete" && prune) {
      await tx.db.delete(linkDomainConfigs).where(eq(linkDomainConfigs.workspaceId, workspaceId));
      appliedCounts.pruned! += 1;
    } else if (desired.linkDomain && (linkAction === "create" || linkAction === "update")) {
      const ld = desired.linkDomain;
      const domainOwner = ld.customDomain
        ? await tx.db
            .select({ workspaceId: linkDomainConfigs.workspaceId })
            .from(linkDomainConfigs)
            .where(and(eq(linkDomainConfigs.customDomain, ld.customDomain), ne(linkDomainConfigs.workspaceId, workspaceId)))
            .limit(1)
        : [];
      if (domainOwner.length > 0) {
        warnings.push(`linkDomain.workspace: customDomain "${ld.customDomain}" is already claimed by another workspace`);
      } else {
        const [existingLink] = await tx.db
          .select()
          .from(linkDomainConfigs)
          .where(eq(linkDomainConfigs.workspaceId, workspaceId))
          .limit(1);
        const associationsUnchanged =
          existingLink !== undefined && linkAssociationKey(existingLink) === linkAssociationKey(ld);
        await tx.db
          .insert(linkDomainConfigs)
          .values({
            workspaceId,
            customDomain: ld.customDomain,
            brandName: ld.brandName,
            appleTeamId: ld.appleTeamId,
            appleBundleIds: [...ld.appleBundleIds],
            appleAppClipIds: [...ld.appleAppClipIds],
            applePaths: [...ld.applePaths],
            iosAppStoreUrl: ld.iosAppStoreUrl,
            androidPackageName: ld.androidPackageName,
            androidSha256Fingerprints: [...ld.androidSha256Fingerprints],
            defaultFallbackUrl: ld.defaultFallbackUrl,
            domainVerifiedAt: null,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: linkDomainConfigs.workspaceId,
            set: {
              customDomain: ld.customDomain,
              brandName: ld.brandName,
              appleTeamId: ld.appleTeamId,
              appleBundleIds: [...ld.appleBundleIds],
              appleAppClipIds: [...ld.appleAppClipIds],
              applePaths: [...ld.applePaths],
              iosAppStoreUrl: ld.iosAppStoreUrl,
              androidPackageName: ld.androidPackageName,
              androidSha256Fingerprints: [...ld.androidSha256Fingerprints],
              defaultFallbackUrl: ld.defaultFallbackUrl,
              domainVerifiedAt: associationsUnchanged ? existingLink.domainVerifiedAt : null,
              updatedAt: now,
            },
          });
        appliedCounts.linkDomain! += 1;
      }
    }

    // 6. Prune unmanaged rETL syncs and sources (after destination deletes freed source references)
    if (prune) {
      for (const change of planned.plan.changes) {
        if (change.section === "retlSyncs" && change.action === "delete") {
          if (existingRetl.ambiguous.has(change.key)) {
            throw new ConfigV1ApplyError(
              409,
              "PRUNE_REFUSED_AMBIGUOUS_NAME",
              `Refusing to prune ambiguous whitespace-colliding Reverse ETL sync "${change.key}"`,
            );
          }
          const existing = existingRetl.byKey.get(change.key);
          if (existing) {
            await tx.db
              .delete(retlSyncs)
              .where(and(eq(retlSyncs.id, existing.id), eq(retlSyncs.workspaceId, workspaceId)));
            await tx.db
              .update(sources)
              .set({ disabledAt: now, name: `retl:deleted:${existing.id}` })
              .where(eq(sources.id, existing.sourceId));
            appliedCounts.pruned! += 1;
          }
        }
      }
      for (const change of planned.plan.changes) {
        if (change.section === "sources" && change.action === "delete") {
          if (existingSources.ambiguous.has(change.key)) {
            throw new ConfigV1ApplyError(
              409,
              "PRUNE_REFUSED_AMBIGUOUS_NAME",
              `Refusing to prune ambiguous whitespace-colliding source "${change.key}"`,
            );
          }
          const existing = existingSources.byKey.get(change.key);
          if (existing && existing.kind !== "reverse_etl" && !existing.name.startsWith("__archway_")) {
            await tx.db
              .delete(sources)
              .where(and(eq(sources.id, existing.id), eq(sources.workspaceId, workspaceId)));
            appliedCounts.pruned! += 1;
          }
        }
      }
    }

    // 7. Optional CDP resources (create / update / safe prune)
    if (tx.cdpEnabled && (desired.cdp || prune)) {
      const desiredCdp = desired.cdp;
      if (desiredCdp?.idrPolicy && actionByKey.get("cdp.idrPolicy:workspace") === "update") {
        const p = desiredCdp.idrPolicy;
        const merged = {
          ...DEFAULT_IDENTITY_POLICY,
          strict_auth: p.strictAuth,
          max_instance_ids: p.maxInstanceIds,
          max_email_hashes: p.maxEmailHashes,
          max_phone_hashes: p.maxPhoneHashes,
          denylist_values: p.denylistValues,
          enable_account_graph: p.enableAccountGraph,
          enable_household_graph: p.enableHouseholdGraph,
        };
        await tx.db.execute(sql`
          INSERT INTO cdp_idr_policies
            (workspace_id, strict_auth, max_instance_ids, max_email_hashes, max_phone_hashes, denylist_values, enable_account_graph, enable_household_graph)
          VALUES (${workspaceId}::uuid, ${merged.strict_auth}, ${merged.max_instance_ids}, ${merged.max_email_hashes},
            ${merged.max_phone_hashes}, ${JSON.stringify(merged.denylist_values)}::jsonb,
            ${merged.enable_account_graph}, ${merged.enable_household_graph})
          ON CONFLICT (workspace_id) DO UPDATE SET
            strict_auth = EXCLUDED.strict_auth,
            max_instance_ids = EXCLUDED.max_instance_ids,
            max_email_hashes = EXCLUDED.max_email_hashes,
            max_phone_hashes = EXCLUDED.max_phone_hashes,
            denylist_values = EXCLUDED.denylist_values,
            enable_account_graph = EXCLUDED.enable_account_graph,
            enable_household_graph = EXCLUDED.enable_household_graph,
            updated_at = now()
        `);
        appliedCounts.cdpIdrPolicy! += 1;
      }

      let dataGraphChanged = false;
      const desiredGraph = desiredCdp?.dataGraph !== undefined ? desiredCdp.dataGraph : (prune ? null : undefined);
      if (desiredGraph !== undefined && actionByKey.get("cdp.dataGraph:workspace") === "update") {
        const graphCheck =
          desiredGraph === null
            ? { success: true as const, graph: DEFAULT_COMMERCE_SCHEMA_GRAPH, isDefault: true }
            : validateDataGraph(desiredGraph);
        if (graphCheck.success && (graphCheck.isDefault || (await validateDataGraphStorage(tx.db, graphCheck.graph)))) {
          const prev = await loadDataGraph(tx.db, workspaceId, false);
          dataGraphChanged = canonicalJson(prev.graph) !== canonicalJson(graphCheck.graph);
          const updatedBy = options.auditActor?.actorId ?? "config_apply";
          await tx.db.execute(sql`
            INSERT INTO cdp_data_graphs (workspace_id, version, graph_json, updated_at, updated_by, audiences_ready)
            VALUES (${workspaceId}::uuid, 1, ${JSON.stringify(graphCheck.graph)}::jsonb, ${nowIso}::timestamptz, ${updatedBy}, ${!dataGraphChanged})
            ON CONFLICT (workspace_id) DO UPDATE SET
              version = cdp_data_graphs.version + 1,
              graph_json = EXCLUDED.graph_json,
              updated_at = EXCLUDED.updated_at,
              updated_by = EXCLUDED.updated_by,
              audiences_ready = cdp_data_graphs.audiences_ready AND EXCLUDED.audiences_ready
          `);
          if (dataGraphChanged) {
            await tx.db.execute(sql`UPDATE cdp_computed_traits SET enabled = false, updated_at = now() WHERE workspace_id = ${workspaceId}::uuid AND enabled`);
            await tx.db.execute(sql`
              WITH stale AS (
                DELETE FROM cdp_profile_computed_traits WHERE workspace_id = ${workspaceId}::uuid RETURNING profile_id, trait_key
              ), keys AS (
                SELECT profile_id, array_agg(trait_key) AS names FROM stale GROUP BY profile_id
              )
              UPDATE cdp_profiles p SET traits_cache = p.traits_cache - keys.names FROM keys
              WHERE p.workspace_id = ${workspaceId}::uuid AND p.profile_id = keys.profile_id
            `);
            const definitions = await tx.db.execute<SavedAudienceRow>(sql`
              SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id = ${workspaceId}::uuid
            `);
            const effective = await loadDataGraph(tx.db, workspaceId);
            const audPlan = planWorkspaceAudiences(definitions.rows, effective.graph, workspaceId, nowIso);
            const validIds = audPlan.filter((a) => a.compiled).map((a) => a.audienceId);
            await tx.db.execute(sql`
              UPDATE cdp_audiences SET graph_usable = audience_id = ANY(${sql.param(validIds)}::uuid[])
              WHERE workspace_id = ${workspaceId}::uuid AND graph_usable <> (audience_id = ANY(${sql.param(validIds)}::uuid[]))
            `);
            await tx.db.execute(sql`
              UPDATE cdp_profiles
              SET previous_audiences_cache = coalesce(previous_audiences_cache, audiences_cache), audiences_cache = '{}'::jsonb
              WHERE workspace_id = ${workspaceId}::uuid AND audiences_cache <> '{}'::jsonb
            `);
            await tx.db.execute(sql`
              SELECT cdp_revoke_members(${workspaceId}, ARRAY(
                SELECT DISTINCT profile_id FROM cdp_sync_members WHERE workspace_id = ${workspaceId}::uuid
              ), ${nowIso})
            `);
          }
          appliedCounts.cdpDataGraph! += 1;
        }
      }

      for (const trait of desiredCdp?.computedTraits ?? []) {
        const action = actionByKey.get(`cdp.computedTraits:${trait.key}`);
        const plannedWrite = action === "create" || action === "update";
        if (!dataGraphChanged && !plannedWrite) continue;
        const parsed = TraitDefinitionSchema.parse({
          key: trait.key,
          name: trait.name,
          source_kind: trait.sourceKind,
          event_name: trait.eventName,
          entity_name: trait.entityName,
          property_path: trait.propertyPath,
          aggregation: trait.aggregation,
          window: trait.window,
          filter_json: trait.filterJson,
          enabled: trait.enabled,
        });
        try {
          await upsertTrait(tx, workspaceId, parsed, { allowDisabledUncompiled: true });
          if (plannedWrite) appliedCounts.cdpComputedTraits! += 1;
        } catch (err) {
          if (err instanceof TraitDefinitionError) {
            warnings.push(`cdp.computedTraits.${trait.key}: skipped (${err.message})`);
          } else {
            throw err;
          }
        }
      }

      if (desiredCdp) {
        await applyCdpAssets(
          tx,
          workspaceId,
          {
            computedTraits: [...(desiredCdp.computedTraits ?? [])],
            lists: desiredCdp.lists ? [...desiredCdp.lists] : undefined,
            audiences: [...(desiredCdp.audiences ?? [])],
            journeys: [...(desiredCdp.journeys ?? [])],
          },
          {
            actionByKey,
            nowIso,
            warnings,
            appliedCounts,
            ...(options.auditActor ? { auditActor: options.auditActor } : {}),
          },
        );
      }

      if (prune) {
        for (const change of planned.plan.changes) {
          if (change.action !== "delete") continue;
          if (change.section === "cdp.journeys") {
            const locked = await tx.db.execute<{ journey_id: string; status: string }>(sql`
              SELECT journey_id, status FROM journeys
              WHERE workspace_id = ${workspaceId}::uuid AND ${trimmedCdpName} = ${change.key}
              FOR UPDATE
            `);
            if (locked.rows.length > 1) {
              throw new ConfigV1ApplyError(
                409,
                "PRUNE_REFUSED_AMBIGUOUS_NAME",
                `Refusing to prune ambiguous whitespace-colliding journey "${change.key}"`,
              );
            }
            for (const row of locked.rows) {
              if (row.status === "active") {
                throw new ConfigV1ApplyError(
                  409,
                  "PRUNE_REFUSED_ACTIVE_JOURNEY",
                  `Refusing to prune active journey "${change.key}"`,
                );
              }
              const openRuns = await tx.db.execute<{ run_id: string }>(sql`
                SELECT run_id FROM journey_runs
                WHERE workspace_id = ${workspaceId}::uuid
                  AND journey_id = ${row.journey_id}::uuid
                  AND status IN ('running', 'waiting_time', 'waiting_event', 'waiting_delivery', 'awaiting_review')
                LIMIT 1
              `);
              if (openRuns.rows.length > 0) {
                throw new ConfigV1ApplyError(
                  409,
                  "PRUNE_REFUSED_ACTIVE_JOURNEY",
                  `Refusing to prune journey "${change.key}" with active runs in progress`,
                );
              }
              await tx.db.execute(sql`DELETE FROM journey_node_status WHERE workspace_id = ${workspaceId}::uuid AND journey_id = ${row.journey_id}::uuid`);
              await tx.db.execute(sql`DELETE FROM journey_versions WHERE workspace_id = ${workspaceId}::uuid AND journey_id = ${row.journey_id}::uuid`);
              await tx.db.execute(sql`DELETE FROM journeys WHERE workspace_id = ${workspaceId}::uuid AND journey_id = ${row.journey_id}::uuid`);
              appliedCounts.pruned! += 1;
            }
          } else if (change.section === "cdp.audiences") {
            const locked = await tx.db.execute<{ audience_id: string }>(sql`
              SELECT audience_id FROM cdp_audiences
              WHERE workspace_id = ${workspaceId}::uuid AND ${trimmedCdpName} = ${change.key}
              FOR UPDATE
            `);
            if (locked.rows.length > 1) {
              throw new ConfigV1ApplyError(
                409,
                "PRUNE_REFUSED_AMBIGUOUS_NAME",
                `Refusing to prune ambiguous whitespace-colliding audience "${change.key}"`,
              );
            }
            const row = locked.rows[0];
            if (row) {
              const syncRef = await tx.db.execute(sql`
                SELECT 1 FROM cdp_audience_syncs
                WHERE workspace_id = ${workspaceId}::uuid AND audience_id = ${row.audience_id}::uuid
                LIMIT 1
              `);
              if (syncRef.rows.length > 0) {
                throw new ConfigV1ApplyError(
                  409,
                  "PRUNE_REFUSED_REFERENCED_AUDIENCE",
                  `Refusing to prune audience "${change.key}" referenced by an active cohort sync`,
                );
              }
              await tx.db.execute(sql`
                DELETE FROM cdp_audiences
                WHERE workspace_id = ${workspaceId}::uuid AND audience_id = ${row.audience_id}::uuid
              `);
              await tx.db.execute(sql`
                UPDATE cdp_data_graphs SET audiences_ready = false
                WHERE workspace_id = ${workspaceId}::uuid AND audiences_ready
              `);
              await tx.db.execute(sql`
                UPDATE cdp_profiles
                SET audiences_cache = audiences_cache - ${row.audience_id}::text,
                    previous_audiences_cache = previous_audiences_cache - ${row.audience_id}::text
                WHERE workspace_id = ${workspaceId}::uuid
                  AND (audiences_cache ? ${row.audience_id}::text OR previous_audiences_cache ? ${row.audience_id}::text)
              `);
              appliedCounts.pruned! += 1;
            }
          } else if (change.section === "cdp.lists") {
            const locked = await tx.db.execute<{ list_id: string }>(sql`
              SELECT list_id FROM cdp_lists
              WHERE workspace_id = ${workspaceId}::uuid AND ${trimmedCdpName} = ${change.key}
              FOR UPDATE
            `);
            if (locked.rows.length > 1) {
              throw new ConfigV1ApplyError(
                409,
                "PRUNE_REFUSED_AMBIGUOUS_NAME",
                `Refusing to prune ambiguous whitespace-colliding list "${change.key}"`,
              );
            }
            const row = locked.rows[0];
            if (row) {
              await tx.db.execute(sql`
                DELETE FROM cdp_lists
                WHERE workspace_id = ${workspaceId}::uuid AND list_id = ${row.list_id}::uuid
              `);
              appliedCounts.pruned! += 1;
            }
          } else if (change.section === "cdp.computedTraits") {
            const deleted = await tx.db.execute<{ key: string }>(sql`
              DELETE FROM cdp_computed_traits
              WHERE workspace_id = ${workspaceId}::uuid AND key = ${change.key}
              RETURNING key
            `);
            if (deleted.rows.length > 0) {
              await invalidateTrait(tx.db, workspaceId, change.key, nowIso);
              appliedCounts.pruned! += 1;
            }
          }
        }
      }
    }

    const afterState = await readWorkspaceConfigV1(tx, workspaceId, "plan");
    const totalApplied = Object.values(appliedCounts).reduce((sum, count) => sum + count, 0);
    const receipt: ConnectionsConfigV1ApplyReceipt = {
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      dry_run: false,
      applied: totalApplied > 0,
      idempotent_replay: false,
      previous_revision: planned.plan.current_revision,
      revision: afterState.exported.revision,
      content_sha256: afterState.exported.content_sha256,
      plan_hash: planned.plan.plan_hash,
      plan: planned.plan,
      config: afterState.exported.config,
      rollback_snapshot: planned.current,
      applied_counts: appliedCounts,
      warnings,
      ...(planned.adapted_from ? { adapted_from: planned.adapted_from } : {}),
    };

    if (idempotencyKey) {
      await tx.db.insert(configApplyReceipts).values({
        workspaceId,
        idempotencyKey,
        requestFingerprint,
        planHash: planned.plan.plan_hash,
        previousRevision: planned.plan.current_revision,
        revision: afterState.exported.revision,
        receiptJson: receipt as unknown as Record<string, unknown>,
        createdAt: now,
      });
    }

    return { ok: true as const, receipt };
  });
  });
}

// =================================================================================================
// Canonical `archway.config-adapter.v1` Implementation (`createConnectionsConfigAdapter`)
// =================================================================================================

export type ConnectionsConfigV1 = ConnectionsConfigV1Document;

export interface ConnectionsConfigV1Diff {
  readonly plan: ConnectionsConfigV1DiffPlan;
  readonly desired: ConnectionsConfigV1Document;
  readonly current: ConnectionsConfigV1Document;
  readonly adaptedFrom?: typeof CONNECTIONS_CONFIG_SCHEMA_VERSION;
}

export type ConnectionsConfigAdapter = ConfigAdapter<ConnectionsConfigV1, ConnectionsConfigV1Diff>;

const CONNECTIONS_ADAPTER_APP_SLUG = "connections" as const;

const CONNECTIONS_ADAPTER_BINDING: ConfigAdapterBinding = Object.freeze({
  contractVersion: CONFIG_ADAPTER_CONTRACT_VERSION,
  appSlug: CONNECTIONS_ADAPTER_APP_SLUG,
  schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
  configVersion: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
});

function hasLoneUtf16Surrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function connectionsValidationError(
  code: ConnectionsConfigV1ValidationErrorCode,
  message: string,
): ConfigAdapterError {
  return new ConfigAdapterError(code, message, { statusCode: 400 });
}

function normalizeConnectionsAdapterError(err: unknown): unknown {
  if (
    err instanceof ConfigAdapterError &&
    (err.code === "VALIDATION_FAILED" ||
      err.code === "UNSUPPORTED_SCHEMA_VERSION" ||
      err.code === "SECRET_DETECTED") &&
    err.statusCode !== 400
  ) {
    return new ConfigAdapterError(err.code, constantValidationErrorMessage(err.code), {
      statusCode: 400,
    });
  }
  return err;
}

function assertValidConnectionsTenantContext(ctx: TenantContext): string {
  try {
    assertValidTenantContext(ctx);
  } catch (err) {
    throw normalizeConnectionsAdapterError(err);
  }
  return assertUuidWorkspaceId(ctx.tenantId);
}

function assertUuidWorkspaceId(tenantId: unknown): string {
  if (typeof tenantId !== "string" || hasLoneUtf16Surrogate(tenantId)) {
    throw connectionsValidationError(
      "VALIDATION_FAILED",
      "TenantContext.tenantId must be a valid workspace UUID.",
    );
  }
  const normalized = tenantId.trim().toLowerCase();
  if (!UUID_RE.test(normalized)) {
    throw connectionsValidationError(
      "VALIDATION_FAILED",
      "TenantContext.tenantId must be a valid workspace UUID.",
    );
  }
  return normalized;
}

export type ConnectionsConfigV1ValidationErrorCode = Extract<
  ConfigAdapterErrorCode,
  "VALIDATION_FAILED" | "UNSUPPORTED_SCHEMA_VERSION" | "SECRET_DETECTED"
>;

export function classifyConfigV1ValidationError(
  input: unknown,
  issues: readonly ConnectionsConfigValidationIssue[],
): ConnectionsConfigV1ValidationErrorCode {
  if (issues.some((issue) => issue.code === "raw_secret_forbidden")) {
    return "SECRET_DETECTED";
  }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    if (Object.hasOwn(rec, "schema") && rec.schema !== undefined && rec.schema !== CONNECTIONS_CONFIG_V1_SCHEMA_ID) {
      return "UNSUPPORTED_SCHEMA_VERSION";
    }
    if (
      Object.hasOwn(rec, "schema_version") &&
      rec.schema_version !== undefined &&
      rec.schema_version !== CONNECTIONS_CONFIG_V1_SCHEMA_VERSION
    ) {
      return "UNSUPPORTED_SCHEMA_VERSION";
    }
    if (
      Object.hasOwn(rec, "schemaVersion") &&
      rec.schemaVersion !== undefined &&
      rec.schemaVersion !== CONNECTIONS_CONFIG_SCHEMA_VERSION
    ) {
      return "UNSUPPORTED_SCHEMA_VERSION";
    }
  }
  if (
    issues.some(
      (issue) =>
        (issue.path === "schema" || issue.path === "schema_version") &&
        (issue.code === "invalid_value" || issue.code === "invalid_literal" || issue.code === "unsupported_schema_version"),
    )
  ) {
    return "UNSUPPORTED_SCHEMA_VERSION";
  }
  return "VALIDATION_FAILED";
}

function constantValidationErrorMessage(code: ConnectionsConfigV1ValidationErrorCode): string {
  if (code === "SECRET_DETECTED") {
    return "Plaintext secret or forbidden secret field detected in configuration.";
  }
  if (code === "UNSUPPORTED_SCHEMA_VERSION") {
    return "Unsupported config schema or schema_version.";
  }
  return "Configuration failed validation.";
}

function buildPlanEnvelopeFromSnapshot(
  tenantId: string,
  snapshot: ConfigV1PlannedSnapshot,
): ConfigPlanEnvelope<ConnectionsConfigV1Diff> {
  return {
    tenantId,
    schema: snapshot.plan.schema,
    configVersion: snapshot.plan.schema_version,
    observedRevision: snapshot.plan.current_revision,
    desiredContentSha256: snapshot.desired.content_sha256,
    planHash: snapshot.plan.plan_hash,
    prune: snapshot.plan.prune,
    hasChanges: snapshot.plan.has_changes,
    destructiveCount: snapshot.plan.summary.delete,
    raw: {
      plan: snapshot.plan,
      desired: snapshot.desired,
      current: snapshot.current,
      ...(snapshot.adaptedFrom ? { adaptedFrom: snapshot.adaptedFrom } : {}),
    },
  };
}

function validateConnectionsConfigSyncForAdapter(deps: Deps, input: unknown): ConnectionsConfigV1 {
  if (!isPlainRecord(input)) {
    throw connectionsValidationError("VALIDATION_FAILED", "Config input must be a plain JSON object.");
  }

  // Guard schema and schema_version with constant, non-interpolated error messages before
  // delegating to canonical guards (prevents reflecting arbitrary untrusted strings in errors).
  if (
    Object.hasOwn(input, "schema") &&
    typeof input.schema === "string" &&
    input.schema.trim().length > 0 &&
    input.schema !== CONNECTIONS_CONFIG_V1_SCHEMA_ID
  ) {
    throw connectionsValidationError("UNSUPPORTED_SCHEMA_VERSION", "Unsupported config schema or schema_version.");
  }
  if (
    Object.hasOwn(input, "schema_version") &&
    input.schema_version !== undefined &&
    input.schema_version !== CONNECTIONS_CONFIG_V1_SCHEMA_VERSION
  ) {
    throw connectionsValidationError("UNSUPPORTED_SCHEMA_VERSION", "Unsupported config schema or schema_version.");
  }

  try {
    assertConfigSchemaAndVersion(input, CONNECTIONS_ADAPTER_BINDING);
    assertNoAdapterSecrets(input);
  } catch (err) {
    throw normalizeConnectionsAdapterError(err);
  }

  try {
    assertNoRawSecretsInConfigV1(input);
  } catch (err) {
    if (err instanceof ConfigSecretRejectedError) {
      throw connectionsValidationError(
        "SECRET_DETECTED",
        "Plaintext secret or forbidden secret field detected in configuration.",
      );
    }
    throw err;
  }

  const offline = validateConnectionsConfigV1(input, { skipAdapterUrlChecks: true });
  if (!offline.valid || !offline.canonical) {
    const code = classifyConfigV1ValidationError(input, offline.issues);
    throw connectionsValidationError(code, constantValidationErrorMessage(code));
  }

  const res = offline.canonical.resources;
  if (res.cdp && !deps.cdpEnabled) {
    throw connectionsValidationError("VALIDATION_FAILED", "CDP configuration is disabled on this server.");
  }

  let normalizedDestinations: ConnectionsDestinationV1[] | undefined;
  if (res.destinations !== undefined) {
    normalizedDestinations = [];
    for (const dest of res.destinations) {
      const adapter = adapterOf(deps, dest.type);
      if (!adapter) {
        throw connectionsValidationError("VALIDATION_FAILED", "Configuration references an unknown destination type.");
      }
      if (Object.hasOwn(dest.config, "money") && !supportsMoney(adapter)) {
        throw connectionsValidationError("VALIDATION_FAILED", "Destination does not support money mapping.");
      }
      const hasTransform = Object.hasOwn(dest.config, "transform") && dest.config.transform !== undefined;
      let normalizedTransform: unknown;
      if (hasTransform) {
        const parsedTransform = parseTransformSpec(dest.config.transform);
        if (!parsedTransform.ok) {
          throw connectionsValidationError("VALIDATION_FAILED", "Destination transform specification is invalid.");
        }
        normalizedTransform = parsedTransform.spec;
      }
      const { transform: _ignoredTransform, ...adapterConfigRaw } = dest.config;
      const parsedCfg = adapter.configSchema.safeParse(adapterConfigRaw);
      if (!parsedCfg.success) {
        throw connectionsValidationError("VALIDATION_FAILED", "Destination adapter configuration is invalid.");
      }
      if (adapter.configProblem?.(parsedCfg.data as never)) {
        throw connectionsValidationError("VALIDATION_FAILED", "Destination adapter configuration is invalid.");
      }
      const normalizedData = parsedCfg.data as Record<string, unknown>;
      normalizedDestinations.push({
        ...dest,
        config: hasTransform ? { ...normalizedData, transform: normalizedTransform } : normalizedData,
      });
    }
  }

  let normalizedPlans: ConnectionsTrackingPlanV1[] | undefined;
  if (res.trackingPlans !== undefined) {
    normalizedPlans = [];
    for (const plan of res.trackingPlans) {
      const parsedPlan = parseTrackingPlan({
        name: plan.name,
        status: plan.status,
        enforcement_mode: plan.enforcementMode,
        rules: plan.rules,
      });
      if (!parsedPlan) {
        throw connectionsValidationError("VALIDATION_FAILED", "Tracking plan failed contract validation.");
      }
      normalizedPlans.push({
        ...plan,
        rules: parsedPlan.rules as ConnectionsTrackingPlanV1["rules"],
      });
    }
  }

  let normalizedLinkDomain: ConnectionsLinkDomainV1 | null | undefined = res.linkDomain;
  if (res.linkDomain) {
    const ld = res.linkDomain;
    let iosAppStoreUrl = ld.iosAppStoreUrl;
    let defaultFallbackUrl = ld.defaultFallbackUrl;
    if (ld.iosAppStoreUrl !== null) {
      const check = validateSafeLinkUrl(ld.iosAppStoreUrl);
      if (!check.ok) {
        throw connectionsValidationError("VALIDATION_FAILED", "Link domain iosAppStoreUrl is invalid.");
      }
      iosAppStoreUrl = check.url;
    }
    if (ld.defaultFallbackUrl !== null) {
      const check = validateSafeLinkUrl(ld.defaultFallbackUrl);
      if (!check.ok) {
        throw connectionsValidationError("VALIDATION_FAILED", "Link domain defaultFallbackUrl is invalid.");
      }
      defaultFallbackUrl = check.url;
    }
    if (ld.appleTeamId && ld.appleBundleIds.length > 0) {
      try {
        buildAppleAppSiteAssociation({
          teamId: ld.appleTeamId,
          bundleIds: ld.appleBundleIds,
          appClipIds: ld.appleAppClipIds,
          paths: ld.applePaths,
        });
      } catch {
        throw connectionsValidationError("VALIDATION_FAILED", "Link domain Apple association configuration is invalid.");
      }
    }
    if (ld.androidPackageName && ld.androidSha256Fingerprints.length > 0) {
      try {
        buildAndroidAssetLinks({
          packageName: ld.androidPackageName,
          sha256CertFingerprints: ld.androidSha256Fingerprints,
        });
      } catch {
        throw connectionsValidationError("VALIDATION_FAILED", "Link domain Android association configuration is invalid.");
      }
    }
    normalizedLinkDomain = { ...ld, iosAppStoreUrl, defaultFallbackUrl };
  }

  return canonicalizeConnectionsConfigV1({
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    resources: {
      ...(res.sources !== undefined ? { sources: res.sources } : {}),
      ...(normalizedDestinations !== undefined ? { destinations: normalizedDestinations } : {}),
      ...(normalizedPlans !== undefined ? { trackingPlans: normalizedPlans } : {}),
      ...(res.retlSyncs !== undefined ? { retlSyncs: res.retlSyncs } : {}),
      ...(normalizedLinkDomain !== undefined ? { linkDomain: normalizedLinkDomain } : {}),
      ...(res.cdp !== undefined ? { cdp: res.cdp } : {}),
    },
  });
}

/**
 * Creates the single authoritative `archway.config-adapter.v1` implementation for Archway Connections.
 * Wraps `validateConnectionsConfigV1`, `exportWorkspaceConfigV1`, `diffWorkspaceConfigV1`, and
 * `applyWorkspaceConfigV1` with fail-closed tenant isolation, stale-plan preconditions, independent
 * server-side `expectedPlan` reconstruction, secret guards, and unconditional destructive authorization
 * under PostgreSQL 18 FORCE RLS.
 */
export function createConnectionsConfigAdapter(deps: Deps): ConnectionsConfigAdapter {
  return {
    contractVersion: CONFIG_ADAPTER_CONTRACT_VERSION,
    appSlug: CONNECTIONS_ADAPTER_APP_SLUG,
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    configVersion: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,

    validate(input: unknown): ConnectionsConfigV1 {
      return validateConnectionsConfigSyncForAdapter(deps, input);
    },

    async export(ctx: TenantContext): Promise<ConnectionsConfigV1> {
      const workspaceId = assertValidConnectionsTenantContext(ctx);
      try {
        const exported = await exportWorkspaceConfigV1(deps, workspaceId);
        return exported.config;
      } catch (err) {
        if (err instanceof ConfigExportSecretError) {
          throw connectionsValidationError(
            "SECRET_DETECTED",
            "Workspace export blocked because a raw secret was detected.",
          );
        }
        throw err;
      }
    },

    async plan(
      ctx: TenantContext,
      desired: ConnectionsConfigV1,
      options: ConfigPlanOptions = {},
    ): Promise<ConfigPlanEnvelope<ConnectionsConfigV1Diff>> {
      const workspaceId = assertValidConnectionsTenantContext(ctx);
      const validated = validateConnectionsConfigSyncForAdapter(deps, desired);
      const prune = options.prune === true;

      try {
        const res = await diffWorkspaceConfigV1(deps, workspaceId, validated, { prune });
        if (!res.ok) {
          if (res.cdpDisabled) {
            throw connectionsValidationError(
              "VALIDATION_FAILED",
              "CDP configuration is disabled on this server.",
            );
          }
          const code = classifyConfigV1ValidationError(validated, res.issues);
          throw connectionsValidationError(code, constantValidationErrorMessage(code));
        }

        return buildPlanEnvelopeFromSnapshot(ctx.tenantId, {
          plan: res.plan,
          desired: res.desired,
          current: res.current,
          ...(res.adapted_from ? { adaptedFrom: res.adapted_from } : {}),
        });
      } catch (err) {
        if (err instanceof ConfigAdapterError) throw normalizeConnectionsAdapterError(err);
        if (err instanceof ConfigExportSecretError) {
          throw connectionsValidationError(
            "SECRET_DETECTED",
            "Workspace export blocked because a raw secret was detected.",
          );
        }
        throw err;
      }
    },

    async apply(
      ctx: TenantContext,
      plan: ConfigPlanEnvelope<ConnectionsConfigV1Diff>,
      options: ConfigApplyOptions = {},
    ): Promise<ApplyResult<ConnectionsConfigV1>> {
      const workspaceId = assertValidConnectionsTenantContext(ctx);

      if (!isPlainRecord(plan)) {
        throw connectionsValidationError("VALIDATION_FAILED", "ConfigPlanEnvelope must be a plain object.");
      }
      if (plan.schema !== CONNECTIONS_CONFIG_V1_SCHEMA_ID || plan.configVersion !== CONNECTIONS_CONFIG_V1_SCHEMA_VERSION) {
        throw connectionsValidationError(
          "UNSUPPORTED_SCHEMA_VERSION",
          "Unsupported plan schema or configVersion.",
        );
      }
      if (
        typeof plan.tenantId !== "string" ||
        hasLoneUtf16Surrogate(plan.tenantId) ||
        plan.tenantId !== ctx.tenantId
      ) {
        throw new ConfigAdapterError(
          "TENANT_MISMATCH",
          "Plan tenant does not match the active tenant context.",
        );
      }
      if (!ctx.principal.canWrite) {
        throw new ConfigAdapterError(
          "WRITE_FORBIDDEN",
          "Principal does not have write permission.",
        );
      }
      if (
        typeof plan.observedRevision !== "string" ||
        hasLoneUtf16Surrogate(plan.observedRevision) ||
        !CONFIG_V1_REVISION_PATTERN.test(plan.observedRevision)
      ) {
        throw new ConfigAdapterError(
          "STALE_PLAN",
          "Config plan observedRevision is missing or invalid.",
        );
      }

      const dryRun = options.dryRun === true;
      const authorizeDestructive = options.authorizeDestructive === true;

      try {
        assertPlanPreconditions(ctx, CONNECTIONS_ADAPTER_BINDING, plan, {
          dryRun,
          authorizeDestructive,
        });
      } catch (err) {
        throw normalizeConnectionsAdapterError(err);
      }

      const rawDesired =
        plan.raw && typeof plan.raw === "object"
          ? (plan.raw as { readonly desired?: unknown }).desired
          : undefined;
      if (!isPlainRecord(rawDesired)) {
        throw new ConfigAdapterError(
          "STALE_PLAN",
          "Config plan is missing canonical desired configuration.",
        );
      }

      const validatedDesired = validateConnectionsConfigSyncForAdapter(deps, rawDesired);
      if (validatedDesired.content_sha256 !== plan.desiredContentSha256) {
        throw new ConfigAdapterError(
          "STALE_PLAN",
          "Plan desiredContentSha256 does not match the planned desired configuration.",
        );
      }

      const destructiveAuthorized =
        ctx.principal.actorKind === "person" &&
        ctx.principal.canApplyDestructive === true &&
        authorizeDestructive;

      const auditActor: ConfigAuditActor = {
        actorKind: ctx.principal.actorKind === "person" ? "person" : "system",
        actorId: ctx.principal.actorId,
      };

      try {
        const res = await applyWorkspaceConfigV1(deps, workspaceId, validatedDesired, {
          dryRun,
          prune: plan.prune,
          expectedRevision: plan.observedRevision,
          expectedPlanHash: plan.planHash,
          ...(ctx.idempotencyKey !== undefined ? { idempotencyKey: ctx.idempotencyKey } : {}),
          auditActor,
          destructiveAuthorization: { authorized: destructiveAuthorized },
          onPlanned: (reconstructed) => {
            const expectedPlan = buildPlanEnvelopeFromSnapshot(ctx.tenantId, reconstructed);
            try {
              assertPlanPreconditions(ctx, CONNECTIONS_ADAPTER_BINDING, plan, {
                dryRun,
                authorizeDestructive,
                expectedPlan,
              });
            } catch (err) {
              throw normalizeConnectionsAdapterError(err);
            }
          },
        });
        if (!res.ok) {
          if (res.cdpDisabled) {
            throw connectionsValidationError(
              "VALIDATION_FAILED",
              "CDP configuration is disabled on this server.",
            );
          }
          const code = classifyConfigV1ValidationError(validatedDesired, res.issues);
          throw connectionsValidationError(code, constantValidationErrorMessage(code));
        }
        return {
          applied: res.receipt.applied,
          dryRun: res.receipt.dry_run,
          idempotentReplay: res.receipt.idempotent_replay,
          beforeRevision: res.receipt.previous_revision,
          afterRevision: res.receipt.revision,
          planHash: res.receipt.plan_hash,
          effectiveConfig: res.receipt.config,
        };
      } catch (err) {
        if (err instanceof ConfigAdapterError) throw normalizeConnectionsAdapterError(err);
        if (err instanceof ConfigExportSecretError) {
          throw connectionsValidationError(
            "SECRET_DETECTED",
            "Workspace export blocked because a raw secret was detected.",
          );
        }
        if (err instanceof ConfigV1ApplyError) {
          if (err.code === "REVISION_MISMATCH" || err.code === "PLAN_HASH_MISMATCH") {
            throw new ConfigAdapterError(
              "STALE_PLAN",
              "Config plan is stale and does not match the current workspace state.",
            );
          }
          if (err.code === "DESTRUCTIVE_NOT_AUTHORIZED") {
            throw new ConfigAdapterError(
              "DESTRUCTIVE_NOT_AUTHORIZED",
              "Destructive config apply requires an authorized person principal with explicit confirmation.",
            );
          }
          if (err.code === "IDEMPOTENCY_CONFLICT") {
            throw new ConfigAdapterError(
              "IDEMPOTENCY_CONFLICT",
              "Idempotency key was already used with a different configuration apply payload.",
            );
          }
        }
        throw err;
      }
    },
  };
}
