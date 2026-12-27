import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { compareInventory, reviewFiles, reviewSnapshot, type Platform } from "../src/lib/workspace-snapshot.ts";

const segment = JSON.parse(readFileSync(new URL("../../../docs/examples/segment-klaviyo-subscriptions.json", import.meta.url), "utf8"));
function review(platform: Platform, value: unknown) {
  const result = reviewSnapshot(platform, JSON.stringify(value));
  assert.ok(result.ok);
  assert.doesNotMatch(JSON.stringify(result), /do-not-transmit|DemoSubscription|DemoKlaviyo|Storefront export/);
  return result;
}

it("distinguishes a paused Hightouch template from an executable sync", () => {
  const report = review("Hightouch", { hasMore: false, data: [
    { modelId: 1, destinationId: 2, schedule: null, schedulePaused: true, overrideConfig: { token: "do-not-transmit" } },
  ] });
  assert.deepEqual(report.rows.map(r => [r.kind, r.intent]), [["Template", "Unknown"], ["Schedule", "Disabled"]]);
});

it("uses the Website importer for a supported Segment page without exposing names or IDs", () => {
  const report = review("Segment", segment);
  assert.equal(report.pagination, "single");
  assert.deepEqual(report.rows.map(row => row.intent), ["Enabled", "Enabled", "Disabled", "Enabled"]);
  assert.ok(report.rows.every(row => row.status === "Translated"));
  assert.ok(report.missing.includes("Consent"));
  assert.deepEqual(review("Segment", segment), report);
  const custom = structuredClone(segment);
  custom.data.subscriptions[0].settings.metric_name = "do-not-transmit";
  assert.ok(review("Segment", custom).rows.every(row => row.status !== "Translated"));
});

it("keeps incomplete Segment rows visible and withholds translation", () => {
  for (const page of [{ next: "do-not-transmit" }, { previous: "before" }, { totalEntries: 7 }, { extra: 2 }]) {
    const copy = structuredClone(segment);
    Object.assign(copy.data.pagination, page);
    const report = review("Segment", copy);
    assert.equal(report.pagination, "partial");
    assert.equal(report.rows.length, 4);
    assert.ok(report.rows.every(row => row.status !== "Translated"));
  }
});

it("preserves Hightouch disabled, schedule, template and missing flag separately", () => {
  const sync = { id: 40, modelId: 1, destinationId: 2, disabled: true, schedule: { type: "interval" },
    syncTemplateId: 3, configuration: { token: "do-not-transmit" } };
  const data = [sync, { ...sync, id: 41, disabled: false, schedule: null }, { ...sync, id: 42, disabled: undefined }];
  const report = review("Hightouch", { hasMore: false, data });
  assert.equal(report.pagination, "single");
  assert.deepEqual(report.rows.filter(r => r.kind === "Sync").map(r => r.intent), ["Disabled", "Enabled", "Unknown"]);
  assert.equal(report.rows.filter(r => r.kind === "Schedule").length, 2);
  assert.equal(report.rows.filter(r => r.kind === "Template").length, 3);
  assert.equal(review("Hightouch", { hasMore: true, data }).pagination, "partial");
  assert.equal(review("Hightouch", { data }).pagination, "unknown");
  assert.equal(review("Hightouch", { data: [{ id: 1, queryType: "raw", primaryKey: "id" }] }).rows[0]?.kind, "Model");
});

it("keeps disabled parents, unsupported functions and unnamed sections visible without returning configuration", () => {
  const result = review("RudderStack", { sources: [{
    id: "do-not-transmit", enabled: false, sourceDefinition: { name: "Javascript" },
    destinations: [{ enabled: true, destinationDefinition: { name: "KLAVIYO" }, config: { apiKey: "do-not-transmit" },
      transformations: [{ code: "do-not-transmit" }] }],
  }], "do-not-transmit": [{ name: "one" }, { name: "two" }] });
  assert.deepEqual(result.rows.map(({ kind, intent }) => [kind, intent]), [
    ["Source", "Disabled"], ["Destination", "Enabled"], ["Transformation", "Unknown"], ["Other", "Unknown"], ["Other", "Unknown"],
  ]);
  assert.equal(result.rows[2]?.status, "Unsupported");
  assert.equal(result.rows[2]?.parent, "Destination 1");
  assert.equal(result.rows[1]?.parent, "Source 1");
  assert.equal(result.pagination, "unknown");
  assert.ok(result.missing.includes("Identity"));
});

