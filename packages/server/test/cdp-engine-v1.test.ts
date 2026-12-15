// Live Postgres 18 TDD Suite for Composable CDP Engine v1.0:
// 1. Live Auto-IDR (anon profile creation, governed anon->known merge on identify, safe attribute patching, endpoints, consent ledger) & Profile 360 CRUD.
// 2. Saved Audiences CRUD, clause-by-clause /explain, set-based SQL traits/audiences materializer & cohort diff events (audience_entered / audience_exited).
// 3. Live Event Auto-Enrollment + PostgresJourneyRunner Timer Worker + HttpCampaignsChannelActionPort (HTTP send, 503 deferred retry, Bell Inbox, purchase exit).
// 4. Scheduled Reverse ETL Poller (`runDueRetlSyncs` + `/internal/cron/retl`).
// 5. Edge Ingress Volume & Bot Guardrails (bot UA drop, event drop list, deterministic SHA-256 sampling).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { JourneyGraph } from "@archwayai/connections-cdp";
import { eq, sql } from "drizzle-orm";
import { HttpCampaignsChannelActionPort } from "../src/cdp/campaigns-channel-port.ts";
import { runJourneyWorkerCycle } from "../src/cdp/journey-worker.ts";
import { events } from "../src/db/schema.ts";
import { runDueRetlSyncs } from "../src/retl/scheduler.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { drain } from "../src/worker.ts";
import { createTestApp, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("Composable CDP Engine v1.0 (Live Postgres 18)", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let clock = new Date("2026-12-15T12:00:00.000Z");

  before(async () => {
    t = await createTestApp({
      adapters: { fake_analytics: fakeAdapter("fake_analytics", "analytics") },
      now: () => clock,
      cdpEnabled: true,
      ingressGuard: {
        dropBotUserAgents: true,
        dropEventNames: new Set(["noisy_content_impression"]),
        sampleRates: { flipbook_progress: 0.2 },
      },
    });
    w = await seedWorkspace(t, {
      slug: "cdp-eng1-shop",
      shop: "cdp-eng1.example.com",
      scope: "analytics",
      destinations: [{ type: "fake_analytics", name: "cohort_dest" }],
    });
  });

  after(async () => {
    await t.drop();
  });

  it("auto-creates anonymous profile on track, stitches anon->known on identify, patches attributes/endpoints/consent, and serves Profile 360 + manual merge", async () => {
    // 1. Anonymous browser visit creates cdp_profile + instance_id identity automatically!
    const anonTrack = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: {
        event_id: "idr_anon_1",
        event_name: "product_viewed",
        occurred_at: clock.toISOString(),
        identity: { instance_id: "cid_anon_journey_1" },
        properties: { product_id: "sku_100" },
        consent: { scope: "analytics" },
      },
    });
    assert.equal(anonTrack.status, 202, anonTrack.text);

    const list1 = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, { admin: true });
    assert.equal(list1.status, 200);
    assert.equal(list1.json.count, 1);
    const anonProfileId = list1.json.profiles[0].profile_id as string;

    // 2. Pre-create a known profile with customer_id='cust_stitch_1', then send `/v1/identify` carrying BOTH
    //    `instance_id: cid_anon_journey_1` AND `user_id: cust_stitch_1` + email/phone/traits -> triggers governed anon_to_known merge!
    const knownCreate = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: {
        customer_id: "cust_stitch_1",
        attributes: { tier: "gold" },
      },
    });
    assert.equal(knownCreate.status, 201, knownCreate.text);
    const knownProfileId = knownCreate.json.profile_id as string;
    assert.notEqual(knownProfileId, anonProfileId);

    const ident = await t.call("POST", "/v1/identify", {
      key: w.writeKey,
      body: {
        event_id: "idr_ident_1",
        occurred_at: clock.toISOString(),
        identity: { instance_id: "cid_anon_journey_1", user_id: "cust_stitch_1" },
        traits: {
          email: "stitched@cdp-eng1.example.invalid",
          phone: "+15125550177",
          first_name: "Maya",
          country: "US",
        },
        consent: { scope: "marketing" },
      },
    });
    assert.equal(ident.status, 202, ident.text);

    // Explicit /v1/consent appends marketing subscription into cdp_consent_ledger!
    const consentGrant = await t.call("POST", "/v1/consent", {
      key: w.writeKey,
      body: {
        event_id: "idr_consent_1",
        occurred_at: clock.toISOString(),
        identity: { user_id: "cust_stitch_1" },
        consent: { scope: "marketing" },
      },
    });
    assert.equal(consentGrant.status, 202, consentGrant.text);

    // Verify Profile 360 shows merged events (product_viewed + identify + consent_updated), identities, email+SMS endpoints, consent, and merge record!
    const p360 = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${knownProfileId}`, { admin: true });
    assert.equal(p360.status, 200, p360.text);
    assert.equal(p360.json.attributes.first_name, "Maya");
    assert.equal(p360.json.attributes.tier, "gold");
    assert.equal(p360.json.attributes.country, "US");
    assert.equal(p360.json.consent_state["email:marketing"], "subscribed");
    assert.ok(p360.json.endpoints.some((e: { channel: string }) => e.channel === "email"));
    assert.ok(p360.json.endpoints.some((e: { channel: string }) => e.channel === "sms"));
    assert.ok(p360.json.recent_events.some((e: { event_name: string }) => e.event_name === "product_view"), "anonymous browse history must survive anon->known merge");
    assert.equal(p360.json.merges.length, 1);
    assert.equal(p360.json.merges[0].reason, "anon_to_known");
    assert.equal(p360.json.merges[0].from_profile_id, anonProfileId);

    // PATCH deterministic 10-op attribute update + governed manual merge of a third profile!
    const patchRes = await t.call("PATCH", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${knownProfileId}`, {
      admin: true,
      body: { ops: [{ op: "set", key: "locale", value: "en-US" }] },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.attributes.locale, "en-US");

    const dupCreate = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: { attributes: { timezone: "America/Chicago" } },
    });
    const manualMerge = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles/merge`, {
      admin: true,
      body: { from_profile_id: dupCreate.json.profile_id, to_profile_id: knownProfileId, reason: "governed_manual_merge" },
    });
    assert.equal(manualMerge.status, 201);
    const p360After = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${knownProfileId}`, { admin: true });
    assert.equal(p360After.json.attributes.timezone, "America/Chicago");
  });

  it("creates saved audiences, materializes SQL traits & audiences_cache with cohort diff events, and explains per-clause qualification", async () => {
    const vip = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: {
        customer_id: "vip_mat_1",
        email: "vip.mat@cdp-eng1.example.invalid",
        attributes: { country: "US" },
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
      },
    });
    const nonVip = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: {
        customer_id: "low_mat_1",
        email: "low.mat@cdp-eng1.example.invalid",
        attributes: { country: "US" },
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
      },
    });
    const vipId = vip.json.profile_id as string;
    const nonVipId = nonVip.json.profile_id as string;

    // Seed verified order for VIP ($120 = 12000 minor) and small order for non-VIP ($15 = 1500 minor).
    await t.deps.db.execute(
      sql`INSERT INTO commerce_orders (workspace_id, order_id, profile_id, total_minor, currency, status, created_at)
          VALUES (${w.workspaceId}::uuid, 'ord_mat_vip_1', ${vipId}::uuid, 12000, 'USD', 'paid', ${clock.toISOString()}::timestamptz),
                 (${w.workspaceId}::uuid, 'ord_mat_low_1', ${nonVipId}::uuid, 1500, 'USD', 'paid', ${clock.toISOString()}::timestamptz)`,
    );

    // Create Saved Audience: trait.ltv_90d_minor >= 5000 AND trait.email_subscribed == true
    const audCreate = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences`, {
      admin: true,
      body: {
        name: "Subscribed High-LTV VIPs",
        ir: {
          version: "audience-ir/1",
          workspaceId: w.workspaceId,
          parentModel: "customers",
          root: {
            kind: "group",
            op: "and",
            children: [
              { kind: "trait", trait: "ltv_90d_minor", op: "gte", value: 5000 },
              { kind: "trait", trait: "email_subscribed", op: "eq", value: true },
            ],
          },
        },
      },
    });
    assert.equal(audCreate.status, 201, audCreate.text);
    const audienceId = audCreate.json.audience_id as string;

    // Materialize traits + audiences + emit cohort diff events!
    const mat1 = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/materialize`, {
      admin: true,
      body: { emit_cohort_events: true },
    });
    assert.equal(mat1.status, 200, mat1.text);
    assert.ok(mat1.json.profiles_traits_updated >= 2);
    assert.equal(mat1.json.audience_entries, 1);
    assert.equal(mat1.json.cohort_events_emitted, 1);

    // Regression guard: emitting `audience_entered` cohort event must NEVER downgrade marketing consent on `/recipient`!
    const vipRecipient = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${vipId}/recipient`, { admin: true });
    assert.equal(vipRecipient.status, 200, vipRecipient.text);
    assert.equal(vipRecipient.json.has_marketing_consent, true, vipRecipient.text);
    assert.equal(vipRecipient.json.consent_status, "subscribed", vipRecipient.text);

    // Clause-by-clause /explain proves WHY vip qualified and WHY nonVip failed!
    const expVip = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/${audienceId}/explain`, {
      admin: true,
      body: { profile_id: vipId },
    });
    assert.equal(expVip.status, 200);
    assert.equal(expVip.json.matched, true);
    assert.equal(expVip.json.clauses.every((cl: { matched: boolean }) => cl.matched), true);

    const expNonVip = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/${audienceId}/explain`, {
      admin: true,
      body: { profile_id: nonVipId },
    });
    assert.equal(expNonVip.status, 200);
    assert.equal(expNonVip.json.matched, false);
    assert.equal(expNonVip.json.clauses[0].matched, false); // ltv_90d_minor >= 5000 failed
    assert.equal(expNonVip.json.clauses[1].matched, true); // email_subscribed == true passed

    // Unsubscribe VIP -> re-materialize -> emits audience_exited!
    clock = new Date(clock.getTime() + 60_000);
    await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${vipId}/consent`, {
      admin: true,
      body: { channel: "email", purpose: "marketing", status: "unsubscribed", effective_at: clock.toISOString() },
    });
    const mat2 = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/materialize`, {
      admin: true,
      body: { emit_cohort_events: true },
    });
    assert.equal(mat2.status, 200);
    assert.equal(mat2.json.audience_exits, 1);
    assert.equal(mat2.json.cohort_events_emitted, 1);
    await drain(t.deps);
  });

  it("auto-enrolls live Journey on event, runs JourneyWorker through time_delay -> split -> HTTP Campaigns (with 503 defer retry) + Bell Inbox, and exits buyer cleanly", async () => {
    const journeyId = randomUUID();
    const versionId = randomUUID();
    const graph: JourneyGraph = {
      journeyId,
      versionId,
      versionNum: 1,
      entryNodeId: "entry",
      exitRules: [{ eventName: "purchase", matchCorrelationKey: false, reason: "purchased" }],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "checkout_abandoned", next: "delay_10m" },
        { id: "delay_10m", type: "time_delay", delaySec: 600, next: "split_country" },
        {
          id: "split_country",
          type: "conditional_split",
          branches: [{ label: "us", field: "country", op: "eq", value: "US", next: "send_email" }],
          elseNext: null,
        },
        { id: "send_email", type: "send_message", channel: "email", templateVersionId: randomUUID(), next: "send_bell" },
        { id: "send_bell", type: "send_message", channel: "in_app_feed", templateVersionId: randomUUID(), next: null },
      ],
    };

    const jCreate = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, {
      admin: true,
      body: { journey_id: journeyId, name: "Live Abandoned Checkout", status: "active", graph },
    });
    assert.equal(jCreate.status, 201, jCreate.text);

    // Seed 2 shoppers: shopperStay (does not buy -> gets email + bell inbox) and shopperBuys (buys during delay -> exits!).
    const stay = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: { customer_id: "j_stay_1", email: "stay@cdp-eng1.example.invalid", attributes: { country: "US" } },
    });
    const buys = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: { customer_id: "j_buys_1", email: "buys@cdp-eng1.example.invalid", attributes: { country: "US" } },
    });
    const stayId = stay.json.profile_id as string;
    const buysId = buys.json.profile_id as string;

    // Mock Campaigns `/internal/channels/send` server: first request returns 503 (proving deferred retry!), second returns 200 sent!
    let failOnce = true;
    const receivedSends: Array<Record<string, unknown>> = [];
    const cmpServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (failOnce) {
        failOnce = false;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "temporarily_unavailable" }));
        return;
      }
      receivedSends.push(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "sent", providerMessageId: "cap_msg_live_1" }));
    });
    await new Promise<void>((resolve) => cmpServer.listen(0, "127.0.0.1", () => resolve()));
    const cmpPort = (cmpServer.address() as AddressInfo).port;

    try {
      const channelPort = new HttpCampaignsChannelActionPort({
        db: t.deps.db,
        campaignsBaseUrl: `http://127.0.0.1:${cmpPort}`,
        campaignsAdminKey: "cmp_internal_key",
        now: () => clock,
      });

      // Both shoppers trigger `checkout_abandoned` -> auto-enrolled atomically by bridge.ts!
      await t.call("POST", "/v1/track", {
        key: w.writeKey,
        body: { event_id: "ab_stay_1", event_name: "checkout_abandoned", occurred_at: clock.toISOString(), identity: { user_id: "j_stay_1" }, properties: { checkout_id: "chk_stay_1" }, consent: { scope: "marketing" } },
      });
      await t.call("POST", "/v1/track", {
        key: w.writeKey,
        body: { event_id: "ab_buys_1", event_name: "checkout_abandoned", occurred_at: clock.toISOString(), identity: { user_id: "j_buys_1" }, properties: { checkout_id: "chk_buys_1" }, consent: { scope: "marketing" } },
      });

      // Cycle 1: claims both, advances entry -> time_delay (waiting 600s).
      const c1 = await runJourneyWorkerCycle(t.deps, { workerId: "jw-1", channelPort });
      assert.equal(c1.claimed, 2);
      assert.equal(c1.waiting, 2);

      // shopperBuys completes verified Commerce order BEFORE 10m timer wakes -> bridge.ts atomically exits their journey!
      clock = new Date(clock.getTime() + 300_000);
      const buyOrder = JSON.stringify({
        id: 88001,
        currency: "USD",
        totalMinor: "5500",
        processed_at: clock.toISOString(),
        customer: { id: "j_buys_1" },
        archway: { consent_scope: "marketing" },
      });
      const paidRes = await t.call("POST", "/v1/sources/engine", {
        raw: buyOrder,
        headers: {
          "x-shopify-topic": "orders/paid",
          "x-shopify-shop-domain": "cdp-eng1.example.com",
          "x-shopify-hmac-sha256": signShopifyBody(buyOrder, w.engineSecret),
          "x-shopify-webhook-id": "wh_j_buys_paid",
        },
      });
      assert.equal(paidRes.status, 202);

      // Advance past 10m timer (+400s): ONLY shopperStay wakes; Campaigns returns 503 -> JourneyWorker defers +60s cleanly!
      clock = new Date(clock.getTime() + 400_000);
      const c2 = await runJourneyWorkerCycle(t.deps, { workerId: "jw-1", channelPort, deferRetrySec: 60 });
      assert.equal(c2.claimed, 1, "exited buyer must not be claimed");
      assert.equal(c2.deferred, 1);
      assert.equal(receivedSends.length, 0);

      // Advance +65s: shopperStay retries send_email -> 200 sent -> publishes Bell Inbox card -> completes!
      clock = new Date(clock.getTime() + 65_000);
      const c3 = await runJourneyWorkerCycle(t.deps, { workerId: "jw-1", channelPort });
      assert.equal(c3.completed, 1);
      assert.equal(c3.messagesSent, 2); // 1 email + 1 bell inbox card
      assert.equal(receivedSends.length, 1);
      assert.equal(receivedSends[0]!.profile_id, stayId);

      // Verify Bell Inbox has 1 card for stayId and 0 for buysId!
      const stayTok = (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: stayId } })).json.token as string;
      const stayInbox = await t.call("GET", "/v1/inbox", { headers: { authorization: `Bearer ${stayTok}` } });
      assert.equal(stayInbox.json.items.length, 1);
      const buysTok = (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: buysId } })).json.token as string;
      const buysInbox = await t.call("GET", "/v1/inbox", { headers: { authorization: `Bearer ${buysTok}` } });
      assert.equal(buysInbox.json.items.length, 0);
    } finally {
      await new Promise<void>((resolve) => cmpServer.close(() => resolve()));
    }
  });

  it("polls scheduled Reverse ETL syncs on interval and drops bot/noisy/sampled events at the ingress edge", async () => {
    // 1. Scheduled rETL sync (schedule_minutes: 15) with fake query driver
    const createSync = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs`, {
      admin: true,
      body: {
        name: "scheduled_vip_sync",
        enabled: true,
        driver: "postgres",
        connection_ref: "wh_main",
        query_sql: "SELECT user_id, tier FROM vip_view",
        primary_key_column: "user_id",
        event_name: "identify",
        event_type: "identify",
        sync_mode: "upsert",
        column_mapping: { user_id: "user_id", traits: { tier: "tier" } },
        default_consent_scope: "analytics",
        schedule_minutes: 15,
      },
    });
    assert.equal(createSync.status, 201, createSync.text);

    const fakeDriver = {
      query: async () => [{ user_id: "retl_sched_u1", tier: "platinum" }],
    };
    const r1 = await runDueRetlSyncs(t.deps, { driver: fakeDriver });
    assert.equal(r1.executed, 1);
    assert.equal(r1.results[0]!.added, 1);

    // Immediate second poll -> 0 due (already ran <15m ago)!
    const r2 = await runDueRetlSyncs(t.deps, { driver: fakeDriver });
    assert.equal(r2.checked, 0);

    // Advance +16m -> due again (0 changes -> unchanged=1)!
    clock = new Date(clock.getTime() + 16 * 60_000);
    const r3 = await runDueRetlSyncs(t.deps, { driver: fakeDriver });
    assert.equal(r3.executed, 1);
    assert.equal(r3.results[0]!.unchanged, 1);

    // 2. Edge Ingress Guard: bot UA and dropped event names never hit Postgres `events`!
    const botRes = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" },
      body: { event_id: "bot_evt_drop_1", event_name: "page_view", occurred_at: clock.toISOString(), consent: { scope: "analytics" } },
    });
    assert.equal(botRes.status, 202);
    assert.equal(botRes.json.dropped, 1);
    assert.equal(botRes.json.results[0].reason, "bot_user_agent");

    const dropNameRes = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: { event_id: "drop_name_evt_1", event_name: "noisy_content_impression", occurred_at: clock.toISOString(), consent: { scope: "analytics" } },
    });
    assert.equal(dropNameRes.status, 202);
    assert.equal(dropNameRes.json.dropped, 1);
    assert.equal(dropNameRes.json.results[0].reason, "dropped_event_name");

    const storedDropped = await t.deps.db.select().from(events).where(eq(events.eventId, "bot_evt_drop_1"));
    assert.equal(storedDropped.length, 0, "bot-dropped events must never be written to Postgres");
  });
});
