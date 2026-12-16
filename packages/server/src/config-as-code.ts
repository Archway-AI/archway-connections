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
  validateJourneyGraph,
} from "@archwayai/connections-cdp";
import type { AudienceIR, JourneyGraph } from "@archwayai/connections-cdp";
import {
  buildAndroidAssetLinks,
  buildAppleAppSiteAssociation,
  validateSafeLinkUrl,
} from "@archwayai/connections-links";
import {
  computeConnectionsConfigDigest,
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
import { and, eq, sql } from "drizzle-orm";
import { planWorkspaceAudiences } from "./cdp/audience-plan.ts";
import type { SavedAudienceRow } from "./cdp/audience-plan.ts";
import { TraitDefinitionError, TraitDefinitionSchema, upsertTrait } from "./cdp/computed-traits.ts";
import { loadDataGraph, materializerLockKey, validateDataGraph, validateDataGraphStorage } from "./cdp/data-graph.ts";
import { loadPolicy } from "./cdp/idr.ts";
import { listTrackingPlans, putTrackingPlan } from "./contracts/plans.ts";
import { parseTrackingPlan } from "./contracts/rules.ts";
import { destinations, linkDomainConfigs, retlSyncs, sources } from "./db/schema.ts";
import type { Deps } from "./deps.ts";
import { inTransaction, nowOf } from "./deps.ts";
import { canonicalUuid } from "./lifecycle.ts";
import { canonicalJson } from "./retl/runner.ts";
import { errorFacts } from "./safe-error.ts";
import { newWriteKey, seal } from "./secrets.ts";
import { isWebhookProvider } from "./sources/providers.ts";

const LINKS_SYSTEM_SOURCE_NAME = "__archway_links_system";
const PLACEHOLDER_UUID = "00000000-0000-4000-8000-000000000001";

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

export async function exportWorkspaceConfig(
  deps: Deps,
  workspaceId: string,
): Promise<ConnectionsConfigExportResult> {
  const [sourceRows, destRows, planRows, retlRows, linkRows] = await Promise.all([
    deps.db.select().from(sources).where(eq(sources.workspaceId, workspaceId)),
    deps.db.select().from(destinations).where(eq(destinations.workspaceId, workspaceId)),
    listTrackingPlans(deps, workspaceId),
    deps.db.select().from(retlSyncs).where(eq(retlSyncs.workspaceId, workspaceId)),
    deps.db.select().from(linkDomainConfigs).where(eq(linkDomainConfigs.workspaceId, workspaceId)).limit(1),
  ]);

  const exportedSources: ConnectionsWorkspaceConfig["sources"] = [];
  for (const s of sourceRows) {
    if (s.kind === "reverse_etl" || s.name === LINKS_SYSTEM_SOURCE_NAME) continue;
    exportedSources.push({
      kind: s.kind,
      name: s.name,
      defaultConsentScope: s.defaultConsentScope,
      environment: s.environment,
      rateLimitPerMinute: s.rateLimitPerMinute,
      disabled: s.disabledAt !== null,
      observedKeyPrefix: s.keyPrefix,
    });
  }

  const exportedDestinations: ConnectionsWorkspaceConfig["destinations"] = destRows.map((d) => ({
    type: d.type,
    name: d.name,
    enabled: d.enabled,
    config: d.config,
    eventFilter: d.eventFilter,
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
    rules: p.rules as ConnectionsWorkspaceConfig["trackingPlans"][number]["rules"],
  }));

  const exportedRetl: ConnectionsWorkspaceConfig["retlSyncs"] = retlRows.map((r) => ({
    name: r.name,
    enabled: r.enabled,
    driver: r.driver,
    connectionRef: r.connectionRef,
    querySql: r.querySql,
    primaryKeyColumn: r.primaryKeyColumn,
    eventName: r.eventName,
    eventType: r.eventType,
    syncMode: r.syncMode,
    removedEventName: r.removedEventName,
    columnMapping: r.columnMapping,
    defaultConsentScope: r.defaultConsentScope,
    scheduleMinutes: r.scheduleMinutes,
    observedLastRunStatus: r.lastRunStatus,
  }));

  const ld = linkRows[0];
  const exportedLinkDomain: ConnectionsWorkspaceConfig["linkDomain"] = ld
    ? {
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
        observedDomainVerified: ld.domainVerifiedAt !== null,
      }
    : null;

  let exportedCdp: ConnectionsWorkspaceConfig["cdp"] | undefined;
  const journeyStatusByName = new Map<string, "draft" | "active" | "paused" | "archived">();

  if (deps.cdpEnabled) {
    const [policy, graphSnapshot, traitsRes, audRes, journeyRes] = await Promise.all([
      loadPolicy(deps, workspaceId),
      loadDataGraph(deps.db, workspaceId, false),
      deps.db.execute<{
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
      }>(sql`
        SELECT key, name, source_kind, event_name, entity_name, property_path, aggregation, "window", filter_json, enabled
        FROM cdp_computed_traits
        WHERE workspace_id = ${workspaceId}::uuid
        ORDER BY key
      `),
      deps.db.execute<{
        name: string;
        ir_json: Record<string, unknown>;
        holdout_pct: number;
        holdout_salt: string | null;
      }>(sql`
        SELECT name, ir_json, holdout_pct, holdout_salt
        FROM cdp_audiences
        WHERE workspace_id = ${workspaceId}::uuid
        ORDER BY name
      `),
      deps.db.execute<{
        name: string;
        status: "draft" | "active" | "paused" | "archived";
        graph_json: Record<string, unknown> | null;
      }>(sql`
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
      `),
    ]);

    const exportedJourneys: NonNullable<ConnectionsWorkspaceConfig["cdp"]>["journeys"] = [];
    for (const j of journeyRes.rows) {
      if (!j.graph_json) continue;
      journeyStatusByName.set(j.name, j.status);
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
      computedTraits: traitsRes.rows.map((t) => ({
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
      audiences: audRes.rows.map((a) => ({
        name: a.name,
        ir: a.ir_json,
        holdoutPct: Number(a.holdout_pct ?? 0),
        holdoutSalt: a.holdout_salt,
      })),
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

  const sourcePrefixByName = new Map(exportedSources.map((s) => [s.name, s.observedKeyPrefix ?? null]));
  const destMetaByName = new Map(
    exportedDestinations.map((d) => [
      d.name,
      { observedNeedsReauth: d.observedNeedsReauth, observedPausedReason: d.observedPausedReason },
    ]),
  );
  const retlStatusByName = new Map(exportedRetl.map((r) => [r.name, r.observedLastRunStatus ?? null]));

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
    config: configWithObserved,
    digest: computeConnectionsConfigDigest(normalized),
    cdp_enabled: Boolean(deps.cdpEnabled),
  };
}

export async function validateWorkspaceConfigForServer(
  deps: Deps,
  raw: unknown,
): Promise<ServerConfigValidationResult> {
  const offline = validateConnectionsConfig(raw);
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

  if (normalized.linkDomain) {
    const ld = normalized.linkDomain;
    if (ld.iosAppStoreUrl !== null) {
      const check = validateSafeLinkUrl(ld.iosAppStoreUrl);
      if (!check.ok) {
        issues.push({
          path: "linkDomain.iosAppStoreUrl",
          severity: "error",
          code: check.error,
          message: `Invalid iosAppStoreUrl: ${check.error}`,
        });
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
  }

  let normalizedCdp: ConnectionsWorkspaceConfig["cdp"] | undefined;
  if (normalized.cdp) {
    if (normalized.cdp.dataGraph) {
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
      }
    }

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
      }
    }

    const normalizedAudiences: NonNullable<ConnectionsWorkspaceConfig["cdp"]>["audiences"] = [];
    for (const aud of normalized.cdp.audiences) {
      const candidate = { ...aud.ir, workspaceId: PLACEHOLDER_UUID };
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
    ...(normalizedCdp ? { cdp: normalizedCdp } : {}),
  });

  return {
    ok: true,
    normalized: serverNormalized,
    validation: {
      valid: true,
      normalized: serverNormalized,
      digest: computeConnectionsConfigDigest(serverNormalized),
      issues,
    },
  };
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
  const checked = await validateWorkspaceConfigForServer(deps, desiredRaw);
  if (!checked.ok) return checked;
  const { config: current } = await exportWorkspaceConfig(deps, workspaceId);
  const diff = diffConnectionsConfigs(current, checked.normalized);
  return { ok: true, diff, validation: checked.validation, normalized: checked.normalized };
}

/** Applies a validated declarative Connections config idempotently; never exposes raw secrets, never forges link domain verification, and never auto-activates new journeys or mutates active journey versions. */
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
  const diffed = await diffWorkspaceConfig(deps, workspaceId, desiredRaw);
  if (!diffed.ok) return diffed;
  const desired = diffed.normalized;
  const warnings = [...diffed.diff.warnings];

  if (options.dryRun === true) {
    return {
      ok: true,
      result: {
        applied: false,
        dryRun: true,
        beforeDigest: diffed.diff.currentDigest,
        afterDigest: diffed.diff.currentDigest,
        diff: diffed.diff,
        appliedCounts: {},
        warnings,
      },
    };
  }

  const now = nowOf(deps);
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
    cdpAudiences: 0,
    cdpJourneys: 0,
  };

  const existingSources = new Map(
    (await deps.db.select().from(sources).where(eq(sources.workspaceId, workspaceId))).map((s) => [s.name, s]),
  );
  for (const src of desired.sources) {
    const action = actionByKey.get(`sources:${src.name}`);
    if (action === "create") {
      if (isWebhookProvider(src.kind)) {
        warnings.push(
          `sources.${src.name}: webhook source (${src.kind}) requires initial provisioning via POST /sources with hmac_secret`,
        );
        continue;
      }
      const key = src.kind === "http" || src.kind === "pixel" ? newWriteKey() : null;
      const hmac = src.kind === "engine" ? newWriteKey().key : null;
      const sealed = hmac ? seal(hmac, deps.secretKey) : null;
      await deps.db.insert(sources).values({
        id: randomUUID(),
        workspaceId,
        kind: src.kind,
        name: src.name,
        keyPrefix: key?.prefix ?? null,
        keyHash: key?.hash ?? null,
        hmacSecretSealed: sealed,
        defaultConsentScope: src.defaultConsentScope,
        environment: src.environment,
        rateLimitPerMinute: src.rateLimitPerMinute,
        disabledAt: src.disabled ? now : null,
      });
      appliedCounts.sources! += 1;
    } else if (action === "update") {
      const existing = existingSources.get(src.name);
      if (existing) {
        if (existing.kind !== src.kind) {
          warnings.push(`sources.${src.name}: cannot change source kind from "${existing.kind}" to "${src.kind}" in place`);
          continue;
        }
        await deps.db
          .update(sources)
          .set({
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

  const existingDests = new Map(
    (await deps.db.select().from(destinations).where(eq(destinations.workspaceId, workspaceId))).map((d) => [d.name, d]),
  );
  for (const dest of desired.destinations) {
    const action = actionByKey.get(`destinations:${dest.name}`);
    if (action !== "create" && action !== "update") continue;
    const adapter = adapterOf(deps, dest.type)!;
    const parsedConfig = adapter.configSchema.parse(dest.config) as Record<string, unknown>;
    if (action === "create") {
      await deps.db.insert(destinations).values({
        workspaceId,
        type: dest.type,
        name: dest.name,
        enabled: dest.enabled,
        config: parsedConfig,
        eventFilter: dest.eventFilter,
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
      const existing = existingDests.get(dest.name);
      if (existing) {
        if (existing.type !== dest.type) {
          warnings.push(`destinations.${dest.name}: cannot change destination type from "${existing.type}" to "${dest.type}" in place`);
          continue;
        }
        const credChanged = existing.credentialRef !== dest.credentialRef;
        await deps.db
          .update(destinations)
          .set({
            enabled: dest.enabled,
            config: parsedConfig,
            eventFilter: dest.eventFilter,
            consentCategory: dest.consentCategory,
            testMode: dest.testMode,
            credentialRef: dest.credentialRef,
            retryWindowHours: dest.retryWindowHours,
            maxConcurrency: dest.maxConcurrency,
            requestsPerSecond: dest.requestsPerSecond,
            ...(credChanged ? { needsReauthAt: null } : {}),
            updatedAt: now,
          })
          .where(and(eq(destinations.id, existing.id), eq(destinations.workspaceId, workspaceId)));
        appliedCounts.destinations! += 1;
      }
    }
  }

  const orderedPlans = [...desired.trackingPlans].sort((a, b) =>
    a.status === "active" && b.status !== "active" ? 1 : a.status !== "active" && b.status === "active" ? -1 : a.name.localeCompare(b.name),
  );
  for (const plan of orderedPlans) {
    const action = actionByKey.get(`trackingPlans:${plan.name}`);
    if (action !== "create" && action !== "update") continue;
    const parsed = parseTrackingPlan({
      name: plan.name,
      status: plan.status,
      enforcement_mode: plan.enforcementMode,
      rules: plan.rules,
    });
    if (!parsed) {
      warnings.push(`trackingPlans.${plan.name}: skipped invalid tracking plan`);
      continue;
    }
    const saved = await putTrackingPlan(deps, workspaceId, parsed);
    if (saved) {
      appliedCounts.trackingPlans! += 1;
    } else {
      warnings.push(`trackingPlans.${plan.name}: workspace tracking plan limit reached`);
    }
  }

  const existingRetl = new Map(
    (await deps.db.select().from(retlSyncs).where(eq(retlSyncs.workspaceId, workspaceId))).map((r) => [r.name, r]),
  );
  for (const sync of desired.retlSyncs) {
    const action = actionByKey.get(`retlSyncs:${sync.name}`);
    if (action === "create") {
      await inTransaction(deps, async (tx) => {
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
      });
      appliedCounts.retlSyncs! += 1;
    } else if (action === "update") {
      const existing = existingRetl.get(sync.name);
      if (existing) {
        await inTransaction(deps, async (tx) => {
          await tx.db
            .update(sources)
            .set({ defaultConsentScope: sync.defaultConsentScope })
            .where(eq(sources.id, existing.sourceId));
          await tx.db
            .update(retlSyncs)
            .set({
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
        });
        appliedCounts.retlSyncs! += 1;
      }
    }
  }

  const linkAction = actionByKey.get("linkDomain:workspace");
  if (desired.linkDomain && (linkAction === "create" || linkAction === "update")) {
    const ld = desired.linkDomain;
    const [existingLink] = await deps.db
      .select()
      .from(linkDomainConfigs)
      .where(eq(linkDomainConfigs.workspaceId, workspaceId))
      .limit(1);
    const sameDomain = existingLink !== undefined && existingLink.customDomain === ld.customDomain;
    try {
      await deps.db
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
            domainVerifiedAt: sameDomain ? existingLink.domainVerifiedAt : null,
            updatedAt: now,
          },
        });
      appliedCounts.linkDomain! += 1;
    } catch (err) {
      const code = errorFacts(err).code ?? errorFacts(err).cause_code;
      if (code === "23505") {
        warnings.push(`linkDomain.workspace: customDomain "${ld.customDomain}" is already claimed by another workspace`);
      } else {
        throw err;
      }
    }
  }

  if (deps.cdpEnabled && desired.cdp) {
    if (desired.cdp.idrPolicy && actionByKey.get("cdp.idrPolicy:workspace") === "update") {
      const p = desired.cdp.idrPolicy;
      await inTransaction(deps, async (tx) => {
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
      });
      appliedCounts.cdpIdrPolicy! += 1;
    }

    if (desired.cdp.dataGraph !== undefined && actionByKey.get("cdp.dataGraph:workspace") === "update") {
      const targetGraph = desired.cdp.dataGraph === null
        ? DEFAULT_COMMERCE_SCHEMA_GRAPH
        : validateDataGraph(desired.cdp.dataGraph);
      const graphToSave =
        "success" in targetGraph ? (targetGraph.success ? targetGraph.graph : null) : targetGraph;
      if (graphToSave) {
        await inTransaction(deps, async (tx) => {
          await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${materializerLockKey(workspaceId)}, 0))`);
          const prev = await loadDataGraph(tx.db, workspaceId, false);
          const changed = canonicalJson(prev.graph) !== canonicalJson(graphToSave);
          await tx.db.execute(sql`
            INSERT INTO cdp_data_graphs (workspace_id, version, graph_json, updated_at, updated_by, audiences_ready)
            VALUES (${workspaceId}::uuid, 1, ${JSON.stringify(graphToSave)}::jsonb, ${nowIso}::timestamptz, 'config_apply', ${!changed})
            ON CONFLICT (workspace_id) DO UPDATE SET
              version = cdp_data_graphs.version + 1,
              graph_json = EXCLUDED.graph_json,
              updated_at = EXCLUDED.updated_at,
              updated_by = EXCLUDED.updated_by,
              audiences_ready = cdp_data_graphs.audiences_ready AND EXCLUDED.audiences_ready
          `);
          if (changed) {
            await tx.db.execute(sql`UPDATE cdp_computed_traits SET enabled = false, updated_at = now() WHERE workspace_id = ${workspaceId} AND enabled`);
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
          }
        });
        appliedCounts.cdpDataGraph! += 1;
      }
    }

    for (const trait of desired.cdp.computedTraits) {
      const action = actionByKey.get(`cdp.computedTraits:${trait.key}`);
      if (action !== "create" && action !== "update") continue;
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
        await upsertTrait(deps, workspaceId, parsed);
        appliedCounts.cdpComputedTraits! += 1;
      } catch (err) {
        if (err instanceof TraitDefinitionError) {
          warnings.push(`cdp.computedTraits.${trait.key}: skipped (${err.message})`);
        } else {
          throw err;
        }
      }
    }

    const existingAudiences = new Map(
      (
        await deps.db.execute<{ audience_id: string; name: string }>(sql`
          SELECT audience_id, name FROM cdp_audiences WHERE workspace_id = ${workspaceId}::uuid
        `)
      ).rows.map((r) => [r.name, canonicalUuid(r.audience_id)]),
    );
    for (const aud of desired.cdp.audiences) {
      const action = actionByKey.get(`cdp.audiences:${aud.name}`);
      if (action !== "create" && action !== "update") continue;
      const parsedIr = AudienceIRSchema.parse({ ...aud.ir, workspaceId }) as AudienceIR;
      const tier = classifyPortabilityTier(parsedIr);
      const audienceId = existingAudiences.get(aud.name) ?? canonicalUuid(randomUUID());
      try {
        await inTransaction(deps, async (tx) => {
          await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${materializerLockKey(workspaceId)}, 0))`);
          const { graph, version } = await loadDataGraph(tx.db, workspaceId);
          new PostgresWarehouseDriver().compileAudience(parsedIr, graph, {
            context: "internal_personalization",
            nowIso,
            reconcileConsentWithdrawals: true,
          });
          await tx.db.execute(sql`
            INSERT INTO cdp_audiences (workspace_id, audience_id, name, portability_tier, ir_json, holdout_pct, holdout_salt, created_at, updated_at)
            VALUES (${workspaceId}::uuid, ${audienceId}::uuid, ${aud.name}, ${tier}, ${JSON.stringify(parsedIr)}::jsonb,
              ${aud.holdoutPct}, ${aud.holdoutSalt}, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
            ON CONFLICT (workspace_id, audience_id) DO UPDATE SET
              name = EXCLUDED.name,
              portability_tier = EXCLUDED.portability_tier,
              ir_json = EXCLUDED.ir_json,
              holdout_pct = EXCLUDED.holdout_pct,
              holdout_salt = EXCLUDED.holdout_salt,
              updated_at = EXCLUDED.updated_at
          `);
          if (version > 0) {
            await tx.db.execute(sql`
              UPDATE cdp_data_graphs SET audiences_ready = false WHERE workspace_id = ${workspaceId}::uuid AND audiences_ready
            `);
          }
        });
        appliedCounts.cdpAudiences! += 1;
      } catch (err) {
        if (err instanceof AudienceCompileError) {
          warnings.push(`cdp.audiences.${aud.name}: skipped (${err.message})`);
        } else {
          throw err;
        }
      }
    }

    const existingJourneys = new Map(
      (
        await deps.db.execute<{ journey_id: string; name: string; status: string }>(sql`
          SELECT journey_id, name, status FROM journeys WHERE workspace_id = ${workspaceId}::uuid
        `)
      ).rows.map((r) => [r.name, { journeyId: canonicalUuid(r.journey_id), status: r.status }]),
    );
    for (const journey of desired.cdp.journeys) {
      const action = actionByKey.get(`cdp.journeys:${journey.name}`);
      if (action !== "create" && action !== "update") continue;
      await inTransaction(deps, async (tx) => {
        const existing = existingJourneys.get(journey.name);
        const journeyId = existing?.journeyId ?? canonicalUuid(randomUUID());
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
            UPDATE journeys SET active_version_id = ${versionId}::uuid, updated_at = ${nowIso}::timestamptz
            WHERE workspace_id = ${workspaceId}::uuid AND journey_id = ${journeyId}::uuid
          `);
        } else {
          await tx.db.execute(sql`
            UPDATE journeys SET updated_at = ${nowIso}::timestamptz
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
      });
      appliedCounts.cdpJourneys! += 1;
    }
  }

  const { digest: afterDigest } = await exportWorkspaceConfig(deps, workspaceId);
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
}
