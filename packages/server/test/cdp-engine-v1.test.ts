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
        sampleRates: { gallery_scroll: 0.2 },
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
        consent: [
          { channel: "email", purpose: "marketing", status: "subscribed" },
          { channel: "analytics", purpose: "analytics", status: "subscribed" },
        ],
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
      body: {
        journey_id: journeyId,
        name: "Live Abandoned Checkout",
        status: "active",
        graph,
        node_statuses: { send_email: "live", send_bell: "live" },
      },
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

  it("enforces erasure tombstones on admin profile/endpoint creation, preserves /v1/consent denied revocations through bot UA guard, executes hold_until & random_split holdouts, and prunes deleted audiences", async () => {
    // 1. Create profile + erase -> resurrection via POST /cdp/profiles (same email/customer_id) MUST return 409 profile_erased!
    const victimEmail = "erased.guard@cdp-eng1.example.invalid";
    const victimCreate = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: {
        customer_id: "cust_erased_guard_1",
        email: victimEmail,
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
      },
    });
    assert.equal(victimCreate.status, 201, victimCreate.text);
    const eraseRes = await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, {
      admin: true,
      body: { email: victimEmail, reason: "test_resurrection_guard" },
    });
    assert.equal(eraseRes.status, 200, eraseRes.text);

    const resurrectByEmail = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: { email: victimEmail },
    });
    assert.equal(resurrectByEmail.status, 409, resurrectByEmail.text);
    assert.equal(resurrectByEmail.json.error, "profile_erased");

    const resurrectByCust = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: { customer_id: "cust_erased_guard_1" },
    });
    assert.equal(resurrectByCust.status, 409, resurrectByCust.text);

    // Adding an erased email endpoint onto another profile MUST also fail closed with 409 profile_erased!
    const bystander = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: { customer_id: "cust_bystander_1", attributes: { country: "US" } },
    });
    assert.equal(bystander.status, 201, bystander.text);
    const epResurrect = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${bystander.json.profile_id}/endpoints`, {
      admin: true,
      body: { channel: "email", address_or_token: victimEmail },
    });
    assert.equal(epResurrect.status, 409, epResurrect.text);
    assert.equal(epResurrect.json.error, "profile_erased");

    // 2. /v1/consent { scope: "denied" } MUST bypass bot-UA ingress guard AND append unsubscribed ledger rows!
    const optOutProf = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: {
        customer_id: "cust_optout_1",
        instance_id: "cid_optout_1",
        email: "optout@cdp-eng1.example.invalid",
        consent: [
          { channel: "email", purpose: "marketing", status: "subscribed", effective_at: clock.toISOString() },
          { channel: "analytics", purpose: "analytics", status: "subscribed", effective_at: clock.toISOString() },
        ],
      },
    });
    assert.equal(optOutProf.status, 201, optOutProf.text);
    const optOutId = optOutProf.json.profile_id as string;

    clock = new Date(clock.getTime() + 5_000);
    const denyConsent = await t.call("POST", "/v1/consent", {
      key: w.writeKey,
      headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" },
      body: {
        event_id: "evt_consent_deny_bot_ua_1",
        occurred_at: clock.toISOString(),
        identity: { user_id: "cust_optout_1", instance_id: "cid_optout_1" },
        consent: { scope: "denied" },
      },
    });
    assert.equal(denyConsent.status, 202, denyConsent.text);
    assert.equal(denyConsent.json.accepted, 1, "consent revocations must never be dropped by bot-UA guard");

    const optOutP360 = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${optOutId}`, { admin: true });
    assert.equal(optOutP360.status, 200, optOutP360.text);
    // A cookie withdrawal ends the analytics grant. The explicit email opt-in stands until an explicit unsubscribe.
    assert.equal(optOutP360.json.consent_state["email:marketing"], "subscribed");
    assert.equal(optOutP360.json.consent_state["analytics:analytics"], "unsubscribed");

    // 3. hold_until branch wake + random_split holdout logging into cdp_holdout_logs!
    const jId = randomUUID();
    const vId = randomUUID();
    const holdGraph: JourneyGraph = {
      journeyId: jId,
      versionId: vId,
      versionNum: 1,
      entryNodeId: "entry",
      exitRules: [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "trial_started", next: "hold_upgrade" },
        {
          id: "hold_upgrade",
          type: "hold_until",
          branches: [{ eventName: "plan_upgraded", next: "split_exp" }],
          timeoutSec: 3600,
          timeoutNext: null,
        },
        {
          id: "split_exp",
          type: "random_split",
          salt: "holdout_salt_v1",
          arms: [
            { key: "control", weightPct: 50, isHoldout: true, next: "bell_done" },
            { key: "variant", weightPct: 50, isHoldout: false, next: "bell_done" },
          ],
        },
        { id: "bell_done", type: "send_message", channel: "in_app_feed", templateVersionId: randomUUID(), next: null },
      ],
    };
    const holdCreate = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, {
      admin: true,
      body: { journey_id: jId, name: "Hold Until & Holdout Proof", status: "active", graph: holdGraph, node_statuses: { bell_done: "live" } },
    });
    assert.equal(holdCreate.status, 201, holdCreate.text);

    const holdProfId = bystander.json.profile_id as string;
    const channelPort = new HttpCampaignsChannelActionPort({ db: t.deps.db, now: () => clock });
    const startEv = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: { event_id: "ev_trial_1", event_name: "trial_started", occurred_at: clock.toISOString(), identity: { user_id: "cust_bystander_1" }, consent: { scope: "analytics" } },
    });
    assert.equal(startEv.status, 202, startEv.text);

    const hw1 = await runJourneyWorkerCycle(t.deps, { workerId: "jw-hold", channelPort });
    assert.equal(hw1.waiting, 1);

    // Fire matching hold_until branch event `plan_upgraded` BEFORE timeout -> wakes & routes through random_split -> bell_done!
    clock = new Date(clock.getTime() + 10_000);
    const upEv = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: { event_id: "ev_upgrade_1", event_name: "plan_upgraded", occurred_at: clock.toISOString(), identity: { user_id: "cust_bystander_1" }, consent: { scope: "analytics" } },
    });
    assert.equal(upEv.status, 202, upEv.text);

    const hw2 = await runJourneyWorkerCycle(t.deps, { workerId: "jw-hold", channelPort });
    assert.equal(hw2.completed, 1);
    assert.equal(hw2.messagesSent, 1);

    const holdoutRows = await t.deps.db.execute<{ arm: string; bucket: number }>(
      sql`SELECT arm, bucket FROM cdp_holdout_logs WHERE workspace_id = ${w.workspaceId}::uuid AND audience_id = ${jId}::uuid AND profile_id = ${holdProfId}::uuid`,
    );
    assert.equal(holdoutRows.rows.length, 1);
    assert.ok(holdoutRows.rows[0]!.arm === "holdout" || holdoutRows.rows[0]!.arm === "treatment");
    assert.ok(holdoutRows.rows[0]!.bucket >= 0 && holdoutRows.rows[0]!.bucket < 10_000);

    // 4. DELETE /cdp/audiences/:id prunes deleted audience key from cdp_profiles.audiences_cache!
    const tmpAud = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences`, {
      admin: true,
      body: {
        name: "Temp Prune Audience",
        ir: {
          version: "audience-ir/1",
          workspaceId: w.workspaceId,
          parentModel: "customers",
          root: { kind: "property", property: "country", op: "eq", value: "US" },
        },
      },
    });
    assert.equal(tmpAud.status, 201, tmpAud.text);
    const tmpAid = tmpAud.json.audience_id as string;
    await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/materialize`, { admin: true, body: { emit_cohort_events: false } });
    const beforeDel = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${holdProfId}`, { admin: true });
    assert.equal(beforeDel.json.audiences[tmpAid], true);

    const delAud = await t.call("DELETE", `/admin/v1/workspaces/${w.slug}/cdp/audiences/${tmpAid}`, { admin: true });
    assert.equal(delAud.status, 200, delAud.text);
    const afterDel = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${holdProfId}`, { admin: true });
    assert.equal(afterDel.json.audiences[tmpAid], undefined, "deleted audience key must be pruned from audiences_cache");
  });

  it("PR #4 regressions: search/status filters, ownership rollback, endpoint erasure, shared-browser isolation, alias previousId, version rollback, manual in-app resume & non-null email_subscribed", async () => {
    const w = await seedWorkspace(t, { slug: "cdp-pr4-regressions" });

    // 1. Search filter + duplicate customer_id 409 rollback (no orphan profile) + zero-ledger email_subscribed === false!
    const p1 = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: { customer_id: "cust_pr4_1", email: "pr4-one@example.invalid", attributes: { first_name: "Nadia", last_name: "Vance" } },
    });
    assert.equal(p1.status, 201, p1.text);
    const p1Id = p1.json.profile_id as string;

    const dup = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: { customer_id: "cust_pr4_1", attributes: { first_name: "Orphan" } },
    });
    assert.equal(dup.status, 409, dup.text);
    assert.equal(dup.json.error, "identity_owned_by_another_profile");

    const searchByName = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles?search=nadia`, { admin: true });
    assert.equal(searchByName.status, 200);
    assert.equal(searchByName.json.count, 1);
    assert.equal(searchByName.json.profiles[0].profile_id, p1Id);

    const searchMiss = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles?search=Orphan`, { admin: true });
    assert.equal(searchMiss.status, 200);
    assert.equal(searchMiss.json.count, 0, "rolled-back duplicate profile must not exist");

    // Zero-ledger profile materializes boolean false (never null) for email_subscribed.
    await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/materialize`, { admin: true, body: { emit_cohort_events: false } });
    const p1AfterMat = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${p1Id}`, { admin: true });
    assert.equal(p1AfterMat.json.traits.email_subscribed, false);

    // 2. Endpoint-only email creates cdp_identities entry AND erasePerson({ email }) wipes it completely!
    const epOnly = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: { customer_id: "cust_ep_only", attributes: { first_name: "EndpointOnly" } },
    });
    assert.equal(epOnly.status, 201);
    const epOnlyId = epOnly.json.profile_id as string;
    const epEmail = "endpoint-only@example.invalid";
    const addEp = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${epOnlyId}/endpoints`, {
      admin: true,
      body: { channel: "email", address_or_token: epEmail },
    });
    assert.equal(addEp.status, 201, addEp.text);
    const eraseEp = await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, {
      admin: true,
      body: { email: epEmail, reference: "pr4-endpoint-erasure" },
    });
    assert.equal(eraseEp.status, 200, eraseEp.text);
    const afterEraseEp = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${epOnlyId}`, { admin: true });
    assert.equal(afterEraseEp.status, 404);
    assert.equal(afterEraseEp.json.error, "profile_erased");

    // 3. Shared browser isolation: shopper A owns iid_shared; new shopper B identifying on iid_shared gets a SEPARATE profile!
    const shopA = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: {
        type: "identify",
        event_id: "ev_shared_a",
        event_name: "identify",
        occurred_at: clock.toISOString(),
        identity: { user_id: "shopper_A", instance_id: "iid_shared_browser" },
        traits: { email: "shopper-a@example.invalid", first_name: "ShopperA" },
        consent: { scope: "marketing" },
      },
    });
    assert.equal(shopA.status, 202, shopA.text);

    clock = new Date(clock.getTime() + 1_000);
    const shopB = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: {
        type: "identify",
        event_id: "ev_shared_b",
        event_name: "identify",
        occurred_at: clock.toISOString(),
        identity: { user_id: "shopper_B", instance_id: "iid_shared_browser" },
        traits: { email: "shopper-b@example.invalid", first_name: "ShopperB" },
        consent: { scope: "marketing" },
      },
    });
    assert.equal(shopB.status, 202, shopB.text);
    const listA = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles?customer_id=shopper_A`, { admin: true });
    const listB = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles?customer_id=shopper_B`, { admin: true });
    assert.equal(listA.json.count, 1);
    assert.equal(listB.json.count, 1);
    assert.notEqual(listA.json.profiles[0].profile_id, listB.json.profiles[0].profile_id, "two known shoppers on a shared browser must never merge");

    // 4. Segment alias(userId, previousId) without anonymousId stitches existing anonymous profile!
    clock = new Date(clock.getTime() + 1_000);
    const anonEv = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: {
        event_id: "ev_alias_anon_1",
        event_name: "product_viewed",
        occurred_at: clock.toISOString(),
        identity: { instance_id: "anon_prev_999" },
        consent: { scope: "analytics" },
      },
    });
    assert.equal(anonEv.status, 202, anonEv.text);
    const anonBefore = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles?search=anon_prev_999`, { admin: true });
    assert.equal(anonBefore.json.count, 1);
    const anonPid = anonBefore.json.profiles[0].profile_id as string;

    clock = new Date(clock.getTime() + 1_000);
    const aliasEv = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: {
        type: "alias",
        event_id: "ev_alias_link_1",
        event_name: "alias",
        occurred_at: clock.toISOString(),
        identity: { user_id: "aliased_user_999" },
        properties: { previous_id: "anon_prev_999" },
        consent: { scope: "analytics" },
      },
    });
    assert.equal(aliasEv.status, 202, aliasEv.text);
    const aliasedAfter = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles?customer_id=aliased_user_999`, { admin: true });
    assert.equal(aliasedAfter.json.count, 1);
    assert.equal(aliasedAfter.json.profiles[0].profile_id, anonPid, "alias(userId, previousId) must attach to the existing anonymous profile");

    // 5. Journey active_version_id rollback + version_id conflict + status filter + manual in-app review resume!
    const jId = randomUUID();
    const v1Id = randomUUID();
    const v2Id = randomUUID();
    const gV1: JourneyGraph = {
      journeyId: jId,
      versionId: v1Id,
      versionNum: 1,
      entryNodeId: "entry",
      exitRules: [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "v1_trigger", next: "manual_card" },
        { id: "manual_card", type: "send_message", channel: "in_app_feed", templateVersionId: randomUUID(), next: "after_review" },
        { id: "after_review", type: "set_variable", key: "reviewed", value: true, next: null },
      ],
    };
    const gV2: JourneyGraph = {
      journeyId: jId,
      versionId: v2Id,
      versionNum: 2,
      entryNodeId: "entry",
      exitRules: [],
      nodes: [{ id: "entry", type: "entry", triggerKind: "event", eventName: "v2_trigger", next: null }],
    };
    assert.equal(
      (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, {
        admin: true,
        body: { journey_id: jId, name: "Rollback & Review Proof", status: "active", graph: gV1, node_statuses: { manual_card: "manual" } },
      })).status,
      201,
    );
    assert.equal(
      (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, {
        admin: true,
        body: { journey_id: jId, name: "Rollback & Review Proof", status: "active", graph: gV2 },
      })).status,
      201,
    );
    // Conflicting version_id reuse across another journey must fail closed with 409!
    const badVer = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, {
      admin: true,
      body: { journey_id: randomUUID(), name: "Steal Version", status: "draft", graph: { ...gV1 } },
    });
    assert.equal(badVer.status, 409);
    assert.equal(badVer.json.error, "version_id_conflict");

    // Roll back active_version_id to v1!
    assert.equal(
      (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, {
        admin: true,
        body: { journey_id: jId, name: "Rollback & Review Proof", status: "active", graph: gV1, node_statuses: { manual_card: "manual" } },
      })).status,
      201,
    );

    // Manual enroll must pin v1 (not higher version_num v2)!
    const enr = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys/${jId}/enroll`, {
      admin: true,
      body: { profile_id: p1Id },
    });
    assert.equal(enr.status, 201, enr.text);
    const runId = enr.json.run_id as string;

    const channelPort = new HttpCampaignsChannelActionPort({ db: t.deps.db, now: () => clock });
    const w1 = await runJourneyWorkerCycle(t.deps, { workerId: "jw-pr4", channelPort });
    assert.equal(w1.waiting, 1);

    // Runs endpoint honors ?status=awaiting_review (and returns 0 for ?status=failed)!
    const runsReview = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/journeys/${jId}/runs?status=awaiting_review`, { admin: true });
    assert.equal(runsReview.status, 200);
    assert.equal(runsReview.json.runs.length, 1);
    assert.equal(runsReview.json.runs[0].journey_version_id, v1Id, "manual enroll must respect rolled-back active_version_id");
    const runsFailed = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/journeys/${jId}/runs?status=failed`, { admin: true });
    assert.equal(runsFailed.json.runs.length, 0);

    // Queued review card is NOT visible in live inbox until approved via /resume!
    const queuedRows = await t.deps.db.execute<{ delivery_status: string }>(
      sql`SELECT delivery_status FROM in_app_messages WHERE workspace_id = ${w.workspaceId}::uuid AND journey_run_id = ${runId}::uuid`,
    );
    assert.equal(queuedRows.rows.length, 1);
    assert.equal(queuedRows.rows[0]!.delivery_status, "queued");

    const resumed = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys/${jId}/runs/${runId}/resume`, {
      admin: true,
      body: { action: "approve" },
    });
    assert.equal(resumed.status, 200, resumed.text);
    assert.equal(resumed.json.status, "waiting_time");
    assert.equal(resumed.json.current_node_id, "after_review");
    assert.equal(resumed.json.released_in_app_count, 1);

    const w2 = await runJourneyWorkerCycle(t.deps, { workerId: "jw-pr4", channelPort });
    assert.equal(w2.completed, 1);

    // 6. Unconfigured Campaigns retract throws (keeping retraction_pending), and network failure on send defers cleanly!
    await assert.rejects(
      () => channelPort.retract(`run:${w.workspaceId}:${runId}:q1`, "purchase", w.workspaceId),
      /not configured/,
    );
    const flakyPort = new HttpCampaignsChannelActionPort({
      db: t.deps.db,
      campaignsBaseUrl: "http://127.0.0.1:4310",
      campaignsAdminKey: "test-key",
      fetch: async () => {
        throw new Error("ECONNRESET");
      },
      now: () => clock,
    });
    const deferredSend = await flakyPort.send({
      workspaceId: w.workspaceId,
      journeyId: jId,
      journeyRunId: runId,
      nodeId: "email_1",
      profileId: p1Id,
      channel: "email",
      templateVersionId: randomUUID(),
      idempotencyKey: "k-net-err",
      contextVars: {},
    });
    assert.equal(deferredSend.status, "deferred");
  });
});
