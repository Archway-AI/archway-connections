import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { klaviyoAdapter, segmentAdapter } from "@archwayai/connections-destinations";
import { eq } from "drizzle-orm";
import { destinations, events, sources } from "../src/db/schema.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp } from "./helpers.ts";

const base = "/admin/v1/workspaces/shop";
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

async function setup(ctx: TestContext) {
  const t = await createTestApp({
    adapters: { segment: segmentAdapter, klaviyo: klaviyoAdapter },
    credentials: { async get() { throw new Error("Rehearsals must not resolve provider keys"); } },
  });
  ctx.after(() => t.drop());
  const workspace = await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug: "shop", name: "Shop" } });
  assert.equal(workspace.status, 201);
  const http = await t.call("POST", base + "/sources", { admin: true, body: { kind: "http", environment: "test", name: "Web" } });
  assert.equal(http.status, 201);
  const pixel = await t.call("POST", base + "/sources", { admin: true, body: { kind: "pixel", environment: "test", name: "Storefront" } });
  assert.equal(pixel.status, 201);
  const migrate = (body: object) => t.call("POST", base + "/website-migration", {
    admin: true, body: { source_id: pixel.json.id, ...body },
  });
  const review = () => migrate({ action: "review", manifest });
  const save = (revision: string) => migrate({ action: "setup", manifest, revision });
  const track = (id: string, event: string, scope = "marketing") => t.call("POST", "/v1/t", {
    key: pixel.json.write_key, body: {
      event, messageId: id, userId: "example", consent: { scope },
      ...(event === "Order Completed" && { properties: { orderId: "sample", currency: "USD", revenue: 42 } }),
    },
  });
  return { t, httpSourceId: http.json.id, source: pixel.json.id, writeKey: pixel.json.write_key, migrate, review, save, track };
}

it("imports one test pair, preserves disabled mappings, drains and hands off only future consented traffic", async ctx => {
  const { t, migrate, review, save, track } = await setup(ctx);
  const plan = await review();
  assert.equal(plan.json.state, "review");
  assert.deepEqual(plan.json.mappings.filter((r: {enabled: boolean}) => !r.enabled).map((r: {event: string}) => r.event), ["checkout_started", "purchase_observed"]);
  assert.equal((await t.db.select().from(destinations)).length, 0);
  assert.equal((await save("0".repeat(64))).status, 409);
  const responses = await Promise.all([save(plan.json.revision), save(plan.json.revision)]);
  for (const r of responses) assert.equal(r.json.owner, "segment", r.text);
  const routes = await t.db.select().from(destinations);
  assert.equal(routes.length, 2);
  assert.ok(routes.every(d => d.testMode && d.consentCategory === "marketing"));
  const segment = routes.find(d => d.type === "segment")!.id;
  const klaviyo = routes.find(d => d.type === "klaviyo")!.id;
  assert.deepEqual((await track("web_segment_0001", "Product Viewed")).json.results[0].routed, { [segment]: "pending" });
  const preview = () => migrate({ action: "preview", to: "direct" });
  const apply = (revision: string) => migrate({ action: "apply", to: "direct", revision });
  const busy = await preview();
  assert.equal(busy.json.result.unsettled, 1);
  assert.equal((await apply(busy.json.result.revision)).json.error, "unsettled_deliveries");
  await runWorkerOnce(t.deps);
  const ready = await preview();
  assert.equal(ready.json.result.comparison.both, 1);
  assert.equal((await apply(ready.json.result.revision)).json.owner, "direct");
  assert.equal((await apply(ready.json.result.revision)).status, 409);
  assert.equal((await migrate({ action: "inspect" })).json.owner, "direct");
  assert.deepEqual((await track("web_direct_0001", "Product Added")).json.results[0].routed, { [klaviyo]: "pending" });
  assert.deepEqual((await track("web_direct_0002", "Checkout Started")).json.results[0].routed, { [klaviyo]: "filtered" });
  assert.deepEqual((await track("web_direct_0003", "Order Completed")).json.results[0].routed, { [klaviyo]: "filtered" });
  assert.deepEqual((await track("web_direct_0004", "Product Added", "unknown")).json.results[0].routed, { [klaviyo]: "blocked_consent" });
  await runWorkerOnce(t.deps);
  const rollback = await migrate({ action: "preview", to: "segment" });
  assert.equal((await migrate({ action: "apply", to: "segment", revision: rollback.json.result.revision })).json.owner, "segment");
  assert.deepEqual((await track("web_return_0001", "Product Viewed")).json.results[0].routed, { [segment]: "pending" });
  await runWorkerOnce(t.deps);
  assert.equal(t.vendor.requests.length, 0);
});

