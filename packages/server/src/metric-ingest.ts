import { allowsIdentityLinking, ConsentBlock, effectiveScope, EventName, sanitizeIdentityId } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Deps } from "./deps.ts";
import type { SourceRow } from "./ingest.ts";
import { sha256Hex } from "./secrets.ts";

const customerId = z.string().min(1).max(128).regex(/^[a-zA-Z0-9._-]+$/)
  .refine(id => sanitizeIdentityId(id) === id && !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id));
function validProperties(input: unknown): input is Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  function valid(value: unknown, depth: number): boolean {
    if (depth > 32) return false;
    if (typeof value === "number") return Number.isFinite(value);
    if (!value || typeof value !== "object") return true;
    return Object.entries(value).every(([key, item]) =>
      key !== "__proto__" && key !== "constructor" && key !== "prototype" && valid(item, depth + 1));
  }
  return !Object.hasOwn(input, "backfill") && valid(input, 0);
}

const metric = z.strictObject({
  customer_id: customerId,
  metric: EventName.max(121),
  unique_id: z.string().min(1).max(255).refine(s => s.trim() === s && !s.includes("\0") && s.isWellFormed()).optional(),
  time: z.iso.datetime({ offset: true }).optional(),
  consent: ConsentBlock.strict().optional(),
  properties: z.custom<Record<string, unknown>>(validProperties).optional(),
});
const batch = z.strictObject({ events: z.array(metric).min(1).max(100) });

type MetricKey = { customerId: string; occurrence: string };
export type MetricCapture = { backfill: boolean; keys: ReadonlyMap<string, MetricKey> };

// Both the browser-candidate query and its runtime check must recognize our deterministic ID.
export const METRIC_EVENT_ID = /^metric_[0-9a-f]{64}$/;

function eventId(workspaceId: string, customer: string, occurrence: string) {
  return "metric_" + sha256Hex(JSON.stringify([workspaceId, customer, occurrence]));
}

/** As on /track, let attribution read a stated refusal before rate limits or shape validation reject the event. */
export function metricAttributionInputs(raw: unknown, single: boolean): unknown[] {
  const items = single ? [raw] : (raw as { events?: unknown } | null)?.events;
  if (!Array.isArray(items)) return [];
  return items.slice(0, 100).map(item => ({
    type: "track", event_id: "metric_observation", event_name: "metric_observation",
    identity: { user_id: item?.customer_id }, occurred_at: item?.time,
    properties: item?.properties, consent: item?.consent,
  }));
}

/** The mapping supplies only an ordinary observation. Source authority, identities, commerce and consent commands stay native. */
export function parseMetricRequest(source: SourceRow, raw: unknown, mode: "single" | "batch" | "backfill", now: Date) {
  const parsed = batch.safeParse(mode === "single" ? { events: [raw] } : raw);
  if (!parsed.success) return;
  const backfill = mode === "backfill";
  const keys = new Map<string, MetricKey>();
  const messages = [];
  for (const item of parsed.data.events) {
    if (backfill && !item.time) return;
    const time = item.time ? Date.parse(item.time) : now.getTime();
    if (!Number.isFinite(time) || time > now.getTime() || time < 0) return;
    const scope = item.consent ? effectiveScope(item.consent) : source.defaultConsentScope;
    if (!allowsIdentityLinking(scope)) return;
    const occurrence = JSON.stringify([item.metric, item.unique_id ?? Math.floor(time / 1000)]);
    const id = eventId(source.workspaceId, item.customer_id, occurrence);
    keys.set(id, { customerId: item.customer_id, occurrence });
    messages.push({
      type: "track", event_name: "metric_" + item.metric, event_id: id,
      identity: { user_id: item.customer_id }, occurred_at: new Date(time).toISOString(),
      ...(item.consent ? { consent: item.consent } : {}),
      properties: item.properties ?? {},
      ...(backfill ? { integrations: { All: false } } : {}),
    });
  }
  return { messages, source: { ...source, metricCapture: { keys, backfill } } };
}

/**
 * Native deduplication is per source. Under ingest's key and profile locks, also check other authenticated sources
 * and every customer ID already attached to this profile. Never add an identity edge to achieve a match.
 */
export async function metricAdmission(tx: Deps, workspaceId: string, capture: MetricCapture, ids: string[]) {
  const aliases = new Map<string, string[]>();
  const ambiguous = new Set<string>();
  if (tx.cdpEnabled) {
    const customers = [...new Set(ids.map(id => capture.keys.get(id)!.customerId))];
    const { rows } = await tx.db.execute<{ customer: string; alias: string | null; conflict: boolean }>(sql`
      SELECT a.id_value_norm AS customer, b.id_value_norm AS alias, a.id_type = 'external_id' AS conflict
      FROM cdp_identities a
      LEFT JOIN cdp_identities b ON a.workspace_id = b.workspace_id AND a.profile_id = b.profile_id
        AND b.id_type = 'customer_id' AND b.id_value_norm <> a.id_value_norm
      WHERE a.workspace_id = ${workspaceId}::uuid AND a.id_type IN ('customer_id', 'external_id')
        AND a.id_value_norm = ANY(${sql.param(customers)}::text[])`);
    for (const { customer, alias, conflict } of rows) {
      // Native UID lookup also searches external IDs. A metric is never authority to bind one.
      if (conflict) ambiguous.add(customer);
      if (!alias) continue;
      const list = aliases.get(customer) ?? [];
      list.push(alias);
      aliases.set(customer, list);
    }
  }
  const candidates = new Map<string, string[]>();
  for (const id of ids) {
    const { customerId, occurrence } = capture.keys.get(id)!;
    candidates.set(id, [id, ...(aliases.get(customerId) ?? []).map(alias => eventId(workspaceId, alias, occurrence))]);
  }
  const allIds = [...candidates.values()].flat();
  const matching = sql`workspace_id = ${workspaceId}::uuid AND event_id = ANY(${sql.param(allIds)}::text[])`;
  const { rows } = await tx.db.execute<{ event_id: string }>(sql`
    SELECT event_id FROM events WHERE ${matching}
    ${tx.cdpEnabled ? sql`UNION ALL SELECT event_id FROM cdp_events WHERE ${matching}` : sql``}`);
  const seen = new Set(rows.map(row => row.event_id));
  return (id: string) => {
    if (ambiguous.has(capture.keys.get(id)!.customerId)) return "conflict";
    if (candidates.get(id)!.some(candidate => seen.has(candidate))) return "duplicate";
    seen.add(id);
    return "accept";
  };
}
