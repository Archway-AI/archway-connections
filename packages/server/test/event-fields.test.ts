import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { chRows } from "@archwayai/connections-destinations";
import { createTestClickHouse, SKIP_MESSAGE } from "@archwayai/connections-destinations/clickhouse/testing";
import { moneyView, type ArchwayEvent } from "@archwayai/connections-spec";
import { poisonIdentityFromRaw } from "../src/cdp/idr.ts";
import { sql } from "drizzle-orm";
import { ingestRaw } from "../src/ingest.ts";
import { events, sources } from "../src/db/schema.ts";
import { backfillEvents } from "../src/sinks/backfill.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";

it("applies the same identity sentinel policy to each visitor alias", () => {
  for (const input of [{ anonymousId: "guest" }, { identity: { anonymous_id: "guest" } }, { identity: { anonymousId: "guest" } }]) {
    assert.deepEqual(poisonIdentityFromRaw(input), { idType: "instance_id", idValueNorm: "guest" });
  }
});

it("keeps one visitor key and currency-scoped amounts through collection, Postgres and ClickHouse replay", async (ctx) => {
  const app = await createTestApp();
  ctx.after(() => app.drop());
  const w = await seedWorkspace(app);
  const send = (properties: object) => app.call("POST", "/v1/track", { key: w.writeKey, body: {
    type: "track", event: "Order Completed", messageId: "msg_visitor1", identity: { anonymous_id: "visitor1" },
    timestamp: "2026-12-06T10:00:00Z", consent: { scope: "analytics" }, properties,
  } });
  const amounts = { order_id: "order1", currency: "KWD", revenue: "12.345", total: "13.500", value_minor: 14000 };
  const invalid = await send({ ...amounts, revenue_minor: 100 });
  assert.equal(invalid.json.accepted, 0, invalid.text);
  assert.equal((await app.db.select().from(events)).length, 0);
  const response = await send(amounts);
  assert.equal(response.json.accepted, 1, response.text);
  const [row] = await app.db.select().from(events);
  const saved = row!.payload as ArchwayEvent;
  assert.equal(saved.identity.instance_id, "visitor1");
  assert.equal(saved.event_name, "purchase_observed");
  assert.deepEqual(moneyView(saved), { revenue: "12.345", order_total: "13.500" });
  assert.equal(saved.properties.value_minor, 14000);
  const ch = await createTestClickHouse();
  if (!ch) return ctx.skip(SKIP_MESSAGE);
  ctx.after(() => ch.drop());
  for (let i = 0; i < 2; i++) await backfillEvents(app.db, ch.target, { workspaceId: w.workspaceId });
  const rows = await chRows(ch.target, `SELECT instance_id AS anonymous_id, currency, value_minor,
    JSONExtractInt(properties_json, 'revenue_minor'), JSONExtractInt(properties_json, 'order_total_minor')
    FROM events FINAL WHERE workspace_id = '${w.workspaceId}' AND event_name = 'purchase_observed'`);
  assert.deepEqual(rows, [["visitor1", "KWD", "14000", "12345", "13500"]]);
});

it("uses trusted order totals and per-refund amounts for scoring before falling back to legacy values", async (ctx) => {
  const now = new Date("2026-12-10T10:00:00Z");
  const app = await createTestApp({ cdpEnabled: true, now: () => now });
  ctx.after(() => app.drop());
  const w = await seedWorkspace(app, { scope: "marketing" });
  const engine = (await app.db.select().from(sources)).find((s) => s.id === w.engineSourceId)!;
  const base = { userId: "buyer", consent: { scope: "marketing" }, source: "server" };
  const payment = { currency: "USD", order_id: "shop-id" };
  await ingestRaw(app.deps, engine, [
    { ...base, event_id: "order_verified", event_name: "purchase", occurred_at: "2026-12-10T09:50:00Z",
      properties: { ...payment, revenue: 3, total: 4, value_minor: 350 } },
    { ...base, event_id: "refund_verified", event_name: "refund", occurred_at: "2026-12-10T09:55:00Z",
      properties: { ...payment, refund_id: "return1", refund: 1, value_minor: 200 } },
  ], {});
  await ingestRaw(app.deps, engine, [50, 120].map((n) => ({
    ...base, event_id: "snapshot_" + n, event_name: "refund", occurred_at: "2026-12-10T09:56:00Z",
    properties: { ...payment, refund_id: "snapshot_" + n, cumulative_refund_minor: n, value_minor: n },
  })), {});
  const readme = readFileSync(new URL("../../spec/README.md", import.meta.url), "utf8");
  const query = readme.split("```sql\n")[1]!.split("```")[0]!;
  const revenue = async () => (await app.db.$client.query(query, [w.workspaceId])).rows;
  assert.deepEqual(await revenue(), [{ currency: "USD", revenue_minor: "300" }]);
  await ingestRaw(app.deps, engine, [
    { ...base, event_id: "duplicate_order", event_name: "purchase", occurred_at: "2026-12-10T09:54:00Z",
      properties: { ...payment, revenue_minor: 300, order_total_minor: 400 } },
  ], {});
  assert.deepEqual(await revenue(), [{ currency: "USD", revenue_minor: "300" }]);
  const orders = await app.db.execute(sql`SELECT total_minor::int FROM commerce_orders WHERE workspace_id = ${w.workspaceId}::uuid`);
  assert.deepEqual(orders.rows, [{ total_minor: 400 }]);
  const scores = await app.call("POST", "/admin/v1/workspaces/" + w.slug + "/cdp/scores/compute", {
    admin: true, body: { asOf: "2026-12-10T10:01:00Z", currency: "USD" },
  });
  assert.equal(scores.status, 200, scores.text);
  assert.equal(scores.json.calibration.gamma, 140); // The largest snapshot (120) overlaps the individual refund (100).
});
