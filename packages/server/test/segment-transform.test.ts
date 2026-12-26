import assert from "node:assert/strict";
import { it } from "node:test";
import { klaviyoAdapter, redactKlaviyoBody } from "@archwayai/connections-destinations";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";

it("persists Segment copy behavior and delivers transformed scalar properties to Klaviyo only with consent", async ctx => {
  // createTestApp captures the adapter's HTTP requests in memory.
  const app = await createTestApp({
    adapters: { klaviyo: klaviyoAdapter },
    credentials: { async get() { return { private_api_key: "local-fixture" }; } },
    now: () => new Date("2026-12-23T12:00:00Z"),
  });
  ctx.after(() => app.drop());
  app.vendor.respond = () => ({ status: 202 });
  const workspace = await seedWorkspace(app, { slug: "pathchecks", scope: "marketing" });
  const root = "/admin/v1/workspaces/pathchecks/destinations";
  const transform = {
    version: "archway.transform/1",
    ops: [
      { op: "copy", from: "properties.cart.discount.amount", target: "properties.discount", path_mode: "segment" },
      { op: "copy", from: "properties.cart.label", target: "properties.label", path_mode: "segment" },
      { op: "copy", from: "properties.cart.discount.amount", target: "properties.strict_discount" },
    ],
  };
  const created = await app.call("POST", root, {
    admin: true, body: {
      type: "klaviyo", name: "Cart", enabled: true, test_mode: false, credential_ref: "local",
      config: { transform, eventMap: { cart_view: "Cart Viewed" } },
    },
  });
  assert.equal(created.status, 201, created.text);
  const readback = await app.call("GET", root, { admin: true });
  assert.deepEqual(readback.json[0].config.transform, transform);
  const event = {
    event_name: "cart_viewed", event_id: "evt_segment_paths", occurred_at: "2026-12-23T11:59:00Z",
    identity: { instance_id: "instance_01" }, traits: { email: "buyer@example.test" },
    consent: { scope: "marketing" }, properties: { cart: { discount: 0, label: "京都 🎨" } },
  };
  const preview = await app.call("POST", root + "/" + created.json.id + "/test-send", { admin: true, body: { event, preview: true } });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.decision.kind, "pending", preview.text);
  assert.equal(preview.json.dry_run, true);
  assert.equal(app.vendor.requests.length, 0);
  const denied = { ...event, event_id: "evt_path_denied", identity: { instance_id: "instance_02" },
    traits: { email: "other@example.test" }, consent: { scope: "denied" } };
  const batch = await app.call("POST", "/v1/b", { key: workspace.writeKey, body: { events: [event, denied] } });
  assert.equal(batch.status, 202, batch.text);
  assert.equal(batch.json.accepted, 2);
  assert.equal(batch.json.results[0].consent_scope, "marketing");
  assert.equal(batch.json.results[1].consent_scope, "denied");
  assert.deepEqual(batch.json.results[1].routed, { [created.json.id]: "blocked_consent" });
  await runWorkerOnce(app.deps);
  assert.equal((await runWorkerOnce(app.deps)).claimed, 0);
  assert.equal(app.vendor.requests.length, 1);
  const { body } = app.vendor.requests[0]!;
  const { attributes } = JSON.parse(body).data;
  assert.deepEqual(preview.json.preview.body, redactKlaviyoBody(JSON.parse(body)));
  assert.equal(attributes.metric.data.attributes.name, "Cart Viewed");
  assert.equal(attributes.unique_id, event.event_id);
  assert.deepEqual(attributes.properties, { discount: 0, label: "京都 🎨" });
});
