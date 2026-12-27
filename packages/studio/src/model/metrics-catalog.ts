// The Metrics Explorer: every tracked event type with 24h, 7d and 30d volume and the shape of its properties.
// The server has no per-event volume endpoint yet, so counts come from two reads:
//   - the latest events page (`/events`, newest first): counts each window and samples property keys and types, never values;
//   - the overview's top event names: exact 30-day counts for the ten busiest event types.
// Each count says whether it is exact. A window the sample does not reach is a lower bound, and the UI shows it as one.

import { newGroup, toAudienceIr } from "./audience-builder.ts";
import type { BuildResult, BuilderNode, EventAggregate } from "./audience-builder.ts";

export interface MetricSampleEvent {
  readonly event_name: string;
  readonly received_at: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type MetricWindow = "24h" | "7d" | "30d";
export const METRIC_WINDOWS: readonly MetricWindow[] = ["24h", "7d", "30d"];
const WINDOW_MS: Readonly<Record<MetricWindow, number>> = { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 };

export interface MetricCount {
  readonly count: number;
  /** False when the sample stops inside the window, so `count` is only a lower bound. */
  readonly exact: boolean;
}

export type MetricPropertyType = "string" | "number" | "boolean" | "object" | "array" | "null";

export interface MetricProperty {
  readonly key: string;
  readonly types: readonly MetricPropertyType[];
  /** Sampled events of this type that carried the key. */
  readonly seen: number;
}

export interface MetricEntry {
  readonly event_name: string;
  readonly volume: Readonly<Record<MetricWindow, MetricCount>>;
  readonly last_seen_at: string | null;
  readonly sampled: number;
  readonly properties: readonly MetricProperty[];
}

export interface MetricsCatalog {
  readonly generated_at: string;
  readonly sample: {
    readonly size: number;
    readonly limit: number;
    readonly oldest_received_at: string | null;
    readonly newest_received_at: string | null;
  };
  readonly metrics: readonly MetricEntry[];
}

/** How many events the Studio reads for the sample. The `/events` route allows at most 200. */
export const METRIC_SAMPLE_LIMIT = 200;
const MAX_PROPERTIES = 50;

function typeOf(value: unknown): MetricPropertyType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  return t === "string" || t === "number" || t === "boolean" ? t : "object";
}

/** The event's own properties: `payload.properties` when it is an object. The payload comes off the wire, so it may be anything. */
function propertiesOf(payload: unknown): Readonly<Record<string, unknown>> {
  if (!payload || typeof payload !== "object") return {};
  const props = (payload as Record<string, unknown>)["properties"];
  return props && typeof props === "object" && !Array.isArray(props) ? (props as Record<string, unknown>) : {};
}