it("rehearses explicitly enabled checkout and observed orders on both routes without verifying a sale", async ctx => {
  const { t, review, migrate, track, writeKey } = await setup(ctx);
  const all = { ...manifest, subscriptions: manifest.subscriptions.map(s => ({ ...s, enabled: true })) };
  const previous = await review();
  const plan = await migrate({ action: "review", manifest: all });
  assert.equal(plan.status, 200, plan.text);
  assert.deepEqual(plan.json.mappings.slice(3), [
    { trigger: "Checkout Started", event: "checkout_started", action: "Create event", enabled: true },
    { trigger: "Order Completed", event: "purchase_observed", action: "Create event", enabled: true },
  ]);
  const install = (revision: string) => migrate({ action: "setup", manifest: all, revision });
  assert.equal((await install(previous.json.revision)).json.error, "stale_preview");
  assert.equal((await install(plan.json.revision)).json.owner, "segment");
  const routes = await t.db.select().from(destinations);
  assert.equal(routes.length, 2);
  for (const route of routes) {
    assert.ok(route.testMode);
    assert.deepEqual(route.config.eventMap, {
      product_added: "Product Added", product_view: "Product Viewed",
      checkout_started: "Checkout Started", purchase_observed: "Order Completed",
    });
  }
  const relay = routes.find(d => d.type === "segment")!.id;
  const direct = routes.find(d => d.type === "klaviyo")!.id;
  assert.deepEqual((await track("web_cart_0001", "Checkout Started")).json.results[0].routed, { [relay]: "pending" });
  assert.deepEqual((await track("web_order_0001", "Order Completed")).json.results[0].routed, { [relay]: "pending" });
  assert.equal((await track("web_order_0001", "Order Completed")).json.results[0].status, "duplicate");
  const wrongType = await t.call("POST", "/v1/batch", { key: writeKey, body: {
    batch: [{ type: "page", event: "Checkout Started", userId: "example", messageId: "web_page_0001", consent: { scope: "marketing" } }],
  } });
  assert.deepEqual(wrongType.json.results[0].routed, { [relay]: "filtered" });
  assert.equal((await migrate({ action: "preview", to: "direct" })).json.result.unsettled, 2);
  await runWorkerOnce(t.deps);
  await runWorkerOnce(t.deps);
  const preview = await migrate({ action: "preview", to: "direct" });
  assert.equal(preview.json.result.unsettled, 0);
  assert.deepEqual(preview.json.result.comparison, { both: 2, neither: 1, segment_only: 0, direct_only: 0 });
  assert.equal((await migrate({ action: "apply", to: "direct", revision: preview.json.result.revision })).json.owner, "direct");
  assert.deepEqual((await track("web_order_0002", "Order Completed")).json.results[0].routed, { [direct]: "pending" });
  const [stored] = await t.db.select().from(events).where(eq(events.eventId, "web_order_0002"));
  assert.equal(stored?.eventName, "purchase_observed");
  assert.equal(stored?.trust, 1);
  await runWorkerOnce(t.deps);
  const engine = await t.call("POST", base + "/sources", { admin: true, body: { kind: "engine", environment: "test", name: "Signed" } });
  assert.equal(engine.status, 201);
  assert.deepEqual((await track("web_order_0003", "Order Completed")).json.results[0].routed, { [direct]: "skipped" });
  assert.deepEqual((await track("web_cart_0002", "Checkout Started")).json.results[0].routed, { [direct]: "pending" });
  await runWorkerOnce(t.deps);
  const rollback = await migrate({ action: "preview", to: "segment" });
  assert.deepEqual(rollback.json.result.comparison, { both: 2, neither: 4, segment_only: 0, direct_only: 0 });
  assert.equal((await migrate({ action: "apply", to: "segment", revision: rollback.json.result.revision })).json.owner, "segment");
  assert.deepEqual((await track("web_order_0004", "Order Completed")).json.results[0].routed, { [relay]: "skipped" });
  assert.deepEqual((await track("web_cart_0003", "Checkout Started", "denied")).json.results[0].routed, { [relay]: "blocked_consent" });
  assert.deepEqual((await track("web_order_0005", "Order Completed", "denied")).json.results[0].routed, { [relay]: "blocked_consent" });
  assert.equal(t.vendor.requests.length, 0);
});

