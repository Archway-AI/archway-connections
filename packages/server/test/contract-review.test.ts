import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryNotifier, evaluateAlerts } from "../src/alerts.ts";
import { inTransaction } from "../src/deps.ts";
import { parseEvent } from "@archwayai/connections-spec";
import { eq, sql } from "drizzle-orm";
import { sources } from "../src/db/schema.ts";
import { defaultsFor, storeAndRoute } from "../src/ingest.ts";
import { runRetlSync } from "../src/retl/runner.ts";
import { claimQuarantines } from "../src/contracts/review.ts";
import { runWithSystemScope } from "../src/db/client.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";

test("quarantine alerts once per source and clears only after accepting a valid correction for the same contract", async (t) => {
  let now = new Date("2026-12-20T12:00:00Z");
  const fixture = await createTestApp({ now: () => now, adapters: { analytics: fakeAdapter("analytics", "analytics") } });
  t.after(() => fixture.drop());
  const w = await seedWorkspace(fixture, { scope: "marketing", destinations: [{ name: "local", type: "analytics" }] });
  const other = await seedWorkspace(fixture, { slug: "other-shop", scope: "marketing" });
  const base = "/admin/v1/workspaces/" + w.slug;
  const path = base + "/tracking-plans";
  const put = async (required = true) => {
    const plan = await fixture.call("PUT", path, { admin: true, body: {
      name: "Cart", status: "active", enforcement_mode: "quarantine",
      rules: { events: { private_cart_total: { strip_unknown_properties: true, properties: { price: { type: "number", required }, currency: { type: "string", required } } } } },
    } });
    assert.equal(plan.status, 200);
    return plan.json;
  };
  const first = await put();
  const source = await fixture.call("POST", base + "/sources", { admin: true, body: { kind: "http", name: "other", default_consent_scope: "marketing" } });
  assert.equal(source.status, 201);
  const invalid = evt({ event_name: "private_cart_total", event_id: "private_cart_001", properties: { price: "private_price" } });
  const valid = { ...invalid, properties: { price: 42, currency: "USD" } };
  const send = async (event: unknown, key = w.writeKey) => {
    const r = await fixture.call("POST", "/v1/b", { key, body: { batch: [event] } });
    assert.equal(r.status, 202);
    return r.json.results[0].status;
  };
  const review = async (slug = w.slug) => {
    const r = await fixture.call("GET", "/admin/v1/workspaces/" + slug + "/tracking-plans/violations?review=open&limit=1", { admin: true });
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.text, /private_/);
    return r.json;
  };
  assert.equal(await send(invalid), "quarantined_contract");
  const notifier = new MemoryNotifier();
  const deps = { ...fixture.deps, notifier };
  await Promise.all([evaluateAlerts(deps), evaluateAlerts(deps), evaluateAlerts(deps)]);
  assert.equal(notifier.alerts.length, 1);
  assert.equal(notifier.alerts[0]?.kind, "contract_quarantine");
  assert.equal(notifier.alerts[0]?.value, 1);
  assert.doesNotMatch(JSON.stringify(notifier.alerts), /private_|@|properties/);
  assert.equal((await review(other.slug)).open_events, 0);
  assert.equal(await send(invalid), "quarantined_contract");
  now = new Date(+now + 3_600_000);
  await evaluateAlerts(deps);
  assert.equal(notifier.alerts.length, 1);
  assert.equal(await send(valid, source.json.write_key), "accepted");
  assert.equal(await send({ ...invalid, event_id: "private_cart_002" }), "quarantined_contract");
  const open = await review();
  assert.equal(open.violations.length, 1);
  assert.equal(open.open_events, 2);
  const [original] = await fixture.db.select().from(sources).where(eq(sources.id, w.httpSourceId));
  assert.ok(original);
  const correction = parseEvent({ ...valid, properties: { ...valid.properties, stray: true } }, defaultsFor(original, {}, deps));
  assert.ok(correction.ok);
  let delayed!: Promise<string>;
  await runWithSystemScope(() => inTransaction(deps, async tx => {
    assert.equal((await storeAndRoute(tx, original, correction.event)).status, "accepted");
    // Keep the correction uncommitted until the delayed invalid copy reaches the same key.
    let finished = false;
    delayed = send(invalid).finally(() => { finished = true; });
    const deadline = Date.now() + 5000;
    while (!finished && Date.now() < deadline) {
      const blocked = await tx.db.execute(sql`SELECT 1 FROM pg_locks WHERE NOT granted
        AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1`);
      if (blocked.rowCount) break;
    }
  }));
  assert.equal(await delayed, "quarantined_contract");
  assert.equal(await send(valid), "duplicate");
  assert.equal((await review()).open_events, 1);
  const history = await fixture.call("GET", path + "/violations", { admin: true });
  assert.equal(history.json.violations.filter((v: { resolved_at: string | null }) => v.resolved_at).length, 6);
  assert.equal(history.json.violations[0].plan_version, first.version);
  assert.equal(await send(invalid), "quarantined_contract");
  assert.equal((await review()).open_events, 1, "a delayed invalid retry must not reopen a corrected event");
  await put(false);
  assert.equal(await send({ ...valid, event_id: "private_cart_002" }), "accepted");
  assert.equal((await review()).open_events, 1, "a relaxed plan must not retire an older violation");
  const retry = { ...invalid, event_id: "private_cart_003" };
  assert.equal(await send(retry), "quarantined_contract");
  const fail = { ...fixture.deps, notifier: { async notify() { throw new Error("local receiver unavailable"); } } };
  assert.equal((await evaluateAlerts(fail)).length, 0);
  await runWithSystemScope(() => inTransaction(deps, async tx => {
    const abandoned = await claimQuarantines(tx, now);
    assert.equal(abandoned.length, 2);
    assert.equal(await send(retry), "quarantined_contract");
    assert.deepEqual(await claimQuarantines(deps, now), [], "an overlapping worker cannot claim the new retry separately");
  }));
  assert.equal((await evaluateAlerts(deps)).length, 0);
  now = new Date(+now + 3_600_000);
  assert.equal((await evaluateAlerts(deps)).filter(a => a.kind === "contract_quarantine").length, 2);
  assert.equal((await evaluateAlerts(deps)).length, 0);
  t.diagnostic("Two rule failures raised one redacted alert. Repeated failures stayed open. A different source and a changed plan could not close them.");
});

