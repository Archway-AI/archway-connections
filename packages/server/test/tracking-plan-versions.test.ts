import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseTrackingPlan } from "../src/contracts/rules.ts";
import { validateTrackingPlan } from "../../studio/src/model/tracking-plan.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";

const conditional = { property: "channel", equals: "web" };
const offer = {
  properties: {
    channel: { type: "string", enum: ["web", "store"], required: true },
    price: { type: "number", required: true },
    currency: { type: "string", required_if: conditional },
  },
};
const rules = {
  allow_unlisted_events: false,
  events: {},
  versions: {
    v1: { events: { custom_offer: { properties: { price: { type: "number", required: true } } } } },
    v2: { events: { custom_offer: offer } },
  },
  sources: [
    { name: "web", version: "v1", enforcement_mode: "observe" },
    { name: "checkout", version: "v2", enforcement_mode: "quarantine" },
  ],
};
const plan = { name: "offers", enforcement_mode: "drop", rules };
const batchEvent = (properties: Record<string, unknown>) => evt({ event_name: "custom_offer", properties });

test("two published contracts use the authenticated source and only a corrected event can leave quarantine", async t => {
  const app = await createTestApp({ cdpEnabled: true, adapters: { analytics: fakeAdapter("analytics", "analytics") } });
  t.after(() => app.drop());
  const ws = await seedWorkspace(app, { scope: "marketing", destinations: [{ type: "analytics", name: "test" }] });
  const path = "/admin/v1/workspaces/" + ws.slug;
  const createSource = async (name: string) => {
    const response = await app.call("POST", path + "/sources", {
      admin: true, body: { kind: "http", name, default_consent_scope: "marketing" },
    });
    assert.equal(response.status, 201);
    return response.json.write_key as string;
  };
  const key = await createSource("checkout");
  const other = await createSource("other");
  const endpoint = path + "/tracking-plans";
  const save = (body: unknown) => app.call("PUT", endpoint, { admin: true, body });
  const saved = await save(plan);
  assert.equal(saved.status, 200, saved.text);
  const read = await app.call("GET", endpoint, { admin: true });
  const active = read.json.tracking_plans[0];
  assert.deepEqual(active.rules.sources, rules.sources);
  const reopened = validateTrackingPlan({ ...plan, rules: active.rules });
  assert.ok(reopened.ok);
  assert.deepEqual((await save(reopened.plan)).json, saved.json);

  async function send(writeKey: string, event: unknown) {
    const res = await app.call("POST", "/v1/b", { key: writeKey, body: { batch: [event] } });
    assert.equal(res.status, 202, res.text);
    return res.json.results[0];
  }
  const drift = { channel: "web", price: "changed" };
  const invalid = batchEvent(drift);
  const held = batchEvent({ ...drift, source: "web" });
  assert.equal((await send(ws.writeKey, invalid)).status, "accepted");
  assert.equal((await send(other, batchEvent(drift))).status, "dropped_contract");
  const blocked = await send(key, held);
  assert.equal(blocked.status, "quarantined_contract");
  assert.deepEqual(blocked.rule_codes.sort(), ["invalid_property_type", "missing_property"]);
  const effects = async () => (await app.pool.query(`
    SELECT (SELECT count(*)::int FROM events WHERE event_id=$1) AS stored,
           (SELECT count(*)::int FROM deliveries WHERE event_id=$1) AS routed,
           (SELECT count(*)::int FROM cdp_events WHERE event_id=$1) AS projected`, [held.event_id])).rows[0];
  assert.deepEqual(await effects(), { stored: 0, routed: 0, projected: 0 });
  assert.equal((await send(key, { ...held, properties: { channel: "web", price: 6 } })).status, "quarantined_contract");
  assert.deepEqual(await effects(), { stored: 0, routed: 0, projected: 0 });
  const fixed = { ...held, properties: { channel: "web", price: 6, currency: "USD" } };
  assert.equal((await send(key, fixed)).status, "accepted");
  assert.equal((await send(key, fixed)).status, "duplicate");
  assert.deepEqual(await effects(), { stored: 1, routed: 1, projected: 1 });
  assert.equal((await send(key, batchEvent({ channel: "store", price: 6 }))).status, "accepted");
  const withdrawal = {
    ...batchEvent(drift), occurred_at: "2026-12-06T10:05:00Z", consent: { scope: "denied" },
  };
  assert.equal((await send(key, withdrawal)).status, "quarantined_contract");
  assert.deepEqual((await app.pool.query("SELECT status FROM deliveries WHERE event_id=$1", [held.event_id])).rows, [
    { status: "blocked_consent" },
  ]);
  const corrected = { ...withdrawal, properties: fixed.properties };
  await send(key, corrected);
  const eligible = await app.pool.query("SELECT status FROM deliveries WHERE event_id=$1 AND status <> 'blocked_consent'", [corrected.event_id]);
  assert.equal(eligible.rowCount, 0);
  const violations = await app.call("GET", endpoint + "/violations", { admin: true });
  for (const marker of [held.event_id, invalid.event_id, "changed", "currency", "channel"]) assert.ok(!violations.text.includes(marker));
  const warnings = violations.json.violations.filter((v: {action_taken: string}) => v.action_taken === "observed");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].source_id, ws.httpSourceId);
  assert.equal(warnings[0].rule_code, "invalid_property_type");
});

