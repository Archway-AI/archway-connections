import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { it } from "node:test";
import { sql } from "drizzle-orm";
import { runJourneyWorkerCycle } from "../src/cdp/journey-worker.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";

function field(name: string, valueType = "string", sensitivity = "public", allowed_uses = ["segmentation", "personalization"]) {
  return { name, valueType, sensitivity, allowed_uses };
}

function graphFixture() {
  return {
    parentModel: "person",
    models: {
      person: {
        name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: {
          profile_id: field("profile_id", "uuid"),
          customer_id: field("customer_id"),
          customer_uuid: field("customer_uuid", "uuid", "public", ["segmentation"]),
          nickname: field("nickname"),
          label: field("label", "string", "pii", ["personalization"]),
          private_hint: field("private_hint", "string", "secret", ["segmentation", "personalization"]),
          cohort_only: field("cohort_only", "string", "internal", ["segmentation"]),
        },
        relations: [
          { name: "orders", targetModel: "orders", foreignKey: "customer_id", parentKey: "customer_id", cardinality: "1:N" },
          { name: "uuid_orders", targetModel: "orders", foreignKey: "buyer_id", parentKey: "customer_uuid", cardinality: "1:N" },
          { name: "products", targetModel: "products", foreignKey: "product_id", parentKey: "profile_id", cardinality: "N:M", through: { model: "memberships", sourceKey: "profile_id", targetKey: "product_id" } },
        ],
      },
      orders: {
        name: "orders", kind: "related", tableName: "sales_orders", primaryKey: "order_id",
        columns: { order_id: field("order_id", "uuid"), customer_id: field("customer_id"), buyer_id: field("buyer_id", "uuid") },
        relations: [{ name: "items", targetModel: "items", foreignKey: "order_id", parentKey: "order_id", cardinality: "one_to_many" }],
      },
      items: {
        name: "items", kind: "related", tableName: "order_items", primaryKey: "item_id",
        columns: { item_id: field("item_id", "uuid"), order_id: field("order_id", "uuid"), sku: field("sku") },
        relations: [] as { name: string; targetModel: string; foreignKey: string; parentKey: string; cardinality: string }[],
      },
      products: {
        name: "products", kind: "general", tableName: "products", primaryKey: "product_id",
        columns: { product_id: field("product_id", "uuid"), category: field("category") },
      },
      memberships: {
        name: "memberships", kind: "related", tableName: "product_memberships", primaryKey: "membership_id",
        columns: { membership_id: field("membership_id", "uuid"), profile_id: field("profile_id", "uuid"), product_id: field("product_id", "uuid") },
      },
    },
  };
}

it("persists validated Data Graphs per workspace and refuses unsafe identifiers, invalid references, and cycles", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const other = await seedWorkspace(t, { slug: "other" });
  const path = `/admin/v1/workspaces/${w.slug}/cdp/data-graph`;
  const get = (ws: string) => t.call("GET", `/admin/v1/workspaces/${ws}/cdp/data-graph`, { admin: true });
  const put = (graph: unknown) => t.call("PUT", path, { admin: true, body: { graph } });
  const fallback = await get(w.slug);
  assert.equal(fallback.status, 200, fallback.text);
  assert.equal(fallback.json.isDefault, true);
  assert.equal(fallback.json.version, 0);
  assert.equal(fallback.json.graph.parentModel, "customers");
  assert.equal((await t.call("GET", path)).status, 401);

  const bad = graphFixture();
  bad.models.orders.tableName = "public.events";
  assert.equal((await put(bad)).status, 400);
  bad.models.orders.tableName = "events";
  assert.equal((await put(bad)).status, 400);
  bad.models.orders.tableName = "cdp_channel_endpoints";
  assert.equal((await put(bad)).status, 400);
  bad.models.orders.tableName = "sales_orders";
  bad.models.items.relations = [{ name: "loop", targetModel: "orders", foreignKey: "order_id", parentKey: "order_id", cardinality: "1:1" }];
  assert.equal((await put(bad)).status, 400);
  bad.models.items.relations = [];
  bad.models.orders.relations[0]!.foreignKey = "mostly_harmless";
  assert.equal((await put(bad)).status, 400);
  bad.models.orders.relations[0]!.foreignKey = "order_id";
  bad.models.person.columns.nickname.allowed_uses = ["unclassified_use"];
  assert.equal((await put(bad)).status, 400);
  await prepareGraphTables(t.db);
  const aliases = graphFixture();
  const conflicting = { ...aliases, models: { ...aliases.models,
    alternate_orders: { ...aliases.models.orders, name: "alternate_orders" },
  } };
  assert.equal((await put(conflicting)).status, 400);
  const mislabeledEvents = { ...aliases, models: { ...aliases.models,
    events: { ...aliases.models.items, name: "events" },
  } };
  assert.equal((await put(mislabeledEvents)).status, 400);
  const accepted = await put(graphFixture());
  assert.equal(accepted.status, 200, accepted.text);
  assert.deepEqual(accepted.json, { ...(await get(w.workspaceId)).json });
  assert.equal(accepted.json.isDefault, false);
  assert.equal(accepted.json.version, 1);
  assert.equal((await get(other.slug)).json.isDefault, true);
  assert.equal((await put(graphFixture())).json.version, 2);
  await t.db.execute(sql`UPDATE workspaces SET slug = ${w.workspaceId} WHERE id = ${other.workspaceId}::uuid`);
  assert.equal((await get(w.workspaceId)).status, 404);
});