test("a corrected warehouse row clears its own quarantine once before advancing the checkpoint", async t => {
  const fixture = await createTestApp();
  t.after(() => fixture.drop());
  const w = await seedWorkspace(fixture);
  const base = "/admin/v1/workspaces/" + w.slug;
  const plan = await fixture.call("PUT", base + "/tracking-plans", { admin: true, body: {
    name: "Members", status: "active", enforcement_mode: "quarantine",
    rules: { events: { member_change: { properties: { tier: { type: "string", enum: ["vip"] } } } } },
  } });
  assert.equal(plan.status, 200);
  const sync = await fixture.call("POST", base + "/retl/syncs", { admin: true, body: {
    name: "members", driver: "postgres", connection_ref: "warehouse", query_sql: "SELECT user_id, tier FROM people",
    primary_key_column: "user_id", event_name: "member_change", event_type: "track", default_consent_scope: "analytics",
    column_mapping: { user_id: "user_id", properties: { tier: "tier" } },
  } });
  assert.equal(sync.status, 201);
  const run = (tier: string) => runRetlSync(fixture.deps, sync.json.id, {
    workspaceId: w.workspaceId, driver: { query: async () => [{ user_id: "customer_1", tier }] },
  });
  const open = async () => (await fixture.call("GET", base + "/tracking-plans/violations?review=open", { admin: true })).json.open_events;
  assert.equal((await run("other")).events_rejected, 1);
  assert.equal(await open(), 1);
  assert.equal((await run("vip")).events_accepted, 1);
  assert.equal(await open(), 0);
  assert.equal((await run("vip")).unchanged, 1);
});
