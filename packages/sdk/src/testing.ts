// The contract-test harness. A fixture is one JSON file: an Archway event, the adapter's config and fake credentials, the exact request(s) the
// vendor documents for it, the vendor's recorded response(s) (from the vendor's own docs, with the URL and the date read) and what the adapter must conclude.
// No test makes a vendor call: the harness replaces `fetch` with a recorder that answers with the recorded responses in order.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent, NormalizeDefaults } from "@archwayai/connections-spec";
import type { DestinationAdapter, ErrorClass, MappedItem } from "./types.ts";

export * from "./config-adapter-conformance.ts";
export * from "./destination-contract.ts";

export type FixtureSource = { url: string; retrievedOn: string; note?: string };
export type ExpectedRequest = { method: string; url: string; headers?: Record<string, string>; body?: unknown; bodyText?: string };
export type RecordedResponse = { status: number; headers?: Record<string, string>; body?: unknown };
export type ContractCase = {
  name: string;
  description?: string;
  /** Where the vendor's request and response shapes come from. Required: a fixture with no source is a guess. */
  sources: FixtureSource[];
  now?: string;
  config: Record<string, unknown>;
  credentials: Record<string, string>;
  testMode?: boolean;
  /** Raw events, as a producer would send them. They go through the same normaliser as the track API. */
  events: unknown[];
  eventDefaults?: NormalizeDefaults;
  /** Stamped on every event as `tenant_id`, the way the router does from the authenticated source (a producer's own value is dropped at parse). For adapters that store the workspace (ClickHouse). */
  tenantId?: string;
  expect: {
    map: ({ kind: "item"; vendorEventName: string; matchInputs?: string[] } | { kind: "skip"; reason?: string })[];
    /** Absent for a case where every event skips. */
    requests?: ExpectedRequest[];
  };
  responses?: RecordedResponse[];
  /** One per mapped (non-skipped) item. */
  outcomes?: ({ ok: true } | { ok: false; class: ErrorClass })[];
  dryRun?: boolean;
};

export function loadCases(dir: string): { file: string; case: ContractCase }[] {
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((file) => ({ file, case: JSON.parse(readFileSync(join(dir, file), "utf8")) as ContractCase }));
}

export type Recorded = { method: string; url: string; headers: Record<string, string>; bodyText: string };

export function recordingFetch(responses: RecordedResponse[]): { fetch: typeof fetch; requests: Recorded[] } {
  const requests: Recorded[] = [];
  let i = 0;
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    requests.push({ method: init?.method ?? "GET", url: String(input), headers, bodyText: typeof init?.body === "string" ? init.body : "" });
    const r = responses[i++];
    if (!r) throw new Error(`fixture has no recorded response for request ${i}`);
    const body = r.body === undefined ? null : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return new Response(body, { status: r.status, headers: r.headers });
  };
  return { fetch: fake as typeof fetch, requests };
}

export async function runContractCase<C>(adapter: DestinationAdapter<C>, c: ContractCase): Promise<void> {
  assert.ok(c.sources.length > 0, `${c.name}: a fixture names the vendor docs it comes from`);
  const now = new Date(c.now ?? "2026-12-06T12:00:00Z");
  const config = adapter.configSchema.parse(c.config);
  const events: ArchwayEvent[] = c.events.map((raw) => {
    const r = parseEvent(raw, { consent: { scope: "marketing" }, now, ...c.eventDefaults });
    assert.ok(r.ok, `${c.name}: event does not parse: ${JSON.stringify(!r.ok && r.issues)}`);
    return c.tenantId ? { ...r.event, tenant_id: c.tenantId } : r.event;
  });
  const mapped = events.map((e) => adapter.map(e, { config, testMode: c.testMode ?? false, now }));
  assert.equal(mapped.length, c.expect.map.length, `${c.name}: expectation per event`);
  const items: MappedItem[] = [];
  mapped.forEach((m, idx) => {
    const want = c.expect.map[idx]!;
    assert.equal(m.kind, want.kind, `${c.name}: event ${idx} maps to ${want.kind}`);
    if (m.kind === "item" && want.kind === "item") {
      assert.equal(m.vendorEventName, want.vendorEventName, `${c.name}: vendor event name`);
      if (want.matchInputs) assert.deepEqual([...m.matchInputs].sort(), [...want.matchInputs].sort(), `${c.name}: match inputs`);
      items.push({ eventId: events[idx]!.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName });
    }
    if (m.kind === "skip" && want.kind === "skip" && want.reason) assert.match(m.reason, new RegExp(want.reason), `${c.name}: skip reason`);
  });
  if (!c.expect.requests) return;
  const { fetch: fake, requests } = recordingFetch(c.responses ?? []);
  const result = await adapter.send(items, { config, credentials: c.credentials, testMode: c.testMode ?? false, fetch: fake, now });
  assert.equal(requests.length, c.expect.requests.length, `${c.name}: number of vendor requests`);
  c.expect.requests.forEach((want, idx) => {
    const got = requests[idx]!;
    assert.equal(got.method, want.method, `${c.name}: request ${idx} method`);
    assert.equal(got.url, want.url, `${c.name}: request ${idx} url`);
    for (const [k, v] of Object.entries(want.headers ?? {})) assert.equal(got.headers[k.toLowerCase()], v, `${c.name}: request ${idx} header ${k}`);
    if (want.bodyText !== undefined) assert.equal(got.bodyText, want.bodyText, `${c.name}: request ${idx} body text`);
    else if (want.body !== undefined) assert.deepEqual(JSON.parse(got.bodyText), want.body, `${c.name}: request ${idx} body`);
  });
  assert.equal(result.outcomes.length, items.length, `${c.name}: one outcome per item`);
  (c.outcomes ?? []).forEach((want, idx) => {
    const got = result.outcomes[idx]!;
    assert.equal(got.ok, want.ok, `${c.name}: outcome ${idx} ok`);
    if (!got.ok && !want.ok) assert.equal(adapter.classify(got.error), want.class, `${c.name}: outcome ${idx} class (${got.error.message})`);
  });
  if (c.dryRun !== undefined) assert.equal(!!result.dryRun, c.dryRun, `${c.name}: dry run`);
  // The log record must never carry a credential value.
  const logged = JSON.stringify(result.http);
  for (const secret of Object.values(c.credentials)) if (secret.length >= 6) assert.ok(!logged.includes(secret), `${c.name}: a credential leaked into the HTTP record`);
}