export function buildMetricsCatalog(input: {
  readonly events: readonly MetricSampleEvent[];
  readonly topEventNames: readonly { readonly event_name: string; readonly count: number }[];
  readonly now: Date;
  readonly limit?: number;
}): MetricsCatalog {
  const limit = input.limit ?? METRIC_SAMPLE_LIMIT;
  const nowMs = input.now.getTime();
  const times = input.events.map((e) => Date.parse(e.received_at)).filter((t) => Number.isFinite(t));
  const oldest = times.length ? Math.min(...times) : null;
  const newest = times.length ? Math.max(...times) : null;
  // A page shorter than the limit holds every event there is. Otherwise a window is covered only if the oldest sampled event predates it.
  const complete = input.events.length < limit;
  const covers = (w: MetricWindow) => complete || (oldest !== null && oldest < nowMs - WINDOW_MS[w]);

  interface Acc { counts: Record<MetricWindow, number>; last: number | null; sampled: number; props: Map<string, { types: Set<MetricPropertyType>; seen: number }> }
  const byName = new Map<string, Acc>();
  const acc = (name: string): Acc => {
    let a = byName.get(name);
    if (!a) {
      a = { counts: { "24h": 0, "7d": 0, "30d": 0 }, last: null, sampled: 0, props: new Map() };
      byName.set(name, a);
    }
    return a;
  };

  for (const e of input.events) {
    const t = Date.parse(e.received_at);
    if (typeof e.event_name !== "string" || !e.event_name || !Number.isFinite(t)) continue;
    const a = acc(e.event_name);
    a.sampled += 1;
    a.last = a.last === null ? t : Math.max(a.last, t);
    for (const w of METRIC_WINDOWS) if (t >= nowMs - WINDOW_MS[w]) a.counts[w] += 1;
    for (const [key, value] of Object.entries(propertiesOf(e.payload))) {
      let p = a.props.get(key);
      if (!p) {
        if (a.props.size >= MAX_PROPERTIES) continue;
        p = { types: new Set(), seen: 0 };
        a.props.set(key, p);
      }
      p.types.add(typeOf(value));
      p.seen += 1;
    }
  }

  const exact30d = new Map(input.topEventNames.map((t) => [t.event_name, t.count]));
  for (const name of exact30d.keys()) acc(name);

  const metrics: MetricEntry[] = [...byName.entries()].map(([event_name, a]) => {
    const top = exact30d.get(event_name);
    const volume = {
      "24h": { count: a.counts["24h"], exact: covers("24h") },
      "7d": { count: a.counts["7d"], exact: covers("7d") },
      "30d": top !== undefined ? { count: top, exact: true } : { count: a.counts["30d"], exact: covers("30d") },
    };
    return {
      event_name,
      volume,
      last_seen_at: a.last === null ? null : new Date(a.last).toISOString(),
      sampled: a.sampled,
      properties: [...a.props.entries()]
        .map(([key, p]) => ({ key, types: [...p.types].sort(), seen: p.seen }))
        .sort((x, y) => y.seen - x.seen || x.key.localeCompare(y.key)),
    };
  });
  metrics.sort((x, y) => y.volume["30d"].count - x.volume["30d"].count || y.volume["24h"].count - x.volume["24h"].count || x.event_name.localeCompare(y.event_name));

  return {
    generated_at: input.now.toISOString(),
    sample: {
      size: input.events.length,
      limit,
      oldest_received_at: oldest === null ? null : new Date(oldest).toISOString(),
      newest_received_at: newest === null ? null : new Date(newest).toISOString(),
    },
    metrics,
  };
}

/** Reads `12` as exact and `≥ 12` as a lower bound. */
export function formatMetricCount(c: MetricCount): string {
  return c.exact ? c.count.toLocaleString("en-US") : `At least ${c.count.toLocaleString("en-US")}`;
}

const EVENT_NAME = /^[a-z_][a-z0-9_]*$/;

/**
 * "Build segment from metric": profiles that did `eventName` at least `minCount` times in the last `days` days,
 * or whose `aggregate` of `aggregateField` reaches `minCount`. Runs through toAudienceIr, so the result is what the server accepts.
 */
export function metricSegmentIr(input: {
  readonly workspaceId: string;
  readonly eventName: string;
  readonly minCount: number;
  readonly days: number;
  readonly aggregate?: EventAggregate;
  readonly aggregateField?: string;
  readonly parentModel?: string;
}): BuildResult {
  if (!EVENT_NAME.test(input.eventName)) {
    return { ok: false, issues: [{ nodeId: "metric", message: `${input.eventName} is not a lower_snake_case event name, so it cannot be segmented on.` }] };
  }
  const condition: BuilderNode = {
    id: "metric", kind: "event", eventName: input.eventName, quantifierOp: ">=", quantifierValue: input.minCount,
    aggregate: input.aggregate ?? "count", aggregateField: input.aggregateField ?? "",
    window: { kind: "last_days", days: input.days }, filters: [],
  };
  return toAudienceIr(newGroup("and", [condition]), { workspaceId: input.workspaceId, ...(input.parentModel ? { parentModel: input.parentModel } : {}) });
}