it("keeps checkout-only routing separate from orders and rejects a legacy relay for that mapping", async ctx => {
  const { t, migrate, track } = await setup(ctx);
  const checkout = {
    ...manifest, subscriptions: manifest.subscriptions.map(s => ({ ...s, enabled: s.trigger === "Checkout Started" })),
  };
  const plan = await migrate({ action: "review", manifest: checkout });
  assert.equal((await migrate({ action: "setup", manifest: checkout, revision: plan.json.revision })).json.owner, "segment");
  assert.deepEqual(Object.values((await track("only_cart_0001", "Checkout Started")).json.results[0].routed), ["pending"]);
  assert.deepEqual(Object.values((await track("only_cart_0002", "Order Completed")).json.results[0].routed), ["filtered"]);
  await t.db.update(destinations).set({ config: { region: "us", targets: ["Klaviyo"] } }).where(eq(destinations.type, "segment"));
  assert.equal((await migrate({ action: "inspect" })).json.error, "website_route_conflict");
});

it("rejects unsupported imports, cross-source changes, live routes and changes after review", async ctx => {
  const { t, httpSourceId, source, migrate, review, save } = await setup(ctx);
  assert.equal((await migrate({ action: "review", source_id: httpSourceId, manifest })).json.error, "test_pixel_required");
  for (const invalid of [
    { ...manifest, unexpected: true },
    { ...manifest, subscriptions: manifest.subscriptions.map(s => ({ ...s, enabled: "true" })) },
    { ...manifest, subscriptions: manifest.subscriptions.map(s => ({ ...s, trigger: "Identify" })) },
    { ...manifest, subscriptions: manifest.subscriptions.map(s => ({ ...s, enabled: false })) },
  ]) {
    assert.equal((await migrate({ action: "review", manifest: invalid })).status, 400);
  }
  const plan = await review();
  const patchSource = (body: object) => t.call("PATCH", base + "/sources/" + source, { admin: true, body });
  await patchSource({ environment: "production" });
  assert.equal((await save(plan.json.revision)).json.error, "test_pixel_required");
  await patchSource({ environment: "test", default_consent_scope: "marketing" });
  assert.equal((await save(plan.json.revision)).json.error, "test_pixel_required");
  await patchSource({ default_consent_scope: "unknown" });
  assert.equal((await save(plan.json.revision)).status, 200);
  const snapshot = await migrate({ action: "preview", to: "direct" });
  const direct = (await t.db.select().from(destinations)).find(d => d.type === "klaviyo")!;
  const patch = (body: object) => t.call("PATCH", base + "/destinations/" + direct.id, { admin: true, body });
  assert.equal((await patch({ retry_window_hours: 12 })).status, 200);
  const apply = () => migrate({ action: "apply", to: "direct", revision: snapshot.json.result.revision });
  assert.equal((await apply()).json.error, "stale_preview");
  assert.equal((await patch({ test_mode: false })).json.error, "test_route_required");
  assert.equal((await patch({ credential_ref: "other" })).json.error, "test_route_required");
  assert.equal((await patch({ consent_category: "analytics" })).json.error, "use_rehearsal_controls");
  assert.equal((await patch({ enabled: true })).json.error, "use_rehearsal_controls");
  assert.equal((await apply()).json.error, "stale_preview");
  assert.equal((await t.db.select().from(destinations)).find(d => d.enabled)?.type, "segment");
});

