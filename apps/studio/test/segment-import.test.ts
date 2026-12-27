import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { MAX_IMPORT_BYTES, parseSegmentImport } from "../src/lib/segment-import.ts";
import { importSegmentFiles } from "../src/lib/workspace-snapshot.ts";

const example = readFileSync(new URL("../../../docs/examples/segment-klaviyo-subscriptions.json", import.meta.url), "utf8");
const { subscriptions, pagination } = JSON.parse(example).data;
const [view, identify, checkout, added] = subscriptions;
const manifest = {
  schema_version: "1", destination: "Klaviyo",
  subscriptions: [
    { trigger: "Identify", enabled: true },
    { trigger: "Product Added", enabled: true },
    { trigger: "Product Viewed", enabled: true },
    { trigger: "Checkout Started", enabled: false },
    { trigger: "Order Completed", enabled: false },
  ],
};
const response = (rows: unknown[], page?: unknown) => JSON.stringify({ data: { subscriptions: rows, pagination: page } });

function reject(text: string, message?: RegExp) {
  const result = parseSegmentImport(text);
  assert.equal(result.ok, false);
  assert.deepEqual(Object.keys(result).sort(), ["error", "ok"]);
  assert.doesNotMatch(result.error, /PRIVATE|DemoSubscription|Storefront export|DemoKlaviyoDestination/);
  if (message) assert.match(result.error, message);
}

it("projects one complete Segment response to five ordered switches and nothing else", () => {
  assert.deepEqual(parseSegmentImport(example), { ok: true, source: "segment", imported: 4, missing: ["Order Completed"], manifest });
  const result = parseSegmentImport(response([
    { ...identify, name: 'PRIVATE: "quoted" 🔑' },
    { ...checkout, settings: {} },
    { ...view, enabled: false },
  ], { current: "first", previous: null, next: null, totalEntries: 3 }));
  assert.ok(result.ok);
  assert.equal(result.imported, 3);
  assert.deepEqual(result.missing, ["Product Added", "Order Completed"]);
  assert.deepEqual(result.manifest.subscriptions.map(row => row.enabled), [true, false, false, false, false]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|Demo|settings|actionSlug|pagination/);
});

it("allows only expected optional profile paths", () => {
  const profile = { ...view.settings.profile, anonymous_id: { "@path": "$.anonymousId" }, email: { "@path": "$.context.traits.email" } };
  const upsert = { ...identify.settings, first_name: { "@path": "$.traits.firstName" }, last_name: { "@path": "$.traits.lastName" } };
  assert.equal(parseSegmentImport(response([
    { ...view, settings: { ...view.settings, profile } },
    { ...identify, settings: upsert },
  ])).ok, true);
});

it("keeps manual manifests compatible with server review and prevents extra fields reaching it", () => {
  assert.deepEqual(parseSegmentImport(JSON.stringify(manifest)), { ok: true, source: "manifest", imported: 5, missing: [], manifest });
  const edited = structuredClone(manifest);
  edited.subscriptions[4]!.enabled = true;
  assert.equal(parseSegmentImport(JSON.stringify(edited)).ok, true);
  reject(JSON.stringify({ ...manifest, writeKey: "PRIVATE" }));
  reject(JSON.stringify({ ...manifest, subscriptions: edited.subscriptions.map(row => ({ ...row, settings: "PRIVATE" })) }));
  reject(JSON.stringify({ ...manifest, subscriptions: edited.subscriptions.map(row => ({ ...row, trigger: "PRIVATE" })) }));
});

it("rejects partial pages, mixed destinations and ambiguous subscriptions", () => {
  for (const badPage of [null, {}, { ...pagination, totalEntries: 9 }, { ...pagination, next: "PRIVATE" },
    { ...pagination, previous: "" }, { current: "PRIVATE", offset: 7 }]) {
    reject(response(subscriptions, badPage), /complete/);
  }
  reject(response([view, { ...added, destinationId: "PRIVATE" }]), /destination/);
  reject(response([view, { ...added, id: view.id }]), /Duplicate/);
  reject(response([view, { ...added, trigger: view.trigger }]), /Duplicate/);
  reject(response([]));
  reject(response([checkout]));
  reject(response([view, { ...checkout, enabled: true, settings: {} }]), /settings/);
});

