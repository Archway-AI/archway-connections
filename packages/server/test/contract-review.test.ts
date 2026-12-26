import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryNotifier, evaluateAlerts } from "../src/alerts.ts";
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
      rules: { events: { private_cart_total: { properties: { price: { type: "number", required }, currency: { type: "string", required } } } } },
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
  assert.equal(await send(valid), "accepted");
  assert.equal(await send(valid), "duplicate");
  assert.equal((await review()).open_events, 1);
  const history = await fixture.call("GET", path + "/violations", { admin: true });
  assert.equal(history.json.violations.filter((v: { resolved_at: string | null }) => v.resolved_at).length, 4);
  assert.equal(history.json.violations[0].plan_version, first.version);
  await put(false);
  assert.equal(await send({ ...valid, event_id: "private_cart_002" }), "accepted");
  assert.equal((await review()).open_events, 1, "a relaxed plan must not retire an older violation");
  const retry = { ...invalid, event_id: "private_cart_003" };
  assert.equal(await send(retry), "quarantined_contract");
  const fail = { ...fixture.deps, notifier: { async notify() { throw new Error("local receiver unavailable"); } } };
  assert.equal((await evaluateAlerts(fail)).length, 0);
  const abandoned = await runWithSystemScope(() => claimQuarantines(deps, now));
  assert.equal(abandoned.length, 2);
  assert.equal((await evaluateAlerts(deps)).length, 0);
  now = new Date(+now + 3_600_000);
  assert.equal((await evaluateAlerts(deps)).filter(a => a.kind === "contract_quarantine").length, 2);
  assert.equal((await evaluateAlerts(deps)).length, 0);
  t.diagnostic("Two rule failures raised one redacted alert. Repeated failures stayed open. A different source and a changed plan could not close them.");
});
