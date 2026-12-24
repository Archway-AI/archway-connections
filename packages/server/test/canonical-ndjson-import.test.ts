import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign as signBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import {
  ga4Adapter,
  klaviyoAdapter,
  metaAdapter,
  webhookAdapter,
} from "@archwayai/connections-destinations";
import { CANONICAL_MIGRATION_CONTRACT_VERSION, canonicalMessageId } from "@archwayai/connections-spec";
import { eq, sql } from "drizzle-orm";
import { createApp } from "../src/app.ts";
import {
  CANONICAL_BACKFILL_SOURCE_NAME,
  MAX_CANONICAL_IMPORT_BODY_BYTES,
  MAX_CANONICAL_IMPORT_RECORDS,
} from "../src/canonical-import.ts";
import { createConsoleOidcVerifier } from "../src/console-oidc.ts";
import { deliveries, events, sources } from "../src/db/schema.ts";
import { shadowFenceFromEnv } from "../src/shadow-fence.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, createTestDb, fixtureCredentials, SECRET_KEY, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

function makeCustomer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "customer",
    source_system: "shopify",
    external_id: "cust_1001",
    source_updated_at: "2026-10-01 12:34:56+00",
    source_created_at: "2026-09-01T08:00:00Z",
    is_deleted: false,
    email: "maya@northwind.example",
    phone: null,
    first_name: "Maya",
    last_name: "Lin",
    accepts_email_marketing: true,
    accepts_sms_marketing: false,
    orders_count: 4,
    total_spent_minor: 18500,
    currency: "USD",
    tags: "vip,repeat",
    default_address_json: JSON.stringify({ city: "Portland", province: "OR", zip: "97201", country_code: "US" }),
    payload_json: JSON.stringify({ source_batch: "warehouse-1" }),
    ...overrides,
  };
}

function makeOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "order",
    source_system: "shopify",
    external_id: "ord_5001",
    source_updated_at: "2026-10-02 15:00:00+00",
    source_created_at: "2026-10-02 14:55:00+00",
    is_deleted: false,
    order_number: 1042,
    order_name: "#1042",
    customer_external_id: "cust_1001",
    email: "maya@northwind.example",
    currency: "USD",
    subtotal_minor: 12000,
    tax_minor: 1000,
    shipping_minor: 500,
    discount_minor: 1500,
    total_minor: 12000,
    financial_status: "paid",
    fulfillment_status: "fulfilled",
    cancelled_at: null,
    closed_at: "2026-10-03 09:00:00+00",
    tags: "express",
    note: "Leave at porch",
    payload_json: JSON.stringify({ gateway: "shopify_payments" }),
    ...overrides,
  };
}

function makeEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "event",
    source_system: "klaviyo",
    external_id: "evt_01J9XYZ",
    source_updated_at: "2026-10-05 18:22:10+00",
    source_created_at: "2026-10-05 18:22:10+00",
    is_deleted: false,
    event_name: "Opened Email",
    metric_external_id: "met_open_1",
    person_external_id: "klav_person_7",
    campaign_external_id: "camp_fall_26",
    flow_external_id: "flow_welcome",
    flow_message_external_id: "msg_step_1",
    occurred_at: "2026-10-05 18:22:09+00",
    value_amount: "42.50",
    properties_json: JSON.stringify({ subject: "Autumn Release", client_os: "macOS" }),
    ...overrides,
  };
}

function makeSubscription(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "subscription",
    source_system: "recharge",
    external_id: "sub_77",
    source_updated_at: "2026-10-01T00:00:00Z",
    source_created_at: "2026-09-01T00:00:00Z",
    is_deleted: false,
    customer_external_id: "cust_1001",
    address_external_id: "addr_1",
    email: "maya@northwind.example",
    status: "active",
    sku: "ROAST-12OZ",
    product_title: "House Blend",
    variant_title: "Whole Bean",
    quantity: 1,
    price_minor: 1800,
    currency: "USD",
    charge_interval_frequency: 30,
    order_interval_unit: "day",
    next_charge_scheduled_at: "2026-11-01T00:00:00Z",
    cancelled_at: null,
    cancellation_reason: null,
    payload_json: null,
    ...overrides,
  };
}