it("rejects unsupported input, duplicate keys and oversized files without echoing data", () => {
  for (const text of ['{"sources":[],"sources":["do-not-transmit"]}', '{"data":', '{"sources":[null]}',
    '{"sources":"do-not-transmit"}', '{"unknown":[{}]}', '{"sources":[{"name":"' + "é".repeat(140000) + '"}]}']) {
    const report = reviewSnapshot("Segment", text);
    assert.equal(report.ok, false);
    assert.doesNotMatch(JSON.stringify(report), /do-not-transmit|é/);
  }
});

it("preserves nested disabled mappings, manual replacements and unknown sections", () => {
  const report = review("Segment", {
    destinations: [{ enabled: true, subscriptions: [{ enabled: false, reverseETLSchedule: { strategy: "manual" } }] }],
    functions: [{ enabled: false, code: "do-not-transmit" }],
    policies: [], identity: { priority: "do-not-transmit" }, metadata: { version: "do-not-transmit" },
  });
  assert.deepEqual(report.rows.map(row => [row.kind, row.status]), [
    ["Destination", "Review"], ["Subscription", "Review"], ["Schedule", "Review"],
    ["Function", "Unsupported"], ["Identity", "Review"], ["Other", "Unknown"],
  ]);
  assert.equal(report.rows[1]?.intent, "Disabled");
  assert.equal(report.rows[1]?.parent, "Destination 1");
  assert.ok(!report.missing.includes("Policy"));
  assert.ok(!report.missing.includes("Identity"));
});

it("does not claim an empty Hightouch export contains active syncs", () => {
  const report = review("Hightouch", { data: [], hasMore: false });
  assert.equal(report.pagination, "single");
  assert.deepEqual(report.rows, []);
  assert.ok(report.missing.includes("Sync"));
});

const file = (value: unknown, name = "config.json") => ({ name, text: JSON.stringify(value) });
const page = (key: string, rows: unknown[], current: string, previous?: string, next?: string, totalEntries?: number) =>
  file({ data: { [key]: rows, pagination: { current, previous, next, totalEntries } } });

it("links opaque Segment cursors out of order, translates the complete list, and reimports without drift", async () => {
  const subscriptions = segment.data.subscriptions;
  const pages = [page("subscriptions", subscriptions.slice(2), "last", "start", undefined, 4),
    page("subscriptions", subscriptions.slice(0, 2), "start", undefined, "last", 4)];
  const baseline = await reviewFiles("Segment", pages);
  assert.ok(baseline.ok && baseline.comparison.ready);
  assert.equal(baseline.rows.length, 4);
  assert.ok(baseline.rows.every(row => row.status === "Translated"));
  assert.doesNotMatch(JSON.stringify(baseline), /DemoSubscription|DemoKlaviyo|start|last|Storefront export/);
  const next = await reviewFiles("Segment", [file(segment)]);
  assert.ok(next.ok && next.comparison.ready);
  assert.deepEqual(compareInventory(baseline.comparison, next.comparison), { ok: true, changes: [] });
});

it("reports disabled routes, missing credentials and unsupported code without retaining provider fields", async () => {
  const dest = { id: "do-not-transmit", enabled: false, settings: { apiKey: "secret-marker" } };
  const functions = page("functions", [{ id: "fn1", code: "secret-marker" }], "same");
  const baseline = await reviewFiles("Segment", [page("destinations", [dest], "same"), functions]);
  assert.ok(baseline.ok && baseline.comparison.ready);
  assert.equal(baseline.rows[0]?.intent, "Disabled");
  assert.match(baseline.rows[0]!.reason, /Credential required/);
  assert.equal(baseline.rows[1]?.status, "Unsupported");
  assert.doesNotMatch(JSON.stringify(baseline), /do-not-transmit|secret-marker/);
  const update = await reviewFiles("Segment", [functions, page("destinations", [{ ...dest, enabled: true }, { id: "new" }], "same")]);
  assert.ok(update.ok && update.comparison.ready);
  assert.deepEqual(compareInventory(baseline.comparison, update.comparison), { ok: true, changes: [
    "Destination 1 · Disabled → Enabled", "Destination 2 · Added",
  ] });
  const partial = await reviewFiles("Segment", [functions]);
  assert.ok(partial.ok && partial.comparison.ready);
  assert.equal(compareInventory(baseline.comparison, partial.comparison).ok, false);
});

