import { randomUUID } from "node:crypto";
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
  assertNoRawSecretsInConfig,
  computeConnectionsConfigDigest,
  ConfigSecretRejectedError,
  CONNECTIONS_CONFIG_SCHEMA_VERSION,
  diffConnectionsConfigs,
  normalizeConnectionsConfig,
  validateConnectionsConfig,
} from "@archwayai/connections-sdk";
import type {
  ConnectionsConfigDiffResult,
  ConnectionsConfigValidationIssue,
  ConnectionsConfigValidationResult,
  ConnectionsWorkspaceConfig,
} from "@archwayai/connections-sdk";
import { and, eq, ne, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { preserveMoney, supportsMoney } from "./admin/destination-money.ts";
import {
  changeDestinations, checkPatch, checkRouteChange, destinationFilter, validateRouteOwnership, type Route,
} from "./admin/segment-bridge.ts";
import { planWorkspaceAudiences } from "./cdp/audience-plan.ts";
import type { SavedAudienceRow } from "./cdp/audience-plan.ts";
import { buildSource, TraitDefinitionError, TraitDefinitionSchema, upsertTrait } from "./cdp/computed-traits.ts";
import { loadDataGraph, materializerLockKey, readDataGraphRow, validateDataGraph, validateDataGraphStorage } from "./cdp/data-graph.ts";
import { listTrackingPlans, MAX_TRACKING_PLANS, putTrackingPlan } from "./contracts/plans.ts";
import { parseTrackingPlan } from "./contracts/rules.ts";
import { destinations, linkDomainConfigs, retlSyncs, sources } from "./db/schema.ts";
import type { trackingPlans } from "./db/schema.ts";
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
  return (await readWorkspaceConfig(deps, workspaceId, "export")).exported;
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
               retry_window_hours, max_concurrency, requests_per_second, needs_reauth_at, paused_reason
        FROM destinations WHERE workspace_id = ${workspaceId}::uuid
      ) r), '[]'::jsonb) AS destinations,
      coalesce((SELECT jsonb_agg(r) FROM (
        SELECT name, status, enforcement_mode, rules_json
        FROM tracking_plans WHERE workspace_id = ${workspaceId}::uuid
        ORDER BY updated_at DESC, id DESC LIMIT ${MAX_TRACKING_PLANS}
      ) r), '[]'::jsonb) AS tracking_plans,
      coalesce((SELECT jsonb_agg(r) FROM (
        SELECT source_id, name, enabled, driver, connection_ref, query_sql, primary_key_column, event_name,
               event_type, sync_mode, removed_event_name, column_mapping, default_consent_scope, schedule_minutes, last_run_status
        FROM retl_syncs WHERE workspace_id = ${workspaceId}::uuid
      ) r), '[]'::jsonb) AS retl_syncs,
      (SELECT row_to_json(ld) FROM (
        SELECT custom_domain, brand_name, apple_team_id, apple_bundle_ids, apple_app_clip_ids, apple_paths,
               ios_app_store_url, android_package_name, android_sha256_fingerprints, default_fallback_url, domain_verified_at
        FROM link_domain_configs WHERE workspace_id = ${workspaceId}::uuid LIMIT 1
      ) ld) AS link_domain
  `);
  const row = res.rows[0];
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
  const destRows = core.destinations.map((d) => ({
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
    const parsedCfg = adapter.configSchema.safeParse(dest.config);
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
    normalizedDestinations.push({
      ...dest,
      config: parsedCfg.data as Record<string, unknown>,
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
}

type ConfigDestination = ConnectionsWorkspaceConfig["destinations"][number];

function configuredFilter(dest: ConfigDestination, now: Date, sourceId: (name: string) => string, existing?: Route) {
  const { sourceNames, ...predicates } = dest.eventFilter;
  return destinationFilter(dest.type, dest.enabled, now, {
    ...predicates, source_ids: sourceNames?.map(sourceId),
  }, existing?.eventFilter);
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
  const checked = await validateWorkspaceConfigForServer(deps, desiredRaw, workspaceId);
  if (!checked.ok) return checked;
  const { exported: { config: current }, available, unbound, destRows } = await readWorkspaceConfig(deps, workspaceId, "plan", checked.cdpSnapshot);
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
  return { ok: true, diff, validation: { ...checked.validation, normalized, digest: diff.desiredDigest }, normalized };
}

/** Applies a validated declarative Connections config idempotently in one serialized workspace transaction; never fabricates/exposes raw secrets, never forges link domain verification, and never auto-activates new journeys or mutates active journey versions. */
export async function applyWorkspaceConfig(
  deps: Deps,
  workspaceId: string,
  desiredRaw: unknown,
  options: { readonly dryRun?: boolean } = {},
): Promise<
  | { readonly ok: true; readonly result: ConnectionsConfigApplyResult }
  | { readonly ok: false; readonly cdpDisabled: true }
  | { readonly ok: false; readonly cdpDisabled: false; readonly validation: ConnectionsConfigValidationResult }
> {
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
              updatedAt: now,
            })
            .where(and(eq(retlSyncs.id, existing.id), eq(retlSyncs.workspaceId, workspaceId)));
          appliedCounts.retlSyncs! += 1;
        }
      }
    }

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
      const parsedConfig = adapter.configSchema.parse(dest.config) as Record<string, unknown>;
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
          await tx.db.execute(sql`
            INSERT INTO cdp_data_graphs (workspace_id, version, graph_json, updated_at, updated_by, audiences_ready)
            VALUES (${workspaceId}::uuid, 1, ${JSON.stringify(graphCheck.graph)}::jsonb, ${nowIso}::timestamptz, 'config_apply', ${!dataGraphChanged})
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

      await applyCdpAssets(tx, workspaceId, desired.cdp, { actionByKey, nowIso, warnings, appliedCounts });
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
}

type AssetChanges = {
  createOnly?: boolean;
  actionByKey: ReadonlyMap<string, "create" | "update" | "unchanged">;
  nowIso: string;
  warnings: string[];
  appliedCounts: Record<string, number>;
};

export async function applyCdpAssets(
  tx: Deps,
  workspaceId: string,
  cdp: NonNullable<ConnectionsWorkspaceConfig["cdp"]>,
  { actionByKey, nowIso, warnings, appliedCounts, createOnly }: AssetChanges,
) {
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

    await tx.db.execute(sql`
      INSERT INTO journey_versions (workspace_id, version_id, journey_id, version_num, graph_json, exit_rules, actor_kind, actor_id, published_at)
      VALUES (${workspaceId}::uuid, ${versionId}::uuid, ${journeyId}::uuid, ${nextVersionNum},
        ${JSON.stringify(boundGraph)}::jsonb, ${JSON.stringify(boundGraph.exitRules)}::jsonb, 'system', 'config_apply',
        ${!existing || existing.status === "draft" ? nowIso : null}::timestamptz)
    `);

    for (const node of boundGraph.nodes) {
      await tx.db.execute(sql`
        INSERT INTO journey_node_status (workspace_id, journey_id, node_id, status, updated_at)
        VALUES (${workspaceId}::uuid, ${journeyId}::uuid, ${node.id}, 'draft', ${nowIso}::timestamptz)
        ON CONFLICT (workspace_id, journey_id, node_id) DO NOTHING
      `);
    }
    appliedCounts.cdpJourneys! += 1;
  }
}
