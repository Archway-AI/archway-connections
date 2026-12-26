import { createHmac } from "node:crypto";
import { EVENT_REGISTRY } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { trackingPlanViolations, trackingPlanWindows } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { DISCOUNT_PROPERTIES } from "../sources/discount-codes.ts";
import type { activeTrackingPlan } from "./plans.ts";
import { contractForSource, evaluateProperties, MAX_MINUTE_LIMIT, SAMPLE_PATH } from "./rules.ts";
import type { RuleCode } from "./rules.ts";

export type TrackingPlan = NonNullable<Awaited<ReturnType<typeof activeTrackingPlan>>>;
export type CorrectionKey = { eventId: string; eventName: string };
export type BlockedContract = {
  event_id: string;
  status: "quarantined_contract" | "dropped_contract";
  rule_codes: RuleCode[];
};

const fingerprint = (secret: string, scope: string, kind: string, value: string) =>
  createHmac("sha256", secret).update(scope).update("\0").update(kind).update("\0").update(value).digest("hex");

export async function enforceTrackingPlan<T extends { event: ArchwayEvent }>(
  tx: Deps, source: { workspaceId: string; id: string; kind: string; name: string }, plan: TrackingPlan, items: readonly T[], now: Date,
): Promise<(T & { blocked?: BlockedContract; correction?: CorrectionKey })[]> {
  const workspaceId = source.workspaceId;
  const { rules, mode = plan.mode } = contractForSource(plan.rules, source.name);
  if (mode === "quarantine" && items.length) {
    // The correction and a delayed retry must see one another's committed
    // reviews. Acquire the batch in one stable order before any rate locks.
    const scope = `contract:${workspaceId}:${source.id}:${plan.id}:${plan.version}:`;
    await tx.db.execute(sql`
      SELECT pg_advisory_xact_lock(key) FROM (
        SELECT DISTINCT hashtextextended(${scope}::text || event_id, 0) AS key
        FROM unnest(${sql.param(items.map(({ event }) => event.event_id))}::text[]) AS batch(event_id)
        ORDER BY key
      ) AS ordered_keys`);
  }
  const names = new Map<string, string>();
  const safeName = (name: string): string => {
    const found = names.get(name);
    if (found) return found;
    // Only the built-in vocabulary can appear verbatim. An arbitrary identifier can encode a name or a phone number.
    const safe = Object.hasOwn(EVENT_REGISTRY, name) ? name : `custom:${fingerprint(tx.secretKey, workspaceId, "name", name)}`;
    names.set(name, safe);
    return safe;
  };

  const counts = new Map<string, { count: number; limit: number }>();
  // On these sources the server itself reads the discount codes from the order. A code must not cost the order.
  const readsOrders = source.kind === "engine" || source.kind === "shopify";
  const assessed = items.map((item) => {
    const { event, problems } = evaluateProperties(item.event, rules, readsOrders && item.event.event_name === "purchase" ? DISCOUNT_PROPERTIES : []);
    const name = event.event_name;
    const limit = Object.hasOwn(rules.events, name) ? rules.events[name]?.max_per_minute : undefined;
    if (limit === undefined) return { item, event, problems };

    const bucket = safeName(name);
    const counter = counts.get(bucket) ?? { count: 0, limit };
    const ordinal = ++counter.count;
    counts.set(bucket, counter);
    return { item, event, problems, rate: { bucket, ordinal } };
  });

  const availableByBucket = new Map<string, number>();
  if (counts.size > 0) {
    const window = trackingPlanWindows;
    const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
    const rows = await tx.db.insert(window)
      .values([...counts.keys()].sort().map((eventName) => ({
        workspaceId, sourceId: source.id, eventName, minute, count: counts.get(eventName)!.count,
      })))
      .onConflictDoUpdate({
        target: [window.workspaceId, window.sourceId, window.eventName, window.minute],
        set: { count: sql`least(${window.count}, ${MAX_MINUTE_LIMIT}) + excluded.count` },
      }).returning({ eventName: window.eventName, count: window.count });
    for (const { eventName, count } of rows) {
      const requested = counts.get(eventName)!;
      availableByBucket.set(eventName, requested.limit - (count - requested.count));
    }
  }

  const violations: (typeof trackingPlanViolations.$inferInsert)[] = [];
  const results = assessed.map(({ item, event, problems, rate }) => {
    if (rate && rate.ordinal > availableByBucket.get(rate.bucket)!) problems.add("event_rate_cap");
    if (!problems.size && mode !== "quarantine") return item;
    const rule_codes = [...problems];
    const enforcing = mode !== "observe";
    const blocking = enforcing && rule_codes.some((code) => code !== "unlisted_property");
    const eventId = fingerprint(tx.secretKey, `${workspaceId}:${source.id}`, "id", event.event_id);
    for (const rule of rule_codes) {
      violations.push({
        workspaceId, sourceId: source.id, planId: plan.id, planVersion: plan.version, eventId, eventName: safeName(event.event_name), ruleCode: rule,
        actionTaken: blocking ? (mode === "drop" ? "dropped" : "quarantined") : enforcing ? "stripped" : "observed",
        samplePath: SAMPLE_PATH[rule], occurredAt: now,
      });
    }
    if (blocking) {
      const status = mode === "drop" ? "dropped_contract" : "quarantined_contract";
      return { ...item, blocked: { event_id: eventId, status, rule_codes } satisfies BlockedContract };
    }
    if (mode === "quarantine") return { ...item, event, correction: { eventId, eventName: safeName(event.event_name) } };
    return enforcing ? { ...item, event } : item;
  });
  const held = violations.filter(v => v.actionTaken === "quarantined");
  if (held.length) {
    // A delayed copy of the original invalid input is still blocked. Preserve
    // its diagnostic without reopening an already corrected identifier.
    const { rows } = await tx.db.execute<{ event_id: string; event_name: string; resolved_at: Date }>(sql`
      SELECT event_id, event_name, max(resolved_at) AS resolved_at FROM tracking_plan_violations
      WHERE workspace_id = ${workspaceId} AND source_id = ${source.id} AND plan_id = ${plan.id}
        AND plan_version = ${plan.version} AND action_taken = 'quarantined' AND resolved_at IS NOT NULL
        AND event_id = ANY(${sql.param(held.map(v => v.eventId))}::text[])
      GROUP BY event_id, event_name`);
    const closed = new Map(rows.map(v => [v.event_id + ":" + v.event_name, v.resolved_at]));
    for (const v of held) {
      const at = closed.get(v.eventId + ":" + v.eventName);
      if (at) v.resolvedAt = new Date(at);
    }
  }
  if (violations.length > 0) await tx.db.insert(trackingPlanViolations).values(violations);
  return results;
}