it("blocks comparison for mixed workspaces, missing or duplicate identities, gaps, cycles and mismatched totals", async () => {
  const first = page("destinations", [{ id: "a", workspaceId: 1 }], "one", undefined, "two");
  const end = (id: string | undefined, workspaceId: number, prev = "one", count = 2) =>
    page("destinations", [{ id, workspaceId }], "two", prev, undefined, count);
  for (const pages of [[first], [first, first], [first, end("b", 2)], [first, end("a", 1)], [first, end(undefined, 1)],
    [first, end("b", 1, "wrong")], [first, end("b", 1, "one", 3)],
    [first, page("destinations", [{ id: "b" }], "two", "one", "one")],
    [first, page("functions", [{ id: "b" }], "two", "one")],
    [page("destinations", [{ id: 1, disabled: true, enabled: true }], "one")],
    [file({ destinations: [{ id: 1 }] })], [file({ data: { destinations: [], pagination: { current: "one" } }, hasMore: true })]]) {
    const review = await reviewFiles("Segment", pages);
    assert.ok(!review.ok || !review.comparison.ready);
  }
});

it("accepts only contiguous Hightouch offset files ending in hasMore false", async () => {
  const sync = { id: 13, modelId: 1, destinationId: 2, disabled: true, schedule: { type: "interval" } };
  const before = file({ hasMore: true, data: [sync] }, "offset-0.json");
  const after = file({ hasMore: false, data: [{ ...sync, id: 14 }] }, "offset-1.json");
  const all = await reviewFiles("Hightouch", [after, before]);
  assert.ok(all.ok && all.comparison.ready);
  assert.equal(all.rows.length, 4);
  for (const files of [[before], [after], [before, before], [after, after], [before, { ...after, name: "offset-2.json" }],
    [before, { ...after, name: "unknown.json" }], [before, file({ data: [{ ...sync, id: 14 }] }, after.name)],
    [before, file({ hasMore: false, data: [{ id: 14, queryType: "raw", primaryKey: "id" }] }, after.name)]]) {
    const review = await reviewFiles("Hightouch", files);
    assert.ok(!review.ok || !review.comparison.ready);
  }
});

it("compares independent Hightouch lists in any order and blocks changes in scope", async () => {
  const model = { workspaceId: 9, id: 1, queryType: "raw", primaryKey: "do-not-transmit" };
  const sync = { workspaceId: 9, id: 1, modelId: 1, destinationId: 7 };
  const config = { workspaceId: 9, id: 1, type: "do-not-transmit", configuration: { token: "do-not-store" } };
  const models = file({ data: [model], hasMore: false }, "models-offset-0.json");
  const syncs = file({ data: [sync], hasMore: true }, "syncs-offset-0.json");
  const end = (destinationId: number) => file({ data: [{ ...sync, id: 2, destinationId }], hasMore: false }, "syncs-offset-1.json");
  const source = file({ data: [config], hasMore: false }, "sources-offset-0.json");
  const destination = file({ data: [{ ...config, id: 7, redactedFields: [] }], hasMore: false }, "destinations-offset-0.json");
  const pages = [end(7), source, models, syncs, destination];
  const baseline = await reviewFiles("Hightouch", pages);
  const repeat = await reviewFiles("Hightouch", pages.toReversed());
  const changed = await reviewFiles("Hightouch", [destination, models, source, syncs, end(8)]);
  const subset = await reviewFiles("Hightouch", [syncs, end(7)]);
  assert.ok(baseline.ok && baseline.comparison.ready && repeat.ok && repeat.comparison.ready);
  assert.ok(changed.ok && changed.comparison.ready && subset.ok && subset.comparison.ready);
  assert.equal(baseline.rows.length, 5);
  assert.doesNotMatch(JSON.stringify(baseline), /do-not-|workspaceId|primaryKey|configuration/);
  assert.deepEqual(compareInventory(baseline.comparison, repeat.comparison), { ok: true, changes: [] });
  assert.deepEqual(compareInventory(baseline.comparison, changed.comparison), { ok: true, changes: ["Sync 2 · Binding changed"] });
  assert.equal(compareInventory(baseline.comparison, subset.comparison).ok, false);
  for (const files of [
    [models, syncs], [models, end(7)], [models, syncs, { ...end(7), name: "offset-1.json" }],
    [models, { ...models, name: "sources-offset-0.json" }], [models, source, source],
    [source, file({ data: [], hasMore: false }, models.name)],
    [source, file({ data: [{ ...model, workspaceId: 10 }], hasMore: false }, models.name)],
    [source, file({ data: [{ ...model, workspaceId: null }], hasMore: false }, models.name)],
    [source, file({ data: [{ ...model, workspaceId: undefined }], hasMore: false }, models.name)],
    [source, file({ data: [{ ...sync, modelId: null }], hasMore: false }, syncs.name)],
  ]) {
    const review = await reviewFiles("Hightouch", files);
    assert.ok(!review.ok || !review.comparison.ready);
  }
});