it("binds the reviewed subscription states and keeps a supported but disabled metric off after reopening", async ctx => {
  const { t, migrate, review, track } = await setup(ctx);
  const subset = {
    ...manifest, subscriptions: manifest.subscriptions.map(s => ({ ...s, enabled: s.trigger === "Identify" })),
  };
  const previous = await review();
  const setupSubset = (revision: string) => migrate({ action: "setup", manifest: subset, revision });
  assert.equal((await setupSubset(previous.json.revision)).json.error, "stale_preview");
  assert.equal((await t.db.select().from(destinations)).length, 0);
  const current = await migrate({ action: "review", manifest: subset });
  assert.equal((await setupSubset(current.json.revision)).status, 200);
  const inspect = await migrate({ action: "inspect" });
  assert.deepEqual(inspect.json.mappings, current.json.mappings);
  assert.equal((await track("web_subset_001", "Product Viewed")).json.results[0].status, "accepted");
  const candidate = await migrate({ action: "preview", to: "direct" });
  assert.equal(candidate.json.result.unsettled, 0);
  assert.equal(candidate.json.result.comparison.neither, 1);
  assert.equal((await migrate({ action: "apply", to: "direct", revision: candidate.json.result.revision })).status, 200);
  const another = await track("web_subset_002", "Product Added");
  assert.deepEqual(Object.values(another.json.results[0].routed), ["filtered"]);
  assert.equal((await migrate({ action: "inspect" })).json.owner, "direct");
});

it("requires an isolated workspace at review and again at setup", async ctx => {
  const { t, review, save } = await setup(ctx);
  const reviewed = await review();
  assert.equal(reviewed.status, 200);
  const added = await t.call("POST", base + "/sources", { admin: true, body: { kind: "http", name: "Live" } });
  assert.equal(added.status, 201);
  assert.equal((await review()).json.error, "website_test_workspace_required");
  assert.equal((await save(reviewed.json.revision)).json.error, "website_test_workspace_required");
  assert.equal((await t.db.select().from(destinations)).length, 0);
});

it("serializes a production source racing setup so only one can succeed", async ctx => {
  const { t, review, save } = await setup(ctx);
  const reviewed = await review();
  const [installed, created] = await Promise.all([
    save(reviewed.json.revision),
    t.call("POST", base + "/sources", { admin: true, body: { kind: "http", name: "Live" } }),
  ]);
  assert.deepEqual([installed.status, created.status], installed.status === 200 ? [200, 409] : [409, 201]);
  assert.equal((installed.status === 409 ? installed : created).json.error, "website_test_workspace_required");
});

it("prevents live sources, syncs and implicit marketing after installing a Website rehearsal", async ctx => {
  const { t, review, save, httpSourceId, source } = await setup(ctx);
  assert.equal((await save((await review()).json.revision)).status, 200);
  const create = (body: object) => t.call("POST", base + "/sources", { admin: true, body });
  const patch = (id: string, body: object) => t.call("PATCH", base + "/sources/" + id, { admin: true, body });
  const sync = await t.call("POST", base + "/retl/syncs", { admin: true, body: {
    name: "live", driver: "postgres", connection_ref: "profiles", query_sql: "SELECT id FROM profiles", primary_key_column: "id",
  } });
  assert.equal(sync.json.error, "website_test_workspace_required");
  assert.equal((await create({ kind: "http", name: "Live" })).json.error, "website_test_workspace_required");
  assert.equal((await patch(httpSourceId, { environment: "production" })).json.error, "website_test_workspace_required");
  assert.equal((await patch(source, { default_consent_scope: "marketing" })).json.error, "use_rehearsal_controls");
  assert.equal((await patch(source, { environment: "preview" })).json.error, "use_rehearsal_controls");
  assert.equal((await patch(source, { rate_limit_per_minute: 120 })).status, 200);
  assert.equal((await create({ kind: "pixel", name: "Test", environment: "test" })).status, 201);
  const rows = await t.db.select().from(sources);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(s => s.environment === "test" && s.defaultConsentScope === "unknown"));
});

