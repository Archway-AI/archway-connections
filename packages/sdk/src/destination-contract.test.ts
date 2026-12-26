import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { classifyByStatus, defineActionDestination, describeAdapter, failAll, okAll } from "@archwayai/connections-sdk";
import { assertDestinationCompatibility, compareDestinationContracts, runContractCase } from "@archwayai/connections-sdk/testing";
import type { DestinationContract, DestinationContractChange } from "@archwayai/connections-sdk/testing";

const url = "https://rewards.invalid/credits";
const rewards = defineActionDestination({
  type: "rewards",
  label: "Rewards",
  category: "analytics",
  credentialKeys: ["token"],
  configSchema: z.object({ program: z.string() }),
  limits: { maxBatchSize: 25, requestsPerSecond: 2 },
  classify: classifyByStatus,
  actions: {
    credit: {
      key: "credit",
      name: "Issue credit",
      description: "Credit each qualifying event once.",
      defaultTrigger: 'event_name == "loyalty_credit"',
      category: "marketing",
      fieldsSchema: z.object({ event: z.string(), program: z.string(), points: z.number().int().positive() }),
      map(event, { config }) {
        return {
          kind: "item", vendorEventName: "Credit", matchInputs: [],
          payload: { event: event.event_id, program: config.program, points: event.properties.points },
        };
      },
      async perform(items, ctx) {
        const response = await ctx.fetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${ctx.credentials.token}` },
          body: JSON.stringify(items.map(({ payload }) => payload)),
        });
        return {
          http: [],
          outcomes: response.ok ? okAll(items.length) : failAll(items.length, { status: response.status, message: "credit failed" }),
        };
      },
    },
  },
});

const manifest = describeAdapter(rewards);
const credit = manifest.actions[0]!;
const current: DestinationContract = { revision: "v1", manifest, oauthScopes: ["credits.write"] };
const bindings = [
  { workspaceId: "one", destinationId: "d1", type: "rewards", config: { program: "PRIVATE" } },
  { workspaceId: "one", destinationId: "d2", type: "other" },
  { workspaceId: "two", destinationId: "d1", type: "rewards", enabled: false },
];

test("a partner action advertises its schema and sends only the eligible payload through the SDK", async () => {
  const original = defineActionDestination({ ...rewards, actions: {} });
  const before = { ...current, revision: "v0", manifest: describeAdapter(original) };
  assert.throws(() => assertDestinationCompatibility(before, current, bindings), assert.AssertionError);
  assert.equal(credit.key, "credit");
  assert.deepEqual(credit.fields_schema.required, ["event", "program", "points"]);
  const event = { event_name: "loyalty_credit", source: "server", properties: { points: 15 }, consent: { scope: "marketing" } };
  await runContractCase(original, {
    name: "formerly ignored event",
    sources: [{ url: "https://rewards.invalid/contract/v0", retrievedOn: "2026-12-26", note: "Synthetic local test" }],
    config: { program: "summer" }, credentials: {}, events: [{ ...event, event_id: "evt_awarded" }],
    expect: { map: [{ kind: "skip" }] },
  });
  for (const status of [202, 401, 429]) {
    await runContractCase(rewards, {
      name: "synthetic loyalty contract",
      sources: [{ url: "https://rewards.invalid/contract/v1", retrievedOn: "2026-12-26", note: "Synthetic local test only" }],
      config: { program: "summer" },
      credentials: { token: "fake-token" },
      events: [
        { ...event, event_id: "evt_awarded" },
        { ...event, event_id: "evt_blocked", consent: { scope: "analytics" } },
        { ...event, event_id: "evt_invalid", properties: { points: -1 } },
      ],
      expect: {
        map: [{ kind: "item", vendorEventName: "Credit" }, { kind: "skip" }, { kind: "skip" }],
        requests: [{
          method: "POST", url, headers: { Authorization: "Bearer fake-token" },
          body: [{ event: "evt_awarded", program: "summer", points: 15 }],
        }],
      },
      responses: [{ status }],
      outcomes: [status === 202 ? { ok: true } : { ok: false, class: status === 401 ? "reauth" : "retry" }],
    });
  }
});

test("appending a new action can expand routing for enabled and paused bindings", () => {
  const previous = JSON.parse(JSON.stringify(current)) as DestinationContract;
  const bonus = { ...credit, key: "bonus", default_trigger: 'event_name == "bonus"' };
  const next = { ...current, revision: "v2", manifest: { ...manifest, actions: [credit, bonus] } };
  const result = compareDestinationContracts(previous, next, bindings);
  assert.equal(result.compatible, false);
  assert.deepEqual(result.changes, [{ code: "action_added", action: "bonus" }]);
  assert.deepEqual(result.affected.map(binding => binding.workspaceId), ["one", "two"]);
  const reordered = { ...next, manifest: { ...manifest, actions: [bonus, credit] } };
  assert.throws(() => assertDestinationCompatibility(previous, reordered, bindings), assert.AssertionError);
});

test("field, auth and routing changes each block conformance and identify only affected destinations", () => {
  const next = { ...current, revision: "v2" };
  const cases: [DestinationContractChange["code"], DestinationContract][] = [
    ["credential_keys", { ...next, manifest: { ...manifest, credential_keys: ["PRIVATE_TOKEN_KEY"] } }],
    ["oauth_scopes", { ...next, oauthScopes: ["credits.write", "PRIVATE_SCOPE"] }],
    ["config_schema", { ...next, manifest: { ...manifest, config_schema: { required: ["PRIVATE_CONFIG"] } } }],
    ["fields_schema", { ...next, manifest: { ...manifest, actions: [{ ...credit, fields_schema: { enum: ["PRIVATE_FIELD"] } }] } }],
    ["default_trigger", { ...next, manifest: { ...manifest, actions: [{ ...credit, default_trigger: 'event_name == "PRIVATE"' }] } }],
    ["action_removed", { ...next, manifest: { ...manifest, actions: [] } }],
    ["category", { ...next, manifest: { ...manifest, category: "service" } }],
  ];
  for (const [code, candidate] of cases) {
    const result = compareDestinationContracts(current, candidate, bindings);
    assert.equal(result.compatible, false);
    assert.deepEqual(result.changes.map((change) => change.code), [code]);
    assert.deepEqual(result.affected, [
      { workspaceId: "one", destinationId: "d1" }, { workspaceId: "two", destinationId: "d1" },
    ]);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
    assert.throws(() => assertDestinationCompatibility(current, candidate, bindings), (err) => {
      assert.ok(err instanceof assert.AssertionError);
      assert.doesNotMatch(err.message, /PRIVATE/);
      assert.match(err.message, /two/);
      return true;
    });
    assert.throws(() => assertDestinationCompatibility(current, candidate, []), assert.AssertionError);
  }
});

test("auth order is irrelevant, missing scope declarations and duplicate actions fail closed", () => {
  const original = { ...current, oauthScopes: ["read", "write"] };
  const reordered = { ...original, revision: "v2", oauthScopes: ["write", "read"] };
  assertDestinationCompatibility(original, reordered, bindings);
  const missing = JSON.parse(JSON.stringify({ ...reordered, oauthScopes: undefined }));
  assert.throws(() => assertDestinationCompatibility(original, missing, bindings), assert.AssertionError);
  const duplicate = { ...reordered, manifest: { ...manifest, actions: [credit, credit] } };
  assert.throws(() => assertDestinationCompatibility(original, duplicate, bindings), assert.AssertionError);
});