it("checks Hightouch connector types with stable IDs without exposing credentials or type names", async () => {
  const review = (type: string, token: string) => reviewFiles("Hightouch", [
    file({ hasMore: false, data: [{ id: 1, type, configuration: { token } }] }, "sources-offset-0.json"),
    file({ hasMore: false, data: [{ id: 2, type, configuration: { token }, redactedFields: [] }] }, "destinations-offset-0.json"),
  ]);
  const first = await review("connector-a", "private-a");
  const rotated = await review("connector-a", "private-b");
  const moved = await review("connector-b", "private-b");
  assert.ok(first.ok && first.comparison.ready && rotated.ok && rotated.comparison.ready && moved.ok && moved.comparison.ready);
  assert.deepEqual(compareInventory(first.comparison, rotated.comparison), { ok: true, changes: [] });
  assert.deepEqual(compareInventory(first.comparison, moved.comparison), {
    ok: true, changes: ["Destination 1 · Binding changed", "Source 1 · Binding changed"],
  });
  assert.doesNotMatch(JSON.stringify([first, rotated, moved]), /connector-|private-/);
});

it("detects RudderStack definition changes while ignoring private settings and rejecting invalid definitions", async () => {
  const review = (sourceDefinition: unknown, destinationDefinition: unknown) => reviewFiles("RudderStack", [file({
    sources: [{ id: "a", sourceDefinition, destinations: [{ id: "b", destinationDefinition }] }],
  })]);
  const source = { id: 1, name: "do-not-transmit" };
  const destination = { id: 2, name: "do-not-store" };
  const before = await review(source, destination);
  const same = await review({ ...source, config: { token: "private" } }, { ...destination, code: "private" });
  const changed = await review({ ...source, id: 3 }, { ...destination, name: "Other" });
  assert.ok(before.ok && before.comparison.ready && same.ok && same.comparison.ready && changed.ok && changed.comparison.ready);
  assert.doesNotMatch(JSON.stringify([before, same]), /do-not-|private/);
  assert.deepEqual(compareInventory(before.comparison, same.comparison), { ok: true, changes: [] });
  assert.deepEqual(compareInventory(before.comparison, changed.comparison), { ok: true, changes: [
    "Source 1 · Binding changed", "Destination 1 · Binding changed",
  ] });
  for (const bad of [null, "invalid", {}, { id: null, name: "ok" }, { id: 2, name: 3 }, { name: " " }]) {
    const result = await review(source, bad);
    assert.ok(!result.ok || !result.comparison.ready);
  }
});

it("uses the parent source when comparing RudderStack destination switches", async () => {
  const source = (id: string, enabled: boolean) => ({ id, destinations: [{ id: "shared", enabled }] });
  const review = (sources: object[]) => reviewFiles("RudderStack", [file({ sources })]);
  const before = await review([source("a", true), source("b", false)]);
  const after = await review([source("b", true), source("a", true)]);
  assert.ok(before.ok && after.ok && before.comparison.ready && after.comparison.ready);
  assert.deepEqual(compareInventory(before.comparison, after.comparison), { ok: true, changes: ["Destination 1 · Disabled → Enabled"] });
});

it("distinguishes re-bound Hightouch syncs from credential-only edits without showing provider values", async () => {
  const review = (destinationId: number, token: string) => reviewFiles("Hightouch", [file({ data: [
    { id: 11, workspaceId: 9, modelId: 1, destinationId, enabled: true, configuration: { token } },
  ], hasMore: false }, "offset-0.json")]);
  const baseline = await review(17, "do-not-transmit");
  const replaced = await review(17, "do-not-store");
  const moved = await review(18, "do-not-store");
  assert.ok(baseline.ok && baseline.comparison.ready && replaced.ok && replaced.comparison.ready && moved.ok && moved.comparison.ready);
  assert.doesNotMatch(JSON.stringify([baseline, replaced, moved]), /do-not-|configuration|workspaceId|modelId|destinationId/);
  assert.deepEqual(compareInventory(baseline.comparison, replaced.comparison), { ok: true, changes: [] });
  assert.deepEqual(compareInventory(baseline.comparison, moved.comparison), { ok: true, changes: ["Sync 1 · Binding changed"] });
});