it("isolates consent across sources before and after rehearsal setup", async ctx => {
  const { t, review, save, httpSourceId } = await setup(ctx);
  const create = (name: string) => t.call("POST", base + "/destinations", { admin: true, body: {
    type: "klaviyo", name, enabled: true, test_mode: false, credential_ref: "other",
    event_filter: { source_ids: [httpSourceId] },
  } });
  const plan = await review();
  const other = await create("Other");
  assert.equal(other.status, 201);
  assert.equal((await review()).status, 409);
  assert.equal((await save(plan.json.revision)).status, 409);
  const change = (test_mode: boolean) => t.call("PATCH", base + "/destinations/" + other.json.id,
    { admin: true, body: { test_mode } });
  assert.equal((await change(true)).status, 200);
  assert.equal((await save((await review()).json.revision)).status, 200);
  assert.equal((await create("Another")).json.error, "test_route_required");
  assert.equal((await change(false)).json.error, "test_route_required");
  assert.ok((await t.db.select().from(destinations)).every(d => d.testMode));
});

it("allows inspection and rollback of a legacy Klaviyo relay after workspace drift", async ctx => {
  const { t, review, save, migrate, httpSourceId, track } = await setup(ctx);
  assert.equal((await save((await review()).json.revision)).status, 200);
  const legacy = { region: "us", targets: ["Klaviyo"] };
  await t.db.update(destinations).set({ config: legacy }).where(eq(destinations.type, "segment"));
  assert.equal((await migrate({ action: "inspect" })).json.owner, "segment");
  const switchTo = async (to: string) => {
    const next = await migrate({ action: "preview", to });
    assert.equal(next.status, 200);
    return migrate({ action: "apply", to, revision: next.json.result.revision });
  };
  assert.equal((await switchTo("direct")).json.owner, "direct");
  const [source] = await t.db.select().from(sources).where(eq(sources.id, httpSourceId));
  const [other] = await t.db.insert(destinations).values({
    workspaceId: source!.workspaceId, type: "klaviyo", name: "Other", enabled: true, testMode: false,
    credentialRef: "other", eventFilter: { source_ids: [httpSourceId] },
  }).returning();
  assert.equal((await track("web_drift_0001", "Product Viewed", "denied")).json.results[0].status, "rejected");
  assert.deepEqual((await t.pool.query("SELECT scope FROM consent_withdrawals")).rows, []);
  await t.db.update(sources).set({ environment: "production" }).where(eq(sources.id, httpSourceId));
  assert.equal((await migrate({ action: "inspect" })).json.owner, "direct");
  assert.equal((await switchTo("segment")).json.owner, "segment");
  const [relay] = await t.db.select().from(destinations).where(eq(destinations.type, "segment"));
  assert.deepEqual(relay?.config, legacy);
  const patch = (body: object) => t.call("PATCH", base + "/destinations/" + other!.id, { admin: true, body });
  assert.equal((await patch({ enabled: false, credential_ref: "changed" })).status, 409);
  assert.equal((await patch({ enabled: false })).status, 200);
  assert.equal((await patch({ enabled: true })).status, 409);
  assert.equal((await patch({ test_mode: true })).status, 200);
  assert.equal((await track("web_drift_0002", "Product Viewed")).json.results[0].status, "rejected");
  assert.equal((await migrate({ action: "preview", to: "direct" })).json.error, "website_test_workspace_required");
});