test("draft versions can change, published versions survive rollback and retirement", async t => {
  const app = await createTestApp();
  t.after(() => app.drop());
  const ws = await seedWorkspace(app, { scope: "marketing" });
  const path = "/admin/v1/workspaces/" + ws.slug;
  const source = { name: "web", enforcement_mode: "quarantine", version: "v1" };
  const publish = (status: string, versions: object, sources = [source]) => app.call("PUT", path + "/tracking-plans", {
    admin: true, body: { ...plan, status, rules: { ...rules, versions, sources } },
  });
  const v1 = { v1: rules.versions.v1 };
  const altered = { v1: rules.versions.v2 };
  assert.equal((await publish("draft", altered)).status, 200);
  assert.equal((await publish("draft", v1)).status, 200);
  assert.equal((await publish("active", v1)).status, 200);
  const send = async () => (await app.call("POST", "/v1/b", {
    key: ws.writeKey, body: { batch: [batchEvent({ price: 5 })] },
  })).json.results[0].status;
  assert.equal(await send(), "accepted");
  const v2 = await publish("active", rules.versions, [{ ...source, version: "v2" }]);
  assert.equal(v2.status, 200);
  assert.equal(await send(), "quarantined_contract");
  for (const conflict of [
    await publish("active", { ...rules.versions, ...altered }),
    await publish("active", v1),
    await publish("draft", rules.versions),
  ]) {
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(conflict.json.error, "tracking_plan_version_conflict");
  }
  assert.equal(await send(), "quarantined_contract");
  const restored = await publish("active", rules.versions);
  assert.equal(restored.json.version, v2.json.version + 1);
  assert.equal(await send(), "accepted");
  assert.equal((await publish("disabled", rules.versions, [])).status, 200);
  assert.equal((await publish("active", altered)).status, 409);
  assert.equal(await send(), "accepted");
  assert.equal((await publish("active", rules.versions, [{ ...source, version: "v2" }])).status, 200);
  assert.equal(await send(), "quarantined_contract");
});

test("invalid source bindings and unreachable conditional rules fail in Studio and on the server", () => {
  const [source] = rules.sources;
  const versionWith = (property: string, equals: unknown) => ({
    events: { custom_offer: { properties: { ...offer.properties, currency: { required_if: { property, equals } } } } },
  });
  for (const change of [
    { sources: [source, source] },
    { sources: [{ ...source, version: "unknown" }] },
    { sources: [{ ...source, name: " " }] },
    { sources: [{ ...source, name: "Checkout " }] },
    { sources: [{ ...source, enforcement_mode: "bypass" }] },
    { versions: { ...rules.versions, v2: versionWith("currency", "web") } },
    { versions: { ...rules.versions, v2: versionWith("channel", "other") } },
    { versions: { ...rules.versions, v2: versionWith("not_declared", true) } },
  ]) {
    const candidate = { ...plan, rules: { ...rules, ...change } };
    assert.equal(validateTrackingPlan(candidate).ok, false);
    assert.equal(parseTrackingPlan(candidate), undefined);
  }
});

test("generated Web SDK calls typecheck per source, including conditional fields", t => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const generate = (source: string) => spawnSync(process.execPath, ["scripts/tracking-types.ts", source], {
    cwd: root, encoding: "utf8", input: JSON.stringify(plan),
  });
  const failed = generate("not-bound");
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  const dest = mkdtempSync(join(tmpdir(), "connections-track-"));
  t.after(() => rmSync(dest, { recursive: true }));
  for (const source of ["web", "checkout"]) {
    const types = generate(source);
    assert.equal(types.status, 0, types.stderr);
    writeFileSync(join(dest, source + ".ts"), types.stdout);
  }
  const fixture = join(dest, "consumer.mts");
  writeFileSync(fixture, `
    import type { Track as Checkout } from "./checkout.ts";
    import type { Track as Web } from "./web.ts";
    import type { ConnectionsWebClient } from "${join(root, "packages/web/src/client.ts")}";
    declare const client: ConnectionsWebClient;
    const web: Web = client.track.bind(client);
    const checkout: Checkout = client.track.bind(client);
    web("custom_offer", { price: 5 });
    checkout("custom_offer", { channel: "store", price: 5 });
    checkout("custom_offer", { channel: "web", price: 5, currency: "USD" });
    // @ts-expect-error Currency is required for online purchases.
    checkout("custom_offer", { channel: "web", price: 5 });
    // @ts-expect-error The channel is required in v2.
    checkout("custom_offer", { price: 5 });
    // @ts-expect-error Price is numeric on both sources.
    web("custom_offer", { price: "5" });
    // @ts-expect-error The helper covers only declared event names.
    checkout("custom_unknown", { channel: "store", price: 5 });
  `);
  const result = spawnSync(join(root, "node_modules/.bin/tsc"), [
    "--ignoreConfig", "--strict", "--noEmit", "--skipLibCheck", "--module", "nodenext",
    "--allowImportingTsExtensions", "--target", "esnext", fixture,
  ], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