describe("POST /v1/import/canonical-ndjson (CDP enabled)", () => {
  let t: TestApp;
  let wsA: Awaited<ReturnType<typeof seedWorkspace>>;
  let wsB: Awaited<ReturnType<typeof seedWorkspace>>;
  let pixelKeyA: string;
  const clock = new Date("2026-12-20T12:00:00Z");
  const escapedExternalUrls: string[] = [];

  const guardedFetch: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    escapedExternalUrls.push(url);
    throw new Error(`FORBIDDEN live external fan-out during backfill: ${url}`);
  };

  before(async () => {
    t = await createTestApp({
      cdpEnabled: true,
      now: () => clock,
      fetch: guardedFetch,
      adapters: {
        meta: metaAdapter,
        ga4: ga4Adapter,
        klaviyo: klaviyoAdapter,
        webhook: webhookAdapter,
      },
      credentials: fixtureCredentials({
        CONNECTIONS_META_ACCESS_TOKEN: "EAAG_TEST_META_TOKEN",
        CONNECTIONS_GA4_API_SECRET: "GA4_TEST_SECRET",
        CONNECTIONS_KLAVIYO_API_KEY: "pk_test_klaviyo",
        CONNECTIONS_WEBHOOK_SIGNING_SECRET: "whsec_test_secret",
      }),
    });
    wsA = await seedWorkspace(t, {
      slug: "northwind-goods",
      scope: "marketing",
      destinations: [
        { type: "meta", name: "meta_live", config: { pixelId: "1234567890" }, enabled: true },
        { type: "ga4", name: "ga4_live", config: { measurementId: "G-TEST0001" }, enabled: true },
        { type: "klaviyo", name: "klaviyo_live", config: {}, enabled: true },
        { type: "webhook", name: "webhook_live", config: { url: "https://hooks.northwind.example/events" }, enabled: true },
      ],
    });
    wsB = await seedWorkspace(t, { slug: "pinecone-roasters", scope: "marketing" });
    const pixRes = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/sources`, {
      admin: true,
      body: { kind: "pixel", name: "storefront-pixel", default_consent_scope: "marketing" },
    });
    assert.equal(pixRes.status, 201, pixRes.text);
    pixelKeyA = pixRes.json.write_key as string;
  });

  after(async () => {
    await t.drop();
  });

  it("enforces auth, method, content-type, limits, and strict tenant scoping across admin key and HTTP write key", async () => {
    // 1. Unauthenticated -> 401
    const noAuth = await t.call("POST", "/v1/import/canonical-ndjson", {
      raw: `${JSON.stringify(makeEvent())}\n`,
      headers: { "content-type": "application/x-ndjson" },
    });
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.headers.get("cache-control"), "private, no-store");
    assert.equal(noAuth.headers.get("x-content-type-options"), "nosniff");

    // 2. Invalid bearer -> 401
    const badBearer = await t.call("POST", "/v1/import/canonical-ndjson", {
      raw: `${JSON.stringify(makeEvent())}\n`,
      headers: { "content-type": "application/x-ndjson", authorization: "Bearer not-a-real-key" },
    });
    assert.equal(badBearer.status, 401);

    // 3. Browser pixel write key is rejected -> 401
    const pixelRes = await t.call("POST", "/v1/import/canonical-ndjson", {
      raw: `${JSON.stringify(makeEvent())}\n`,
      headers: { "content-type": "application/x-ndjson", "x-write-key": pixelKeyA },
    });
    assert.equal(pixelRes.status, 401);

    // 4. Dual credentials -> 400 dual_credentials_rejected
    const dualRes = await t.call("POST", "/v1/import/canonical-ndjson", {
      admin: true,
      raw: `${JSON.stringify(makeEvent())}\n`,
      headers: { "content-type": "application/x-ndjson", "x-write-key": wsA.writeKey },
    });
    assert.equal(dualRes.status, 400);
    assert.equal(dualRes.json.error, "dual_credentials_rejected");

    // 5. Admin key without workspace -> 400 WORKSPACE_REQUIRED
    const noWs = await t.call("POST", "/v1/import/canonical-ndjson", {
      admin: true,
      raw: `${JSON.stringify(makeEvent())}\n`,
      headers: { "content-type": "application/x-ndjson" },
    });
    assert.equal(noWs.status, 400);
    assert.equal(noWs.json.error?.code, "WORKSPACE_REQUIRED");

    // 6. Admin key with conflicting header & query -> 400 WORKSPACE_CONFLICT
    const conflictWs = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsB.slug}`, {
      admin: true,
      raw: `${JSON.stringify(makeEvent())}\n`,
      headers: { "content-type": "application/x-ndjson", "x-archway-workspace": wsA.slug },
    });
    assert.equal(conflictWs.status, 400);
    assert.equal(conflictWs.json.error?.code, "WORKSPACE_CONFLICT");

    // 7. Admin key with unknown workspace -> 404
    const unknownWs = await t.call("POST", "/v1/import/canonical-ndjson?workspace=does-not-exist", {
      admin: true,
      raw: `${JSON.stringify(makeEvent())}\n`,
      headers: { "content-type": "application/x-ndjson" },
    });
    assert.equal(unknownWs.status, 404);

    // 8. HTTP write key attempting to target another tenant -> 403 forbidden
    const crossTenantKey = await t.call("POST", "/v1/import/canonical-ndjson", {
      key: wsA.writeKey,
      raw: `${JSON.stringify(makeEvent())}\n`,
      headers: { "content-type": "application/x-ndjson", "x-archway-workspace": wsB.slug },
    });
    assert.equal(crossTenantKey.status, 403);

    // 9. Unsupported content-type -> 415, invalid dryRun -> 400, non-POST -> 405
    const badCt = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      raw: "plain text",
      headers: { "content-type": "text/plain" },
    });
    assert.equal(badCt.status, 415);

    const badDryRun = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}&dryRun=maybe`, {
      admin: true,
      raw: "",
      headers: { "content-type": "application/x-ndjson" },
    });
    assert.equal(badDryRun.status, 400);

    const wrongMethod = await t.call("GET", "/v1/import/canonical-ndjson", { admin: true });
    assert.equal(wrongMethod.status, 405);

    // 10. Body size limit (> MAX_CANONICAL_IMPORT_BODY_BYTES) -> 413
    const huge = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      raw: "x".repeat(MAX_CANONICAL_IMPORT_BODY_BYTES + 64),
      headers: { "content-type": "application/x-ndjson" },
    });
    assert.equal(huge.status, 413);

    // 11. Batch count limit (> MAX_CANONICAL_IMPORT_RECORDS) -> 400 batch_too_large
    const tooMany = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: { records: Array.from({ length: MAX_CANONICAL_IMPORT_RECORDS + 1 }, () => ({})) },
    });
    assert.equal(tooMany.status, 400);
    assert.equal(tooMany.json.error, "batch_too_large");

    // 12. Valid HTTP write key via Basic auth & X-Write-Key (dryRun) succeeds and stays scoped to wsA
    const basicToken = Buffer.from(`${wsA.writeKey}:`, "utf8").toString("base64");
    const basicDry = await t.call("POST", "/v1/import/canonical-ndjson?dryRun=1", {
      raw: `${JSON.stringify(makeEvent({ external_id: "evt_basic_auth_check" }))}\n`,
      headers: { "content-type": "application/x-ndjson", authorization: `Basic ${basicToken}` },
    });
    assert.equal(basicDry.status, 200, basicDry.text);
    assert.deepEqual(basicDry.json, {
      accepted: 1,
      created: 1,
      updated: 0,
      skippedStale: 0,
      skippedDeleted: 0,
      rejected: 0,
      errors: [],
    });

    const headerKeyDry = await t.call("POST", "/v1/import/canonical-ndjson?dryRun=true", {
      body: { records: [makeEvent({ external_id: "evt_header_key_check" })] },
      headers: { "x-write-key": wsA.writeKey },
    });
    assert.equal(headerKeyDry.status, 200, headerKeyDry.text);
    assert.equal(headerKeyDry.json.created, 1);
  });

  it("enforces Console OIDC role and tenant isolation on POST /v1/import/canonical-ndjson", async (ctx) => {
    const oidcDb = await createTestDb({ cdpEnabled: true });
    ctx.after(() => oidcDb.drop());

    const ws1 = randomUUID();
    const ws2 = randomUUID();
    const store1 = "11111111-1111-4111-8111-111111111111";
    const store2 = "22222222-2222-4222-8222-222222222222";
    await oidcDb.pool.query(
      "INSERT INTO workspaces (id, slug, name) VALUES ($1, 'cedar-bay-books', 'Cedar Bay Books'), ($2, 'maple-craft', 'Maple Craft')",
      [ws1, ws2],
    );

    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k1", use: "sig", alg: "RS256" };
    const nowSec = Math.floor(clock.getTime() / 1000);
    const signJwt = (claims: Record<string, unknown>) => {
      const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "at+jwt", kid: "k1" })).toString("base64url");
      const p = Buffer.from(JSON.stringify({
        iss: "https://console.example.test",
        aud: "https://api.connections.example.test",
        azp: "archway-connections-test",
        sub: "usr_oidc_1",
        jti: randomUUID(),
        iat: nowSec,
        exp: nowSec + 900,
        actor_kind: "person",
        org_id: "org_1",
        ...claims,
      })).toString("base64url");
      const sig = signBytes("RSA-SHA256", Buffer.from(`${h}.${p}`, "ascii"), privateKey).toString("base64url");
      return `${h}.${p}.${sig}`;
    };

    const verifier = createConsoleOidcVerifier(
      {
        issuer: "https://console.example.test",
        audience: "https://api.connections.example.test",
        clientId: "archway-connections-test",
        storeScope: "optional",
        bindings: new Map([
          [`org_1\0${store1}`, ws1],
          [`org_1\0${store2}`, ws2],
        ]),
      },
      { jwks: { keys: [jwk] }, nowMs: () => clock.getTime() },
    );

    const oidcApp = createApp({
      db: oidcDb.db,
      pool: oidcDb.pool,
      adapters: {},
      credentials: fixtureCredentials({}),
      fetch: guardedFetch,
      secretKey: SECRET_KEY,
      consoleOidcVerifier: verifier,
      cdpEnabled: true,
      now: () => clock,
    });

    // read_only role -> 403
    const viewerToken = signJwt({ org_role: "viewer", store_id: store1 });
    const viewerRes = await oidcApp.request("/v1/import/canonical-ndjson", {
      method: "POST",
      headers: { authorization: `Bearer ${viewerToken}`, "content-type": "application/x-ndjson" },
      body: `${JSON.stringify(makeEvent())}\n`,
    });
    assert.equal(viewerRes.status, 403);

    // operator bound to store1 trying to write to ws2 -> 403
    const opToken = signJwt({ org_role: "admin", store_id: store1 });
    const crossRes = await oidcApp.request(`/v1/import/canonical-ndjson?workspace=${ws2}`, {
      method: "POST",
      headers: { authorization: `Bearer ${opToken}`, "content-type": "application/x-ndjson" },
      body: `${JSON.stringify(makeEvent())}\n`,
    });
    assert.equal(crossRes.status, 403);

    // operator bound to store1 succeeds on store1 without extra headers
    const okRes = await oidcApp.request("/v1/import/canonical-ndjson", {
      method: "POST",
      headers: { authorization: `Bearer ${opToken}`, "content-type": "application/x-ndjson" },
      body: `${JSON.stringify(makeEvent({ external_id: "evt_oidc_ok" }))}\n`,
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as Record<string, unknown>;
    assert.equal(okJson.created, 1);
    const rows = await oidcDb.pool.query<{ workspace_id: string }>("SELECT workspace_id FROM events");
    assert.deepEqual(rows.rows.map((r) => r.workspace_id), [ws1]);
  });

  it("supports ?dryRun=1 with zero DB mutations and exact counts matching live NDJSON & JSON imports for customer, event, and order", async () => {
    const customer = makeCustomer({ phone: "+15551234567" });
    const order = makeOrder();
    const event = makeEvent();
    const ndjson = `\n${JSON.stringify(customer)}\r\n\n${JSON.stringify(order)}\n${JSON.stringify(event)}\n`;

    // 1. Dry-run computes exact counts with ZERO writes to any table (not even backfill source!).
    const dryRes = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}&dryRun=1`, {
      admin: true,
      raw: ndjson,
      headers: { "content-type": "application/x-ndjson; charset=utf-8" },
    });
    assert.equal(dryRes.status, 200, dryRes.text);
    assert.deepEqual(dryRes.json, {
      accepted: 3,
      created: 3,
      updated: 0,
      skippedStale: 0,
      skippedDeleted: 0,
      rejected: 0,
      errors: [],
    });

    const preEvents = await t.db.select().from(events).where(eq(events.workspaceId, wsA.workspaceId));
    assert.equal(preEvents.length, 0, "dryRun must not insert events");
    const preProfiles = await t.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM cdp_profiles WHERE workspace_id = ${wsA.workspaceId}::uuid`,
    );
    assert.equal(preProfiles.rows[0]?.n, 0, "dryRun must not insert cdp_profiles");
    const preSources = await t.db
      .select()
      .from(sources)
      .where(eq(sources.name, CANONICAL_BACKFILL_SOURCE_NAME));
    assert.equal(preSources.length, 0, "dryRun must not create system source");

    // 2. Live NDJSON import persists all 3 entity types cleanly into core + CDP stores.
    const liveRes = await t.call("POST", "/v1/import/canonical-ndjson", {
      admin: true,
      raw: ndjson,
      headers: {
        "content-type": "application/x-ndjson",
        "x-archway-workspace": wsA.slug,
      },
    });
    assert.equal(liveRes.status, 200, liveRes.text);
    assert.deepEqual(liveRes.json, {
      accepted: 3,
      created: 3,
      updated: 0,
      skippedStale: 0,
      skippedDeleted: 0,
      rejected: 0,
      errors: [],
    });

    // Verify canonical messageIds in events
    const storedEvents = await t.db
      .select({ eventId: events.eventId, eventName: events.eventName, payload: events.payload })
      .from(events)
      .where(eq(events.workspaceId, wsA.workspaceId));
    const byId = new Map(storedEvents.map((e) => [e.eventId, e]));
    assert.equal(byId.size, 3);
    assert.ok(byId.has(canonicalMessageId({ source_system: "shopify", entity_type: "customer", external_id: "cust_1001" })));
    assert.ok(byId.has(canonicalMessageId({ source_system: "shopify", entity_type: "order", external_id: "ord_5001" })));
    assert.ok(byId.has(canonicalMessageId({ source_system: "klaviyo", entity_type: "event", external_id: "evt_01J9XYZ" })));

    // Verify event properties preserved & backfill: true + integrations: { All: false }
    const klaviyoEv = byId.get("canonical:klaviyo:event:evt_01J9XYZ")!;
    const klaviyoProps = klaviyoEv.payload.properties as Record<string, unknown>;
    assert.equal(klaviyoProps.backfill, true);
    assert.equal(klaviyoProps.event_name, "Opened Email");
    assert.equal(klaviyoProps.value_amount, 42.5);
    assert.equal(klaviyoProps.person_external_id, "klav_person_7");
    assert.equal(klaviyoProps.campaign_external_id, "camp_fall_26");
    assert.equal(klaviyoProps.flow_external_id, "flow_welcome");
    assert.equal(klaviyoProps.flow_message_external_id, "msg_step_1");
    assert.deepEqual(klaviyoProps.properties_json, { subject: "Autumn Release", client_os: "macOS" });
    assert.deepEqual(klaviyoEv.payload.integrations, { All: false });

    // Verify order in cdp_events and commerce_orders
    const orderEv = byId.get("canonical:shopify:order:ord_5001")!;
    assert.equal(orderEv.eventName, "purchase");
    assert.equal(orderEv.payload.segment_event, "Order Completed");
    const orderProps = orderEv.payload.properties as Record<string, unknown>;
    assert.equal(orderProps.backfill, true);
    assert.equal(orderProps.total_minor, 12000);
    assert.equal(orderProps.subtotal_minor, 12000);
    assert.equal(orderProps.tax_minor, 1000);
    assert.equal(orderProps.shipping_minor, 500);
    assert.equal(orderProps.discount_minor, 1500);
    assert.equal(orderProps.currency, "USD");
    assert.equal(orderProps.financial_status, "paid");
    assert.equal(orderProps.fulfillment_status, "fulfilled");

    const commOrders = await t.db.execute<{ order_id: string; total_minor: string; currency: string; status: string }>(
      sql`SELECT order_id, total_minor::text, currency, status FROM commerce_orders WHERE workspace_id = ${wsA.workspaceId}::uuid`,
    );
    assert.deepEqual(commOrders.rows, [{ order_id: "ord_5001", total_minor: "12000", currency: "USD", status: "paid" }]);

    // Verify CDP profile traits, endpoints, identities, and consent ledger
    const profRes = await t.db.execute<{ profile_id: string; attributes: Record<string, unknown>; suppressed_at: unknown }>(
      sql`SELECT p.profile_id, p.attributes, p.suppressed_at
          FROM cdp_profiles p
          JOIN cdp_identities i ON i.workspace_id = p.workspace_id AND i.profile_id = p.profile_id
          WHERE p.workspace_id = ${wsA.workspaceId}::uuid
            AND i.id_type = 'customer_id' AND i.id_value_norm = 'cust_1001'
          LIMIT 1`,
    );
    assert.equal(profRes.rows.length, 1);
    const prof = profRes.rows[0]!;
    assert.equal(prof.suppressed_at, null);
    assert.equal(prof.attributes.first_name, "Maya");
    assert.equal(prof.attributes.last_name, "Lin");
    assert.equal(prof.attributes.accepts_email_marketing, true);
    assert.equal(prof.attributes.accepts_sms_marketing, false);
    assert.equal(prof.attributes.orders_count, 4);
    assert.equal(prof.attributes.total_spent_minor, 18500);
    assert.equal(prof.attributes.ltv_minor, 18500);
    assert.equal(prof.attributes.currency, "USD");
    assert.equal(prof.attributes.tags, "vip,repeat");
    assert.equal(prof.attributes.source_system, "shopify");
    assert.equal(prof.attributes.external_id, "cust_1001");
    assert.equal(prof.attributes.country, "US");
    assert.deepEqual(prof.attributes.default_address_json, { city: "Portland", province: "OR", zip: "97201", country_code: "US" });
    assert.deepEqual(prof.attributes.payload_json, { source_batch: "warehouse-1" });
    assert.equal("email" in prof.attributes, false, "raw email must stay in channel endpoints, not raw attributes");
    assert.equal("phone" in prof.attributes, false, "raw phone must stay in channel endpoints, not raw attributes");

    const endpoints = await t.db.execute<{ channel: string; address_or_token: string; status: string }>(
      sql`SELECT channel, address_or_token, status FROM cdp_channel_endpoints
          WHERE workspace_id = ${wsA.workspaceId}::uuid AND profile_id = ${prof.profile_id}::uuid
          ORDER BY channel ASC`,
    );
    assert.deepEqual(endpoints.rows, [
      { channel: "email", address_or_token: "maya@northwind.example", status: "active" },
      { channel: "sms", address_or_token: "+15551234567", status: "active" },
    ]);

    const consentRows = await t.db.execute<{ channel: string; status: string }>(
      sql`SELECT channel, status FROM cdp_consent_ledger
          WHERE workspace_id = ${wsA.workspaceId}::uuid AND profile_id = ${prof.profile_id}::uuid
          ORDER BY channel ASC`,
    );
    assert.deepEqual(consentRows.rows, [
      { channel: "email", status: "subscribed" },
      { channel: "sms", status: "unsubscribed" },
    ]);

    // Verify Workspace B received ZERO rows (strict tenant isolation)
    const wsBEvents = await t.db.select().from(events).where(eq(events.workspaceId, wsB.workspaceId));
    assert.equal(wsBEvents.length, 0);

    // 3. Idempotent replay via application/json { records: [...] } produces 0 duplicates and 0 new creations!
    const replayRes = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: { records: [customer, order, event] },
    });
    assert.equal(replayRes.status, 200, replayRes.text);
    assert.deepEqual(replayRes.json, {
      accepted: 3,
      created: 0,
      updated: 0,
      skippedStale: 3,
      skippedDeleted: 0,
      rejected: 0,
      errors: [],
    });

    const afterReplayEvents = await t.db.select().from(events).where(eq(events.workspaceId, wsA.workspaceId));
    assert.equal(afterReplayEvents.length, 3);
    const afterReplayCdpEvents = await t.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM cdp_events WHERE workspace_id = ${wsA.workspaceId}::uuid`,
    );
    assert.equal(afterReplayCdpEvents.rows[0]?.n, 2); // event + order

    // 4. Cross-source Klaviyo customer record with newer timestamp enriches the same profile via email_hash,
    //    and newer order source_updated_at updates commerce_orders cleanly.
    const crossUpdate = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: {
        records: [
          makeCustomer({
            source_system: "klaviyo",
            external_id: "klav_prof_maya",
            email: "maya@northwind.example",
            phone: null,
            first_name: "Maya",
            last_name: "Lin-Klaviyo",
            orders_count: null,
            total_spent_minor: null,
            currency: null,
            tags: "klaviyo-vip",
            source_updated_at: "2026-10-08 09:00:00+00",
          }),
          makeOrder({
            external_id: "ord_5001",
            source_updated_at: "2026-10-09 10:00:00+00",
            financial_status: "partially_refunded",
            total_minor: 11000,
          }),
        ],
      },
    });
    assert.equal(crossUpdate.status, 200, crossUpdate.text);
    assert.equal(crossUpdate.json.updated, 2);

    const updatedMaya = (await t.db.execute<{ attributes: Record<string, unknown> }>(
      sql`SELECT attributes FROM cdp_profiles
          WHERE workspace_id = ${wsA.workspaceId}::uuid AND profile_id = ${prof.profile_id}::uuid`,
    )).rows[0]!;
    assert.equal(updatedMaya.attributes.last_name, "Lin-Klaviyo");
    assert.equal(updatedMaya.attributes.orders_count, 4, "null field from klaviyo must preserve shopify orders_count");
    assert.equal(updatedMaya.attributes.total_spent_minor, 18500);

    const updatedOrder = (await t.db.execute<{ total_minor: string; status: string }>(
      sql`SELECT total_minor::text, status FROM commerce_orders
          WHERE workspace_id = ${wsA.workspaceId}::uuid AND order_id = 'ord_5001'`,
    )).rows[0]!;
    assert.deepEqual(updatedOrder, { total_minor: "11000", status: "partially_refunded" });

    // 5. Intra-batch out-of-order watermarks + duplicates: dryRun=1 and live run return identical counts.
    const intraBatchRecords = [
      makeCustomer({ external_id: "cust_intra_1", email: "intra@northwind.example", first_name: "Mid", source_updated_at: "2026-10-05 00:00:00+00" }),
      makeCustomer({ external_id: "cust_intra_1", email: "intra@northwind.example", first_name: "Old", source_updated_at: "2026-10-01 00:00:00+00" }),
      makeCustomer({ external_id: "cust_intra_1", email: "intra@northwind.example", first_name: "Newest", source_updated_at: "2026-10-10 00:00:00+00" }),
      makeEvent({ external_id: "evt_intra_dup" }),
      makeEvent({ external_id: "evt_intra_dup" }),
    ];
    const intraDry = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}&dryRun=1`, {
      admin: true,
      body: { records: intraBatchRecords },
    });
    assert.equal(intraDry.status, 200, intraDry.text);
    const intraLive = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: { records: intraBatchRecords },
    });
    assert.equal(intraLive.status, 200, intraLive.text);
    assert.deepEqual(intraDry.json, intraLive.json);
    assert.deepEqual(intraLive.json, {
      accepted: 5,
      created: 2,
      updated: 1,
      skippedStale: 2,
      skippedDeleted: 0,
      rejected: 0,
      errors: [],
    });
  });

  it("enforces monotonic source_updated_at watermarks against live Fast-Start profiles, equal/older/null rows, newer updates, and orders", async () => {
    // 1. Live Fast-Start /v1/identify creates a newer profile at 2026-10-15T12:00:00Z
    const liveIdentify = await t.call("POST", "/v1/identify", {
      key: wsA.writeKey,
      body: {
        event_id: "identify_live_fast_start_001",
        occurred_at: "2026-10-15T12:00:00Z",
        user_id: "cust_live_1",
        traits: { email: "noah@northwind.example", first_name: "Noah Live", last_name: "Fresh" },
        consent: { scope: "marketing" },
      },
    });
    assert.equal(liveIdentify.status, 202, liveIdentify.text);

    // 2. Older historical backfill, equal timestamp, and null source_updated_at MUST ALL be skippedStale
    const staleBatch = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: {
        records: [
          makeCustomer({
            external_id: "cust_live_1",
            email: "noah@northwind.example",
            first_name: "Noah Older",
            source_updated_at: "2026-10-01 08:00:00+00",
          }),
          makeCustomer({
            external_id: "cust_live_1",
            email: "noah@northwind.example",
            first_name: "Noah Equal",
            source_updated_at: "2026-10-15T12:00:00Z",
          }),
          makeCustomer({
            external_id: "cust_live_1",
            email: "noah@northwind.example",
            first_name: "Noah Null",
            source_updated_at: null,
          }),
        ],
      },
    });
    assert.equal(staleBatch.status, 200, staleBatch.text);
    assert.deepEqual(staleBatch.json, {
      accepted: 3,
      created: 0,
      updated: 0,
      skippedStale: 3,
      skippedDeleted: 0,
      rejected: 0,
      errors: [],
    });

    const getLiveProfile = async () => {
      const r = await t.db.execute<{ profile_id: string; attributes: Record<string, unknown> }>(
        sql`SELECT p.profile_id, p.attributes
            FROM cdp_profiles p
            JOIN cdp_identities i ON i.workspace_id = p.workspace_id AND i.profile_id = p.profile_id
            WHERE p.workspace_id = ${wsA.workspaceId}::uuid
              AND i.id_type = 'customer_id' AND i.id_value_norm = 'cust_live_1'
            LIMIT 1`,
      );
      return r.rows[0]!;
    };
    assert.equal((await getLiveProfile()).attributes.first_name, "Noah Live");

    // 3. Strictly newer customer backfill updates profile traits & advances watermark
    const newerRes = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: {
        records: [
          makeCustomer({
            external_id: "cust_live_1",
            email: "noah@northwind.example",
            first_name: "Noah Updated",
            orders_count: 9,
            total_spent_minor: 54000,
            source_updated_at: "2026-10-20 09:30:00.000500+00",
          }),
        ],
      },
    });
    assert.equal(newerRes.status, 200, newerRes.text);
    assert.equal(newerRes.json.updated, 1);
    assert.equal((await getLiveProfile()).attributes.first_name, "Noah Updated");
    assert.equal((await getLiveProfile()).attributes.orders_count, 9);

    // 4. Older historical order links to Noah's profile WITHOUT clobbering newer profile traits or watermark
    const orderForNoah = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: {
        records: [
          makeOrder({
            external_id: "ord_noah_old",
            customer_external_id: "cust_live_1",
            email: "noah@northwind.example",
            source_created_at: "2026-09-10 10:00:00+00",
            source_updated_at: "2026-09-10 10:05:00+00",
            total_minor: 6500,
          }),
        ],
      },
    });
    assert.equal(orderForNoah.status, 200, orderForNoah.text);
    assert.equal(orderForNoah.json.created, 1);

    const noahAfterOrder = await getLiveProfile();
    assert.equal(noahAfterOrder.attributes.first_name, "Noah Updated");
    assert.equal(noahAfterOrder.attributes.orders_count, 9);

    const noahOrder = await t.db.execute<{ profile_id: string; total_minor: string }>(
      sql`SELECT profile_id, total_minor::text FROM commerce_orders
          WHERE workspace_id = ${wsA.workspaceId}::uuid AND order_id = 'ord_noah_old'`,
    );
    assert.deepEqual(noahOrder.rows, [{ profile_id: noahAfterOrder.profile_id, total_minor: "6500" }]);

    // 5. Microsecond-older backfill still rejected as stale
    const microStale = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: {
        records: [
          makeCustomer({
            external_id: "cust_live_1",
            email: "noah@northwind.example",
            first_name: "Noah MicroStale",
            source_updated_at: "2026-10-20 09:30:00.000499+00",
          }),
        ],
      },
    });
    assert.equal(microStale.status, 200);
    assert.equal(microStale.json.skippedStale, 1);
    assert.equal((await getLiveProfile()).attributes.first_name, "Noah Updated");
  });

  it("handles is_deleted: true soft-deletes watermark-safely without resurrecting deleted or GDPR-erased profiles", async () => {
    // 1. Brand-new deleted event, order, and customer -> skippedDeleted: 3
    const freshDeleted = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: {
        records: [
          makeEvent({ external_id: "evt_deleted_1", is_deleted: true }),
          makeOrder({ external_id: "ord_deleted_1", is_deleted: true }),
          makeCustomer({
            external_id: "cust_deleted_new",
            email: "gone@northwind.example",
            is_deleted: true,
            source_updated_at: "2026-10-10 00:00:00+00",
          }),
        ],
      },
    });
    assert.equal(freshDeleted.status, 200, freshDeleted.text);
    assert.deepEqual(freshDeleted.json, {
      accepted: 3,
      created: 0,
      updated: 0,
      skippedStale: 0,
      skippedDeleted: 3,
      rejected: 0,
      errors: [],
    });

    // Deleted event/order must NOT appear in cdp_events or commerce_orders
    const delCheck = await t.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM cdp_events
          WHERE workspace_id = ${wsA.workspaceId}::uuid
            AND event_id IN ('canonical:klaviyo:event:evt_deleted_1', 'canonical:shopify:order:ord_deleted_1')`,
    );
    assert.equal(delCheck.rows[0]?.n, 0);

    // Older non-deleted backfill for cust_deleted_new MUST NOT resurrect it
    const noResurrect = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: {
        records: [
          makeCustomer({
            external_id: "cust_deleted_new",
            email: "gone@northwind.example",
            is_deleted: false,
            source_updated_at: "2026-10-01 00:00:00+00",
          }),
        ],
      },
    });
    assert.equal(noResurrect.status, 200);
    assert.equal(noResurrect.json.skippedDeleted, 1);
    assert.equal(noResurrect.json.created, 0);

    // 2. Active profile receives older delete (skippedStale, stays active) then newer delete (soft-deleted, skippedDeleted)
    const createActive = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: {
        records: [
          makeCustomer({
            external_id: "cust_soft_del",
            email: "claire@northwind.example",
            first_name: "Claire",
            source_updated_at: "2026-10-10 12:00:00+00",
          }),
        ],
      },
    });
    assert.equal(createActive.status, 200);
    assert.equal(createActive.json.created, 1);

    const olderDelete = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: {
        records: [
          makeCustomer({
            external_id: "cust_soft_del",
            email: "claire@northwind.example",
            is_deleted: true,
            source_updated_at: "2026-10-05 12:00:00+00",
          }),
        ],
      },
    });
    assert.equal(olderDelete.status, 200);
    assert.equal(olderDelete.json.skippedStale, 1);

    const checkClaire = async () =>
      (await t.db.execute<{ suppressed_at: Date | null }>(
        sql`SELECT p.suppressed_at FROM cdp_profiles p
            JOIN cdp_identities i ON i.workspace_id = p.workspace_id AND i.profile_id = p.profile_id
            WHERE p.workspace_id = ${wsA.workspaceId}::uuid
              AND i.id_type = 'customer_id' AND i.id_value_norm = 'cust_soft_del'
            LIMIT 1`,
      )).rows[0]!;
    assert.equal((await checkClaire()).suppressed_at, null, "older delete must not suppress newer active profile");

    const newerDelete = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: {
        records: [
          makeCustomer({
            external_id: "cust_soft_del",
            email: "claire@northwind.example",
            is_deleted: true,
            source_updated_at: "2026-10-12 12:00:00+00",
          }),
        ],
      },
    });
    assert.equal(newerDelete.status, 200);
    assert.equal(newerDelete.json.skippedDeleted, 1);
    assert.notEqual((await checkClaire()).suppressed_at, null, "newer delete must soft-delete profile");

    // 3. GDPR erasure tombstone blocks backfill resurrection
    const eraseRes = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/erasures`, {
      admin: true,
      body: { email: "erased.shopper@northwind.example", reference: "dsar-99" },
    });
    assert.equal(eraseRes.status, 200, eraseRes.text);

    const erasedBackfill = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: {
        records: [
          makeCustomer({
            external_id: "cust_gdpr_erased",
            email: "erased.shopper@northwind.example",
            source_updated_at: "2026-10-20 00:00:00+00",
          }),
        ],
      },
    });
    assert.equal(erasedBackfill.status, 200);
    assert.equal(erasedBackfill.json.skippedDeleted, 1);
    assert.equal(erasedBackfill.json.created, 0);
  });

  it("reports malformed lines, schema violations, and unsupported entity types in rejected + errors without PII leakage or failing valid lines", async () => {
    const piiEmail = "do.not.leak@cedarbay.example";
    const validCustomer = makeCustomer({ external_id: "cust_mixed_ok", email: "ok.buyer@northwind.example" });
    const badExtraField = makeCustomer({ external_id: "cust_bad_extra", email: piiEmail, extra_field: piiEmail });
    const badArrayJsonObj = makeEvent({ external_id: "evt_bad_arr", properties_json: ["not", "an", "object"] });
    const unsupportedSub = makeSubscription({ email: piiEmail });
    const validOrder = makeOrder({ external_id: "ord_mixed_ok", customer_external_id: "cust_mixed_ok", email: "ok.buyer@northwind.example" });

    const ndjson = [
      JSON.stringify(validCustomer),
      `{"email":"${piiEmail}", malformed json`,
      JSON.stringify(badExtraField),
      JSON.stringify(badArrayJsonObj),
      JSON.stringify(unsupportedSub),
      JSON.stringify(validOrder),
    ].join("\n");

    const res = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      raw: ndjson,
      headers: { "content-type": "application/x-ndjson" },
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.accepted, 2);
    assert.equal(res.json.created, 2);
    assert.equal(res.json.rejected, 4);
    assert.equal(res.json.errors.length, 4);
    assert.deepEqual(
      (res.json.errors as { index: number; line: number }[]).map((e) => [e.index, e.line]),
      [
        [1, 2],
        [2, 3],
        [3, 4],
        [4, 5],
      ],
    );
    assert.ok(!JSON.stringify(res.json.errors).includes(piiEmail), "errors must never leak PII");
  });

  it("produces ZERO live external destination fan-out (both with CONNECTIONS_DRY_RUN_ALL unset and set, across ingest, worker, and replay)", async () => {
    // Clear any prior deliveries/events created by the earlier live /v1/identify test so we measure pure backfill fan-out.
    await t.db.execute(sql`DELETE FROM delivery_log WHERE workspace_id = ${wsA.workspaceId}::uuid`);
    await t.db.execute(sql`DELETE FROM deliveries WHERE workspace_id = ${wsA.workspaceId}::uuid`);
    escapedExternalUrls.length = 0;

    // 1. With CONNECTIONS_DRY_RUN_ALL UNSET
    const prevDryRun = process.env.CONNECTIONS_DRY_RUN_ALL;
    delete process.env.CONNECTIONS_DRY_RUN_ALL;
    try {
      const importRes = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
        admin: true,
        body: {
          records: [
            makeCustomer({ external_id: "cust_fanout_1", email: "fanout1@northwind.example" }),
            makeOrder({ external_id: "ord_fanout_1", customer_external_id: "cust_fanout_1", email: "fanout1@northwind.example" }),
            makeEvent({ external_id: "evt_fanout_1", person_external_id: "klav_fanout_1" }),
          ],
        },
      });
      assert.equal(importRes.status, 200, importRes.text);
      assert.equal(importRes.json.created, 3);

      const pendingDeliveries = await t.db
        .select()
        .from(deliveries)
        .where(eq(deliveries.workspaceId, wsA.workspaceId));
      assert.equal(pendingDeliveries.length, 0, "canonical backfill must enqueue 0 deliveries");

      const workerRes = await runWorkerOnce(t.deps);
      assert.equal(workerRes.claimed, 0);
      assert.equal(workerRes.delivered, 0);
      assert.equal(escapedExternalUrls.length, 0);

      // Even an explicit destination replay over the historical backfill range must filter all backfill events!
      const replayRes = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/destinations/${wsA.dests.meta_live}/replay`, {
        admin: true,
        body: { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z", mode: "all" },
      });
      assert.equal(replayRes.status, 200, replayRes.text);

      const postReplayDeliveries = await t.db
        .select()
        .from(deliveries)
        .where(eq(deliveries.workspaceId, wsA.workspaceId));
      // Only non-backfill events (if any) could be replayed; ZERO canonical:* events may ever enter deliveries!
      const backfillDeliveries = postReplayDeliveries.filter((d) => d.eventId.startsWith("canonical:"));
      assert.equal(backfillDeliveries.length, 0, "replay must never enqueue canonical backfill events");
      assert.equal(escapedExternalUrls.length, 0);

      // 2. With CONNECTIONS_DRY_RUN_ALL=1
      process.env.CONNECTIONS_DRY_RUN_ALL = "1";
      const fencedImport = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
        admin: true,
        body: {
          records: [
            makeCustomer({ external_id: "cust_fanout_2", email: "fanout2@northwind.example" }),
            makeOrder({ external_id: "ord_fanout_2", customer_external_id: "cust_fanout_2", email: "fanout2@northwind.example" }),
            makeEvent({ external_id: "evt_fanout_2", person_external_id: "klav_fanout_2" }),
          ],
        },
      });
      assert.equal(fencedImport.status, 200, fencedImport.text);
      assert.equal(fencedImport.json.created, 3);

      const fencedDeliveries = (await t.db.select().from(deliveries).where(eq(deliveries.workspaceId, wsA.workspaceId)))
        .filter((d) => d.eventId.startsWith("canonical:"));
      assert.equal(fencedDeliveries.length, 0);

      await runWorkerOnce({
        ...t.deps,
        shadowFence: shadowFenceFromEnv({ CONNECTIONS_DRY_RUN_ALL: "1" }),
      });
      assert.equal(escapedExternalUrls.length, 0);
    } finally {
      if (prevDryRun === undefined) delete process.env.CONNECTIONS_DRY_RUN_ALL;
      else process.env.CONNECTIONS_DRY_RUN_ALL = prevDryRun;
    }
  });

  it("matches legacy mixed-case UUID identities while using the primary-key index for exact identity lookups", async () => {
    const mixedUuid = "AaBbCcDd-1111-4222-8333-444455556666";
    const lowerUuid = mixedUuid.toLowerCase();
    const profileId = randomUUID();

    await t.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at, updated_at)
          VALUES (${wsA.workspaceId}::uuid, ${profileId}::uuid, '{}'::jsonb, '2026-09-01T00:00:00Z'::timestamptz, '2026-09-01T00:00:00Z'::timestamptz)`,
    );
    await t.db.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at, source_event_id)
          VALUES (${wsA.workspaceId}::uuid, 'customer_id', ${mixedUuid}, ${profileId}::uuid, 10, '2026-09-01T00:00:00Z'::timestamptz, '2026-09-01T00:00:00Z'::timestamptz, 'legacy_mixed_uuid_evt')`,
    );

    // Canonical import supplies the lowercase UUID: exact lookup misses mixed-case, UUID fallback matches it.
    const importRes = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${wsA.slug}`, {
      admin: true,
      body: {
        records: [
          makeCustomer({
            external_id: lowerUuid,
            email: "mixed-uuid@northwind.example",
            first_name: "Mixed",
            source_updated_at: "2026-10-12 00:00:00+00",
          }),
        ],
      },
    });
    assert.equal(importRes.status, 200, importRes.text);
    assert.equal(importRes.json.created, 0);
    assert.equal(importRes.json.updated, 1);
    assert.equal(importRes.json.rejected, 0);

    // Email endpoint must be attached to the existing legacy profile, not a duplicate profile.
    const emailLink = await t.db.execute<{ profile_id: string }>(
      sql`SELECT profile_id FROM cdp_channel_endpoints
          WHERE workspace_id = ${wsA.workspaceId}::uuid
            AND channel = 'email'
            AND address_or_token = 'mixed-uuid@northwind.example'`,
    );
    assert.equal(emailLink.rows[0]?.profile_id, profileId);

    // Populate enough rows so PostgreSQL planner uses real selectivity, then verify exact join uses PRIMARY KEY index.
    await t.db.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at, source_event_id)
          SELECT ${wsA.workspaceId}::uuid, 'email_hash', md5('bulk_' || g || '@northwind.example'), ${profileId}::uuid, 20, NOW(), NOW(), 'bulk_seed'
          FROM generate_series(1, 500) AS g
          ON CONFLICT DO NOTHING`,
    );
    await t.db.execute(sql`ANALYZE cdp_identities`);
    const planRes = await t.db.execute<{ "QUERY PLAN": string }>(
      sql`EXPLAIN
          SELECT i.profile_id
          FROM cdp_identities i
          JOIN unnest(ARRAY['email_hash', 'customer_id']::text[], ARRAY[md5('bulk_1@northwind.example'), ${lowerUuid}]::text[]) AS q(id_type, id_value_norm)
            ON i.id_type = q.id_type
           AND i.id_value_norm = q.id_value_norm
          WHERE i.workspace_id = ${wsA.workspaceId}::uuid
          ORDER BY i.priority ASC, i.first_seen_at ASC, i.profile_id ASC
          LIMIT 1`,
    );
    const planText = planRes.rows.map((r) => r["QUERY PLAN"]).join("\n");
    assert.match(planText, /Index Scan.*cdp_identities_pkey|Index Only Scan.*cdp_identities_pkey/);
    assert.doesNotMatch(planText, /Seq Scan on cdp_identities/);

    // Priority precedence: a legacy mixed-case UUID customer_id (priority 10) must win over an exact email match (priority 20) on a different profile.
    const uuidProfileId = randomUUID();
    const emailProfileId = randomUUID();
    const mixedPrefUuid = "11223344-AaBb-4CcD-8EeF-556677889900";
    const prefEmail = "precedence-uuid@northwind.example";
    const prefEmailHash = createHash("sha256").update(prefEmail, "utf8").digest("hex");
    await t.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, traits_cache, created_at, updated_at)
          VALUES (${wsA.workspaceId}::uuid, ${uuidProfileId}::uuid, '{}'::jsonb, '{}'::jsonb, '2026-09-01T00:00:00Z'::timestamptz, '2026-09-01T00:00:00Z'::timestamptz),
                 (${wsA.workspaceId}::uuid, ${emailProfileId}::uuid, '{}'::jsonb, '{}'::jsonb, '2026-09-01T00:00:00Z'::timestamptz, '2026-09-01T00:00:00Z'::timestamptz)`,
    );
    await t.db.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at, source_event_id)
          VALUES (${wsA.workspaceId}::uuid, 'customer_id', ${mixedPrefUuid}, ${uuidProfileId}::uuid, 10, '2026-09-01T00:00:00Z'::timestamptz, '2026-09-01T00:00:00Z'::timestamptz, 'legacy_uuid_seed'),
                 (${wsA.workspaceId}::uuid, 'email_hash', ${prefEmailHash}, ${emailProfileId}::uuid, 20, '2026-09-01T00:00:00Z'::timestamptz, '2026-09-01T00:00:00Z'::timestamptz, 'exact_email_seed')`,
    );

    const prefRes = await t.call("POST", "/v1/import/canonical-ndjson", {
      key: wsA.writeKey,
      body: {
        records: [
          makeCustomer({
            external_id: mixedPrefUuid.toLowerCase(),
            email: prefEmail,
            first_name: "UuidWins",
            source_updated_at: "2026-10-12 00:00:00+00",
          }),
        ],
      },
    });
    assert.equal(prefRes.status, 200, prefRes.text);
    assert.equal(prefRes.json.created, 0);
    assert.equal(prefRes.json.updated, 1);
    const uuidProfileAfter = await t.db.execute<{ first_name: string | null }>(
      sql`SELECT attributes ->> 'first_name' AS first_name FROM cdp_profiles
          WHERE workspace_id = ${wsA.workspaceId}::uuid AND profile_id = ${uuidProfileId}::uuid`,
    );
    assert.equal(uuidProfileAfter.rows[0]?.first_name, "UuidWins", "higher-priority mixed-case UUID must beat lower-priority exact email");
    const emailProfileAfter = await t.db.execute<{ first_name: string | null }>(
      sql`SELECT attributes ->> 'first_name' AS first_name FROM cdp_profiles
          WHERE workspace_id = ${wsA.workspaceId}::uuid AND profile_id = ${emailProfileId}::uuid`,
    );
    assert.equal(emailProfileAfter.rows[0]?.first_name, null, "lower-priority email profile must not receive higher-priority UUID record");
  });

  it("imports a 600-record mixed batch (200 customers + 200 orders + 200 events) via set-based PG18 UNNEST in a fixed SQL budget with exact dryRun and replay parity", async (ctx) => {
    const batchDb = await createTestDb({ cdpEnabled: true });
    ctx.after(() => batchDb.drop());

    const wsId = randomUUID();
    const slug = "bulk-unnest-shop";
    await batchDb.pool.query("INSERT INTO workspaces (id, slug, name) VALUES ($1, $2, 'Bulk Unnest Shop')", [wsId, slug]);

    // Track SQL statements executed on the RLS-enforced app pool (batchDb.appPool / batchDb.pool).
    const statements: string[] = [];
    const instrumentPool = (pool: typeof batchDb.pool) => {
      pool.on("connect", (client) => {
        const orig = client.query.bind(client) as (...args: unknown[]) => unknown;
        (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
          const first = args[0];
          statements.push(typeof first === "string" ? first : String((first as { text?: string })?.text ?? ""));
          return orig(...args);
        };
      });
    };
    instrumentPool(batchDb.pool);

    const batchApp = createApp({
      db: batchDb.db,
      pool: batchDb.pool,
      adapters: {},
      credentials: fixtureCredentials({}),
      fetch: guardedFetch,
      secretKey: SECRET_KEY,
      adminKey: "bulk-unnest-admin-key",
      cdpEnabled: true,
      now: () => clock,
    });

    const records: Record<string, unknown>[] = [];
    // 10 orders arriving BEFORE their customer in the same batch (tests stub profile creation -> full customer upgrade)
    for (let i = 0; i < 10; i += 1) {
      records.push(
        makeOrder({
          external_id: `bulk_ord_early_${i}`,
          customer_external_id: `bulk_cust_${i}`,
          email: `bulk-${i}@northwind.example`,
          source_updated_at: "2026-10-05 10:00:00+00",
          total_minor: 5000 + i * 100,
        }),
      );
    }
    // 190 active customers + 10 soft-deleted customers = 200 customers
    for (let i = 0; i < 190; i += 1) {
      records.push(
        makeCustomer({
          external_id: `bulk_cust_${i}`,
          email: `bulk-${i}@northwind.example`,
          phone: `+1555000${String(1000 + i).padStart(4, "0")}`,
          first_name: `BulkFirst${i}`,
          source_updated_at: "2026-10-10 12:00:00+00",
        }),
      );
    }
    for (let i = 190; i < 200; i += 1) {
      records.push(
        makeCustomer({
          external_id: `bulk_cust_${i}`,
          email: `bulk-${i}@northwind.example`,
          is_deleted: true,
          source_updated_at: "2026-10-10 12:00:00+00",
        }),
      );
    }
    // 190 more orders (total 200 orders, including 5 newer updates to bulk_ord_early_0..4)
    for (let i = 10; i < 195; i += 1) {
      records.push(
        makeOrder({
          external_id: `bulk_ord_${i}`,
          customer_external_id: `bulk_cust_${i % 190}`,
          email: `bulk-${i % 190}@northwind.example`,
          source_updated_at: "2026-10-11 10:00:00+00",
          total_minor: 8000 + i * 10,
        }),
      );
    }
    for (let i = 0; i < 5; i += 1) {
      records.push(
        makeOrder({
          external_id: `bulk_ord_early_${i}`,
          customer_external_id: `bulk_cust_${i}`,
          email: `bulk-${i}@northwind.example`,
          source_updated_at: "2026-10-12 10:00:00+00",
          financial_status: "refunded",
          total_minor: 0,
        }),
      );
    }
    // 200 events (190 attributed to bulk_cust_0..189 via klaviyo person_external_id + 10 unattributed)
    for (let i = 0; i < 200; i += 1) {
      records.push(
        makeEvent({
          external_id: `bulk_evt_${i}`,
          person_external_id: i < 190 ? `bulk_cust_${i}` : null,
          occurred_at: "2026-10-11 15:00:00+00",
          source_updated_at: "2026-10-11 15:00:00+00",
        }),
      );
    }

    assert.equal(records.length, 600);
    const ndjson = `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

    // 1. Dry-run preview: fixed SQL budget & zero writes
    statements.length = 0;
    const dryRes = await batchApp.request(`/v1/import/canonical-ndjson?workspace=${slug}&dryRun=1`, {
      method: "POST",
      headers: { authorization: "Bearer bulk-unnest-admin-key", "content-type": "application/x-ndjson" },
      body: ndjson,
    });
    assert.equal(dryRes.status, 200);
    const dryJson = (await dryRes.json()) as Record<string, unknown>;
    assert.ok(statements.length <= 16, `expected <= 16 SQL statements for 600-row dryRun, got ${statements.length}`);

    // 2. Live 600-row import: fixed SQL budget & exact parity with dryRun!
    statements.length = 0;
    const liveRes = await batchApp.request(`/v1/import/canonical-ndjson?workspace=${slug}`, {
      method: "POST",
      headers: { authorization: "Bearer bulk-unnest-admin-key", "content-type": "application/x-ndjson" },
      body: ndjson,
    });
    assert.equal(liveRes.status, 200);
    const liveJson = (await liveRes.json()) as Record<string, unknown>;
    assert.ok(statements.length <= 32, `expected <= 32 SQL statements for 600-row live import, got ${statements.length}`);
    assert.deepEqual(liveJson, dryJson);
    // 10 early orders created stub profiles, so bulk_cust_0..9 upgrade those 10 stubs (updated += 10)
    // plus 5 early orders updated (updated += 5) -> created = 575, updated = 15, skippedDeleted = 10
    assert.equal(liveJson.accepted, 600);
    assert.equal(liveJson.created, 575);
    assert.equal(liveJson.updated, 15);
    assert.equal(liveJson.skippedDeleted, 10);
    assert.equal(liveJson.skippedStale, 0);
    assert.equal(liveJson.rejected, 0);

    // Verify upgraded stub profile has full customer attributes & updated early order has status=refunded
    const stubUpgraded = await batchDb.pool.query<{ first_name: string }>(
      `SELECT p.attributes->>'first_name' AS first_name
       FROM cdp_profiles p
       JOIN cdp_identities i ON i.workspace_id = p.workspace_id AND i.profile_id = p.profile_id
       WHERE p.workspace_id = $1::uuid AND i.id_type = 'customer_id' AND i.id_value_norm = 'bulk_cust_0'`,
      [wsId],
    );
    assert.equal(stubUpgraded.rows[0]?.first_name, "BulkFirst0");

    const updatedEarlyOrder = await batchDb.pool.query<{ status: string; total_minor: string }>(
      `SELECT status, total_minor::text FROM commerce_orders WHERE workspace_id = $1::uuid AND order_id = 'bulk_ord_early_0'`,
      [wsId],
    );
    assert.deepEqual(updatedEarlyOrder.rows, [{ status: "refunded", total_minor: "0" }]);

    // 3. Replay all 600 rows -> 0 created, 0 updated, <= 18 SQL statements!
    statements.length = 0;
    const replayRes = await batchApp.request(`/v1/import/canonical-ndjson?workspace=${slug}`, {
      method: "POST",
      headers: { authorization: "Bearer bulk-unnest-admin-key", "content-type": "application/x-ndjson" },
      body: ndjson,
    });
    assert.equal(replayRes.status, 200);
    const replayJson = (await replayRes.json()) as Record<string, unknown>;
    assert.ok(statements.length <= 18, `expected <= 18 SQL statements for 600-row replay, got ${statements.length}`);
    assert.equal(replayJson.created, 0);
    assert.equal(replayJson.updated, 0);
    assert.equal(replayJson.skippedStale, 590);
    assert.equal(replayJson.skippedDeleted, 10);
    assert.equal(replayJson.rejected, 0);
  });
});

describe("POST /v1/import/canonical-ndjson (core-only mode, cdpEnabled=false)", () => {
  let t: TestApp;
  let ws: Awaited<ReturnType<typeof seedWorkspace>>;

  before(async () => {
    t = await createTestApp({ cdpEnabled: false, now: () => new Date("2026-12-20T12:00:00Z") });
    ws = await seedWorkspace(t, { slug: "maple-harbor", scope: "marketing" });
  });

  after(async () => {
    await t.drop();
  });

  it("imports, replays idempotently, enforces watermarks, and handles is_deleted cleanly without CDP tables", async () => {
    const first = await t.call("POST", "/v1/import/canonical-ndjson", {
      key: ws.writeKey,
      raw: [
        JSON.stringify(makeCustomer({ external_id: "core_c1", source_updated_at: "2026-10-05 00:00:00+00" })),
        JSON.stringify(makeOrder({ external_id: "core_o1", customer_external_id: "core_c1" })),
        JSON.stringify(makeEvent({ external_id: "core_e1" })),
        JSON.stringify(makeCustomer({ external_id: "core_c_del", is_deleted: true })),
      ].join("\n"),
      headers: { "content-type": "application/x-ndjson" },
    });
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(first.json, {
      accepted: 4,
      created: 3,
      updated: 0,
      skippedStale: 0,
      skippedDeleted: 1,
      rejected: 0,
      errors: [],
    });

    // Older update is skippedStale; newer update increments updated; deleted customer cannot be resurrected.
    const second = await t.call("POST", "/v1/import/canonical-ndjson", {
      key: ws.writeKey,
      body: {
        records: [
          makeCustomer({ external_id: "core_c1", first_name: "Stale", source_updated_at: "2026-10-01 00:00:00+00" }),
          makeCustomer({ external_id: "core_c1", first_name: "Fresh", source_updated_at: "2026-10-08 00:00:00+00" }),
          makeCustomer({ external_id: "core_c_del", is_deleted: false, source_updated_at: "2026-10-01 00:00:00+00" }),
          makeEvent({ external_id: "core_e1" }),
        ],
      },
    });
    assert.equal(second.status, 200, second.text);
    assert.deepEqual(second.json, {
      accepted: 4,
      created: 0,
      updated: 1,
      skippedStale: 2,
      skippedDeleted: 1,
      rejected: 0,
      errors: [],
    });

    const deliv = await t.db.select().from(deliveries).where(eq(deliveries.workspaceId, ws.workspaceId));
    assert.equal(deliv.length, 0);
  });
});
