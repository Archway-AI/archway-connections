import { createHmac, randomUUID } from "node:crypto";
import {
  journeyDataView,
  selectJourneyBranch,
  isJourneyCorrelationState,
  isSafeJourneyWebhookUrl,
  JourneyGraphSchema,
  journeyWebhookRetryDelaySec,
  pickRandomSplitArm,
  PostgresJourneyRunner,
  WEBHOOK_MAX_ATTEMPTS,
} from "@archwayai/connections-cdp";
import type {
  ChannelActionPort,
  ClaimedJourneyRun,
  ColumnAccessContext,
  FrequencyCapPolicy,
  JourneyGraph,
  JourneyNode,
  JourneyNodeStatus,
  JourneyRunStatus,
} from "@archwayai/connections-cdp";
import { createPinnedFetch, resolvePublicDns } from "@archwayai/connections-sdk";
import type { ResolvedAddress } from "@archwayai/connections-sdk";
import { sql } from "drizzle-orm";
import { runWithSystemScope, runWithWorkspaceScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import {
  acquireErasureLocks,
  canonicalUuid,
  erasureGuardsForKeys,
  erasureHashOf,
  findErasureTombstones,
  isProfileTombstoned,
  profileLockKey,
} from "../lifecycle.ts";
import { resolveShadowFence, sendShadowSinkSummary } from "../shadow-fence.ts";
import { deterministicInAppMessageId } from "./campaigns-channel-port.ts";
import { loadDataGraph } from "./data-graph.ts";
import { resolveJourneyObjectTrigger } from "./journey-enroll.ts";
import {
  evaluateProfileFrequencyCap,
  loadWorkspaceFrequencyCapPolicy,
  mapJourneyChannelToCapChannel,
  releaseFrequencyCapReservation,
  reserveFrequencyCapSend,
} from "./frequency-cap-runtime.ts";

const MAX_NODES_PER_CLAIM = 32;
const MAX_TOTAL_NODES_PER_RUN = 250;
const DEFAULT_CONCURRENCY = 16;
const HOLD_REF = "__hold_ref:";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type DataGraphSnapshot = Awaited<ReturnType<typeof loadDataGraph>>;

interface ParsedJourneyVersion {
  readonly graph: JourneyGraph;
  readonly nodeMap: Map<string, JourneyNode>;
}

interface PrefetchedProfile {
  readonly attributes: Record<string, unknown>;
  readonly traitsCache: Record<string, unknown>;
  readonly suppressedAt: Date | string | null;
}

type HoldEvent = { event_id: string; event_name: string; profile_id: string; properties: Record<string, unknown> };

interface WorkspaceCyclePrefetch {
  readonly holdEvents: Map<string, HoldEvent>;
  readonly versions: Map<string, ParsedJourneyVersion>;
  readonly nodeStatusesByJourney: Map<string, Map<string, JourneyNodeStatus>>;
  readonly profiles: Map<string, PrefetchedProfile>;
  readonly tombstonedProfiles: Set<string>;
  readonly dataGraph:
    | { readonly ok: true; readonly value: DataGraphSnapshot }
    | { readonly ok: false; readonly error: unknown };
  /** `null` when the workspace has no policy. A policy that fails to load fails each send that needs it, not the whole cycle. */
  readonly frequencyCapPolicy:
    | { readonly ok: true; readonly value: FrequencyCapPolicy | null }
    | { readonly ok: false; readonly error: unknown };
}

interface PendingStepRow {
  readonly workspaceId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly outcome: string;
  readonly detailJson: string;
  readonly executedAt: string;
}

interface PendingTerminalUpdate {
  readonly workspaceId: string;
  readonly runId: string;
  readonly claimToken: string;
  readonly nextNodeId: string;
  readonly nextStatus: "completed" | "exited" | "failed";
  readonly countOnlyIfUpdated: boolean;
}

interface RunExecutionResult {
  readonly steps: PendingStepRow[];
  readonly terminalUpdate: PendingTerminalUpdate | null;
  readonly waiting: number;
  readonly deferred: number;
  readonly messagesSent: number;
}

async function resolveSafePublicWebhookTarget(
  rawUrl: string,
): Promise<{ readonly url: URL; readonly addresses: readonly ResolvedAddress[] } | null> {
  if (!isSafeJourneyWebhookUrl(rawUrl)) return null;
  const url = new URL(rawUrl);
  const resolved = await resolvePublicDns(url.hostname);
  return resolved.ok ? { url, addresses: resolved.addresses } : null;
}

export interface JourneyWorkerCycleSummary {
  readonly claimed: number;
  readonly completed: number;
  readonly waiting: number;
  readonly deferred: number;
  readonly exited: number;
  readonly failed: number;
  readonly messagesSent: number;
  readonly retractionsRetried: number;
}

/** Retry-After in seconds, from either form the header allows. */
function retryAfterSeconds(header: string | null, now: Date): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - now.getTime()) / 1000));
}

function profileTombstoneHashes(canonicalProfileId: string): [string, string] {
  return [erasureHashOf(`profile:${canonicalProfileId}`), erasureHashOf(`uid:${canonicalProfileId}`)];
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= items.length) return;
        results[idx] = await worker(items[idx]!, idx);
      }
    }),
  );
  return results;
}

async function insertJourneyRunSteps(db: Db, rows: readonly PendingStepRow[]): Promise<void> {
  if (rows.length === 0) return;
  await db.execute(
    sql`INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
        SELECT t.workspace_id, t.run_id, t.node_id, t.outcome, t.detail, t.executed_at
        FROM unnest(
          ${sql.param(rows.map((r) => r.workspaceId))}::uuid[],
          ${sql.param(rows.map((r) => r.runId))}::uuid[],
          ${sql.param(rows.map((r) => r.nodeId))}::text[],
          ${sql.param(rows.map((r) => r.outcome))}::text[],
          ${sql.param(rows.map((r) => r.detailJson))}::jsonb[],
          ${sql.param(rows.map((r) => r.executedAt))}::timestamptz[]
        ) WITH ORDINALITY AS t(workspace_id, run_id, node_id, outcome, detail, executed_at, ord)
        WHERE EXISTS (
          SELECT 1 FROM journey_runs r
          WHERE r.workspace_id = t.workspace_id AND r.run_id = t.run_id
        )
        ORDER BY t.ord`,
  );
}

