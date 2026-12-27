import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { currentRlsScope, runWithWorkspaceScope } from "../db/client.ts";
import { trackingPlans, trackingPlanViolations, workspaces } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { TrackingRules } from "./rules.ts";
import type { parseTrackingPlan } from "./rules.ts";

export const MAX_TRACKING_PLANS = 100;
export const MAX_TRACKING_VIOLATIONS = 100;
const MAX_CACHED_PLANS = 1_000;
type PlanRow = typeof trackingPlans.$inferSelect;
type PlanInput = NonNullable<ReturnType<typeof parseTrackingPlan>>;
type ParsedTrackingRules = ReturnType<typeof TrackingRules.parse>;

export type StoredTrackingPlanRow = {
  readonly id: string;
  readonly version: number;
  readonly mode: PlanRow["enforcementMode"];
  readonly rules: unknown;
};

const parsedRulesCache = new Map<string, ParsedTrackingRules>();

export function parseActiveTrackingPlanRow(plan: StoredTrackingPlanRow) {
  const cacheKey = `${plan.id}:${plan.version}`;
  const cached = parsedRulesCache.get(cacheKey);
  if (cached) return { id: plan.id, version: plan.version, mode: plan.mode, rules: cached };
  const parsed = TrackingRules.safeParse(plan.rules);
  if (!parsed.success) throw new Error("Invalid stored tracking plan");
  if (parsedRulesCache.size >= MAX_CACHED_PLANS) {
    const oldest = parsedRulesCache.keys().next().value;
    if (oldest !== undefined) parsedRulesCache.delete(oldest);
  }
  parsedRulesCache.set(cacheKey, parsed.data);
  return { id: plan.id, version: plan.version, mode: plan.mode, rules: parsed.data };
}

function planView(plan: PlanRow) {
  return {
    id: plan.id, workspace_id: plan.workspaceId, name: plan.name, status: plan.status, enforcement_mode: plan.enforcementMode,
    rules: plan.rulesJson, version: plan.version, created_at: plan.createdAt, updated_at: plan.updatedAt,
  };
}

export async function activeTrackingPlan(deps: Deps, workspaceId: string) {
  const run = async () => {
    const [plan] = await deps.db.select({
      id: trackingPlans.id, version: trackingPlans.version, mode: trackingPlans.enforcementMode, rules: trackingPlans.rulesJson,
    }).from(trackingPlans).where(and(eq(trackingPlans.workspaceId, workspaceId), sql`${trackingPlans.status} = 'active'`)).limit(1);
    if (!plan) return undefined;
    return parseActiveTrackingPlanRow(plan);
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

export async function listTrackingPlans(deps: Deps, workspaceId: string) {
  const run = async () =>
    (await deps.db.select().from(trackingPlans).where(eq(trackingPlans.workspaceId, workspaceId))
      .orderBy(desc(trackingPlans.updatedAt), desc(trackingPlans.id)).limit(MAX_TRACKING_PLANS)).map(planView);
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

export class TrackingPlanVersionConflict extends Error {}

export function putTrackingPlan(deps: Deps, workspaceId: string, plan: PlanInput) {
  const run = () => inTransaction(deps, async (tx) => {
    // The workspace row serializes concurrent activation and the per-workspace plan limit.
    const [workspace] = await tx.db.select({ id: workspaces.id }).from(workspaces)
      .where(eq(workspaces.id, workspaceId)).for("no key update");
    if (!workspace) return undefined;
    const current = await tx.db.select({
      name: trackingPlans.name,
      status: trackingPlans.status,
      versions: sql<TrackingRules["versions"] | null>`CASE WHEN ${trackingPlans.name} = ${plan.name} THEN ${trackingPlans.rulesJson}->'versions' END`,
    }).from(trackingPlans).where(eq(trackingPlans.workspaceId, workspaceId)).limit(MAX_TRACKING_PLANS);
    const previous = current.find(({ name }) => name === plan.name);
    if (current.length >= MAX_TRACKING_PLANS && !previous) return undefined;
    if (previous?.versions && previous.status !== "draft") {
      const changed = Object.entries(previous.versions).some(([label, contract]) =>
        !isDeepStrictEqual(plan.rules.versions?.[label], contract));
      if (changed || plan.status === "draft") throw new TrackingPlanVersionConflict();
    }
    const now = nowOf(tx);
    if (plan.status === "active") {
      await tx.db.update(trackingPlans).set({ status: "disabled", version: sql`${trackingPlans.version} + 1`, updatedAt: now })
        .where(and(eq(trackingPlans.workspaceId, workspaceId), eq(trackingPlans.status, "active"), ne(trackingPlans.name, plan.name)));
    }
    const update = { status: plan.status, enforcementMode: plan.enforcement_mode, rulesJson: plan.rules, updatedAt: now };
    const [saved] = await tx.db.insert(trackingPlans).values({ workspaceId, name: plan.name, createdAt: now, ...update })
      .onConflictDoUpdate({
        target: [trackingPlans.workspaceId, trackingPlans.name],
        set: { ...update, version: sql`${trackingPlans.version} + 1` },
        setWhere: sql`(${trackingPlans.status}, ${trackingPlans.enforcementMode}, ${trackingPlans.rulesJson})
          IS DISTINCT FROM (excluded.status, excluded.enforcement_mode, excluded.rules_json)`,
      }).returning();
    const row = saved ?? (await tx.db.select().from(trackingPlans)
      .where(and(eq(trackingPlans.workspaceId, workspaceId), eq(trackingPlans.name, plan.name))))[0]!;
    return planView(row);
  });
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

export async function listTrackingViolations(deps: Deps, workspaceId: string, limit: number) {
  const table = trackingPlanViolations;
  const run = () => deps.db.select({
    id: table.id, source_id: table.sourceId, plan_id: table.planId, event_id: table.eventId, event_name: table.eventName,
    plan_version: table.planVersion, resolved_at: table.resolvedAt,
    rule_code: table.ruleCode, action_taken: table.actionTaken, sample_path: table.samplePath, occurred_at: table.occurredAt,
  }).from(table).where(eq(table.workspaceId, workspaceId)).orderBy(desc(table.occurredAt), desc(table.id)).limit(limit);
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}
