// Journey enrollment shared by every trigger: events (bridge), audience entries and exits (materializer) and dates (sweep).
import { randomUUID } from "node:crypto";
import { dateTriggerMatch, filterRowByPrivacy, journeyCorrelationContext, journeyEntryNode, JourneyGraphSchema, journeyReentryPolicy, journeyRequiresCorrelation } from "@archwayai/connections-cdp";
import type { JourneyEntryNode, JourneyGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { runWithSystemScope, runWithWorkspaceScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { isProfileTombstoned } from "../lifecycle.ts";
import { loadDataGraph } from "./data-graph.ts";
import { filterObjectAttributes } from "./profile-resolve.ts";

type SqlDb = Pick<Db, "execute">;

export interface JourneyEnrollment {
  readonly profileId: string;
  readonly correlationKey?: string;
  /** Enrolls at most once per key, ever. A date trigger uses one key per date property and day. */
  readonly enrollmentKey?: string;
  readonly triggerEventId?: string;
  readonly triggerPayload: Record<string, unknown>;
}

const ENROLL_CHUNK = 1_000;

/**
 * Enrolls profiles into a journey version in one statement per chunk and registers their exit subscriptions.
 * A profile with no run of this journey and correlation key enters as entry 1. Otherwise it enters again only when its
 * last run has ended and either the enrollment carries a key not seen before, or the journey allows re-entry and the
 * cooldown since the last entry has passed. A new object date can supersede a run still waiting on the previous date.
 * A concurrent enrollment that picks the same entry number or key loses on the
 * unique index and is dropped, so retries and races converge. Returns the new run ids.
 */
export async function enrollJourneyRuns(
  db: SqlDb,
  workspaceId: string,
  graph: JourneyGraph,
  entries: readonly JourneyEnrollment[],
  nowIso: string,
): Promise<string[]> {
  const requiresCorrelation = journeyRequiresCorrelation(graph);
  const eligible = entries.filter((entry) => !requiresCorrelation || (entry.correlationKey ?? "") !== "");
  if (eligible.length === 0) return [];
  const policy = journeyReentryPolicy(graph);
  const entryNode = journeyEntryNode(graph);
  const objectDate = entryNode?.triggerKind === "date_property" && entryNode.dateProperty?.source === "object";
  // One subscription per exit event. A rule without correlation matching makes the event match any correlation key.
  const matchesCorrelation = new Map<string, boolean>();
  for (const rule of graph.exitRules) {
    matchesCorrelation.set(rule.eventName, (matchesCorrelation.get(rule.eventName) ?? true) && rule.matchCorrelationKey);
  }
  const runIds: string[] = [];
  for (let i = 0; i < eligible.length; i += ENROLL_CHUNK) {
    const chunk = eligible.slice(i, i + ENROLL_CHUNK);
    const res = await db.execute<{ run_id: string }>(sql`
      WITH input AS (
        SELECT * FROM unnest(
          ${sql.param(chunk.map(() => randomUUID()))}::uuid[],
          ${sql.param(chunk.map((e) => e.profileId.toLowerCase()))}::uuid[],
          ${sql.param(chunk.map((e) => e.correlationKey ?? ""))}::text[],
          ${sql.param(chunk.map((e) => e.enrollmentKey ?? null))}::text[],
          ${sql.param(chunk.map((e) => e.triggerEventId ?? null))}::text[],
          ${sql.param(chunk.map((e) => JSON.stringify(e.triggerPayload)))}::jsonb[]
        ) WITH ORDINALITY AS t(run_id, profile_id, correlation_key, enrollment_key, trigger_event_id, trigger_payload, ord)
      ),
      decided AS (
        SELECT i.*, coalesce(prior.last_seq, 0) + 1 AS entry_seq
        FROM input i
        CROSS JOIN LATERAL (
          SELECT max(r.entry_seq) AS last_seq,
                 coalesce(bool_or(r.status IN ('running', 'waiting_time', 'waiting_event', 'waiting_delivery', 'awaiting_review')), false) AS active,
                 max(r.created_at) AS last_entered_at
          FROM journey_runs r
          WHERE r.workspace_id = ${workspaceId}::uuid AND r.journey_id = ${graph.journeyId}::uuid
            AND r.profile_id = i.profile_id AND r.correlation_key = i.correlation_key
        ) prior
        WHERE prior.last_seq IS NULL
           OR (${objectDate}::boolean AND i.enrollment_key IS NOT NULL)
           OR (NOT prior.active AND (
                i.enrollment_key IS NOT NULL
                OR (${policy.kind === "reenter"}::boolean
                    AND prior.last_entered_at <= ${nowIso}::timestamptz - make_interval(secs => ${policy.kind === "reenter" ? policy.cooldownSec : 0}))))
      ),
      inserted AS (
        INSERT INTO journey_runs (
          workspace_id, run_id, journey_id, journey_version_id, profile_id, correlation_key, entry_seq, enrollment_key,
          trigger_event_id, trigger_payload, current_node_id, status, next_wake_at, created_at, updated_at, context_vars
        )
        SELECT ${workspaceId}::uuid, d.run_id, ${graph.journeyId}::uuid, ${graph.versionId}::uuid, d.profile_id, d.correlation_key,
               d.entry_seq, d.enrollment_key, d.trigger_event_id, d.trigger_payload, ${graph.entryNodeId}, 'waiting_time',
               ${nowIso}::timestamptz, ${nowIso}::timestamptz, ${nowIso}::timestamptz,
               ${JSON.stringify(journeyCorrelationContext(graph))}::jsonb
        FROM decided d ORDER BY d.ord
        ON CONFLICT DO NOTHING
        RETURNING run_id, profile_id, correlation_key
      ),
      subscribed AS (
        INSERT INTO journey_exit_subscriptions (workspace_id, run_id, profile_id, event_name, correlation_key, created_at)
        SELECT ${workspaceId}::uuid, r.run_id, r.profile_id, s.event_name,
               CASE WHEN s.match_correlation THEN r.correlation_key ELSE '' END, ${nowIso}::timestamptz
        FROM inserted r
        CROSS JOIN unnest(${sql.param([...matchesCorrelation.keys()])}::text[], ${sql.param([...matchesCorrelation.values()])}::boolean[])
          AS s(event_name, match_correlation)
        ON CONFLICT DO NOTHING
      )
      SELECT run_id FROM inserted`);
    for (const row of res.rows) runIds.push(String(row.run_id));
  }
  return runIds;
}

/** The workspace's active journeys, each at its live version, whose entry tile starts on one of `kinds`. */
export async function liveJourneysStartingOn(
  db: SqlDb,
  workspaceId: string,
  kinds: readonly JourneyEntryNode["triggerKind"][],
): Promise<{ graph: JourneyGraph; entry: JourneyEntryNode }[]> {
  const { rows } = await db.execute<{ graph_json: unknown }>(sql`
    SELECT jv.graph_json
    FROM journeys j
    JOIN LATERAL (
      SELECT graph_json FROM journey_versions
      WHERE workspace_id = j.workspace_id AND journey_id = j.journey_id
        AND (j.active_version_id IS NULL OR version_id = j.active_version_id)
      ORDER BY version_num DESC LIMIT 1
    ) jv ON true
    WHERE j.workspace_id = ${workspaceId}::uuid AND j.status = 'active'
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(jv.graph_json -> 'nodes') n
        WHERE n ->> 'type' = 'entry' AND n ->> 'triggerKind' = ANY(${sql.param([...kinds])}::text[])
      )`);
  return rows.flatMap((row) => {
    const parsed = JourneyGraphSchema.safeParse(row.graph_json);
    if (!parsed.success) return [];
    const entry = journeyEntryNode(parsed.data);
    return entry && kinds.includes(entry.triggerKind) ? [{ graph: parsed.data, entry }] : [];
  });
}

/** Profiles that entered or left one audience in a materialize pass. */
export interface AudienceTransitions {
  readonly audienceId: string;
  readonly audienceName: string;
  readonly entered: readonly string[];
  readonly exited: readonly string[];
}

/** Enrolls the profiles of audience transitions into the journeys that start on them. Runs in the materializer's transaction. */
export async function enrollAudienceTransitions(
  db: SqlDb,
  workspaceId: string,
  transitions: readonly AudienceTransitions[],
  nowIso: string,
): Promise<number> {
  if (!transitions.some((t) => t.entered.length > 0 || t.exited.length > 0)) return 0;
  const journeys = await liveJourneysStartingOn(db, workspaceId, ["audience_enter", "audience_exit"]);
  let enrolled = 0;
  for (const { graph, entry } of journeys) {
    const entering = entry.triggerKind === "audience_enter";
    for (const t of transitions) {
      if (t.audienceId !== entry.audienceId) continue;
      const profileIds = entering ? t.entered : t.exited;
      const trigger = { audience_id: t.audienceId, audience_name: t.audienceName, trigger_event_name: entering ? "audience_entered" : "audience_exited" };
      const runs = await enrollJourneyRuns(db, workspaceId, graph, profileIds.map((profileId) => ({ profileId, triggerPayload: trigger })), nowIso);
      enrolled += runs.length;
    }
  }
  return enrolled;
}

/**
 * Enrolls every profile whose date property falls on today's UTC date into the active date-triggered journeys.
 * Safe to run any number of times a day: each (journey, profile, date property, day) enrolls once.
 */
export async function runDateJourneySweep(deps: Deps): Promise<{ readonly journeys: number; readonly enrolled: number }> {
  const nowIso = nowOf(deps).toISOString();
  // Finding the workspaces crosses tenants, so it runs in system scope. Each workspace's reads and enrollments then run in
  // that workspace's scope only, so FORCE ROW LEVEL SECURITY keeps one workspace's sweep from touching another's rows.
  const { rows: workspaces } = await runWithSystemScope(() => deps.db.execute<{ workspace_id: string }>(sql`
    SELECT DISTINCT j.workspace_id FROM journeys j
    JOIN journey_versions jv ON jv.workspace_id = j.workspace_id AND jv.journey_id = j.journey_id
    WHERE j.status = 'active' AND jv.graph_json @> '{"nodes":[{"type":"entry","triggerKind":"date_property"}]}'::jsonb`));
  let journeys = 0;
  let enrolled = 0;
  for (const { workspace_id: workspaceId } of workspaces) {
    await runWithWorkspaceScope(String(workspaceId), async () => {
      for (const { graph, entry } of await liveJourneysStartingOn(deps.db, workspaceId, ["date_property"])) {
        const date = entry.dateProperty;
        if (!date) continue;
        journeys += 1;
        const due = await dueDateEntries(deps.db, workspaceId, date, nowIso);
        enrolled += (await enrollJourneyRuns(deps.db, workspaceId, graph, due, nowIso)).length;
      }
    });
  }
  return { journeys, enrolled };
}

function objectDateKey(objectType: string, field: string, recordId: string, occurrence: string): string {
  return `date:${objectType}.${field}:${recordId}:${occurrence}`;
}

async function dueDateEntries(
  db: Db,
  workspaceId: string,
  date: NonNullable<JourneyEntryNode["dateProperty"]>,
  nowIso: string,
): Promise<JourneyEnrollment[]> {
  const match = dateTriggerMatch(nowIso, date.recurrence);
  // Text comparison only: a malformed stored value never matches and never makes the cast fail.
  const valueMatches = (value: SQL) => "date" in match
    ? sql`left(${value}, 10) = ${match.date}`
    : sql`substr(${value}, 6, 5) = ANY(${sql.param([...match.monthDays])}::text[])`;
  const isDate = (value: SQL) => sql`${value} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'`;
  const trigger = (value: string) => ({ date_property: date.field, date_value: value, occurrence_date: match.occurrence });
  if (date.source === "profile") {
    const value = sql`(p.attributes ->> ${date.field})`;
    const { rows } = await db.execute<{ profile_id: string; value: string }>(sql`
      SELECT p.profile_id, ${value} AS value FROM cdp_profiles p
      WHERE p.workspace_id = ${workspaceId}::uuid AND p.suppressed_at IS NULL AND ${isDate(value)} AND ${valueMatches(value)}`);
    return rows.map((row) => ({
      profileId: String(row.profile_id),
      enrollmentKey: `date:profile.${date.field}:${match.occurrence}`,
      triggerPayload: trigger(row.value),
    }));
  }
  const objectType = date.objectType;
  if (!objectType) return [];
  const value = sql`(r.attributes ->> ${date.field})`;
  const { rows } = await db.execute<{ profile_id: string; record_id: string; value: string; attributes: Record<string, unknown> }>(sql`
    SELECT r.profile_id, r.record_id, ${value} AS value, r.attributes
    FROM cdp_custom_object_records r
    JOIN cdp_custom_object_types ot ON ot.workspace_id = r.workspace_id AND ot.object_type_id = r.object_type_id
    JOIN cdp_profiles p ON p.workspace_id = r.workspace_id AND p.profile_id = r.profile_id
    WHERE r.workspace_id = ${workspaceId}::uuid AND ot.slug = ${objectType} AND p.suppressed_at IS NULL
      AND ${isDate(value)} AND ${valueMatches(value)}
    ORDER BY r.profile_id, r.record_id`);
  if (!rows.length) return [];
  const { graph } = await loadDataGraph(db, workspaceId);
  return rows.flatMap((row) => {
    const record = filterObjectAttributes(graph, row.attributes);
    if (record[date.field] !== row.value) return [];
    return [{
      profileId: String(row.profile_id),
      correlationKey: row.record_id,
      enrollmentKey: objectDateKey(objectType, date.field, row.record_id, match.occurrence),
      triggerPayload: { ...trigger(row.value), object_type: objectType, record_id: row.record_id, record },
    }];
  });
}

type ObjectTriggerResolution =
  | { status: "not_applicable" }
  | { status: "unavailable" }
  | { status: "resolved"; trigger: Record<string, unknown> };

/** Rebuild a date trigger from the exact linked record. An event or manual payload cannot establish a date enrollment. */
export async function resolveJourneyObjectTrigger(
  deps: Deps,
  workspaceId: string,
  runId: string,
  expected?: { profileId: string; journeyId: string; versionId: string; claimToken?: string },
  context: "segmentation" | "personalization" = "personalization",
): Promise<ObjectTriggerResolution> {
  return runWithWorkspaceScope(workspaceId, async (): Promise<ObjectTriggerResolution> => {
    const { rows: [run] } = await deps.db.execute<{
      profile_id: string; journey_id: string; journey_version_id: string; graph_json: unknown;
    }>(sql`
      SELECT jr.profile_id, jr.journey_id, jr.journey_version_id, jv.graph_json
      FROM journey_runs jr JOIN journey_versions jv
        ON jv.workspace_id = jr.workspace_id AND jv.journey_id = jr.journey_id AND jv.version_id = jr.journey_version_id
      WHERE jr.workspace_id = ${workspaceId}::uuid AND jr.run_id = ${runId}::uuid`);
    const unavailable = { status: "unavailable" } as const;
    if (!run || (expected && (
      run.profile_id !== expected.profileId.toLowerCase() || run.journey_id !== expected.journeyId.toLowerCase() ||
      run.journey_version_id !== expected.versionId.toLowerCase()
    ))) return unavailable;
    const parsed = JourneyGraphSchema.safeParse(run.graph_json);
    if (!parsed.success) return unavailable;
    const entry = journeyEntryNode(parsed.data);
    if (!entry) return unavailable;
    if (entry.triggerKind !== "date_property" || entry.dateProperty?.source !== "object") return { status: "not_applicable" };

    const { field, objectType, recurrence } = entry.dateProperty;
    if (!objectType) return unavailable;
    const [snapshot, tombstoned] = await Promise.all([
      loadDataGraph(deps.db, workspaceId), isProfileTombstoned(deps.db, workspaceId, run.profile_id),
    ]);
    if (tombstoned) return unavailable;
    // Check the owner and the worker lease in the same snapshot as the live record. A reused record id after
    // deletion must not revive an earlier enrollment. Never use or return the old record snapshot.
    const lease = expected?.claimToken === undefined ? sql``
      : sql`AND jr.status = 'running' AND jr.lease_owner = ${expected.claimToken}`;
    const { rows: [row] } = await deps.db.execute<{
      attributes: Record<string, unknown>; trigger_payload: Record<string, unknown>; enrollment_key: string; created_at: Date | string;
    }>(sql`
      SELECT r.attributes, jr.trigger_payload - 'record' AS trigger_payload, jr.enrollment_key, jr.created_at
      FROM journey_runs jr
      JOIN cdp_profiles p ON p.workspace_id = jr.workspace_id AND p.profile_id = jr.profile_id
      JOIN cdp_custom_object_types ot ON ot.workspace_id = jr.workspace_id AND ot.slug = ${objectType}
      JOIN cdp_custom_object_records r ON r.workspace_id = jr.workspace_id AND r.object_type_id = ot.object_type_id
        AND r.profile_id = jr.profile_id AND r.record_id = jr.trigger_payload ->> 'record_id' AND r.created_at <= jr.created_at
      WHERE jr.workspace_id = ${workspaceId}::uuid AND jr.run_id = ${runId}::uuid AND jr.profile_id = ${run.profile_id}::uuid
        AND jr.journey_id = ${run.journey_id}::uuid AND jr.journey_version_id = ${run.journey_version_id}::uuid
        AND jr.enrollment_key IS NOT NULL AND jr.trigger_event_id IS NULL AND p.suppressed_at IS NULL ${lease}`);
    if (!row) return unavailable;
    const payload = row.trigger_payload;
    const recordId = payload.record_id;
    const match = dateTriggerMatch(new Date(row.created_at).toISOString(), recurrence);
    if (typeof recordId !== "string" || !recordId ||
        row.enrollment_key !== objectDateKey(objectType, field, recordId, match.occurrence) ||
        payload.object_type !== objectType || payload.date_property !== field || payload.occurrence_date !== match.occurrence) {
      return unavailable;
    }
    const record = filterObjectAttributes(snapshot.graph, row.attributes);
    const value = record[field];
    if (typeof value !== "string" || value !== payload.date_value || !/^\d{4}-\d{2}-\d{2}/.test(value)) return unavailable;
    if ("date" in match ? value.slice(0, 10) !== match.date : !match.monthDays.includes(value.slice(5, 10))) return unavailable;
    const trigger = {
      date_property: field, date_value: value, occurrence_date: match.occurrence, object_type: objectType, record_id: recordId, record,
    };
    if (snapshot.isDefault) return { status: "resolved", trigger };
    const properties = filterRowByPrivacy(snapshot.graph, "events", { properties: trigger }, context).row.properties;
    return { status: "resolved", trigger: (properties ?? {}) as Record<string, unknown> };
  });
}