async function prepareGraphTables(db: Awaited<ReturnType<typeof createTestApp>>["db"]) {
  await db.execute(sql`
    CREATE SCHEMA IF NOT EXISTS cdp_related;
    CREATE TABLE cdp_related.sales_orders (workspace_id uuid, order_id uuid, customer_id text, buyer_id uuid);
    CREATE TABLE cdp_related.order_items (workspace_id uuid, item_id uuid, order_id uuid, sku text);
    CREATE TABLE cdp_related.products (workspace_id uuid, product_id uuid, category text);
    CREATE TABLE cdp_related.product_memberships (workspace_id uuid, membership_id uuid, profile_id uuid, product_id uuid);
  `);
}

it("uses the active graph for multi-hop and many-to-many audiences, materialization, explanations and recipients", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const other = await seedWorkspace(t, { slug: "other" });
  const base = `/admin/v1/workspaces/${w.slug}/cdp`;
  const post = (path: string, body: unknown) => t.call("POST", base + path, { admin: true, body });
  const put = (graph: unknown) => t.call("PUT", base + "/data-graph", { admin: true, body: { graph } });
  await prepareGraphTables(t.db);
  const graph = graphFixture();
  const accepted = await put(graph);
  assert.equal(accepted.status, 200, accepted.text);

  const customerUuid = "8767dfbc-0561-43bb-a1ec-37d9a42bb646";
  const created = await post("/profiles", { email: "person@example.test", attributes: {
    customer_id: "example-customer", customer_uuid: customerUuid.toUpperCase(), nickname: "example", label: "explicit personalization", private_hint: "secret", cohort_only: "cohort", unknown: "unknown",
  }, consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }] });
  assert.equal(created.status, 201, created.text);
  const id = created.json.profile_id as string;
  const orderId = randomUUID();
  const productId = randomUUID();
  await t.db.execute(sql`
    INSERT INTO cdp_related.sales_orders VALUES (${w.workspaceId}, ${orderId}, 'example-customer', ${customerUuid});
  `);
  await t.db.execute(sql`INSERT INTO cdp_related.order_items VALUES (${other.workspaceId}, ${randomUUID()}, ${orderId}, 'wanted')`);
  await t.db.execute(sql`INSERT INTO cdp_related.products VALUES (${w.workspaceId}, ${productId}, 'books')`);
  await t.db.execute(sql`INSERT INTO cdp_related.product_memberships VALUES (${other.workspaceId}, ${randomUUID()}, ${id}, ${productId})`);
  const property = (name: string, value: string) => ({ kind: "property", property: name, op: "eq", value });
  const relation = (name: string, where: object) => ({ kind: "relation", relation: name, quantifier: { op: "at_least", count: 1 }, where });
  const ir = (root: object) => ({ version: "audience-ir/1", workspaceId: other.workspaceId, parentModel: "person", root });
  const nested = ir(relation("orders", relation("items", property("sku", "wanted"))));
  const many = ir(relation("products", property("category", "books")));
  const resolve = async (input: unknown, context?: string) => post("/audiences/resolve", { ir: input, context });
  const compiled = await post("/audiences/compile", { ir: nested });
  assert.equal(compiled.status, 200, compiled.text);
  const crossTenantNested = await resolve(nested);
  assert.equal(crossTenantNested.status, 200, crossTenantNested.text);
  assert.deepEqual(crossTenantNested.json.profile_ids, []);
  const crossTenantMany = await resolve(many);
  assert.equal(crossTenantMany.status, 200, crossTenantMany.text);
  assert.deepEqual(crossTenantMany.json.profile_ids, []);
  await t.db.execute(sql`INSERT INTO cdp_related.order_items VALUES (${w.workspaceId}, ${randomUUID()}, ${orderId}, 'wanted')`);
  await t.db.execute(sql`INSERT INTO cdp_related.product_memberships VALUES (${w.workspaceId}, ${randomUUID()}, ${id}, ${productId})`);
  assert.deepEqual((await resolve(nested)).json.profile_ids, [id]);
  assert.deepEqual((await resolve(many)).json.profile_ids, [id]);
  const typedRelation = ir(relation("uuid_orders", property("customer_id", "example-customer")));
  assert.deepEqual((await resolve(typedRelation)).json.profile_ids, [id]);
  await t.db.execute(sql`UPDATE cdp_profiles SET attributes = jsonb_set(attributes, '{customer_uuid}', '"not-a-uuid"')
    WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${id}::uuid`);
  assert.deepEqual((await resolve(typedRelation)).json.profile_ids, []);
  assert.deepEqual((await resolve(ir(property("cohort_only", "cohort")))).json.profile_ids, [id]);
  assert.equal((await resolve(ir(property("private_hint", "secret")))).status, 400);
  assert.equal((await resolve(ir(property("label", "explicit personalization")), "internal_personalization")).status, 400);
  assert.equal((await resolve(ir(property("nickname", "example")), "external_sync")).status, 400);
  await t.db.execute(sql`UPDATE cdp_profiles SET attributes = jsonb_set(attributes, '{nickname}', '{"token":"private"}')
    WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${id}::uuid`);
  const nestedValue = await resolve(ir({ kind: "property", property: "nickname", op: "contains", value: "private" }));
  assert.deepEqual(nestedValue.json.profile_ids, []);
  await t.db.execute(sql`UPDATE cdp_profiles SET attributes = jsonb_set(attributes, '{nickname}', '"example"')
    WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${id}::uuid`);

  const saved = await post("/audiences", { name: "Related buyers", ir: nested });
  assert.equal(saved.status, 201, saved.text);
  const stable = await post("/audiences", { name: "Nicknamed", ir: ir(property("nickname", "example")) });
  assert.equal(stable.status, 201, stable.text);
  const stableRef = await post("/audiences", { name: "Depends on nicknamed",
    ir: ir({ kind: "audience_ref", audienceId: String(stable.json.audience_id).toUpperCase(), member: true }),
  });
  assert.equal(stableRef.status, 201, stableRef.text);
  const previousMembers = await post("/audiences", {
    name: "Dependent buyers", ir: ir({ kind: "audience_ref", audienceId: saved.json.audience_id, member: true }),
  });
  assert.equal(previousMembers.status, 201, previousMembers.text);
  const negative = ir({ kind: "group", op: "and", negated: true, children: [
    { kind: "audience_ref", audienceId: previousMembers.json.audience_id, member: true },
  ] });
  const antiBuyers = await post("/audiences", { name: "Anti-buyers", ir: negative });
  assert.equal(antiBuyers.status, 201, antiBuyers.text);
  const campaign = await post("/in-app/campaigns", {
    name: "Incentive", status: "live", excluded_audience_ids: [previousMembers.json.audience_id],
    trigger_rule: { eventName: "page_view" }, elements: [],
  });
  assert.equal(campaign.status, 201, campaign.text);
  const token = (await post("/customer-tokens", { profile_id: id })).json.token as string;
  const eligible = async () => t.call("GET", "/v1/in-app/eligible", { headers: { authorization: `Bearer ${token}` } });
  const materialized = await post("/materialize", { emit_cohort_events: true });
  assert.equal(materialized.status, 200, materialized.text);
  assert.equal(materialized.json.audience_entries, 4);
  assert.equal(materialized.json.cohort_events_emitted, 4);
  assert.deepEqual((await eligible()).json.campaigns, []);
  const explain = async () => post(`/audiences/${saved.json.audience_id}/explain`, { profile_id: id });
  const explanation = await explain();
  assert.equal(explanation.status, 200, explanation.text);
  assert.equal(explanation.json.matched, true);

  const recipient = await t.call("GET", `${base}/profiles/${id}/recipient`, { admin: true });
  const expectedAttributes = { nickname: "example", label: "explicit personalization", customer_id: "example-customer" };
  assert.deepEqual(recipient.json.attributes, expectedAttributes);
  const batch = await post("/profiles/recipients/batch", { profile_ids: [id, id] });
  assert.deepEqual(batch.json.recipients.map((row: { attributes: unknown }) => row.attributes), [expectedAttributes, expectedAttributes]);

  graph.models.items.columns.sku.allowed_uses = ["personalization"];
  const narrowed = await put(graph);
  assert.equal(narrowed.status, 200, narrowed.text);
  assert.equal((await explain()).status, 400);
  assert.equal((await post("/audiences/resolve", { include_audience_ids: [saved.json.audience_id] })).status, 400);
  assert.equal((await post("/audiences/resolve", {
    include_audience_ids: [stable.json.audience_id], exclude_audience_ids: [stableRef.json.audience_id],
  })).status, 400);
  assert.deepEqual((await resolve(negative)).json.profile_ids, []);
  assert.deepEqual((await eligible()).json.campaigns, []);
  const refreshed = await post("/materialize", { emit_cohort_events: true });
  assert.equal(refreshed.status, 200, refreshed.text);
  assert.equal(refreshed.json.audience_entries, 0);
  assert.equal(refreshed.json.audience_exits, 2);
  assert.equal(refreshed.json.cohort_events_emitted, 2);
  assert.deepEqual((await eligible()).json.campaigns, []);
  assert.equal((await post("/audiences/resolve", { include_audience_ids: [antiBuyers.json.audience_id] })).status, 400);
  const staleRef = await resolve(ir({ kind: "audience_ref", audienceId: saved.json.audience_id, member: true }));
  assert.deepEqual(staleRef.json.profile_ids, []);
  const repeated = await post("/materialize", { emit_cohort_events: true });
  assert.equal(repeated.json.audience_entries, 0);
  assert.equal(repeated.json.audience_exits, 0);
  assert.equal(repeated.json.cohort_events_emitted, 0);
  const profilesByRef = () => t.call("GET", base + "/profiles?audience_id=" + stableRef.json.audience_id, { admin: true });
  const profile = () => t.call("GET", base + "/profiles/" + id, { admin: true });
  assert.equal((await profilesByRef()).json.count, 1);
  assert.equal((await profile()).json.audiences[stableRef.json.audience_id], true);
  const updated = await post("/audiences", {
    audience_id: stable.json.audience_id, name: "Nicknamed", ir: ir(property("nickname", "different")),
  });
  assert.equal(updated.status, 201, updated.text);
  assert.equal((await profilesByRef()).json.count, 0);
  assert.deepEqual((await profile()).json.audiences, {});
  const fallback = (await t.call("GET", `/admin/v1/workspaces/${other.slug}/cdp/data-graph`, { admin: true })).json.graph;
  assert.equal((await put(fallback)).status, 200);
  const reset = await post("/materialize", {});
  assert.equal(reset.status, 200, reset.text);
  assert.equal(reset.json.audience_entries, 0);
  assert.equal(reset.json.audience_exits, 2);
  assert.deepEqual((await eligible()).json.campaigns, []);
});