async function flushTerminalUpdates(
  db: Db,
  updates: readonly PendingTerminalUpdate[],
  nowIso: string,
): Promise<{ readonly completed: number; readonly exited: number; readonly failed: number }> {
  if (updates.length === 0) return { completed: 0, exited: 0, failed: 0 };
  const res = await db.execute<{ workspace_id: string; run_id: string; status: JourneyRunStatus }>(
    sql`WITH input_rows AS (
          SELECT workspace_id, run_id, claim_token, next_node_id, next_status
          FROM unnest(
            ${sql.param(updates.map((u) => u.workspaceId))}::uuid[],
            ${sql.param(updates.map((u) => u.runId))}::uuid[],
            ${sql.param(updates.map((u) => u.claimToken))}::text[],
            ${sql.param(updates.map((u) => u.nextNodeId))}::text[],
            ${sql.param(updates.map((u) => u.nextStatus))}::text[]
          ) AS t(workspace_id, run_id, claim_token, next_node_id, next_status)
        ),
        updated AS (
          UPDATE journey_runs r
          SET current_node_id = i.next_node_id,
              status = i.next_status,
              next_wake_at = NULL,
              lease_owner = NULL,
              lease_expires_at = NULL,
              updated_at = ${nowIso}::timestamptz
          FROM input_rows i
          WHERE r.workspace_id = i.workspace_id
            AND r.run_id = i.run_id
            AND r.status = 'running'
            AND r.lease_owner = i.claim_token
          RETURNING r.workspace_id, r.run_id, r.status
        ),
        cleared_subs AS (
          DELETE FROM journey_exit_subscriptions s
          USING updated u
          WHERE s.workspace_id = u.workspace_id
            AND s.run_id = u.run_id
            AND u.status IN ('completed', 'exited', 'failed')
          RETURNING s.run_id
        )
        SELECT workspace_id, run_id, status FROM updated`,
  );

  const committed = new Map<string, JourneyRunStatus>(
    res.rows.map((r) => [`${r.workspace_id}:${r.run_id}`, r.status]),
  );
  let completed = 0;
  let exited = 0;
  let failed = 0;
  for (const u of updates) {
    const status = committed.get(`${u.workspaceId}:${u.runId}`);
    if (status === "completed") completed += 1;
    else if (status === "exited") exited += 1;
    else if (status === "failed" || (!status && !u.countOnlyIfUpdated && u.nextStatus === "failed")) failed += 1;
  }
  return { completed, exited, failed };
}

async function prefetchWorkspaces(
  db: Db,
  claimed: readonly ClaimedJourneyRun[],
  concurrency: number,
): Promise<Map<string, WorkspaceCyclePrefetch>> {
  const byWorkspace = new Map<
    string,
    { versionIds: Set<string>; journeyIds: Set<string>; profileIds: Set<string>; eventIds: Set<string> }
  >();
  for (const item of claimed) {
    let bucket = byWorkspace.get(item.workspaceId);
    if (!bucket) {
      bucket = { versionIds: new Set(), journeyIds: new Set(), profileIds: new Set(), eventIds: new Set() };
      byWorkspace.set(item.workspaceId, bucket);
    }
    bucket.versionIds.add(item.journeyVersionId);
    bucket.journeyIds.add(item.journeyId);
    bucket.profileIds.add(canonicalUuid(item.profileId));
    for (const [key, id] of Object.entries(item.contextVars)) {
      if ((key === "__hold_event_id" || key.startsWith(HOLD_REF)) && typeof id === "string") bucket.eventIds.add(id);
    }
  }

  const entries = [...byWorkspace.entries()];
  const prefetched = await mapWithConcurrency(entries, concurrency, async ([workspaceId, keys]) =>
    runWithWorkspaceScope(workspaceId, async () => {
      const versionIds = [...keys.versionIds];
      const journeyIds = [...keys.journeyIds];
      const profileIds = [...keys.profileIds];
      const tombstoneHashes: string[] = [];
      for (const pid of profileIds) {
        const [h1, h2] = profileTombstoneHashes(pid);
        tombstoneHashes.push(h1, h2);
      }

      const [verRes, statusRes, profRes, eventRes, tombstoneHits, dataGraph, frequencyCapPolicy] = await Promise.all([
        db.execute<{ version_id: string; graph_json: unknown }>(
          sql`SELECT version_id, graph_json FROM journey_versions
              WHERE workspace_id = ${workspaceId}::uuid AND version_id = ANY(${sql.param(versionIds)}::uuid[])`,
        ),
        db.execute<{ journey_id: string; node_id: string; status: JourneyNodeStatus }>(
          sql`SELECT journey_id, node_id, status FROM journey_node_status
              WHERE workspace_id = ${workspaceId}::uuid AND journey_id = ANY(${sql.param(journeyIds)}::uuid[])`,
        ),
        db.execute<{
          profile_id: string;
          attributes: Record<string, unknown>;
          traits_cache: Record<string, unknown>;
          suppressed_at: Date | string | null;
        }>(
          sql`SELECT profile_id, attributes, traits_cache, suppressed_at FROM cdp_profiles
              WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${sql.param(profileIds)}::uuid[])`,
        ),
        keys.eventIds.size
          ? db.execute<HoldEvent>(sql`SELECT event_id, event_name, profile_id, properties FROM cdp_events
                WHERE workspace_id = ${workspaceId}::uuid AND event_id = ANY(${sql.param([...keys.eventIds])}::text[])
                  AND profile_id = ANY(${sql.param(profileIds)}::uuid[])`)
          : { rows: [] },
        findErasureTombstones(db, workspaceId, tombstoneHashes),
        loadDataGraph(db, workspaceId).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
        loadWorkspaceFrequencyCapPolicy(db, workspaceId).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
      ]);

      const versions = new Map<string, ParsedJourneyVersion>();
      for (const row of verRes.rows) {
        const parsed = JourneyGraphSchema.safeParse(row.graph_json);
        if (parsed.success) {
          versions.set(row.version_id, {
            graph: parsed.data,
            nodeMap: new Map<string, JourneyNode>(parsed.data.nodes.map((n) => [n.id, n])),
          });
        }
      }

      const nodeStatusesByJourney = new Map<string, Map<string, JourneyNodeStatus>>();
      for (const row of statusRes.rows) {
        let map = nodeStatusesByJourney.get(row.journey_id);
        if (!map) {
          map = new Map<string, JourneyNodeStatus>();
          nodeStatusesByJourney.set(row.journey_id, map);
        }
        map.set(row.node_id, row.status);
      }

      const profiles = new Map<string, PrefetchedProfile>();
      for (const row of profRes.rows) {
        profiles.set(canonicalUuid(row.profile_id), {
          attributes: row.attributes ?? {},
          traitsCache: row.traits_cache ?? {},
          suppressedAt: row.suppressed_at,
        });
      }

      const holdEvents = new Map(eventRes.rows.map(row => [row.event_id, row]));
      const tombstonedProfiles = new Set<string>();
      for (const pid of profileIds) {
        const [h1, h2] = profileTombstoneHashes(pid);
        if (tombstoneHits.has(h1) || tombstoneHits.has(h2)) {
          tombstonedProfiles.add(pid);
        }
      }

      return [
        workspaceId,
        { versions, nodeStatusesByJourney, profiles, holdEvents, tombstonedProfiles, dataGraph, frequencyCapPolicy },
      ] as const;
    }),
  );

  return new Map(prefetched);
}

