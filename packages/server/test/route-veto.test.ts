import assert from "node:assert/strict";
import { it } from "node:test";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, fakeAdapter, seedWorkspace } from "./helpers.ts";

it("independent bindings respect typed filters, aliases, consent and both levels of an integration veto", async ctx => {
  const t = await createTestApp({
    adapters: { klaviyo: fakeAdapter("klaviyo", "marketing") },
    credentials: { get: async () => ({ token: "fixture" }) },
  });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { scope: "marketing" });
  for (const [name, when] of [["exact", "properties.flag == false || properties.flag == 0"], ["present", "exists(properties.flag)"]]) {
    const created = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations`, {
      admin: true, body: {
        name, type: "klaviyo", enabled: true, config: {},
        event_filter: { include: ["route_check", "excluded"], exclude: ["excluded"], when },
      },
    });
    assert.equal(created.status, 201, created.text);
  }

  function message(id: string, flag?: unknown, integrations?: Record<string, boolean>) {
    return {
      type: "track", event: "Route Check", messageId: "route_" + id, anonymousId: id,
      properties: { flag }, integrations, consent: { scope: "marketing" },
    };
  }
  const post = async (batch: ReturnType<typeof message>[], integrations?: Record<string, boolean>) => {
    const res = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { batch, integrations } });
    assert.equal(res.status, 202);
    assert.equal(res.json.rejected, 0);
  };
  await post([
    message("absent"), message("null", null), message("false", false), message("zero", 0),
    message("array", [false]), message("empty", []), message("string", "0"),
    message("named", 0, { All: false, Klaviyo: true }),
    message("unknown", 0, { All: false, Unknown: true }),
    message("unknown_veto", 0, { Klaviyo: true, Unknown: false }),
    message("alias_veto", false, { Klaviyo: true, "Klaviyo (Actions)": false }),
    { ...message("excluded", 0), event: "Excluded" },
    { ...message("denied", false), consent: { scope: "denied" } },
  ]);
  await post([message("batch_veto", 0, { Klaviyo: true })], { Klaviyo: false });
  await post([message("item_veto", 0, { Klaviyo: false })], { All: false, Klaviyo: true });

  await runWorkerOnce(t.deps, { limit: 100 });
  const results = await t.pool.query(`SELECT d.name, a.event_id FROM deliveries a
    JOIN destinations d ON d.id=a.destination_id WHERE a.status='delivered' ORDER BY d.name, a.event_id`);
  const expected = {
    exact: ["false", "named", "zero"],
    present: ["array", "empty", "false", "named", "string", "zero"],
  };
  assert.deepEqual(results.rows, Object.entries(expected).flatMap(([name, ids]) => ids.map(id => ({ name, event_id: "route_" + id }))));
  assert.deepEqual([...t.vendor.received.entries()].sort(), [
    ["route_array", 1], ["route_empty", 1], ["route_false", 2], ["route_named", 2], ["route_string", 1], ["route_zero", 2],
  ]);
});
