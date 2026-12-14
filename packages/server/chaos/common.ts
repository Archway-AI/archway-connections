// Shared by the chaos harness processes: the four fake vendors' shape, the adapters that talk to them, and how events are generated.
import { classifyByStatus, httpError, request } from "@archwayai/connections-sdk";
import type { DestinationAdapter, MappedItem } from "@archwayai/connections-sdk";
import { z } from "zod";

export type VendorSpec = { type: string; batch: number; rps: number; ordered: boolean; groups: number };
/** Four vendors with different shapes: a big batch (Meta-like), per-person order (Klaviyo-like), many small groups per request (GA4-like), a slow huge batch. */
export const VENDORS: VendorSpec[] = [
  { type: "chaos_a", batch: 500, rps: 60, ordered: false, groups: 1 },
  { type: "chaos_b", batch: 100, rps: 150, ordered: true, groups: 1 },
  { type: "chaos_c", batch: 100, rps: 250, ordered: false, groups: 8 },
  { type: "chaos_d", batch: 1000, rps: 30, ordered: false, groups: 1 },
];

export const idOf = (index: number): string => `chaos_${String(index).padStart(8, "0")}`;
export const indexOf = (id: string): number => Number(id.slice(6));
export const emailOf = (person: number): string => `p${person}@chaos.test`;
export const personOf = (email: string): number => Number(email.slice(1, email.indexOf("@")));

export type ChaosItem = { id: string; kind: "profile" | "event"; person: number };

export function chaosAdapter(v: VendorSpec, port: number): DestinationAdapter<Record<string, never>> {
  return {
    type: v.type, label: v.type, category: "marketing", limits: { maxBatchSize: v.batch, requestsPerSecond: v.rps }, credentialKeys: [], configSchema: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
    ...(v.ordered ? { ordering: "person" as const } : {}),
    groupKey: v.groups > 1 ? (item: MappedItem) => String((item.item as ChaosItem).person % v.groups) : undefined,
    map(event) {
      const email = event.traits.email;
      if (!email) return { kind: "skip", reason: "no identity" };
      const item: ChaosItem = { id: event.event_id, kind: event.type === "identify" ? "profile" : "event", person: personOf(email) };
      return { kind: "item", vendorEventName: event.event_name, matchInputs: ["em"], item };
    },
    async send(items, ctx) {
      const res = await request({ fetch: ctx.fetch, method: "POST", url: `http://127.0.0.1:${port}/ingest`, json: { items: items.map((i) => i.item) }, timeoutMs: 3000, signal: ctx.signal, summary: { batch: items.length } });
      if (res.error) return { http: [res.record], outcomes: items.map(() => ({ ok: false as const, error: res.error! })) };
      const ok = res.status! >= 200 && res.status! < 300;
      return { http: [res.record], outcomes: items.map(() => (ok ? { ok: true as const } : { ok: false as const, error: { ...httpError(res), message: `HTTP ${res.status}` } })) };
    },
    classify: classifyByStatus,
  };
}

export const chaosAdapters = (basePort: number): Record<string, DestinationAdapter<Record<string, never>>> => Object.fromEntries(VENDORS.map((v, i) => [v.type, chaosAdapter(v, basePort + i)]));

/** The nth event of a producer shard. Each shard owns its people, so one person's events come from one producer, in order; a person's first event is its profile. */
export function shardEvent(shard: number, j: number, shardSize: number, people: number, nowIso: string) {
  const index = shard * shardSize + j;
  const local = j < people ? j : Number((BigInt(j) * 2654435761n) % BigInt(people));
  const person = shard * people + local;
  const profile = j < people;
  return {
    event_id: idOf(index), type: profile ? "identify" : "track", event_name: profile ? "identify" : "page_view", occurred_at: nowIso, source: "web",
    identity: { instance_id: `cid_${person}` }, traits: { email: emailOf(person) }, properties: {},
  };
}