export async function runJourneyWorkerCycle(
  deps: Deps,
  options: {
    readonly workerId: string;
    readonly channelPort: ChannelActionPort;
    readonly limit?: number;
    readonly leaseSec?: number;
    readonly deferRetrySec?: number;
    readonly concurrency?: number;
  },
): Promise<JourneyWorkerCycleSummary> {
  if (!deps.cdpEnabled) {
    return { claimed: 0, completed: 0, waiting: 0, deferred: 0, exited: 0, failed: 0, messagesSent: 0, retractionsRetried: 0 };
  }
  const pgClient = (deps.db as unknown as { $client: ConstructorParameters<typeof PostgresJourneyRunner>[0]["sql"] }).$client;
  const runner = new PostgresJourneyRunner({
    sql: pgClient,
    channelPort: options.channelPort,
    now: () => nowOf(deps),
  });

  const leaseSec = Math.max(15, options.leaseSec ?? 60);
  const deferRetrySec = Math.max(10, options.deferRetrySec ?? 60);
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY));
  const claimed = await runner.claimDueBatch(options.workerId, options.limit ?? 25, leaseSec);

  let completed = 0;
  let waiting = 0;
  let deferred = 0;
  let exited = 0;
  let failed = 0;
  let messagesSent = 0;

  if (claimed.length > 0) {
    const workspacePrefetch = await prefetchWorkspaces(deps.db, claimed, concurrency);

    const processRun = async (item: ClaimedJourneyRun): Promise<RunExecutionResult> => {
      const now = nowOf(deps);
      const nowIso = now.toISOString();
      const canonicalProfileId = canonicalUuid(item.profileId);
      const profileHashes = profileTombstoneHashes(canonicalProfileId);
      const pendingSteps: PendingStepRow[] = [];
      let runWaiting = 0;
      let runDeferred = 0;
      let runMessagesSent = 0;
      let terminalUpdate: PendingTerminalUpdate | null = null;
      let leaseExpiresAtMs = Date.parse(item.leaseExpiresAt);
      let hasCalledExternal = false;

      const makeTerminal = (
        nextNodeId: string,
        nextStatus: "completed" | "exited" | "failed",
        countOnlyIfUpdated: boolean,
      ): PendingTerminalUpdate => ({
        workspaceId: item.workspaceId,
        runId: item.runId,
        claimToken: item.claimToken,
        nextNodeId,
        nextStatus,
        countOnlyIfUpdated,
      });

      const logStep = (nodeId: string, outcome: string, detail: Record<string, unknown> = {}) => {
        pendingSteps.push({
          workspaceId: item.workspaceId,
          runId: item.runId,
          nodeId,
          outcome,
          detailJson: JSON.stringify(detail),
          executedAt: nowIso,
        });
      };

      const verifyBeforeExternalAction = async (): Promise<"ok" | "erased" | "lost_lease" | "suppressed"> => {
        const leaseNow = nowOf(deps);
        const remainingMs = leaseExpiresAtMs - leaseNow.getTime();
        const shouldRenew = !Number.isFinite(remainingMs) || remainingMs <= leaseSec * 500 || hasCalledExternal;

        if (!shouldRenew) {
          const res = await deps.db.execute<{ tombstoned: boolean; suppressed: boolean | null; owns_lease: boolean }>(
            sql`SELECT
                  EXISTS (
                    SELECT 1 FROM privacy_erasure_tombstones
                    WHERE workspace_id = ${item.workspaceId}::uuid
                      AND person_key_hash = ANY(${sql.param(profileHashes)}::text[])
                  ) AS tombstoned,
                  (
                    SELECT suppressed_at IS NOT NULL
                    FROM cdp_profiles
                    WHERE workspace_id = ${item.workspaceId}::uuid
                      AND profile_id = ${canonicalProfileId}::uuid
                    LIMIT 1
                  ) AS suppressed,
                  EXISTS (
                    SELECT 1 FROM journey_runs
                    WHERE workspace_id = ${item.workspaceId}::uuid
                      AND run_id = ${item.runId}::uuid
                      AND lease_owner = ${item.claimToken}
                      AND status = 'running'
                  ) AS owns_lease`,
          );
          const row = res.rows[0];
          if (!row || row.tombstoned) return "erased";
          if (!row.owns_lease) return "lost_lease";
          if (row.suppressed !== false) return "suppressed";
          return "ok";
        }

        const nextLeaseMs = leaseNow.getTime() + leaseSec * 1000;
        const nextLeaseIso = new Date(nextLeaseMs).toISOString();
        const res = await deps.db.execute<{ tombstoned: boolean; suppressed: boolean | null; owns_lease: boolean }>(
          sql`WITH check_state AS (
                SELECT
                  EXISTS (
                    SELECT 1 FROM privacy_erasure_tombstones
                    WHERE workspace_id = ${item.workspaceId}::uuid
                      AND person_key_hash = ANY(${sql.param(profileHashes)}::text[])
                  ) AS tombstoned,
                  (
                    SELECT suppressed_at IS NOT NULL
                    FROM cdp_profiles
                    WHERE workspace_id = ${item.workspaceId}::uuid
                      AND profile_id = ${canonicalProfileId}::uuid
                    LIMIT 1
                  ) AS suppressed
              ),
              renewed AS (
                UPDATE journey_runs
                SET lease_expires_at = ${nextLeaseIso}::timestamptz,
                    updated_at = ${leaseNow.toISOString()}::timestamptz
                WHERE workspace_id = ${item.workspaceId}::uuid
                  AND run_id = ${item.runId}::uuid
                  AND lease_owner = ${item.claimToken}
                  AND status = 'running'
                  AND NOT (SELECT tombstoned FROM check_state)
                RETURNING run_id
              )
              SELECT
                (SELECT tombstoned FROM check_state) AS tombstoned,
                (SELECT suppressed FROM check_state) AS suppressed,
                EXISTS (SELECT 1 FROM renewed) AS owns_lease`,
        );
        const row = res.rows[0];
        if (!row || row.tombstoned) return "erased";
        if (!row.owns_lease) return "lost_lease";
        leaseExpiresAtMs = nextLeaseMs;
        if (row.suppressed !== false) return "suppressed";
        return "ok";
      };

      try {
        const ws = workspacePrefetch.get(item.workspaceId)!;
        if (ws.tombstonedProfiles.has(canonicalProfileId)) {
          return {
            steps: [],
            terminalUpdate: makeTerminal(item.currentNodeId, "exited", true),
            waiting: 0,
            deferred: 0,
            messagesSent: 0,
          };
        }

        const version = ws.versions.get(item.journeyVersionId);
        if (!version) {
          return {
            steps: [],
            terminalUpdate: makeTerminal(item.currentNodeId, "failed", false),
            waiting: 0,
            deferred: 0,
            messagesSent: 0,
          };
        }

        const { graph, nodeMap } = version;
        const nodeStatuses = ws.nodeStatusesByJourney.get(item.journeyId) ?? new Map<string, JourneyNodeStatus>();
        const contextVars: Record<string, unknown> = { ...item.contextVars };
        // Keep event references inside the run. Resolve the original owner and current privacy policy on each claim.
        const publicVars = () => Object.fromEntries(Object.entries(contextVars)
          .filter(([key]) => !key.startsWith(HOLD_REF) && key !== "__hold_event_id" && !isJourneyCorrelationState(key)));
        const matchedEvents = new Map<string, Record<string, unknown>>();
        for (const [key, id] of Object.entries(contextVars)) {
          if (!key.startsWith(HOLD_REF)) continue;
          const event = typeof id === "string" ? ws.holdEvents.get(id) : undefined;
          if (!event || event.profile_id !== canonicalProfileId) {
            logStep(item.currentNodeId, "hold_event_unavailable");
            return {
              steps: pendingSteps,
              terminalUpdate: makeTerminal(item.currentNodeId, "exited", true),
              waiting: 0, deferred: 0, messagesSent: 0,
            };
          }
          matchedEvents.set(key.slice(HOLD_REF.length), event.properties);
        }
        const entry = nodeMap.get(graph.entryNodeId);
        const objectDate = entry?.type === "entry" && entry.triggerKind === "date_property" && entry.dateProperty?.source === "object";
        let triggerPayload: Record<string, unknown> = objectDate ? {} : item.triggerPayload;
        const profileRow = ws.profiles.get(canonicalProfileId);
        let isSuppressed = !profileRow || profileRow.suppressedAt !== null;
        let profileAttrs: Record<string, unknown> = profileRow?.attributes ?? {};
        const profileTraits: Record<string, unknown> = profileRow?.traitsCache ?? {};

        const graphView = (context: ColumnAccessContext) => {
          if (!ws.dataGraph.ok) throw ws.dataGraph.error;
          return journeyDataView(ws.dataGraph.value, triggerPayload, context);
        };

        const guardExternalAction = async (
          nodeId: string,
          suppressedDetail: Record<string, unknown>,
        ): Promise<"proceed" | "skip" | "stop"> => {
          const guard = await verifyBeforeExternalAction();
          if (guard === "erased") {
            pendingSteps.length = 0;
            terminalUpdate = makeTerminal(item.currentNodeId, "exited", true);
            settled = true;
            return "stop";
          }
          if (guard === "lost_lease") {
            if (!hasCalledExternal) pendingSteps.length = 0;
            settled = true;
            return "stop";
          }
          if (guard === "suppressed") {
            isSuppressed = true;
            logStep(nodeId, "suppressed", suppressedDetail);
            return "skip";
          }
          return "proceed";
        };

        let curId: string | null = item.currentNodeId;
        let steps = 0;
        let totalSteps =
          typeof contextVars.__total_steps === "number" && Number.isFinite(contextVars.__total_steps)
            ? contextVars.__total_steps
            : 0;
        let settled = false;

        // A tile with an effect outside the run acts only when live: draft and disabled tiles are skipped, manual ones wait for review.
        const skipUnlessLive = (nodeId: string): boolean => {
          const status = nodeStatuses.get(nodeId) ?? "draft";
          if (status === "live") return false;
          logStep(nodeId, status === "manual" ? "skipped_manual_review_required" : `skipped_${status}`);
          return true;
        };

        // Fenced writes: each commits only while this worker still holds the run's lease.
        const ownsRun = sql`workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid AND lease_owner = ${item.claimToken} AND status = 'running'`;
        const saveContext = async (): Promise<boolean> => {
          const saved = await deps.db.execute<{ run_id: string }>(
            sql`UPDATE journey_runs SET context_vars = ${JSON.stringify(contextVars)}::jsonb WHERE ${ownsRun} RETURNING run_id`,
          );
          return saved.rows.length === 1;
        };
        // Parks the run at `nodeId` until `wakeAt`, when the node runs again.
        const parkUntil = async (nodeId: string, wakeAt: string): Promise<boolean> => {
          contextVars.__total_steps = totalSteps;
          const parked = await deps.db.execute<{ run_id: string }>(
            sql`UPDATE journey_runs
                SET context_vars = ${JSON.stringify(contextVars)}::jsonb, current_node_id = ${nodeId}, status = 'waiting_time',
                    next_wake_at = ${wakeAt}::timestamptz, lease_owner = NULL, lease_expires_at = NULL, updated_at = ${nowIso}::timestamptz
                WHERE ${ownsRun}
                RETURNING run_id`,
          );
          return parked.rows.length === 1;
        };
        const stopOnLostLease = () => {
          if (!hasCalledExternal) pendingSteps.length = 0;
          settled = true;
        };
        const refreshObjectTrigger = async (node: JourneyNode): Promise<boolean> => {
          const result = await resolveJourneyObjectTrigger(deps, item.workspaceId, item.runId, {
            profileId: item.profileId, journeyId: item.journeyId, versionId: item.journeyVersionId, claimToken: item.claimToken,
          }, node.type === "conditional_split" ? "segmentation" : "personalization");
          if (result.status === "resolved") {
            triggerPayload = result.trigger;
            return true;
          }
          logStep(node.id, "object_date_unavailable");
          terminalUpdate = makeTerminal(node.id, "exited", true);
          settled = true;
          return false;
        };

        while (!settled && curId && steps < MAX_NODES_PER_CLAIM && totalSteps < MAX_TOTAL_NODES_PER_RUN) {
          const node = nodeMap.get(curId);
          if (!node) {
            terminalUpdate = makeTerminal(curId, "failed", false);
            settled = true;
            break;
          }
          steps += 1;
          totalSteps += 1;

          // A wait or even the preceding action can outlive the record, its owner or its original date.
          const usesObject = node.type === "conditional_split" || node.type === "webhook" ||
            node.type === "assign_coupon" || node.type === "update_profile";
          if (objectDate && usesObject && !(await refreshObjectTrigger(node))) break;

          switch (node.type) {
            case "entry":
            case "path_join":
              logStep(node.id, "advanced");
              curId = node.next;
              break;

            case "time_delay": {
              const alreadySleptKey = `__slept:${node.id}`;
              if (contextVars[alreadySleptKey] === true) {
                delete contextVars[alreadySleptKey];
                const resumed = await deps.db.execute<{ run_id: string }>(
                  sql`UPDATE journey_runs SET context_vars = ${JSON.stringify(contextVars)}::jsonb
                      WHERE workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid AND lease_owner = ${item.claimToken} AND status = 'running'
                      RETURNING run_id`,
                );
                if (!resumed.rows[0]) {
                  if (!hasCalledExternal) pendingSteps.length = 0;
                  settled = true;
                  break;
                }
                logStep(node.id, "delay_resumed");
                curId = node.next;
                break;
              }
              const wakeAt = new Date(now.getTime() + node.delaySec * 1000).toISOString();
              contextVars[alreadySleptKey] = true;
              contextVars.__total_steps = totalSteps;
              const parked = await deps.db.execute<{ run_id: string }>(
                sql`UPDATE journey_runs
                    SET context_vars = ${JSON.stringify(contextVars)}::jsonb,
                        current_node_id = ${node.id},
                        status = 'waiting_time',
                        next_wake_at = ${wakeAt}::timestamptz,
                        lease_owner = NULL,
                        lease_expires_at = NULL,
                        updated_at = ${nowIso}::timestamptz
                    WHERE workspace_id = ${item.workspaceId}::uuid
                      AND run_id = ${item.runId}::uuid
                      AND lease_owner = ${item.claimToken}
                      AND status = 'running'
                    RETURNING run_id`,
              );
              if (parked.rows[0]) {
                logStep(node.id, "waiting_time", { wake_at: wakeAt });
                runWaiting += 1;
              } else if (!hasCalledExternal) {
                pendingSteps.length = 0;
              }
              settled = true;
              break;
            }

            case "hold_until": {
              const waitingKey = `__hold_started:${node.id}`;
              const matchedKey = `__hold_matched:${node.id}`;
              const matchedEvent = typeof contextVars[matchedKey] === "string" ? String(contextVars[matchedKey]) : null;
              if (matchedEvent || contextVars[waitingKey] === true) {
                const matchedBranch = node.branches.find(b => b.eventName === matchedEvent);
                if (matchedBranch?.alias) {
                  const id = contextVars.__hold_event_id;
                  const event = typeof id === "string" ? ws.holdEvents.get(id) : undefined;
                  if (!event || event.profile_id !== canonicalProfileId || event.event_name !== matchedEvent) {
                    logStep(node.id, "hold_event_unavailable");
                    terminalUpdate = makeTerminal(node.id, "exited", true);
                    settled = true;
                    break;
                  }
                  contextVars[HOLD_REF + matchedBranch.alias] = event.event_id;
                  matchedEvents.set(matchedBranch.alias, event.properties);
                }
                delete contextVars.__hold_event_id;
                delete contextVars[matchedKey];
                delete contextVars[waitingKey];
                delete contextVars.__hold_branches;
                delete contextVars.__hold_match_correlation;
                const next = matchedBranch ? matchedBranch.next : node.timeoutNext;
                const resumed = await deps.db.execute<{ run_id: string }>(
                  sql`UPDATE journey_runs SET context_vars = ${JSON.stringify(contextVars)}::jsonb, timeout_at = NULL,
                        current_node_id = ${next ?? node.id}
                      WHERE ${ownsRun} RETURNING run_id`,
                );
                if (!resumed.rows[0]) {
                  stopOnLostLease();
                  break;
                }
                if (matchedBranch) logStep(node.id, "hold_matched", { event_name: matchedEvent });
                else logStep(node.id, "hold_timed_out");
                curId = next;
                break;
              }
              const wakeAt = new Date(now.getTime() + node.timeoutSec * 1000).toISOString();
              contextVars[waitingKey] = true;
              contextVars.__hold_branches = node.branches.map((b) => b.eventName);
              if (node.matchCorrelationKey) contextVars.__hold_match_correlation = true;
              contextVars.__total_steps = totalSteps;
              const parked = await deps.db.execute<{ run_id: string }>(
                sql`UPDATE journey_runs
                    SET context_vars = ${JSON.stringify(contextVars)}::jsonb,
                        timeout_at = ${wakeAt}::timestamptz,
                        current_node_id = ${node.id},
                        status = 'waiting_event',
                        next_wake_at = ${wakeAt}::timestamptz,
                        lease_owner = NULL,
                        lease_expires_at = NULL,
                        updated_at = ${nowIso}::timestamptz
                    WHERE workspace_id = ${item.workspaceId}::uuid
                      AND run_id = ${item.runId}::uuid
                      AND lease_owner = ${item.claimToken}
                      AND status = 'running'
                    RETURNING run_id`,
              );
              if (parked.rows[0]) {
                logStep(node.id, "waiting_event", { timeout_at: wakeAt });
                runWaiting += 1;
              } else if (!hasCalledExternal) {
                pendingSteps.length = 0;
              }
              settled = true;
              break;
            }

            case "conditional_split": {
              const hit = selectJourneyBranch(node, graphView("segmentation"), profileAttrs, profileTraits, publicVars(), matchedEvents);
              logStep(node.id, "split", { branch: hit ? hit.label : "else" });
              curId = hit ? hit.next : node.elseNext;
              break;
            }

            case "random_split": {
              const picked = pickRandomSplitArm(node, item.profileId);
              await deps.db.execute(
                sql`INSERT INTO cdp_holdout_logs (workspace_id, audience_id, profile_id, arm, bucket, assigned_at)
                    VALUES (${item.workspaceId}::uuid, ${item.journeyId}::uuid, ${item.profileId}::uuid, ${picked.isHoldout ? "holdout" : "treatment"}, ${picked.bucket}, ${nowIso}::timestamptz)
                    ON CONFLICT DO NOTHING`,
              );
              logStep(node.id, "random_split", { arm: picked.key, is_holdout: picked.isHoldout, bucket: picked.bucket });
              curId = picked.next;
              break;
            }

            case "set_variable": {
              if (!FORBIDDEN_KEYS.has(node.key)) {
                matchedEvents.delete(node.key);
                delete contextVars[HOLD_REF + node.key];
                contextVars[node.key] = node.value;
                const updated = await deps.db.execute<{ run_id: string }>(
                  sql`UPDATE journey_runs SET context_vars = ${JSON.stringify(contextVars)}::jsonb
                      WHERE workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid AND lease_owner = ${item.claimToken} AND status = 'running'
                      RETURNING run_id`,
                );
                if (!updated.rows[0]) {
                  if (!hasCalledExternal) pendingSteps.length = 0;
                  settled = true;
                  break;
                }
              }
              logStep(node.id, "set_variable", { key: node.key });
              curId = node.next;
              break;
            }

            case "send_message": {
              const nodeStatus = nodeStatuses.get(node.id) ?? "draft";
              if (nodeStatus === "draft" || nodeStatus === "disabled") {
                logStep(node.id, `skipped_${nodeStatus}`);
                curId = node.next;
                break;
              }
              if (isSuppressed) {
                logStep(node.id, "suppressed", { channel: node.channel, reason: "profile_suppressed" });
                curId = node.next;
                break;
              }
              const actionState = await guardExternalAction(node.id, { channel: node.channel, reason: "profile_suppressed" });
              if (actionState === "stop") break;
              if (actionState === "skip") {
                curId = node.next;
                break;
              }
              const idempotencyKey = `journey:${item.journeyId}:run:${item.runId}:node:${node.id}`;
              const capChannel = mapJourneyChannelToCapChannel(node.channel);
              const deferPolicyError = async () => {
                const wakeAt = new Date(now.getTime() + deferRetrySec * 1000).toISOString();
                const ok = await runner.advanceClaimedRun({
                  workspaceId: item.workspaceId,
                  runId: item.runId,
                  claimToken: item.claimToken,
                  nextNodeId: node.id,
                  nextStatus: "waiting_time",
                  nextWakeAt: wakeAt,
                });
                if (ok) {
                  logStep(node.id, "frequency_cap_policy_error", { channel: node.channel, wake_at: wakeAt });
                  runDeferred += 1;
                } else {
                  stopOnLostLease();
                }
                settled = true;
              };
              if (capChannel && !ws.frequencyCapPolicy.ok) {
                await deferPolicyError();
                break;
              }
              const capPolicy = capChannel && ws.frequencyCapPolicy.ok ? ws.frequencyCapPolicy.value : null;
              const transactional = Boolean((node as { transactional?: boolean }).transactional);
              const isManualInApp = nodeStatus === "manual" && (node.channel === "in_app_feed" || node.channel === "in_app_modal");
              let reservedCapSlot = false;
              if (capChannel && capPolicy) {
                let verdict: Awaited<ReturnType<typeof evaluateProfileFrequencyCap>>["verdict"];
                try {
                  if (isManualInApp) {
                    // Manual review holds the message without delivering yet: check cap before queueing, but record only when approved.
                    const evalRes = await evaluateProfileFrequencyCap(deps.db, {
                      workspaceId: item.workspaceId,
                      profileId: canonicalProfileId,
                      channel: capChannel,
                      transactional,
                      at: now,
                      policy: capPolicy,
                    });
                    verdict = evalRes.verdict;
                  } else {
                    // Live send: atomically check + reserve under per-profile advisory lock to prevent concurrent worker races.
                    const res = await reserveFrequencyCapSend(deps.db, {
                      workspaceId: item.workspaceId,
                      profileId: canonicalProfileId,
                      channel: capChannel,
                      transactional,
                      journeyRunId: item.runId,
                      nodeId: node.id,
                      idempotencyKey,
                      at: now,
                      policy: capPolicy,
                    });
                    verdict = res.verdict;
                    reservedCapSlot = res.reserved;
                  }
                } catch {
                  await deferPolicyError();
                  break;
                }
                if (!verdict.allowed) {
                  const wakeAt = new Date(now.getTime() + verdict.retryAfterSec * 1000).toISOString();
                  const ok = await runner.advanceClaimedRun({
                    workspaceId: item.workspaceId,
                    runId: item.runId,
                    claimToken: item.claimToken,
                    nextNodeId: node.id,
                    nextStatus: "waiting_time",
                    nextWakeAt: wakeAt,
                  });
                  if (ok) {
                    logStep(node.id, "frequency_cap_deferred", {
                      channel: node.channel,
                      cap_channel: capChannel,
                      reason: verdict.reason,
                      retry_after_sec: verdict.retryAfterSec,
                      ...(verdict.matchedRuleId ? { matched_rule_id: verdict.matchedRuleId } : {}),
                      wake_at: wakeAt,
                    });
                    runDeferred += 1;
                  } else {
                    stopOnLostLease();
                  }
                  settled = true;
                  break;
                }
              }
              const releaseReservedSlot = async () => {
                if (!reservedCapSlot) return;
                reservedCapSlot = false;
                await releaseFrequencyCapReservation(deps.db, item.workspaceId, idempotencyKey).catch(() =>
                  logStep(node.id, "frequency_cap_release_failed", { channel: node.channel }),
                );
              };
              if (objectDate) {
                try {
                  if (!(await refreshObjectTrigger(node))) {
                    await releaseReservedSlot();
                    break;
                  }
                } catch (err) {
                  await releaseReservedSlot();
                  throw err;
                }
              }
              if (isManualInApp) {
                const view = graphView("personalization");
                const personalContext = view.attributes(publicVars());
                const messageId = deterministicInAppMessageId(item.workspaceId, idempotencyKey);
                const payloadJson = JSON.stringify({
                  template_version_id: node.templateVersionId,
                  node_id: node.id,
                  ...(typeof personalContext.title === "string" ? { title: personalContext.title } : {}),
                  ...(typeof personalContext.body === "string" ? { body: personalContext.body } : {}),
                });
                const lockKeys = [
                  ...new Set([
                    ...erasureGuardsForKeys(item.workspaceId, [`uid:${canonicalProfileId}`]).lockKeys,
                    profileLockKey(item.workspaceId, canonicalProfileId),
                  ]),
                ];
                const reviewStep: PendingStepRow = {
                  workspaceId: item.workspaceId,
                  runId: item.runId,
                  nodeId: node.id,
                  outcome: "held_for_review",
                  detailJson: JSON.stringify({ send_id: `inapp:${messageId}`, channel: node.channel }),
                  executedAt: nowIso,
                };
                const stepsToCommit = [...pendingSteps, reviewStep];
                const queued = await deps.db.transaction(async (rawTx) => {
                  const txDb = rawTx as unknown as Db;
                  await acquireErasureLocks(txDb, lockKeys);
                  if (await isProfileTombstoned(txDb, item.workspaceId, canonicalProfileId)) return false;
                  const parked = await txDb.execute<{ run_id: string }>(
                    sql`UPDATE journey_runs
                        SET current_node_id = ${node.id},
                            status = 'awaiting_review',
                            next_wake_at = NULL,
                            lease_owner = NULL,
                            lease_expires_at = NULL,
                            updated_at = ${nowIso}::timestamptz
                        WHERE workspace_id = ${item.workspaceId}::uuid
                          AND run_id = ${item.runId}::uuid
                          AND lease_owner = ${item.claimToken}
                          AND status = 'running'
                        RETURNING run_id`,
                  );
                  if (!parked.rows[0]) return false;
                  await txDb.execute(
                    sql`INSERT INTO in_app_messages (
                          workspace_id, message_id, profile_id, feed_id, source_module, journey_run_id, payload_json, delivery_status, created_at
                        ) VALUES (
                          ${item.workspaceId}::uuid, ${messageId}::uuid, ${canonicalProfileId}::uuid, 'default', 'journeys', ${item.runId}::uuid, ${payloadJson}::jsonb, 'queued', ${nowIso}::timestamptz
                        )
                        ON CONFLICT (workspace_id, message_id) DO NOTHING`,
                  );
                  await insertJourneyRunSteps(txDb, stepsToCommit);
                  return true;
                });
                if (queued) {
                  pendingSteps.length = 0;
                  runWaiting += 1;
                } else if (!hasCalledExternal) {
                  pendingSteps.length = 0;
                }
                settled = true;
                break;
              }
              let sendRes: Awaited<ReturnType<ChannelActionPort["send"]>>;
              try {
                const view = graphView("personalization");
                const personalContext = view.attributes(publicVars());
                sendRes = await options.channelPort.send({
                  workspaceId: item.workspaceId,
                  journeyId: item.journeyId,
                  journeyRunId: item.runId,
                  nodeId: node.id,
                  profileId: item.profileId,
                  channel: node.channel,
                  templateVersionId: node.templateVersionId,
                  ...(node.languagePlan ? { languagePlan: node.languagePlan } : {}),
                  idempotencyKey,
                  ...(objectDate ? { triggerSource: "object_date" as const } : {}),
                  contextVars: {
                    ...personalContext,
                    trigger: view.trigger,
                    ...(typeof contextVars.__cycle_id === "string" ? { __cycle_id: contextVars.__cycle_id } : {}),
                    __journey_version_id: item.journeyVersionId,
                    __node_mode: nodeStatus,
                    ...(graph.exitRules[0]?.eventName ? { __exit_event: graph.exitRules[0].eventName } : {}),
                  },
                });
              } catch (sendErr) {
                await releaseReservedSlot();
                throw sendErr;
              }
              hasCalledExternal = true;
              if (sendRes.status === "deferred") {
                await releaseReservedSlot();
                const wakeAt = new Date(now.getTime() + deferRetrySec * 1000).toISOString();
                const ok = await runner.advanceClaimedRun({
                  workspaceId: item.workspaceId,
                  runId: item.runId,
                  claimToken: item.claimToken,
                  nextNodeId: node.id,
                  nextStatus: "waiting_time",
                  nextWakeAt: wakeAt,
                });
                if (ok) {
                  logStep(node.id, "deferred_retry", { wake_at: wakeAt });
                  runDeferred += 1;
                }
                settled = true;
                break;
              }
              if (sendRes.status === "held_for_review") {
                await releaseReservedSlot();
                const ok = await runner.advanceClaimedRun({
                  workspaceId: item.workspaceId,
                  runId: item.runId,
                  claimToken: item.claimToken,
                  nextNodeId: node.id,
                  nextStatus: "awaiting_review",
                  nextWakeAt: null,
                });
                if (ok) {
                  logStep(node.id, "held_for_review", { send_id: sendRes.sendId, channel: node.channel });
                  await insertJourneyRunSteps(deps.db, pendingSteps);
                  pendingSteps.length = 0;
                  runWaiting += 1;
                }
                settled = true;
                break;
              }
              const counted = sendRes.status === "sent" || sendRes.status === "delivered" || sendRes.status === "queued";
              if (counted) runMessagesSent += 1;
              // A dry run reached nobody. Its row would cap the first real send after shadow cutover.
              const dryRun = sendRes.dryRun === true || (sendRes.dryRun === undefined && sendRes.sendId.startsWith("dry_run:"));
              if (dryRun || !counted) await releaseReservedSlot();
              logStep(node.id, sendRes.status, { send_id: sendRes.sendId, channel: node.channel, ...(dryRun ? { dry_run: true } : {}) });
              curId = node.next;
              break;
            }

            case "webhook": {
              if (skipUnlessLive(node.id)) {
                curId = node.next;
                break;
              }
              if (isSuppressed) {
                logStep(node.id, "suppressed", { reason: "profile_suppressed" });
                curId = node.next;
                break;
              }
              const actionState = await guardExternalAction(node.id, { reason: "profile_suppressed" });
              if (actionState === "stop") break;
              if (actionState === "skip") {
                curId = node.next;
                break;
              }
              // CONNECTIONS_DRY_RUN_ALL: the receiver is never resolved or called. The shadow sink gets ids only, no context or URL.
              const fence = resolveShadowFence(deps.shadowFence);
              if (fence.dryRunAll) {
                if (fence.shadowSinkUrl) {
                  await sendShadowSinkSummary({
                    baseUrl: fence.shadowSinkUrl,
                    destinationKind: "journey_webhook",
                    payload: {
                      shadow_mode: true,
                      source: "cdp_journeys",
                      action: "webhook",
                      workspace_id: item.workspaceId,
                      journey_id: item.journeyId,
                      run_id: item.runId,
                      node_id: node.id,
                      recorded_at: nowIso,
                    },
                    fetchImpl: deps.fetch,
                  });
                }
                logStep(node.id, "webhook_dry_run");
                curId = node.next;
                break;
              }
              const target = await resolveSafePublicWebhookTarget(node.url);
              if (!target) {
                logStep(node.id, "webhook_blocked_ssrf");
                curId = node.next;
                break;
              }
              const publicContext: Record<string, unknown> = {};
              for (const [k, v] of Object.entries(contextVars)) {
                if (!k.startsWith("__") && !FORBIDDEN_KEYS.has(k)) publicContext[k] = v;
              }
              const view = graphView("external_sync");
              const safeContext = view.attributes(publicContext);
              const bodyStr = JSON.stringify({
                workspace_id: item.workspaceId,
                journey_id: item.journeyId,
                run_id: item.runId,
                node_id: node.id,
                ...(view.allowProfileId ? { profile_id: item.profileId } : {}),
                occurred_at: nowIso,
                context: safeContext,
              });
              const ts = Math.floor(now.getTime() / 1000);
              const derivedKey = createHmac("sha256", deps.secretKey)
                .update(`archway:cdp:journey-webhook-v1:${item.workspaceId}`, "utf8")
                .digest();
              const sig = createHmac("sha256", derivedKey).update(`${ts}.${bodyStr}`, "utf8").digest("hex");
              const webhookHeaders = {
                "content-type": "application/json",
                "x-archway-timestamp": String(ts),
                "x-archway-signature": `t=${ts},v1=${sig}`,
                // The same on every attempt, so a receiver can drop a retry of a call it already handled.
                "x-archway-idempotency-key": `journey:${item.journeyId}:run:${item.runId}:node:${node.id}`,
              };
              const transport =
                deps.fetch === globalThis.fetch ? createPinnedFetch(target.url.hostname, target.addresses) : deps.fetch;
              const attemptKey = `__webhook_attempts:${node.id}`;
              const attempt = (typeof contextVars[attemptKey] === "number" ? contextVars[attemptKey] : 0) + 1;
              let status: number | null = null;
              let retryAfterSec: number | null = null;
              try {
                const resp = await transport(node.url, {
                  method: "POST",
                  redirect: "error",
                  headers: webhookHeaders,
                  body: bodyStr,
                  signal: AbortSignal.timeout(5_000),
                });
                status = resp.status;
                retryAfterSec = retryAfterSeconds(resp.headers.get("retry-after"), now);
                await resp.body?.cancel().catch(() => {});
              } catch {
                // Unreachable, timed out or redirected: retried like a 5xx.
              }
              hasCalledExternal = true;
              if ((status === null || status === 429 || status >= 500) && attempt < WEBHOOK_MAX_ATTEMPTS) {
                const wakeAt = new Date(now.getTime() + journeyWebhookRetryDelaySec(attempt, retryAfterSec) * 1000).toISOString();
                contextVars[attemptKey] = attempt;
                if (await parkUntil(node.id, wakeAt)) {
                  logStep(node.id, "webhook_retry_scheduled", { status, attempt, wake_at: wakeAt });
                  runDeferred += 1;
                }
                settled = true;
                break;
              }
              if (attempt > 1) {
                delete contextVars[attemptKey];
                if (!(await saveContext())) {
                  stopOnLostLease();
                  break;
                }
              }
              const sent = status !== null && status >= 200 && status < 300;
              logStep(node.id, sent ? "webhook_sent" : "webhook_failed", { status, attempts: attempt });
              curId = node.next;
              break;
            }

            case "assign_coupon": {
              if (skipUnlessLive(node.id)) {
                curId = node.next;
                break;
              }
              if (isSuppressed) {
                logStep(node.id, "suppressed", { reason: "profile_suppressed" });
                curId = node.next;
                break;
              }
              const actionState = await guardExternalAction(node.id, { reason: "profile_suppressed" });
              if (actionState === "stop") break;
              if (actionState === "skip") {
                curId = node.next;
                break;
              }
              const port = options.channelPort;
              if (!port.allocateCoupon) {
                logStep(node.id, "coupon_unsupported", { pool_id: node.poolId });
                curId = node.next;
                break;
              }
              const allocation = await port.allocateCoupon({
                workspaceId: item.workspaceId,
                journeyId: item.journeyId,
                journeyRunId: item.runId,
                nodeId: node.id,
                profileId: item.profileId,
                poolId: node.poolId,
                idempotencyKey: `journey:${item.journeyId}:run:${item.runId}:node:${node.id}`,
              });
              hasCalledExternal = true;
              if (allocation.status === "deferred") {
                const wakeAt = new Date(now.getTime() + deferRetrySec * 1000).toISOString();
                if (await parkUntil(node.id, wakeAt)) {
                  logStep(node.id, "deferred_retry", { wake_at: wakeAt });
                  runDeferred += 1;
                }
                settled = true;
                break;
              }
              if (allocation.status === "exhausted") {
                logStep(node.id, "coupon_exhausted", { pool_id: node.poolId });
                curId = node.next;
                break;
              }
              // The code itself stays out of the step log. A lost lease loses nothing: the same key returns the same code.
              if (!FORBIDDEN_KEYS.has(node.contextKey)) {
                matchedEvents.delete(node.contextKey);
                delete contextVars[HOLD_REF + node.contextKey];
                contextVars[node.contextKey] = allocation.code;
              }
              if (!(await saveContext())) {
                stopOnLostLease();
                break;
              }
              logStep(node.id, "coupon_allocated", { pool_id: node.poolId, context_key: node.contextKey });
              curId = node.next;
              break;
            }

            case "update_profile": {
              if (skipUnlessLive(node.id)) {
                curId = node.next;
                break;
              }
              if (!profileRow) {
                logStep(node.id, "profile_missing");
                curId = node.next;
                break;
              }
              const set: Record<string, string | number | boolean> = {};
              const unset: string[] = [];
              for (const [key, value] of Object.entries(node.set)) {
                if (value === null) unset.push(key);
                else set[key] = value;
              }
              const lockKeys = [
                ...new Set([
                  ...erasureGuardsForKeys(item.workspaceId, [`uid:${canonicalProfileId}`]).lockKeys,
                  profileLockKey(item.workspaceId, canonicalProfileId),
                ]),
              ];
              const outcome = await deps.db.transaction(async (rawTx) => {
                const txDb = rawTx as unknown as Db;
                await acquireErasureLocks(txDb, lockKeys);
                if (await isProfileTombstoned(txDb, item.workspaceId, canonicalProfileId)) return "erased" as const;
                const updated = await txDb.execute<{ attributes: Record<string, unknown> }>(
                  sql`UPDATE cdp_profiles p
                      SET attributes = (coalesce(p.attributes, '{}'::jsonb) - ${sql.param(unset)}::text[]) || ${JSON.stringify(set)}::jsonb,
                          updated_at = ${nowIso}::timestamptz
                      WHERE p.workspace_id = ${item.workspaceId}::uuid AND p.profile_id = ${canonicalProfileId}::uuid
                        AND EXISTS (SELECT 1 FROM journey_runs WHERE ${ownsRun})
                      RETURNING p.attributes`,
                );
                return updated.rows[0]?.attributes ?? ("lost_lease" as const);
              });
              if (outcome === "erased") {
                pendingSteps.length = 0;
                terminalUpdate = makeTerminal(item.currentNodeId, "exited", true);
                settled = true;
                break;
              }
              if (outcome === "lost_lease") {
                stopOnLostLease();
                break;
              }
              profileAttrs = outcome;
              logStep(node.id, "profile_updated", { keys: Object.keys(node.set) });
              curId = node.next;
              break;
            }

            case "send_to_destination":
            case "invoke_governed_action":
              logStep(node.id, "advanced", { type: node.type });
              curId = node.next;
              break;

            default: {
              const _exhaustive: never = node;
              throw new Error(`Unsupported journey node type: ${JSON.stringify(_exhaustive)}`);
            }
          }
        }

        if (!settled) {
          if (curId !== null && totalSteps < MAX_TOTAL_NODES_PER_RUN) {
            contextVars.__total_steps = totalSteps;
            const yielded = await deps.db.execute<{ run_id: string }>(
              sql`UPDATE journey_runs
                  SET context_vars = ${JSON.stringify(contextVars)}::jsonb,
                      current_node_id = ${curId},
                      status = 'waiting_time',
                      next_wake_at = ${nowIso}::timestamptz,
                      lease_owner = NULL,
                      lease_expires_at = NULL,
                      updated_at = ${nowIso}::timestamptz
                  WHERE workspace_id = ${item.workspaceId}::uuid
                    AND run_id = ${item.runId}::uuid
                    AND lease_owner = ${item.claimToken}
                    AND status = 'running'
                  RETURNING run_id`,
            );
            if (yielded.rows[0]) {
              runWaiting += 1;
            }
          } else {
            terminalUpdate = makeTerminal(curId ?? item.currentNodeId, curId === null ? "completed" : "failed", true);
          }
        }

        return {
          steps: pendingSteps,
          terminalUpdate,
          waiting: runWaiting,
          deferred: runDeferred,
          messagesSent: runMessagesSent,
        };
      } catch {
        return {
          steps: pendingSteps,
          terminalUpdate: makeTerminal(item.currentNodeId, "failed", false),
          waiting: runWaiting,
          deferred: runDeferred,
          messagesSent: runMessagesSent,
        };
      }
    };

    const runResults = await mapWithConcurrency(claimed, concurrency, (item) =>
      runWithWorkspaceScope(item.workspaceId, () => processRun(item)),
    );
    const allSteps: PendingStepRow[] = [];
    const terminalUpdates: PendingTerminalUpdate[] = [];
    for (const r of runResults) {
      waiting += r.waiting;
      deferred += r.deferred;
      messagesSent += r.messagesSent;
      for (const s of r.steps) allSteps.push(s);
      if (r.terminalUpdate) terminalUpdates.push(r.terminalUpdate);
    }

    await runWithSystemScope(() => insertJourneyRunSteps(deps.db, allSteps));
    const flushed = await runWithSystemScope(() => flushTerminalUpdates(deps.db, terminalUpdates, nowOf(deps).toISOString()));
    completed += flushed.completed;
    exited += flushed.exited;
    failed += flushed.failed;
  }

  const pendingWsRes = await runWithSystemScope(() =>
    deps.db.execute<{ workspace_id: string }>(
      sql`SELECT DISTINCT workspace_id FROM journey_run_steps WHERE outcome = 'retraction_pending' LIMIT 25`,
    ),
  );
  let retractionsRetried = 0;
  for (const row of pendingWsRes.rows) {
    const r = await runner.retryPendingRetractions(String(row.workspace_id), 25);
    retractionsRetried += r.retried.length;
  }

  return {
    claimed: claimed.length,
    completed,
    waiting,
    deferred,
    exited,
    failed,
    messagesSent,
    retractionsRetried,
  };
}

export const newJourneyWorkerId = (prefix = "conn-journey"): string => `${prefix}:${process.pid}:${randomUUID().slice(0, 8)}`;
