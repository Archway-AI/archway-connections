import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { reviewSnapshot, type Platform } from "../src/lib/workspace-snapshot.ts";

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
