// End-to-end integration test proving all wired Connections 10x surfaces mount and answer through the real createApp(deps)
// on PostgreSQL 18 without route shadowing, broken exports, or CSP header clobbering.
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomUUID, sign } from "node:crypto";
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
import { recordFrequencyCapSend, reserveFrequencyCapSend } from "../src/cdp/frequency-cap-runtime.ts";
import { runWithWorkspaceScope } from "../src/db/client.ts";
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

  it("exposes all 27 adapters in /admin/v1/destinations/catalog (core + discord + 9 growth + 4 warehouse sinks)", async () => {
    const res = await t.call("GET", "/admin/v1/destinations/catalog", { admin: true });
    assert.equal(res.status, 200);
    const types = (res.json.destinations as { type: string }[]).map((d) => d.type).sort();
    assert.equal(types.length, 27);
    for (const expected of [
      "discord",
      "tiktok", "pinterest_ads", "snapchat_ads", "linkedin_ads", "microsoft_ads",
      "braze", "amplitude", "mixpanel", "customer_io",
      "bigquery_sink", "snowflake_sink", "object_storage_sink", "databricks_sink",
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

  it("exposes SDK post-consent transforms, MCP review permissions, and verified committed agent-pack", async () => {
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
    assert.equal(tools.get("connections_list_retl_drafts")?.annotations.readOnlyHint, true);
    assert.equal(tools.get("connections_get_retl_draft")?.annotations.readOnlyHint, true);
    assert.equal(tools.get("connections_propose_retl_draft")?.annotations.readOnlyHint, false);
    for (const action of ["approve", "reject"]) {
      const decision = tools.get(`connections_${action}_retl_draft`);
      assert.equal(decision?.annotations.readOnlyHint, false);
      assert.equal(decision?.annotations.idempotentHint, true);
    }
    assert.equal(tools.get("connections_import_segment_plan")?.annotations.readOnlyHint, true);
    assert.equal(tools.get("connections_shadow_parity_report")?.annotations.readOnlyHint, true);
    assert.equal(tools.get("connections_dual_run_parity_diff")?.annotations.readOnlyHint, true);
    assert.equal(tools.get("connections_synthesize_cutover")?.annotations.readOnlyHint, true);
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

  it("wires Wave 2B source connectors (Stripe/HubSpot/Recharge) and dual-run cutover MCP tools end-to-end", async () => {
    const catalog = await t.call("GET", "/admin/v1/sources/connectors", { admin: true });
    assert.equal(catalog.status, 200, catalog.text);
    const providers = (catalog.json.connectors as { provider: string }[]).map((c) => c.provider).sort();
    assert.deepEqual(providers, [
      "attentive", "gorgias", "hubspot", "klaviyo", "loop_subscriptions", "meta_lead_ads", "okendo", "recharge", "skio", "smile_loyalty", "stripe", "tiktok_lead_ads", "yotpo",
    ]);

    // Provision a connector_stripe source via admin API and deliver a signed live webhook into PG18.
    const signingSecret = "whsec_wave2b_live_e2e_secret_123456";
    const created = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources`, {
      admin: true,
      body: {
        kind: "connector_stripe",
        name: "stripe-live-connector",
        default_consent_scope: "marketing",
        hmac_secret: signingSecret,
      },
    });
    assert.equal(created.status, 201, created.text);
    const sourceId = created.json.id as string;
    const nowSec = Math.floor(Date.now() / 1000);
    const stripeBody = JSON.stringify({
      id: "evt_wave2b_pi_1",
      object: "event",
      type: "payment_intent.succeeded",
      created: nowSec,
      data: {
        object: {
          id: "pi_wave2b_1",
          object: "payment_intent",
          amount_received: 4999,
          currency: "usd",
          customer: "cus_wave2b_1",
          metadata: { order_id: "ord_wave2b_1" },
        },
      },
    });
    const sig = createHmac("sha256", signingSecret).update(`${nowSec}.${stripeBody}`).digest("hex");
    const hookRes = await t.app.request(`/v1/sources/connectors/stripe/${sourceId}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": `t=${nowSec},v1=${sig}`,
      },
      body: stripeBody,
    });
    assert.equal(hookRes.status, 202, await hookRes.clone().text());
    const receipt = await hookRes.json() as { status: string; received: number; events: { event_name: string; status: string }[] };
    assert.equal(receipt.status, "accepted");
    assert.equal(receipt.received, 1);
    assert.equal(receipt.events[0]!.event_name, "purchase");
    assert.equal(receipt.events[0]!.status, "accepted");

    // Replaying the exact signed webhook deduplicates cleanly.
    const dupRes = await t.app.request(`/v1/sources/connectors/stripe/${sourceId}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": `t=${nowSec},v1=${sig}`,
      },
      body: stripeBody,
    });
    assert.equal(dupRes.status, 202);
    const dupReceipt = await dupRes.json() as { events: { status: string }[] };
    assert.equal(dupReceipt.events[0]!.status, "deduplicated");

    // Preview route works without writes and never echoes raw PII.
    const preview = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources/connectors/stripe/preview`, {
      admin: true,
      body: { payload: JSON.parse(stripeBody) },
    });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.json.writes, 0);
    assert.equal(preview.json.mapped.ok, true);
    assert.equal(preview.json.mapped.events[0].event_name, "purchase");

    // Round 3 P1 #1 & #2: Paid Stripe Checkout emits `stripe_checkout_completed` (never aliased to `purchase_observed`),
    // enriches guest purchases with buyer email in BOTH arrival orders (PI-first and Checkout-first) so Klaviyo queues
    // exactly 1 "Placed Order" per sale (never 0, never 2), Mixpanel gets no duplicate revenue on checkout/invoice events,
    // and refunds without `metadata.order_id` inherit `order_id` from the stored purchase via `payment_intent_id`.
    const klaviyoDest = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/destinations`, {
      admin: true,
      body: { type: "klaviyo", name: "Klaviyo Stripe Test", enabled: true, test_mode: true, event_filter: { source_ids: [sourceId] }, config: {} },
    });
    assert.equal(klaviyoDest.status, 201, klaviyoDest.text);
    const sendStripe = async (payload: Record<string, unknown>) => {
      const body = JSON.stringify(payload);
      const s = createHmac("sha256", signingSecret).update(`${nowSec}.${body}`).digest("hex");
      const res = await t.app.request(`/v1/sources/connectors/stripe/${sourceId}/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": `t=${nowSec},v1=${s}` },
        body,
      });
      assert.equal(res.status, 202, await res.clone().text());
      return res.json() as Promise<{ events: { idempotency_key: string; event_name: string; status: string }[] }>;
    };

    // Order A: Guest payment_intent.succeeded arrives FIRST (no email, metadata.order_id = "MERCH-GUEST-1"),
    // then checkout.session.completed arrives SECOND with customer_details.email.
    const guestPi1 = await sendStripe({
      id: "evt_guest_pi_1", object: "event", type: "payment_intent.succeeded", created: nowSec,
      data: { object: { id: "pi_guest_1", object: "payment_intent", amount_received: 5000, currency: "usd", metadata: { order_id: "MERCH-GUEST-1" } } },
    });
    const guestPi1Key = guestPi1.events[0]!.idempotency_key;
    const guestCs1 = await sendStripe({
      id: "evt_guest_cs_1", object: "event", type: "checkout.session.completed", created: nowSec,
      data: {
        object: {
          id: "cs_guest_1", object: "checkout.session", mode: "payment", payment_status: "paid",
          amount_total: 5000, currency: "usd", payment_intent: "pi_guest_1", client_reference_id: "order-77",
          customer_details: { email: "guest.pi.first@example.com" },
        },
      },
    });
    assert.equal(guestCs1.events[0]!.event_name, "stripe_checkout_completed");
    const storedCs1 = (await t.db.execute<{ event_name: string; payload: Record<string, unknown> }>(
      sql`SELECT event_name, payload FROM events WHERE workspace_id = ${ws.workspaceId}::uuid AND event_id = ${guestCs1.events[0]!.idempotency_key}`,
    )).rows[0]!;
    assert.equal(storedCs1.event_name, "stripe_checkout_completed", "stored Checkout event must not alias to purchase_observed");
    const storedPi1 = (await t.db.execute<{ payload: { traits: Record<string, unknown>; properties: Record<string, unknown> } }>(
      sql`SELECT payload FROM events WHERE workspace_id = ${ws.workspaceId}::uuid AND event_id = ${guestPi1Key}`,
    )).rows[0]!;
    assert.equal(storedPi1.payload.traits.email, "guest.pi.first@example.com", "late Checkout must enrich guest purchase with buyer email");
    assert.equal(storedPi1.payload.properties.order_id, "MERCH-GUEST-1");
    const klaviyoDeliveries1 = (await t.db.execute<{ event_id: string; status: string }>(
      sql`SELECT event_id, status FROM deliveries
          WHERE workspace_id = ${ws.workspaceId}::uuid AND destination_id = ${klaviyoDest.json.id}::uuid
            AND event_id IN (${guestPi1Key}, ${guestCs1.events[0]!.idempotency_key}) AND status = 'pending'`,
    )).rows;
    assert.equal(klaviyoDeliveries1.length, 1, `expected exactly 1 pending Klaviyo delivery, got ${JSON.stringify(klaviyoDeliveries1)}`);
    assert.equal(klaviyoDeliveries1[0]!.event_id, guestPi1Key);
    const klaviyoMapped1 = ADAPTERS.klaviyo!.map(storedPi1.payload as never, { config: ADAPTERS.klaviyo!.configSchema.parse({}), testMode: true, now: new Date() });
    assert.equal(klaviyoMapped1.kind, "item");
    if (klaviyoMapped1.kind === "item") assert.equal(klaviyoMapped1.vendorEventName, "Placed Order");
    const klaviyoMappedCs1 = ADAPTERS.klaviyo!.map(storedCs1.payload as never, { config: ADAPTERS.klaviyo!.configSchema.parse({}), testMode: true, now: new Date() });
    assert.equal(klaviyoMappedCs1.kind, "skip");

    // Round 3 P1 #2: Refund without metadata.order_id inherits "MERCH-GUEST-1" from stored purchase:pi_guest_1.
    const guestRefund1 = await sendStripe({
      id: "evt_guest_re_1", object: "event", type: "refund.updated", created: nowSec,
      data: { object: { id: "re_guest_1", object: "refund", status: "succeeded", amount: 5000, currency: "usd", payment_intent: "pi_guest_1" } },
    });
    const storedRef1 = (await t.db.execute<{ payload: { properties: Record<string, unknown> } }>(
      sql`SELECT payload FROM events WHERE workspace_id = ${ws.workspaceId}::uuid AND event_id = ${guestRefund1.events[0]!.idempotency_key}`,
    )).rows[0]!;
    assert.equal(storedRef1.payload.properties.order_id, "MERCH-GUEST-1", "refund must inherit stored purchase order_id via payment_intent_id");

    // Order B: Guest checkout.session.completed arrives FIRST, then payment_intent.succeeded arrives SECOND (no email).
    const guestCs2 = await sendStripe({
      id: "evt_guest_cs_2", object: "event", type: "checkout.session.completed", created: nowSec,
      data: {
        object: {
          id: "cs_guest_2", object: "checkout.session", mode: "payment", payment_status: "paid",
          amount_total: 6200, currency: "usd", payment_intent: "pi_guest_2",
          customer_details: { email: "guest.cs.first@example.com" },
        },
      },
    });
    const guestPi2 = await sendStripe({
      id: "evt_guest_pi_2", object: "event", type: "payment_intent.succeeded", created: nowSec,
      data: { object: { id: "pi_guest_2", object: "payment_intent", amount_received: 6200, currency: "usd" } },
    });
    const guestPi2Key = guestPi2.events[0]!.idempotency_key;
    const storedPi2 = (await t.db.execute<{ payload: { traits: Record<string, unknown> } }>(
      sql`SELECT payload FROM events WHERE workspace_id = ${ws.workspaceId}::uuid AND event_id = ${guestPi2Key}`,
    )).rows[0]!;
    assert.equal(storedPi2.payload.traits.email, "guest.cs.first@example.com");
    const klaviyoDeliveries2 = (await t.db.execute<{ event_id: string; status: string }>(
      sql`SELECT event_id, status FROM deliveries
          WHERE workspace_id = ${ws.workspaceId}::uuid AND destination_id = ${klaviyoDest.json.id}::uuid
            AND event_id IN (${guestPi2Key}, ${guestCs2.events[0]!.idempotency_key}) AND status = 'pending'`,
    )).rows;
    assert.equal(klaviyoDeliveries2.length, 1);
    assert.equal(klaviyoDeliveries2[0]!.event_id, guestPi2Key);

    // Round 4 P1: Concurrent overlapping payment_intent.succeeded and checkout.session.completed NEVER lose guest email.
    for (let k = 0; k < 6; k++) {
      const piId = `pi_conc_${k}`;
      const csId = `cs_conc_${k}`;
      const email = `guest.conc.${k}@example.com`;
      const [piRes, csRes] = await Promise.all([
        sendStripe({
          id: `evt_conc_pi_${k}`, object: "event", type: "payment_intent.succeeded", created: nowSec,
          data: { object: { id: piId, object: "payment_intent", amount_received: 3100 + k, currency: "usd" } },
        }),
        sendStripe({
          id: `evt_conc_cs_${k}`, object: "event", type: "checkout.session.completed", created: nowSec,
          data: {
            object: {
              id: csId, object: "checkout.session", mode: "payment", payment_status: "paid",
              amount_total: 3100 + k, currency: "usd", payment_intent: piId,
              customer_details: { email },
            },
          },
        }),
      ]);
      const piKey = piRes.events[0]!.idempotency_key;
      const storedConcPi = (await t.db.execute<{ payload: { traits: Record<string, unknown> } }>(
        sql`SELECT payload FROM events WHERE workspace_id = ${ws.workspaceId}::uuid AND event_id = ${piKey}`,
      )).rows[0]!;
      assert.equal(storedConcPi.payload.traits.email, email, `concurrent overlap iteration ${k} lost guest email`);
      const concDeliveries = (await t.db.execute<{ event_id: string }>(
        sql`SELECT event_id FROM deliveries
            WHERE workspace_id = ${ws.workspaceId}::uuid AND destination_id = ${klaviyoDest.json.id}::uuid
              AND event_id IN (${piKey}, ${csRes.events[0]!.idempotency_key}) AND status = 'pending'`,
      )).rows;
      assert.equal(concDeliveries.length, 1, `concurrent overlap iteration ${k} must queue exactly 1 Klaviyo delivery`);
      assert.equal(concDeliveries[0]!.event_id, piKey);
    }

    // Same-batch live replay containing both purchase (with metadata.order_id) and refund (without it) aligns refund order_id.
    const sameBatchReplay = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources/connectors/stripe/replay-plan`, {
      admin: true,
      body: {
        source_id: sourceId,
        mode: "live",
        deliveries: [
          {
            payload: {
              id: "evt_rep_pi_1", object: "event", type: "payment_intent.succeeded", created: nowSec - 20,
              data: { object: { id: "pi_rep_1", object: "payment_intent", amount_received: 7500, currency: "usd", metadata: { order_id: "REPLAY-ORD-9" } } },
            },
          },
          {
            payload: {
              id: "evt_rep_re_1", object: "event", type: "refund.updated", created: nowSec - 10,
              data: { object: { id: "re_rep_1", object: "refund", status: "succeeded", amount: 7500, currency: "usd", payment_intent: "pi_rep_1" } },
            },
          },
        ],
      },
    });
    assert.equal(sameBatchReplay.status, 200, sameBatchReplay.text);
    const replayRefKey = (sameBatchReplay.json.plan.emit as { idempotency_key: string; event_name: string }[]).find((e) => e.event_name === "refund")!.idempotency_key;
    const storedReplayRef = (await t.db.execute<{ payload: { properties: Record<string, unknown> } }>(
      sql`SELECT payload FROM events WHERE workspace_id = ${ws.workspaceId}::uuid AND event_id = ${replayRefKey}`,
    )).rows[0]!;
    assert.equal(storedReplayRef.payload.properties.order_id, "REPLAY-ORD-9");

    // Minimal Basil+ invoice.paid + stripe_checkout_completed carry no revenue/value_minor into Mixpanel.
    const basilInv = await sendStripe({
      id: "evt_basil_inv_1", object: "event", type: "invoice.paid", created: nowSec,
      data: {
        object: {
          id: "in_basil_e2e_1", object: "invoice", amount_paid: 5000, currency: "usd", customer: "cus_wave2b_1",
          parent: { type: "subscription_details", subscription_details: { subscription: "sub_basil_e2e_1" } },
        },
      },
    });
    const storedInv = (await t.db.execute<{ payload: Record<string, unknown> }>(
      sql`SELECT payload FROM events WHERE workspace_id = ${ws.workspaceId}::uuid AND event_id = ${basilInv.events[0]!.idempotency_key}`,
    )).rows[0]!;
    for (const nonPurchase of [storedCs1.payload, storedInv.payload]) {
      const mpMapped = ADAPTERS.mixpanel!.map(nonPurchase as never, { config: { projectId: "123456", region: "us", eventMap: {} }, testMode: true, now: new Date() });
      if (mpMapped.kind === "item") {
        const props = (mpMapped.item as { body?: { properties?: Record<string, unknown> } }).body?.properties ?? {};
        assert.equal("revenue" in props, false, "non-purchase Stripe event must not emit Mixpanel revenue");
        assert.equal("$amount" in props, false);
      }
    }

    // P1 #3: HubSpot and Recharge opt-outs persist to cdp_consent_ledger and immediately invalidate Decision API cache.
    const subscribedEmail = "connector.optout@example.com";
    const seededProfile = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles`, {
      admin: true,
      body: {
        customer_id: "cust_connector_optout",
        email: subscribedEmail,
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed", source: "shopify", effective_at: "2026-12-01T00:00:00.000Z" }],
      },
    });
    assert.equal(seededProfile.status, 201, seededProfile.text);
    const decisionBefore = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/decision`, {
      admin: true,
      body: { email: subscribedEmail },
    });
    assert.equal(decisionBefore.status, 200, decisionBefore.text);
    assert.equal(decisionBefore.json.consent["email:marketing"], "subscribed");
    // Warm Decision API cache before opt-out.
    const decisionWarm = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/decision`, {
      admin: true,
      body: { email: subscribedEmail },
    });
    assert.equal(decisionWarm.headers.get("x-decision-cache"), "HIT");

    const rechargeSecret = "rc_live_webhook_secret_wave2b_012345";
    const rechargeSource = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources`, {
      admin: true,
      body: { kind: "connector_recharge", name: "recharge-live-connector", default_consent_scope: "marketing", hmac_secret: rechargeSecret },
    });
    assert.equal(rechargeSource.status, 201, rechargeSource.text);
    const rechargeBody = JSON.stringify({
      customer: { id: 8801, email: subscribedEmail, accepts_marketing: false, updated_at: new Date(nowSec * 1000).toISOString() },
    });
    const rechargeSig = createHmac("sha256", rechargeSecret).update(`${nowSec}.${rechargeBody}`).digest("hex");
    const rcRes = await t.app.request(`/v1/sources/connectors/recharge/${rechargeSource.json.id}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-recharge-topic": "customer/updated",
        "x-recharge-webhook-timestamp": String(nowSec),
        "x-recharge-webhook-signature": `t=${nowSec},v1=${rechargeSig}`,
      },
      body: rechargeBody,
    });
    assert.equal(rcRes.status, 202, await rcRes.clone().text());
    const decisionAfterRecharge = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/decision`, {
      admin: true,
      body: { email: subscribedEmail },
    });
    assert.equal(decisionAfterRecharge.status, 200, decisionAfterRecharge.text);
    assert.equal(decisionAfterRecharge.json.consent["email:marketing"], "unsubscribed");

    // Round 2 P1 #3: Recharge customer/updated with accepts_marketing=true / accepts_sms_marketing=true MUST NOT re-subscribe
    // an opted-out or spam-suppressed profile and MUST NOT write an SMS opt-in without TCPA evidence.
    const rcResubBody = JSON.stringify({
      customer: {
        id: 8801, email: subscribedEmail, phone: "+14155550142",
        accepts_marketing: true, accepts_sms_marketing: true,
        updated_at: new Date((nowSec + 1) * 1000).toISOString(),
      },
    });
    const rcResubSig = createHmac("sha256", rechargeSecret).update(`${nowSec}.${rcResubBody}`).digest("hex");
    const rcResubRes = await t.app.request(`/v1/sources/connectors/recharge/${rechargeSource.json.id}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-recharge-topic": "customer/updated",
        "x-recharge-webhook-timestamp": String(nowSec),
        "x-recharge-webhook-signature": `t=${nowSec},v1=${rcResubSig}`,
      },
      body: rcResubBody,
    });
    assert.equal(rcResubRes.status, 202, await rcResubRes.clone().text());
    const decisionAfterRcTrue = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/decision`, {
      admin: true,
      body: { email: subscribedEmail, bypass_cache: true },
    });
    assert.equal(decisionAfterRcTrue.status, 200, decisionAfterRcTrue.text);
    assert.equal(decisionAfterRcTrue.json.consent["email:marketing"], "unsubscribed", "Recharge must never re-subscribe an opted-out person");
    assert.notEqual(decisionAfterRcTrue.json.consent["sms:marketing"], "subscribed", "Recharge must never write SMS opt-in without TCPA evidence");

    // HubSpot contact email + hs_email_optout=true also persists to cdp_consent_ledger and invalidates Decision API cache.
    const hsEmail = "hubspot.optout@example.com";
    const hsProfile = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles`, {
      admin: true,
      body: {
        customer_id: "cust_hs_optout",
        email: hsEmail,
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed", source: "shopify", effective_at: "2026-12-01T00:00:00.000Z" }],
      },
    });
    assert.equal(hsProfile.status, 201, hsProfile.text);
    const hsSecret = "hs_client_secret_wave2b_0123456789";
    const hsSource = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources`, {
      admin: true,
      body: { kind: "connector_hubspot", name: "hubspot-live-connector", default_consent_scope: "marketing", hmac_secret: hsSecret },
    });
    assert.equal(hsSource.status, 201, hsSource.text);
    const hsPath = `/v1/sources/connectors/hubspot/${hsSource.json.id}/webhook`;
    const hsTs = String(nowSec * 1000);
    const hsBody = JSON.stringify([
      { eventId: 901, subscriptionType: "contact.propertyChange", objectId: 7001, occurredAt: nowSec * 1000 - 2000, propertyName: "email", propertyValue: hsEmail },
      { eventId: 902, subscriptionType: "contact.propertyChange", objectId: 7001, occurredAt: nowSec * 1000 - 1500, propertyName: "hs_email_optout", propertyValue: "true" },
    ]);
    const hsSig = createHmac("sha256", hsSecret).update(`POSThttp://localhost${hsPath}${hsBody}${hsTs}`).digest("base64");
    const hsRes = await t.app.request(hsPath, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hubspot-signature-v3": hsSig,
        "x-hubspot-request-timestamp": hsTs,
      },
      body: hsBody,
    });
    assert.equal(hsRes.status, 202, await hsRes.clone().text());
    const decisionAfterHubspot = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/decision`, {
      admin: true,
      body: { email: hsEmail },
    });
    assert.equal(decisionAfterHubspot.status, 200, decisionAfterHubspot.text);
    assert.equal(decisionAfterHubspot.json.consent["email:marketing"], "unsubscribed");

    // Round 2 P1 #2a: Re-subscribe via another source, then opt out in HubSpot a SECOND time -> second opt-out MUST persist (onChange: false).
    const resubViaAdmin = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/${hsProfile.json.profile_id}/consent`, {
      admin: true,
      body: { channel: "email", purpose: "marketing", status: "subscribed", source: "shopify", effective_at: new Date((nowSec - 1) * 1000).toISOString() },
    });
    assert.equal(resubViaAdmin.status, 201, resubViaAdmin.text);
    const decisionResub = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/decision`, {
      admin: true,
      body: { email: hsEmail },
    });
    assert.equal(decisionResub.json.consent["email:marketing"], "subscribed");

    const hsSecondOptOutBody = JSON.stringify([
      { eventId: 903, subscriptionType: "contact.propertyChange", objectId: 7001, occurredAt: nowSec * 1000, propertyName: "hs_email_optout", propertyValue: "true" },
    ]);
    const hsSecondSig = createHmac("sha256", hsSecret).update(`POSThttp://localhost${hsPath}${hsSecondOptOutBody}${hsTs}`).digest("base64");
    const hsSecondRes = await t.app.request(hsPath, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hubspot-signature-v3": hsSecondSig,
        "x-hubspot-request-timestamp": hsTs,
      },
      body: hsSecondOptOutBody,
    });
    assert.equal(hsSecondRes.status, 202, await hsSecondRes.clone().text());
    const decisionAfterSecondHs = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/decision`, {
      admin: true,
      body: { email: hsEmail },
    });
    assert.equal(decisionAfterSecondHs.status, 200, decisionAfterSecondHs.text);
    assert.equal(decisionAfterSecondHs.json.consent["email:marketing"], "unsubscribed", "second HubSpot opt-out after re-subscribe must persist");

    // Round 2 P1 #2b: Unlinked HubSpot contact ID with enriched properties.email resolves directly to existing Shopify-subscribed profile.
    const hsEnrichedEmail = "hubspot.enriched@example.com";
    const hsEnrichedProfile = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles`, {
      admin: true,
      body: {
        customer_id: "cust_hs_enriched",
        email: hsEnrichedEmail,
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed", source: "shopify", effective_at: "2026-12-01T00:00:00.000Z" }],
      },
    });
    assert.equal(hsEnrichedProfile.status, 201, hsEnrichedProfile.text);
    const hsEnrichedBody = JSON.stringify([
      { eventId: 904, subscriptionType: "contact.propertyChange", objectId: 9999, occurredAt: nowSec * 1000, propertyName: "hs_email_optout", propertyValue: "true", properties: { email: hsEnrichedEmail } },
    ]);
    const hsEnrichedSig = createHmac("sha256", hsSecret).update(`POSThttp://localhost${hsPath}${hsEnrichedBody}${hsTs}`).digest("base64");
    const hsEnrichedRes = await t.app.request(hsPath, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hubspot-signature-v3": hsEnrichedSig,
        "x-hubspot-request-timestamp": hsTs,
      },
      body: hsEnrichedBody,
    });
    assert.equal(hsEnrichedRes.status, 202, await hsEnrichedRes.clone().text());
    const decisionEnrichedHs = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/decision`, {
      admin: true,
      body: { email: hsEnrichedEmail },
    });
    assert.equal(decisionEnrichedHs.json.consent["email:marketing"], "unsubscribed");

    // P1 #1: Privacy erasure reports `partial` (not `completed`) when a databricks_sink destination exists without a wired erasure sink.
    const dbxDest = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/destinations`, {
      admin: true,
      body: {
        type: "databricks_sink",
        name: "Databricks Lakehouse",
        enabled: true,
        test_mode: true,
        credential_ref: "dbxws",
        config: { host: "https://adb-1234567890.12.azuredatabricks.net", warehouseId: "wh1234567890abcdef", catalog: "main", schema: "archway", table: "events" },
      },
    });
    assert.equal(dbxDest.status, 201, dbxDest.text);
    const dbxErased = await erasePerson(t.deps, ws.workspaceId, { email: subscribedEmail }, "DSAR-DBX-1");
    assert.equal(dbxErased.status, "partial");
    assert.equal(dbxErased.sinks[`databricks_sink:${dbxDest.json.id}`]?.ok, false);
    assert.equal(dbxErased.sinks[`databricks_sink:${dbxDest.json.id}`]?.error, "warehouse_erasure_sink_not_configured");

    // Dual-run parity diff + one-command cutover synthesis MCP tools run end-to-end and fail closed until secrets confirmed.
    const tools = createConnectionsTools();
    const diffTool = tools.get("connections_dual_run_parity_diff")!;
    const synthTool = tools.get("connections_synthesize_cutover")!;
    const ctx = { allowMutations: false, env: {}, now: () => new Date("2026-12-24T12:00:00Z") };
    const sampleEvent = {
      event_id: "ev_dual_1",
      event_name: "purchase",
      order_id: "ord_dual_1",
      currency: "USD",
      revenue_minor: 5000,
      occurred_at: "2026-12-24T12:00:00Z",
      received_at: "2026-12-24T12:00:01Z",
      consent_scope: "marketing",
      delivery_status: "delivered",
    };
    const diffOut = await diffTool.execute({
      incumbent: "segment",
      incumbent_stream: [sampleEvent],
      archway_stream: [sampleEvent],
    }, ctx) as { status: string; diff: Record<string, unknown> & { verdict: string; diff_sha256: string } };
    assert.equal(diffOut.status, "ready_for_cutover");
    assert.equal(diffOut.diff.verdict, "ready_for_cutover");

    const targets = [{
      incumbent_destination: "Meta CAPI",
      mode: "direct_enable",
      archway_destination: "meta-prod",
      archway_type: "meta",
      relay_destination: null,
      segment_target: null,
    }];
    const heldOut = await synthTool.execute({
      incumbent: "segment",
      workspace_id: ws.slug,
      config_sha256: "a".repeat(64),
      dual_run_diff: diffOut.diff,
      cutover_targets: targets,
      secrets_env_confirmed: false,
    }, ctx) as { status: string; bundle: { status: string; one_command_script: string | null }; decision_cards: unknown[] };
    assert.equal(heldOut.status, "cutover_held");
    assert.equal(heldOut.bundle.one_command_script, null);
    assert.deepEqual(heldOut.decision_cards, []);

    const readyOut = await synthTool.execute({
      incumbent: "segment",
      workspace_id: ws.slug,
      config_sha256: "a".repeat(64),
      dual_run_diff: diffOut.diff,
      cutover_targets: targets,
      secrets_env_confirmed: true,
    }, ctx) as { status: string; bundle: { status: string; one_command_script: string | null }; decision_cards: unknown[] };
    assert.equal(readyOut.status, "cutover_ready");
    assert.ok(readyOut.bundle.one_command_script && readyOut.bundle.one_command_script.includes("set -euo pipefail"));
    assert.ok(readyOut.decision_cards.length > 0);
  });

  it("wires Wave 3 frequency caps Admin API, Klaviyo/Attentive/Gorgias connectors, ?since= health, and autoWarehouseErasure on PG18", async () => {
    // 1. Workspace frequency caps Admin API (GET -> PUT -> GET -> evaluate -> DELETE) under PG18 FORCE RLS.
    const emptyCap = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/cdp/frequency-caps`, { admin: true });
    assert.equal(emptyCap.status, 200, emptyCap.text);
    assert.equal(emptyCap.json.policy, null);

    const capPolicy = {
      rules: [
        { id: "email_day", scope: "email", maxSends: 1, windowSec: 86_400, allowTransactionalOverride: true },
        { id: "global_day", scope: "all_channels", maxSends: 3, windowSec: 86_400, allowTransactionalOverride: false },
      ],
      cooldownSec: { all_channels: 3600 },
      quietHours: { startHour: 22, endHour: 8, timezone: "America/New_York" },
    };
    const savedCap = await t.call("PUT", `/admin/v1/workspaces/${ws.slug}/cdp/frequency-caps`, { admin: true, body: capPolicy });
    assert.equal(savedCap.status, 200, savedCap.text);
    assert.equal(savedCap.json.policy.workspaceId, ws.workspaceId);
    assert.equal(savedCap.json.policy.rules.length, 2);

    const evalBlocked = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/frequency-caps/evaluate`, {
      admin: true,
      body: {
        channel: "email",
        at: "2026-06-01T18:00:00Z",
        transactional: false,
        prior_sends: [{ channel: "email", sent_at: "2026-06-01T15:00:00Z", transactional: false }],
      },
    });
    assert.equal(evalBlocked.status, 200, evalBlocked.text);
    assert.equal(evalBlocked.json.verdict.allowed, false);
    assert.equal(evalBlocked.json.verdict.reason, "channel_cap");

    const evalTx = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/frequency-caps/evaluate`, {
      admin: true,
      body: {
        channel: "email",
        at: "2026-06-01T18:00:00Z",
        transactional: true,
        prior_sends: [{ channel: "email", sent_at: "2026-06-01T15:00:00Z", transactional: false }],
      },
    });
    assert.equal(evalTx.status, 200, evalTx.text);
    assert.equal(evalTx.json.verdict.allowed, true);

    const evalDraft = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/frequency-caps/evaluate`, {
      admin: true,
      body: {
        policy: { rules: [{ id: "draft_sms", scope: "sms", maxSends: 1, windowSec: 3600 }] },
        channel: "sms",
        at: "2026-06-01T18:00:00Z",
        prior_sends: [{ channel: "sms", sent_at: "2026-06-01T17:30:00Z" }],
      },
    });
    assert.equal(evalDraft.status, 200, evalDraft.text);
    assert.equal(evalDraft.json.verdict.allowed, false);
    assert.equal(evalDraft.json.verdict.matchedRuleId, "draft_sms");

    const delCap = await t.call("DELETE", `/admin/v1/workspaces/${ws.slug}/cdp/frequency-caps`, { admin: true });
    assert.equal(delCap.status, 200, delCap.text);
    assert.equal(delCap.json.deleted, true);

    // 2. Provision Klaviyo, Attentive, and Gorgias connectors and deliver live signed webhooks into PG18.
    const w3Email = "wave3-buyer@example.com";
    const w3Phone = "+14155550177";
    const seedProfile = await t.call("POST", "/v1/identify", {
      key: ws.writeKey,
      body: {
        event_id: `ev_w3_seed_${randomUUID()}`,
        event_name: "identify",
        type: "identify",
        source: "server",
        occurred_at: new Date().toISOString(),
        identity: { user_id: "cust_w3_multi" },
        traits: { email: w3Email, phone: w3Phone },
        properties: { provider: "shopify", email_marketing_consent: "subscribed", sms_marketing_consent: "subscribed" },
      },
    });
    assert.equal(seedProfile.status, 202, seedProfile.text);

    const klSecret = "whsec_klaviyo_live_secret_12345678";
    const klSrc = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources`, {
      admin: true,
      body: { kind: "connector_klaviyo", name: "klaviyo-live-connector", default_consent_scope: "marketing", hmac_secret: klSecret },
    });
    assert.equal(klSrc.status, 201, klSrc.text);
    const tsSec = String(Math.floor(Date.now() / 1000));
    const klBody = JSON.stringify({
      id: "kl_evt_1",
      topic: "email.unsubscribed",
      occurred_at: new Date().toISOString(),
      profile: { id: "kl_p_1", email: w3Email },
    });
    const klSig = createHmac("sha256", klSecret).update(klBody).update(tsSec).digest("hex");
    const klRes = await t.call("POST", `/v1/sources/connectors/klaviyo/${klSrc.json.id}/webhook`, {
      raw: klBody,
      headers: { "content-type": "application/json", "klaviyo-signature": klSig, "klaviyo-timestamp": tsSec },
    });
    assert.equal(klRes.status, 202, klRes.text);
    assert.equal(klRes.json.events[0].status, "accepted");

    // Decision API shows email unsubscribed while SMS remains subscribed (no cross-channel cookie clobbering!).
    const decAfterKl = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/decision`, {
      admin: true,
      body: { email: w3Email },
    });
    assert.equal(decAfterKl.status, 200, decAfterKl.text);
    assert.equal(decAfterKl.json.consent["email:marketing"], "unsubscribed");
    assert.equal(decAfterKl.json.consent["sms:marketing"], "subscribed");

    const attSecret = "whsec_attentive_live_secret_123456";
    const attSrc = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources`, {
      admin: true,
      body: { kind: "connector_attentive", name: "attentive-live-connector", default_consent_scope: "marketing", hmac_secret: attSecret },
    });
    assert.equal(attSrc.status, 201, attSrc.text);
    const attBody = JSON.stringify({
      id: "att_evt_1",
      type: "sms.opt_out",
      timestamp: Date.now(),
      subscriber: { external_id: "att_s_1", phone: w3Phone },
    });
    const attSig = createHmac("sha256", attSecret).update(attBody).digest("hex");
    const attRes = await t.call("POST", `/v1/sources/connectors/attentive/${attSrc.json.id}/webhook`, {
      raw: attBody,
      headers: { "content-type": "application/json", "x-attentive-hmac-sha256": attSig },
    });
    assert.equal(attRes.status, 202, attRes.text);
    assert.equal(attRes.json.events[0].status, "accepted");

    const decAfterAtt = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/decision`, {
      admin: true,
      body: { email: w3Email },
    });
    assert.equal(decAfterAtt.json.consent["sms:marketing"], "unsubscribed");

    const gorgSecret = "whsec_gorgias_live_secret_12345678";
    const gorgSrc = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources`, {
      admin: true,
      body: { kind: "connector_gorgias", name: "gorgias-live-connector", default_consent_scope: "marketing", hmac_secret: gorgSecret },
    });
    assert.equal(gorgSrc.status, 201, gorgSrc.text);
    const gorgBody = JSON.stringify({
      event: "ticket-created",
      ticket: {
        id: 88421,
        status: "open",
        channel: "email",
        created_datetime: new Date().toISOString(),
        customer: { id: 991, email: w3Email },
        meta: { order_id: "ORD-W3-1" },
      },
    });
    const gorgSig = createHmac("sha256", gorgSecret).update(gorgBody).digest("hex");
    const gorgRes = await t.call("POST", `/v1/sources/connectors/gorgias/${gorgSrc.json.id}/webhook`, {
      raw: gorgBody,
      headers: { "content-type": "application/json", "x-gorgias-hmac-sha256": gorgSig },
    });
    assert.equal(gorgRes.status, 202, gorgRes.text);
    assert.equal(gorgRes.json.events[0].event_name, "support_ticket_created");

    // 3. Automated BigQuery + Databricks warehouse DSAR erasure executes live DELETEs and completes erasePerson end-to-end.
    const whCalls: string[] = [];
    const mockWarehouseFetch: typeof fetch = async (input) => {
      const url = String(input);
      whCalls.push(url);
      if (url.includes("bigquery.googleapis.com")) {
        return new Response(JSON.stringify({ jobComplete: true, numDmlAffectedRows: "1", jobReference: { jobId: "bq-w3-job-1" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ statement_id: "stmt-w3-ok", status: { state: "SUCCEEDED" }, result: { data_array: [["1"]] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const autoErased = await erasePerson(
      {
        ...t.deps,
        autoWarehouseErasure: true,
        fetch: mockWarehouseFetch,
        credentials: {
          get: async (req): Promise<Record<string, string>> => req.type === "bigquery_sink"
            ? { access_token: "fixture-bq-token-not-secret" }
            : { personal_access_token: "fixture-databricks-pat-token-not-secret" },
        },
      },
      ws.workspaceId,
      { email: w3Email },
      "DSAR-W3-AUTO-1",
    );
    assert.equal(autoErased.status, "completed", JSON.stringify(autoErased.sinks));
    assert.ok(whCalls.some((u) => u.includes("/api/2.0/sql/statements")));
    assert.ok(Object.entries(autoErased.sinks).some(([k, v]) => k.startsWith("databricks_sink:") && v.ok === true));

    // 4. Destination health ?since= query narrows window and validates timestamps on live PG18.
    const destList = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/destinations`, { admin: true });
    const anyDestId = (destList.json as { id: string }[])[0]!.id;
    const sinceIso = new Date(Date.now() - 60_000).toISOString();
    const healthOk = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/destinations/${anyDestId}/health?hours=1&since=${encodeURIComponent(sinceIso)}`, { admin: true });
    assert.equal(healthOk.status, 200, healthOk.text);
    assert.equal(healthOk.json.window_since, sinceIso);
    const healthBad = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/destinations/${anyDestId}/health?hours=1&since=not-a-date`, { admin: true });
    assert.equal(healthBad.status, 400);

    // 5. Profile merge migrates cdp_frequency_sends onto the surviving profile so caps/cooldowns cannot be bypassed.
    const mergeEmailFrom = "w3-merge-from@example.com";
    const mergeEmailTo = "w3-merge-to@example.com";
    for (const [uid, email] of [["cust_w3_from", mergeEmailFrom], ["cust_w3_to", mergeEmailTo]] as const) {
      const r = await t.call("POST", "/v1/identify", {
        key: ws.writeKey,
        body: {
          event_id: `ev_w3_${uid}_${randomUUID()}`,
          event_name: "identify",
          type: "identify",
          source: "server",
          occurred_at: new Date().toISOString(),
          identity: { user_id: uid },
          traits: { email },
        },
      });
      assert.equal(r.status, 202, r.text);
    }
    const decFrom = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/decision`, { admin: true, body: { email: mergeEmailFrom } });
    const decTo = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/decision`, { admin: true, body: { email: mergeEmailTo } });
    const fromPid = decFrom.json.profile_id as string;
    const toPid = decTo.json.profile_id as string;
    assert.ok(fromPid && toPid && fromPid !== toPid);
    await recordFrequencyCapSend(t.deps.db, {
      workspaceId: ws.workspaceId,
      profileId: fromPid,
      channel: "email",
      transactional: false,
      idempotencyKey: "merge_test_send_1",
      sentAt: new Date(),
    });
    const merged = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/profiles/merge`, {
      admin: true,
      body: { from_profile_id: fromPid, to_profile_id: toPid, reason: "governed_manual_merge" },
    });
    assert.equal(merged.status, 201, merged.text);
    const afterMergeSends = await runWithWorkspaceScope(ws.workspaceId, () =>
      t.deps.db.execute<{ profile_id: string }>(
        sql`SELECT profile_id::text FROM cdp_frequency_sends WHERE workspace_id = ${ws.workspaceId}::uuid AND idempotency_key = 'merge_test_send_1'`,
      ),
    );
    assert.deepEqual(afterMergeSends.rows, [{ profile_id: toPid }]);

    // 6. Real PG18 concurrency test for reserveFrequencyCapSend (2 parallel reservations against maxSends: 1 -> 1 reserved, 1 blocked)
    //    plus idempotent retry check (same key returns allowed: true, reserved: false and never self-blocks or deletes the prior row).
    const raceCapPolicy = {
      workspaceId: ws.workspaceId,
      rules: [{ id: "sms-cap-1", scope: "sms" as const, maxSends: 1, windowSec: 3_600, allowTransactionalOverride: false }],
    };
    const [r1, r2] = await Promise.all([
      reserveFrequencyCapSend(t.deps.db, {
        workspaceId: ws.workspaceId, profileId: toPid, channel: "sms", idempotencyKey: "pg_race_a", at: new Date(), policy: raceCapPolicy,
      }),
      reserveFrequencyCapSend(t.deps.db, {
        workspaceId: ws.workspaceId, profileId: toPid, channel: "sms", idempotencyKey: "pg_race_b", at: new Date(), policy: raceCapPolicy,
      }),
    ]);
    const winner = r1.reserved ? r1 : r2;
    const loser = r1.reserved ? r2 : r1;
    assert.equal(winner.verdict.allowed, true);
    assert.equal(winner.reserved, true);
    assert.equal(loser.verdict.allowed, false);
    assert.equal(loser.reserved, false);
    const winningKey = r1.reserved ? "pg_race_a" : "pg_race_b";
    const retryWinner = await reserveFrequencyCapSend(t.deps.db, {
      workspaceId: ws.workspaceId, profileId: toPid, channel: "sms", idempotencyKey: winningKey, at: new Date(), policy: raceCapPolicy,
    });
    assert.equal(retryWinner.verdict.allowed, true, "retry of winning key does not count its own row against maxSends");
    assert.equal(retryWinner.reserved, false, "retry did not insert a new row so retry failure will never delete the prior send");

    // 7. Real PG18 emergency rollback via segment-handoff drops direct's unsettled deliveries and unblocks a subsequent forward cutover.
    const rbWs = await seedWorkspace(t, { slug: "w3rb", scope: "marketing" });
    const filter = { source_ids: [rbWs.httpSourceId] };
    const relayRes = await t.call("POST", `/admin/v1/workspaces/${rbWs.slug}/destinations`, {
      admin: true,
      body: { credential_ref: "outbound", type: "segment", name: "W3 Relay", enabled: true, test_mode: true, event_filter: filter, config: { targets: ["Klaviyo"] } },
    });
    const directRes = await t.call("POST", `/admin/v1/workspaces/${rbWs.slug}/destinations`, {
      admin: true,
      body: { credential_ref: "direct", type: "klaviyo", name: "W3 Klaviyo Direct", enabled: false, test_mode: true, event_filter: filter, config: {} },
    });
    assert.equal(relayRes.status, 201, relayRes.text);
    assert.equal(directRes.status, 201, directRes.text);
    const handoffPath = `/admin/v1/workspaces/${rbWs.slug}/destinations/${relayRes.json.id}/segment-handoff`;
    const fwdPrev = await t.call("POST", handoffPath, { admin: true, body: { target: "Klaviyo", direct_id: directRes.json.id, to: "direct" } });
    assert.equal(fwdPrev.status, 200, fwdPrev.text);
    const fwdApp = await t.call("POST", handoffPath, { admin: true, body: { target: "Klaviyo", direct_id: directRes.json.id, to: "direct", revision: fwdPrev.json.revision } });
    assert.equal(fwdApp.status, 200, fwdApp.text);
    // Queue a pending delivery on the direct destination without draining it (Product Viewed maps natively in Klaviyo).
    const queuedEv = await t.call("POST", "/v1/t", {
      key: rbWs.writeKey,
      body: {
        event: "Product Viewed",
        messageId: `w3_rb_${randomUUID()}`,
        userId: "rb_user",
        timestamp: new Date(Date.now() + 1_000).toISOString(),
        consent: { scope: "marketing" },
      },
    });
    assert.equal(queuedEv.status, 202, queuedEv.text);
    assert.equal(queuedEv.json.results[0].routed[directRes.json.id], "pending", queuedEv.text);
    // Strict rollback without allow_unsettled_rollback fails closed with 409.
    const rbPrev = await t.call("POST", handoffPath, { admin: true, body: { target: "Klaviyo", direct_id: directRes.json.id, to: "segment" } });
    assert.equal(rbPrev.status, 200, rbPrev.text);
    assert.ok(rbPrev.json.unsettled >= 1);
    const rbStrict = await t.call("POST", handoffPath, { admin: true, body: { target: "Klaviyo", direct_id: directRes.json.id, to: "segment", revision: rbPrev.json.revision } });
    assert.equal(rbStrict.status, 409);
    // Emergency rollback settles direct's pending delivery as dropped (handoff_rollback) and unblocks a subsequent forward cutover.
    const rbEmerg = await t.call("POST", handoffPath, {
      admin: true,
      body: { target: "Klaviyo", direct_id: directRes.json.id, to: "segment", revision: rbPrev.json.revision, allow_unsettled_rollback: true },
    });
    assert.equal(rbEmerg.status, 200, rbEmerg.text);
    assert.equal(rbEmerg.json.applied, true);
    assert.ok(rbEmerg.json.dropped_on_rollback >= 1);
    const fwdAgainPrev = await t.call("POST", handoffPath, { admin: true, body: { target: "Klaviyo", direct_id: directRes.json.id, to: "direct" } });
    assert.equal(fwdAgainPrev.status, 200, fwdAgainPrev.text);
    assert.equal(fwdAgainPrev.json.unsettled, 0);
    const fwdAgainApp = await t.call("POST", handoffPath, { admin: true, body: { target: "Klaviyo", direct_id: directRes.json.id, to: "direct", revision: fwdAgainPrev.json.revision } });
    assert.equal(fwdAgainApp.status, 200, fwdAgainApp.text);
    assert.equal(fwdAgainApp.json.applied, true);

    // 8. Emergency rollback drops direct's unsent pending rows, leaves mid-HTTP in_flight (send_started_at IS NOT NULL)
    //    and maybe_delivered rows untouched, and blocks the next forward cutover until an operator settles them via Admin API.
    const routedIds: string[] = [];
    for (const n of [1, 2, 3]) {
      const ev = await t.call("POST", "/v1/t", {
        key: rbWs.writeKey,
        body: { event: "Product Viewed", messageId: `w3_rb_md_${n}_${randomUUID()}`, userId: "rb_user", timestamp: new Date(Date.now() + 1_000).toISOString(), consent: { scope: "marketing" } },
      });
      assert.equal(ev.status, 202, ev.text);
      assert.equal(ev.json.results[0].routed[directRes.json.id], "pending", ev.text);
    }
    const directRows = (destinationId: string) => runWithWorkspaceScope(rbWs.workspaceId, () => t.deps.db.execute<{ id: string; status: string }>(
      sql`SELECT id::text, status FROM deliveries WHERE workspace_id = ${rbWs.workspaceId}::uuid AND destination_id = ${destinationId}::uuid ORDER BY id`,
    ));
    for (const r of (await directRows(directRes.json.id)).rows) if (r.status === "pending") routedIds.push(r.id);
    assert.equal(routedIds.length, 3);
    const ambiguousId = routedIds[0]!;
    const activeSendId = routedIds[1]!;
    const unsentPendingId = routedIds[2]!;
    await runWithWorkspaceScope(rbWs.workspaceId, () => t.deps.db.execute(
      sql`UPDATE deliveries SET status = 'maybe_delivered', last_error_class = 'ambiguous' WHERE id = ${ambiguousId}::uuid`,
    ));
    await runWithWorkspaceScope(rbWs.workspaceId, () => t.deps.db.execute(
      sql`UPDATE deliveries SET status = 'in_flight', lease_token = ${randomUUID()}::uuid, send_started_at = now() WHERE id = ${activeSendId}::uuid`,
    ));
    const mdPrev = await t.call("POST", handoffPath, { admin: true, body: { target: "Klaviyo", direct_id: directRes.json.id, to: "segment" } });
    assert.equal(mdPrev.status, 200, mdPrev.text);
    assert.equal(mdPrev.json.unsettled, 3);
    const mdEmerg = await t.call("POST", handoffPath, {
      admin: true,
      body: { target: "Klaviyo", direct_id: directRes.json.id, to: "segment", revision: mdPrev.json.revision, allow_unsettled_rollback: true },
    });
    assert.equal(mdEmerg.status, 200, mdEmerg.text);
    assert.equal(mdEmerg.json.applied, true);
    assert.equal(mdEmerg.json.dropped_on_rollback, 1);
    assert.equal(mdEmerg.json.maybe_delivered_preserved, 1);
    const afterRollback = new Map((await directRows(directRes.json.id)).rows.map(r => [r.id, r.status]));
    assert.equal(afterRollback.get(ambiguousId), "maybe_delivered", "rollback keeps the ambiguous delivery record");
    assert.equal(afterRollback.get(activeSendId), "in_flight", "rollback keeps an in_flight delivery whose HTTP send already started");
    assert.equal(afterRollback.get(unsentPendingId), "dropped", "rollback drops unsent pending rows");

    // Simulate the mid-HTTP worker completing ambiguously as maybe_delivered too.
    await runWithWorkspaceScope(rbWs.workspaceId, () => t.deps.db.execute(
      sql`UPDATE deliveries SET status = 'maybe_delivered', lease_token = null, last_error_class = 'ambiguous' WHERE id = ${activeSendId}::uuid`,
    ));

    const mdFwdPrev = await t.call("POST", handoffPath, { admin: true, body: { target: "Klaviyo", direct_id: directRes.json.id, to: "direct" } });
    assert.equal(mdFwdPrev.status, 200, mdFwdPrev.text);
    assert.equal(mdFwdPrev.json.unsettled, 2);
    const mdFwdApp = await t.call("POST", handoffPath, { admin: true, body: { target: "Klaviyo", direct_id: directRes.json.id, to: "direct", revision: mdFwdPrev.json.revision } });
    assert.equal(mdFwdApp.status, 409, mdFwdApp.text);
    assert.equal(mdFwdApp.json.error, "unsettled_deliveries");

    // Operator settles one ambiguous row as delivered and the second as dropped through the Admin API (writing delivery_log audit rows).
    const settlePath = `/admin/v1/workspaces/${rbWs.workspaceId}/destinations/${directRes.json.id}/settle-ambiguous`;
    const settleOne = await t.call("POST", settlePath, {
      admin: true,
      body: { resolution: "delivered", delivery_ids: [ambiguousId], reason: "verified in Klaviyo UI" },
    });
    assert.equal(settleOne.status, 200, settleOne.text);
    assert.deepEqual(settleOne.json, { destination_id: directRes.json.id, resolution: "delivered", settled: 1, remaining_maybe_delivered: 1 });

    const settleRest = await t.call("POST", settlePath, {
      admin: true,
      body: { resolution: "dropped", reason: "confirmed absent and superseded by relay" },
    });
    assert.equal(settleRest.status, 200, settleRest.text);
    assert.deepEqual(settleRest.json, { destination_id: directRes.json.id, resolution: "dropped", settled: 1, remaining_maybe_delivered: 0 });

    const auditLog = await runWithWorkspaceScope(rbWs.workspaceId, () => t.deps.db.execute<{ delivery_id: string; outcome: string; error: string }>(
      sql`SELECT delivery_id::text, outcome, error FROM delivery_log WHERE workspace_id = ${rbWs.workspaceId}::uuid AND destination_id = ${directRes.json.id}::uuid ORDER BY id`,
    ));
    assert.deepEqual(auditLog.rows, [
      { delivery_id: ambiguousId, outcome: "delivered", error: "verified in Klaviyo UI" },
      { delivery_id: activeSendId, outcome: "dropped", error: "confirmed absent and superseded by relay" },
    ]);

    const settledPrev = await t.call("POST", handoffPath, { admin: true, body: { target: "Klaviyo", direct_id: directRes.json.id, to: "direct" } });
    assert.equal(settledPrev.json.unsettled, 0, settledPrev.text);
    const settledApp = await t.call("POST", handoffPath, { admin: true, body: { target: "Klaviyo", direct_id: directRes.json.id, to: "direct", revision: settledPrev.json.revision } });
    assert.equal(settledApp.status, 200, settledApp.text);
  });
});