it("applies workspace privacy to journey personalization and outbound webhook context", async (ctx) => {
  const now = new Date("2026-12-15T12:00:00Z");
  const payloads: unknown[] = [];
  const lookup = ctx.mock.method(dns, "lookup", async (host: string) => {
    assert.equal(host, "webhook.example.test");
    return [{ address: "1.1.1.1", family: 4 }];
  });
  syncBuiltinESMExports();
  ctx.after(() => { lookup.mock.restore(); syncBuiltinESMExports(); });
  const t = await createTestApp({ cdpEnabled: true, now: () => now, fetch: async (url, init) => {
    assert.equal(url, "https://webhook.example.test/receive");
    const payload = JSON.parse(String(init?.body)) as { context: unknown };
    assert.equal(Object.hasOwn(payload, "profile_id"), false);
    payloads.push(payload.context);
    return new Response(null, { status: 204 });
  } });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const base = `/admin/v1/workspaces/${w.slug}/cdp`;
  const graph = {
    parentModel: "person",
    models: {
      person: {
        name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: {
          profile_id: field("profile_id", "uuid"),
          country: field("country", "string", "secret", ["personalization", "external_destination"]),
          nickname: field("nickname", "string", "public", ["personalization", "external_destination"]),
          label: field("label", "string", "pii", ["personalization", "external_destination"]),
        },
      },
    },
  };
  const put = await t.call("PUT", base + "/data-graph", { admin: true, body: { graph } });
  assert.equal(put.status, 200, put.text);
  const profile = await t.call("POST", base + "/profiles", { admin: true, body: { email: "person@example.test", attributes: { first_name: "restricted_name" } } });
  assert.equal(profile.status, 201, profile.text);
  const search = await t.call("GET", base + "/profiles?search=restricted_name", { admin: true });
  assert.equal(search.json.count, 0);
  const journeyId = randomUUID();
  const created = await t.call("POST", base + "/journeys", { admin: true, body: {
    journey_id: journeyId,
    name: "Privacy-controlled delivery",
    status: "active",
    graph: {
      journeyId, versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "purchase", next: "country" },
        { id: "country", type: "set_variable", key: "country", value: "secret country", next: "nickname" },
        { id: "nickname", type: "set_variable", key: "nickname", value: "allowed name", next: "label" },
        { id: "label", type: "set_variable", key: "label", value: "personalized only", next: "email" },
        { id: "email", type: "send_message", channel: "email", templateVersionId: randomUUID(), next: "webhook" },
        { id: "webhook", type: "webhook", url: "https://webhook.example.test/receive", next: null },
      ],
    },
    node_statuses: { country: "live", nickname: "live", label: "live", email: "live", webhook: "live" },
  } });
  assert.equal(created.status, 201, created.text);
  const enrolled = await t.call("POST", `${base}/journeys/${journeyId}/enroll`, { admin: true, body: {
    profile_id: profile.json.profile_id, trigger_payload: { api_key: "secret event key" },
  } });
  assert.equal(enrolled.status, 201, enrolled.text);
  const templated: Record<string, unknown>[] = [];
  const result = await runJourneyWorkerCycle(t.deps, { workerId: "graph-privacy", channelPort: {
    send: async (request) => {
      templated.push(Object.fromEntries(Object.entries(request.contextVars).filter(([key]) => !key.startsWith("__"))));
      return { sendId: "test", status: "sent" };
    },
    retract: async () => {},
  } });
  assert.equal(result.completed, 1);
  assert.deepEqual(payloads, [{ nickname: "allowed name" }]);
  assert.deepEqual(templated, [{ nickname: "allowed name", label: "personalized only", trigger: {} }]);

  // DNS rebinding to SIIT IPv4-translated IPv6 loopback must be blocked by shared SDK SSRF guard.
  lookup.mock.mockImplementationOnce(async () => [{ address: "::ffff:0:7f00:1", family: 6 }]);
  const enrolledSsrf = await t.call("POST", `${base}/journeys/${journeyId}/enroll`, { admin: true, body: {
    profile_id: profile.json.profile_id, correlation_key: "ssrf_rebind",
  } });
  assert.equal(enrolledSsrf.status, 201, enrolledSsrf.text);
  const ssrfRes = await runJourneyWorkerCycle(t.deps, { workerId: "graph-ssrf", channelPort: {
    send: async () => ({ sendId: "test", status: "sent" }),
    retract: async () => {},
  } });
  assert.equal(ssrfRes.completed, 1);
  assert.equal(payloads.length, 1);
  const blockedSteps = await t.db.execute<{ outcome: string }>(sql`
    SELECT outcome FROM journey_run_steps
    WHERE workspace_id = ${w.workspaceId}::uuid AND run_id = ${enrolledSsrf.json.run_id}::uuid AND node_id = 'webhook'`);
  assert.deepEqual(blockedSteps.rows, [{ outcome: "webhook_blocked_ssrf" }]);
});