it("joins only one complete Segment subscription list, independent of file order", () => {
  const start = { current: "PRIVATE1", next: "PRIVATE2", totalEntries: 4 };
  const end = { current: "PRIVATE2", previous: "PRIVATE1", totalEntries: 4 };
  const first = response([view, identify], start);
  const last = response([checkout, added], end);
  assert.deepEqual(importSegmentFiles([last, first]), parseSegmentImport(example));
  assert.deepEqual(importSegmentFiles([example]), parseSegmentImport(example));
  assert.deepEqual(importSegmentFiles([JSON.stringify(manifest)]), parseSegmentImport(JSON.stringify(manifest)));
  for (const files of [
    [], [first], [last], [first, first], [first, last, last],
    [first, response([checkout, added], { ...end, previous: "PRIVATE3" })],
    [first, response([checkout, added], { ...end, totalEntries: 3 })],
    [first, response([checkout, added], { ...end, totalEntries: null })],
    [first, response([checkout, added], { ...end, next: start.current })],
    [first, response([checkout, identify], end)],
    [first, response([checkout, { ...added, destinationId: "PRIVATE" }], end)],
    [first, last.replace('"data":', '"data":null,"data":')],
    [first, last, JSON.stringify({ data: { sources: [], pagination: { current: "PRIVATE" } } })],
    [first, last + " ".repeat(MAX_IMPORT_BYTES)],
  ]) {
    const result = importSegmentFiles(files);
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|DemoSubscription|DemoKlaviyoDestination/);
  }
});

it("accepts reviewed checkout and order metric paths without enabling other triggers", () => {
  const order = { ...checkout, id: "order", enabled: true, trigger: 'type = "track" and event = "Order Completed"' };
  const imported = parseSegmentImport(response([order, { ...checkout, enabled: true }]));
  assert.ok(imported.ok);
  assert.deepEqual(imported.manifest.subscriptions.filter(row => row.enabled).map(row => row.trigger),
    ["Checkout Started", "Order Completed"]);
  reject(response([{ ...order, settings: { ...order.settings, unique_id: { "@path": "$.properties.orderId" } } }]), /settings/);
});

it("rejects custom triggers, subscriptions, warehouse models and metadata instead of dropping them", () => {
  for (const change of [
    { actionSlug: "subscribeProfile" }, { actionSlug: "upsertProfile" }, { actionSlug: "PRIVATE" },
    { trigger: 'type = "track"' }, { trigger: view.trigger + ' and properties.code = "PRIVATE"' },
    { trigger: 'type = "track" and event = "Identify"' }, { trigger: 'type = "track" and event = "PRIVATE"' },
  ]) reject(response([{ ...view, ...change }]), /trigger/);
  for (const change of [
    { actionId: "" }, { name: null }, { modelId: "PRIVATE" }, { reverseETLSchedule: {} },
    { enabled: "true" }, { extra: "PRIVATE" }, { destinationId: "" },
  ]) reject(response([{ ...view, ...change }]));
  reject(JSON.stringify({ data: { subscriptions, settings: "PRIVATE" } }));
  reject(JSON.stringify({ data: { subscriptions }, credentials: "PRIVATE" }));
});

it("rejects custom, batched, literal and incomplete settings without echoing them", () => {
  for (const change of [
    { metric_name: "PRIVATE" }, { properties: { "@path": "$.traits" } }, { time: null },
    { unique_id: undefined }, { unique_id: { "@path": "$.messageId", literal: "PRIVATE" } },
    { profile: {} }, { profile: { ...view.settings.profile, phone_number: "PRIVATE" } },
    { profile: { ...view.settings.profile, email: { "@path": "PRIVATE" } } }, { enable_batching: true },
  ]) reject(response([{ ...view, settings: { ...view.settings, ...change } }]), /settings/);
  reject(response([{ ...identify, settings: { email: identify.settings.email } }]), /settings/);
  reject(response([{ ...identify, settings: { ...identify.settings, list_id: "PRIVATE" } }]), /settings/);
  reject(response([identify, { ...checkout, settings: { literal: "PRIVATE" } }]), /settings/);
});

it("bounds UTF-8 bytes, rejects escaped duplicate keys and never exposes parser exceptions", () => {
  reject("PRIVATE {");
  reject("null");
  reject(example.replace('"enabled": true', '"enabl\\u0065d":false, "enabled": true'), /duplicate/);
  reject(JSON.stringify(manifest).replace('"enabled":true', '"enabled":false,"enabled":true'), /duplicate/);
  reject(response([{ ...view, name: "é".repeat(MAX_IMPORT_BYTES / 2) }]), /256/);
  const atLimit = example + " ".repeat(MAX_IMPORT_BYTES - Buffer.byteLength(example));
  assert.ok(parseSegmentImport(atLimit).ok);
  reject(atLimit + " ", /256/);
});
