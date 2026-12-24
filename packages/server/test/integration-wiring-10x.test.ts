// End-to-end integration test proving all wired Connections 10x surfaces mount and answer through the real createApp(deps)
// on PostgreSQL 18 without route shadowing, broken exports, or CSP header clobbering.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { computeHoldoutLift, createCohortScorer } from "@archwayai/connections-cdp";
import { ConnectionsAdminClient, createConnectionsTools, verifyConnectionsAgentPack } from "@archwayai/connections-mcp";
import { createConnectionsWebClient, createFirstPartyCollectHandler, createStaticConsentAdapter } from "@archwayai/connections-web";
import { previewTransform } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import { createApp } from "../src/app.ts";
import { createActionLedgerBridge, receiptSigningBytes, WARRANT_HEADER } from "../src/governance/action-ledger-bridge.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { sql } from "drizzle-orm";
import { ADMIN_KEY, createTestApp, createTestDb, fakeAdapter, fixtureCredentials, SECRET_KEY, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const AGENT_PACK_DIR = resolve(import.meta.dirname, "../../../agent-pack");

describe("Connections 10x integrated app wiring", () => {
  let t: TestApp;
  let ws: Awaited<ReturnType<typeof seedWorkspace>>;

  before(async () => {
    t = await createTestApp({ adapters: ADAPTERS, cdpEnabled: true });
    ws = await seedWorkspace(t, { slug: "wired10x", scope: "marketing" });
  });

  after(async () => {
    await t.drop();
  });

  it("mounts Connections Studio at /studio and /studio/* with strict CSP nonce and 405 on POST", async () => {
    const res1 = await t.call("GET", "/studio");
    assert.equal(res1.status, 200);
    assert.match(res1.text, /<title>Connections Studio<\/title>/);
    const csp1 = res1.headers.get("content-security-policy") ?? "";
    const nonce1 = csp1.match(/script-src 'nonce-([^']+)'/)?.[1];
    assert.ok(nonce1 && nonce1.length >= 16, `expected CSP nonce, got: ${csp1}`);
    assert.equal(res1.headers.get("x-frame-options"), "DENY");
    assert.equal(res1.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res1.headers.get("cache-control"), "private, no-store");

    const res2 = await t.call("GET", "/studio/journeys?workspace=wired10x");
    assert.equal(res2.status, 200);
    const nonce2 = (res2.headers.get("content-security-policy") ?? "").match(/script-src 'nonce-([^']+)'/)?.[1];
    assert.ok(nonce2 && nonce2 !== nonce1, "every Studio response must receive a fresh CSP nonce");

    const postRes = await t.call("POST", "/studio", { body: {} });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get("allow"), "GET, HEAD");
  });

  it("exposes all 25 adapters in /admin/v1/destinations/catalog (core + 9 growth + 3 warehouse sinks)", async () => {
    const res = await t.call("GET", "/admin/v1/destinations/catalog", { admin: true });
    assert.equal(res.status, 200);
    const types = (res.json.destinations as { type: string }[]).map((d) => d.type).sort();
    assert.equal(types.length, 25);
    for (const expected of [
      "tiktok", "pinterest_ads", "snapchat_ads", "linkedin_ads", "microsoft_ads",
      "braze", "amplitude", "mixpanel", "customer_io",
      "bigquery_sink", "snowflake_sink", "object_storage_sink",
    ]) {
      assert.ok(types.includes(expected), `missing adapter in catalog: ${expected}`);
    }
  });

  it("mounts /links/attribution before /links/:id so it is never shadowed", async () => {
    const res = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/links/attribution?days=30`, { admin: true });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.ok(Array.isArray(res.json.links));
  });

  it("mounts reconciliation, compliance, governance, and in-warehouse rETL admin routes behind auth", async () => {
    const unauth = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/reconciliation`);
    assert.equal(unauth.status, 401);

    const recon = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/reconciliation?days=30`, { admin: true });
    assert.equal(recon.status, 200);
    assert.equal(recon.headers.get("cache-control"), "private, no-store");
    assert.ok(Array.isArray(recon.json.destinations));

    const certs = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/compliance/certificates`, { admin: true });
    assert.equal(certs.status, 200);
    assert.deepEqual(certs.json.certificates, []);

    const audit = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/compliance/consent-audit?days=30`, { admin: true });
    assert.equal(audit.status, 200);
    assert.equal(audit.json.payload.data_graph_firewall.invariant_holds, true);

    const gov = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/governance/attention`, { admin: true });
    assert.equal(gov.status, 200);
    assert.equal(gov.json.mode, "off");

    const govPii = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/governance/propose`, {
      admin: true,
      body: {
        actor_kind: "agent",
        actor_id: "agent_1",
        action_type: "connections.config.apply",
        idempotency_key: "idem_12345678",
        risk_tier: "high",
        summary: "Contact alice@example.com for approval",
        impact_preview: {},
      },
    });
    assert.equal(govPii.status, 400);
    assert.ok(!govPii.text.includes("alice@example.com"));

    const plan = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/retl/in-warehouse-plan`, {
      admin: true,
      body: {
        sync_id: "sync_vip_01",
        dialect: "postgres",
        state_namespace: ["public"],
        model_sql: "SELECT customer_id, tier FROM analytics.vips",
        primary_key_column: "customer_id",
        hash_columns: ["tier"],
      },
    });
    assert.equal(plan.status, 200);
    assert.equal(plan.json.plan.dialect, "postgres");
  });

  it("exposes SDK post-consent transforms, 107 MCP tools, and verified committed agent-pack", async () => {
    const parsed = parseEvent({
      event_id: "evt_wire_1",
      event_name: "page_view",
      occurred_at: "2026-12-23T12:00:00Z",
      identity: { instance_id: "cid_wire" },
      consent: { scope: "unknown" },
      properties: { path: "/pricing" },
    });
    assert.equal(parsed.ok, true);
    const transformed = await previewTransform(
      {
        version: "archway.transform/1",
        ops: [
          { op: "set", target: "properties.tier", value: "growth" },
          { op: "set", target: "properties.email", value: "leak@example.com" },
        ],
      },
      parsed.event,
    );
    assert.equal(transformed.ok, true);
    assert.equal(transformed.result.kind, "keep");
    assert.equal(transformed.result.event.properties.tier, "growth");
    assert.equal("email" in transformed.result.event.properties, false, "post-transform consent re-gate must strip email under unknown consent");

    const tools = createConnectionsTools();
    assert.equal(tools.size, 107);
    assert.equal(tools.get("connections_import_segment_plan")?.annotations.readOnlyHint, true);
    assert.equal(tools.get("connections_shadow_parity_report")?.annotations.readOnlyHint, true);
    assert.equal(tools.get("cdp_profile_decision")?.annotations.readOnlyHint, true);
    assert.equal(tools.get("connections_reconciliation_report")?.annotations.readOnlyHint, true);

    const pack = verifyConnectionsAgentPack(AGENT_PACK_DIR);
    assert.equal(pack.ok, true, JSON.stringify(pack.issues));

    assert.equal(createCohortScorer().engine, "wasm");
    const lift = computeHoldoutLift(
      { profiles: 100, converters: 20, netRevenue: 2000, netRevenueVariance: 500 },
      { profiles: 100, converters: 10, netRevenue: 1000, netRevenueVariance: 200 },
    );
    assert.equal(lift.engine, "wasm");
    assert.ok(lift.conversionLift !== null && lift.conversionLift > 0);

    const trig = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/triggers/evaluate`, { admin: true, body: {} });
    assert.equal(trig.status, 200);
    assert.deepEqual(trig.json.candidates, []);

    const missingLift = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/cdp/journeys/00000000-0000-4000-8000-000000000001/lift?currency=USD`, { admin: true });
    assert.equal(missingLift.status, 404);
  });

  it("enforces Action Ledger v2 warrants on governed mutations in enforced mode and refuses ledger outages fail-closed", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    let ledgerDown = false;
    let actionCounter = 0;
    const redeemed = new Set<string>();
    const ledgerServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (ledgerDown) { res.writeHead(503).end(JSON.stringify({ error: "unavailable" })); return; }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
        if (req.url === "/v1/actions/propose") {
          const actionId = `act_${++actionCounter}`;
          res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ action_id: actionId, status: "pending_approval" }));
          return;
        }
        if (req.url === "/v1/warrants/redeem") {
          const actionId = String(body.action_id ?? "");
          const w = String(body.warrant_token ?? "");
          if (!w.startsWith("warrant_valid_") || redeemed.has(w)) {
            res.writeHead(w.startsWith("warrant_valid_") ? 409 : 403, { "content-type": "application/json" }).end(JSON.stringify({ error: "warrant_invalid" }));
            return;
          }
          redeemed.add(w);
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ action_id: actionId, warrant_id: `war_${redeemed.size}` }));
          return;
        }
        if (req.url?.endsWith("/settle")) {
          const actionId = req.url.split("/")[3]!;
          const unsigned = {
            version: "action-ledger.receipt.v2" as const,
            action_id: actionId,
            workspace_id: String(body.workspace_id),
            action_type: String(body.action_type),
            idempotency_key: String(body.idempotency_key),
            outcome: body.outcome as "succeeded" | "failed" | "outcome_unknown",
            warrant_id: body.warrant_id ? String(body.warrant_id) : null,
            settled_at: String(body.settled_at),
            key_id: "k1",
          };
          const signature = sign(null, receiptSigningBytes(unsigned), privateKey).toString("base64url");
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ receipt: { ...unsigned, signature } }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => ledgerServer.listen(0, "127.0.0.1", r));
    const ledgerOrigin = `http://127.0.0.1:${(ledgerServer.address() as AddressInfo).port}`;
    const testDb = await createTestDb({ cdpEnabled: true });
    try {
      const bridge = createActionLedgerBridge(
        { mode: "enforced", origin: "https://ledger.example.com", token: "tok_ledger_1234", receiptPublicKey: publicKey },
        { fetch, loopbackOrigin: ledgerOrigin },
      );
      const govApp = createApp({
        db: testDb.runtimeDb, pool: testDb.runtimePool, adapters: ADAPTERS, credentials: fixtureCredentials({}), fetch, secretKey: SECRET_KEY,
        adminKey: ADMIN_KEY, cdpEnabled: true, actionLedgerBridge: bridge,
      });
      const call = async (method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
        const res = await govApp.request(path, {
          method,
          headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json", ...extraHeaders },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, json: await res.json().catch(() => undefined) };
      };
      const createdWs = await call("POST", "/admin/v1/workspaces", { slug: "govws", name: "Gov" });
      assert.equal(createdWs.status, 201);

      const planBody = {
        name: "default",
        status: "active",
        enforcement_mode: "observe",
        rules: { allow_unlisted_events: true, events: { page_view: { properties: {} } } },
      };
      const blocked = await call("PUT", "/admin/v1/workspaces/govws/tracking-plans", planBody);
      assert.equal(blocked.status, 428);
      assert.equal((await call("GET", "/admin/v1/workspaces/govws/tracking-plans")).json.tracking_plans.length, 0);

      ledgerDown = true;
      const outage = await call("PUT", "/admin/v1/workspaces/govws/tracking-plans", planBody, { [WARRANT_HEADER]: "warrant_valid_001" });
      assert.equal(outage.status, 503);
      assert.equal((await call("GET", "/admin/v1/workspaces/govws/tracking-plans")).json.tracking_plans.length, 0);

      ledgerDown = false;
      const allowed = await call("PUT", "/admin/v1/workspaces/govws/tracking-plans", planBody, { [WARRANT_HEADER]: "warrant_valid_001" });
      assert.equal(allowed.status, 200);
      assert.equal((await call("GET", "/admin/v1/workspaces/govws/tracking-plans")).json.tracking_plans.length, 1);

      // Journey governance: UUID preview accepted, draft enroll refused, activating requires warrant, and draft-overwriting an active journey also requires warrant.
      const jId = "550e8400-e29b-41d4-a716-446655440000";
      const jGraph = {
        journeyId: jId,
        versionId: randomUUID(),
        versionNum: 1,
        entryNodeId: "entry",
        exitRules: [],
        nodes: [{ id: "entry", type: "entry", triggerKind: "event", eventName: "page_view", next: null }],
      };
      const draftCreated = await call("POST", "/admin/v1/workspaces/govws/cdp/journeys", { journey_id: jId, name: "Gov Journey", status: "draft", graph: jGraph });
      assert.equal(draftCreated.status, 201);
      const draftEnroll = await call("POST", `/admin/v1/workspaces/govws/cdp/journeys/${jId}/enroll`, { profile_id: randomUUID() });
      assert.equal(draftEnroll.status, 409);
      assert.equal(draftEnroll.json.error, "journey_not_active");
      const activateNoWarrant = await call("POST", "/admin/v1/workspaces/govws/cdp/journeys", { journey_id: jId, name: "Gov Journey", status: "active", graph: jGraph });
      assert.equal(activateNoWarrant.status, 428, JSON.stringify(activateNoWarrant.json));
      const activateOk = await call("POST", "/admin/v1/workspaces/govws/cdp/journeys", { journey_id: jId, name: "Gov Journey", status: "active", graph: jGraph }, { [WARRANT_HEADER]: "warrant_valid_002" });
      assert.equal(activateOk.status, 201, JSON.stringify(activateOk.json));
      const overwriteActiveWithDraft = await call("POST", "/admin/v1/workspaces/govws/cdp/journeys", {
        journey_id: jId,
        name: "Gov Journey",
        status: "draft",
        graph: { ...jGraph, versionId: randomUUID(), versionNum: 2 },
      });
      assert.equal(overwriteActiveWithDraft.status, 428, JSON.stringify(overwriteActiveWithDraft.json));
    } finally {
      await testDb.drop();
      await new Promise((r) => ledgerServer.close(r));
    }
  });

  it("runs per-destination post-consent transforms in test-send and live worker, excludes dry runs from reconciliation, and marks warehouse erasures partial", async () => {
    const adapter = fakeAdapter("fake_marketing", "marketing");
    const app = await createTestApp({
      adapters: { ...ADAPTERS, fake_marketing: adapter },
      credentials: fixtureCredentials({
        CONNECTIONS_TRANSWS_FAKE_MARKETING_TOKEN: "tok_trans_secret",
        CONNECTIONS_TRANSWS_BIGQUERY_SINK_CLIENT_EMAIL: "sa@demo-proj.iam.gserviceaccount.com",
        CONNECTIONS_TRANSWS_BIGQUERY_SINK_PRIVATE_KEY: "dummy-key",
        CONNECTIONS_TRANSWS_BIGQUERY_SINK_PRIVATE_KEY_ID: "kid1",
        CONNECTIONS_TRANSWS_BIGQUERY_SINK_ACCESS_TOKEN: "ya29.dryrun-only",
      }),
      now: () => new Date("2026-12-23T12:00:00Z"),
    });
    try {
      const seeded = await seedWorkspace(app, { slug: "transws", scope: "marketing" });
      const created = await app.call("POST", `/admin/v1/workspaces/${seeded.slug}/destinations`, {
        admin: true,
        body: {
          type: "fake_marketing",
          name: "Transformed Ads",
          enabled: true,
          credential_ref: "transws",
          config: {
            transform: {
              version: "archway.transform/1",
              ops: [
                { op: "drop_event", reason: "internal_noise", when: 'event_name == "debug_ping"' },
                { op: "rename_event", to: "renamed_lead", when: 'event_name == "custom_skip_me"' },
                { op: "set", target: "properties.channel", value: "vip" },
              ],
            },
          },
        },
      });
      assert.equal(created.status, 201, created.text);

      // Even an event the raw adapter skips (`custom_skip_me`) passes through the post-consent transform into `renamed_lead`.
      const testSend = await app.call("POST", `/admin/v1/workspaces/${seeded.slug}/destinations/${created.json.id}/test-send`, {
        admin: true,
        body: {
          event: {
            event_id: "evt_ts_1",
            event_name: "custom_skip_me",
            occurred_at: "2026-12-23T11:59:00Z",
            identity: { instance_id: "cid_ts" },
            consent: { scope: "marketing" },
          },
        },
      });
      assert.equal(testSend.status, 200, testSend.text);
      assert.equal(testSend.json.vendor_event, "renamed_lead");
      assert.ok(Array.isArray(testSend.json.transform_trace));
      app.vendor.requests.length = 0;

      // Live worker executes transform: renames custom_skip_me -> renamed_lead, drops debug_ping.
      await app.call("POST", "/v1/b", {
        key: seeded.writeKey,
        body: {
          events: [
            { event_id: "evt_live_1", event_name: "custom_skip_me", occurred_at: "2026-12-23T11:55:00Z", identity: { instance_id: "cid_1" }, consent: { scope: "marketing" } },
            { event_id: "evt_live_drop", event_name: "debug_ping", occurred_at: "2026-12-23T11:56:00Z", identity: { instance_id: "cid_1" }, consent: { scope: "marketing" } },
          ],
        },
      });
      await runWorkerOnce(app.deps);
      assert.equal(app.vendor.requests.length, 1);
      const sentItems = (JSON.parse(app.vendor.requests[0]!.body) as { items: { id: string; name: string }[] }).items;
      assert.deepEqual(sentItems.map((i) => [i.id, i.name]), [["evt_live_1", "renamed_lead"]]);

      // Reconciliation excludes dry_run deliveries on a test-mode destination (even for trust=2 verified engine orders).
      const dryDest = await app.call("POST", `/admin/v1/workspaces/${seeded.slug}/destinations`, {
        admin: true,
        body: {
          type: "bigquery_sink",
          name: "BQ Sink",
          enabled: true,
          test_mode: true,
          credential_ref: "transws",
          config: { projectId: "demo-proj", datasetId: "events" },
        },
      });
      assert.equal(dryDest.status, 201, dryDest.text);
      const engineRaw = JSON.stringify({
        id: "o_dry_1",
        currency: "USD",
        totalMinor: "4000",
        processed_at: "2026-12-23T11:57:00Z",
        email: "erase.wh@example.com",
        archway: { client_id: "cid_2", consent_scope: "marketing" },
      });
      const engRes = await app.call("POST", "/v1/sources/engine", {
        raw: engineRaw,
        headers: {
          "x-shopify-topic": "orders/paid",
          "x-shopify-shop-domain": `${seeded.slug}.example.com`,
          "x-shopify-hmac-sha256": signShopifyBody(engineRaw, seeded.engineSecret),
          "x-shopify-webhook-id": "wh_dry_1",
        },
      });
      assert.equal(engRes.status, 202, engRes.text);
      await runWorkerOnce(app.deps);
      const dryLogs = (await app.db.execute<{ outcome: string }>(
        sql`SELECT outcome FROM delivery_log WHERE workspace_id = ${seeded.workspaceId}::uuid AND destination_id = ${dryDest.json.id}::uuid`,
      )).rows;
      assert.ok(dryLogs.some((r) => r.outcome === "dry_run"), `expected dry_run log row, got ${JSON.stringify(dryLogs)}`);
      // Reconciliation excludes dry_run deliveries on a test-mode destination (even after delivery_log is pruned!).
      await app.db.execute(sql`DELETE FROM delivery_log WHERE workspace_id = ${seeded.workspaceId}::uuid AND destination_id = ${dryDest.json.id}::uuid`);
      const recon = await app.call("GET", `/admin/v1/workspaces/${seeded.slug}/reconciliation?days=30`, { admin: true });
      assert.equal(recon.status, 200);
      const bqRow = (recon.json.destinations as { id: string; eligible_verified_orders: number; orders_delivered: number; money: { delivered_revenue_minor: number }[] }[]).find((d) => d.id === dryDest.json.id);
      assert.equal(bqRow?.eligible_verified_orders, 0, "dry_run deliveries must not inflate eligibility");
      assert.equal(bqRow?.orders_delivered, 0, "dry_run deliveries must never count as live vendor deliveries");
      assert.equal(bqRow?.money[0]?.delivered_revenue_minor ?? 0, 0);

      // Erasure on a workspace with a warehouse sink without a registered ErasureSink stays partial — even if the destination is later deleted!
      const erased = await erasePerson(app.deps, seeded.workspaceId, { email: "erase.wh@example.com" }, "DSAR-WH-1");
      assert.equal(erased.status, "partial");
      assert.equal(erased.sinks[`bigquery_sink:${dryDest.json.id}`]?.ok, false);
      assert.equal(erased.sinks[`bigquery_sink:${dryDest.json.id}`]?.error, "warehouse_erasure_sink_not_configured");
      await app.db.execute(sql`DELETE FROM destinations WHERE id = ${dryDest.json.id}::uuid`);
      const retriedErasure = await erasePerson(app.deps, seeded.workspaceId, { email: "erase.wh@example.com" }, "DSAR-WH-2");
      assert.equal(retriedErasure.status, "partial");
      assert.equal(retriedErasure.sinks[`bigquery_sink:${dryDest.json.id}`]?.ok, false);

      // Config-as-code apply preserves per-destination config.transform even on adapters whose configSchema strips unknown keys (Meta).
      const metaApply = await app.call("POST", `/admin/v1/workspaces/${seeded.slug}/config/apply`, {
        admin: true,
        body: {
          schemaVersion: "archway.connections.config/1",
          destinations: [
            {
              type: "meta",
              name: "Meta With Transform",
              enabled: false,
              config: {
                pixelId: "123456789012345",
                transform: {
                  version: "archway.transform/1",
                  ops: [{ op: "set", target: "properties.source_tag", value: "cac" }],
                },
              },
            },
          ],
        },
      });
      assert.equal(metaApply.status, 200, metaApply.text);
      const destList = await app.call("GET", `/admin/v1/workspaces/${seeded.slug}/destinations`, { admin: true });
      const metaRow = (destList.json as { name: string; config: { transform?: { version?: string } } }[]).find((d) => d.name === "Meta With Transform");
      assert.equal(metaRow?.config?.transform?.version, "archway.transform/1");
    } finally {
      await app.drop();
    }
  });

  it("wires @archwayai/connections-web through first-party edge proxy into live /v1/batch and resolves via live MCP cdp_profile_decision", async () => {
    const appFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return t.app.fetch(req);
    };
    const edgeHandler = createFirstPartyCollectHandler({
      upstreamOrigin: "http://127.0.0.1:8787",
      allowedOrigins: ["https://shop.example"],
      pathPrefix: "/collect",
      fetch: appFetch,
    });
    const proxyFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      headers.set("origin", "https://shop.example");
      headers.set("cookie", "session_secret=must_be_stripped");
      return edgeHandler(new Request(url, { method: init?.method ?? "POST", headers, body: init?.body }));
    };

    const web = createConnectionsWebClient({
      endpoint: "https://shop.example/collect",
      writeKey: ws.writeKey,
      consent: createStaticConsentAdapter("marketing"),
      flushIntervalMs: 0,
      fetch: proxyFetch,
      window: {
        location: {
          href: "https://shop.example/products/sku-42?gclid=gclid_wave2a_1&utm_source=google",
          hostname: "shop.example",
          protocol: "https:",
        },
        document: { cookie: "", title: "SKU 42", referrer: "https://search.example/" },
      },
    });
    web.identify("cust_wave2a_e2e", { first_name: "Grace" });
    web.track("product_viewed", { sku: "SKU-42" });
    await web.flush();
    assert.equal(web.stats().sent, 2);
    web.destroy();

    const adminClient = new ConnectionsAdminClient({
      baseUrl: "http://127.0.0.1:8787",
      adminKey: ADMIN_KEY,
      fetch: appFetch,
    });
    const ctx = { client: adminClient, allowMutations: false, env: {}, now: () => new Date("2026-12-23T12:00:00Z") };
    const tools = createConnectionsTools();
    const decisionTool = tools.get("cdp_profile_decision");
    assert.ok(decisionTool);
    const decisionOut = await decisionTool.execute({
      workspace: ws.slug,
      customer_id: "cust_wave2a_e2e",
      fields: ["traits", "consent", "holdouts"],
    }, ctx) as { status: string; profile_id?: string; traits?: Record<string, unknown> };
    assert.equal(decisionOut.status, "resolved");
    assert.ok(decisionOut.profile_id);
    assert.equal(decisionOut.traits?.first_name, "Grace");

    const reconTool = tools.get("connections_reconciliation_report");
    assert.ok(reconTool);
    const reconOut = await reconTool.execute({ workspace: ws.slug, days: 7 }, ctx) as {
      workspace?: { id?: string; slug?: string };
      window?: { days?: number };
    };
    assert.equal(reconOut.workspace?.id, ws.workspaceId);
    assert.equal(reconOut.workspace?.slug, ws.slug);
    assert.equal(reconOut.window?.days, 7);
  });
});
