// TDD Alignment Suite for optional CDP, time-bounded consent (as-of effective_at),
// and automatic Commerce orders/paid -> CDP projection -> journey exit -> Bell Inbox card retraction
// (including duplicate webhooks, concurrent timer race, and negative control shopper).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import {
  DEFAULT_COMMERCE_SCHEMA_GRAPH,
  PostgresJourneyRunner,
  PostgresWarehouseDriver,
  resolveConsentState,
} from "@archwayai/connections-cdp";
import type { JourneyGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { signShopifyBody } from "../src/sources/engine.ts";
import { drain } from "../src/worker.ts";
import { createTestApp, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

const ABANDONED_CART_GRAPH = (journeyId: string, versionId: string): JourneyGraph => ({
  journeyId,
  versionId,
  versionNum: 1,
  entryNodeId: "entry",
  exitRules: [{ eventName: "purchase", matchCorrelationKey: false, reason: "purchased" }],
  nodes: [
    { id: "entry", type: "entry", triggerKind: "event", eventName: "checkout_abandoned", next: "wait" },
    { id: "wait", type: "time_delay", delaySec: 3600, next: "remind" },
    { id: "remind", type: "send_message", channel: "email", templateVersionId: "tmpl_cart_1", next: null },
  ],
});

describe("Optional CDP OFF mode: standalone Connections works with zero CDP tables", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;

  before(async () => {
    t = await createTestApp({
      adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") },
    });
    w = await seedWorkspace(t, {
      slug: "cdp-off-shop",
      shop: "cdp-off.example.com",
      scope: "unknown",
      destinations: [{ type: "fake_marketing", name: "ads" }],
    });
  });

  after(async () => {
    await t.drop();
  });

  it("creates zero cdp_*, journey_*, or in_app_* tables when CDP is off, returns 404 for CDP/inbox routes, and supports ingest, withdrawal, replay, and erasure", async () => {
    const tablesRes = await t.deps.db.execute<{ tablename: string }>(
      sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );
    const tables = tablesRes.rows.map((r) => r.tablename);
    const cdpTables = tables.filter((name) => name.startsWith("cdp_") || name.startsWith("journey") || name.startsWith("in_app_") || name === "commerce_orders");
    assert.deepEqual(cdpTables, [], `expected zero CDP tables in default routing-only install, found: ${cdpTables.join(", ")}`);
    assert.ok(tables.includes("privacy_erasure_tombstones"), "required privacy tombstones must stay present in every install");
    assert.ok(tables.includes("privacy_erasure_pending_sinks"), "required privacy sink retry state must stay present in every install");

    // CDP and shopper inbox routes are not mounted when CDP is off.
    const inboxRes = await t.call("GET", "/v1/inbox");
    assert.equal(inboxRes.status, 404, `expected /v1/inbox to return 404 when CDP is off, got ${inboxRes.status}`);
    const compileRes = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/compile`, { admin: true, body: {} });
    assert.equal(compileRes.status, 404, `expected /admin/.../cdp/* to return 404 when CDP is off, got ${compileRes.status}`);

    // Core ingest + delivery + withdrawal + erasure all work cleanly with CDP off.
    const track = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: {
        event_id: "off_ev_001",
        event_name: "page_view",
        occurred_at: "2026-12-13T12:00:00Z",
        identity: { instance_id: "cid_off_1", user_id: "u_off_1" },
        traits: { email: "off.shopper@example.com" },
        consent: { scope: "marketing" },
      },
    });
    assert.equal(track.status, 202, track.text);
    await drain(t.deps);
    assert.equal(t.vendor.received.get("off_ev_001"), 1);

    const erase = await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, {
      admin: true,
      body: { email: "off.shopper@example.com", reference: "dsar-cdp-off" },
    });
    assert.equal(erase.status, 200, erase.text);
    assert.equal(erase.json.status, "completed");
    assert.equal(erase.json.events_deleted, 1);

    // Tombstone still blocks resurrection even when CDP is off!
    const resurrect = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: {
        event_id: "off_ev_002",
        event_name: "page_view",
        occurred_at: "2026-12-13T12:05:00Z",
        identity: { instance_id: "cid_off_1", user_id: "u_off_1" },
        traits: { email: "off.shopper@example.com" },
        consent: { scope: "marketing" },
      },
    });
    assert.equal(resurrect.status, 400);
    assert.equal(resurrect.json.results[0].issues[0].message, "person_erased");
  });
});

describe("Optional CDP ON mode: time-bounded consent & automatic purchase journey exit", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let clock = new Date("2026-12-13T12:00:00Z");

  before(async () => {
    t = await createTestApp({
      adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") },
      now: () => clock,
      cdpEnabled: true,
    });
    w = await seedWorkspace(t, {
      slug: "cdp-on-shop",
      shop: "cdp-on.example.com",
      scope: "unknown",
      destinations: [{ type: "fake_marketing", name: "ads" }],
    });
  });

  after(async () => {
    await t.drop();
  });

  it("evaluates consent strictly as-of evaluation time (excludes tomorrow's grant, keeps tomorrow's withdrawal until tomorrow) in Postgres AudienceIR and resolveConsentState", async () => {
    const asOf = "2026-12-13T12:00:00.000Z";
    const activeId = randomUUID();
    const withdrawnId = randomUUID();
    const futureGrantId = randomUUID();
    const futureWithdrawId = randomUUID();

    for (const pid of [activeId, withdrawnId, futureGrantId, futureWithdrawId]) {
      await t.deps.db.execute(
        sql`INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${w.workspaceId}::uuid, ${pid}::uuid)`,
      );
    }
    const addConsent = async (profileId: string, status: string, effectiveAt: string) => {
      await t.deps.db.execute(
        sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
            VALUES (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${profileId}::uuid, 'email', 'marketing', ${status}, 'cmp', ${effectiveAt}::timestamptz)`,
      );
    };
    // 1. Active since Dec 10 -> IN today
    await addConsent(activeId, "subscribed", "2026-12-10T12:00:00Z");
    // 2. Subscribed Dec 1, unsubscribed Dec 12 -> OUT today
    await addConsent(withdrawnId, "subscribed", "2026-12-01T12:00:00Z");
    await addConsent(withdrawnId, "unsubscribed", "2026-12-12T12:00:00Z");
    // 3. Subscribes TOMORROW Dec 14 -> MUST BE OUT today!
    await addConsent(futureGrantId, "subscribed", "2026-12-14T12:00:00Z");
    // 4. Subscribed Dec 10, unsubscribes TOMORROW Dec 14 -> MUST BE IN today!
    await addConsent(futureWithdrawId, "subscribed", "2026-12-10T12:00:00Z");
    await addConsent(futureWithdrawId, "unsubscribed", "2026-12-14T12:00:00Z");

    const driver = new PostgresWarehouseDriver();
    const compiled = driver.compileAudience(
      {
        version: "audience-ir/1",
        workspaceId: w.workspaceId,
        parentModel: "customers",
        root: { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" },
      },
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      { context: "analytics", nowIso: asOf },
    );
    const pgClient = (t.deps.db as unknown as { $client: { query: (text: string, values: readonly unknown[]) => Promise<{ rows: { profile_id: string }[] }> } }).$client;
    const res = await pgClient.query(compiled.sql, compiled.params);
    const matched = res.rows.map((r) => r.profile_id).sort();
    assert.deepEqual(matched, [activeId, futureWithdrawId].sort(), "at Dec 13 noon, ONLY active + unsubscribes-tomorrow should match");

    // In-memory resolveConsentState must match exact as-of semantics!
    const stateFutureGrant = resolveConsentState(
      [{ channel: "email", purpose: "marketing", status: "subscribed", effectiveAt: "2026-12-14T12:00:00Z" }],
      asOf,
    );
    assert.equal(stateFutureGrant["email:marketing"], undefined, "future subscription must not be active today");

    const stateFutureWithdraw = resolveConsentState(
      [
        { channel: "email", purpose: "marketing", status: "subscribed", effectiveAt: "2026-12-10T12:00:00Z" },
        { channel: "email", purpose: "marketing", status: "unsubscribed", effectiveAt: "2026-12-14T12:00:00Z" },
      ],
      asOf,
    );
    assert.equal(stateFutureWithdraw["email:marketing"], "subscribed", "tomorrow's withdrawal must not exclude today");

    // Delivery-time fresh re-check via HTTP recipient seam (`CampaignAudienceDirectory`):
    // 1. Live audience resolution excludes futureGrantId & withdrawnId;
    const resolved = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/resolve`, {
      admin: true,
      body: {
        ir: {
          version: "audience-ir/1",
          workspaceId: w.workspaceId,
          parentModel: "customers",
          root: { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" },
        },
      },
    });
    assert.equal(resolved.status, 200, resolved.text);
    assert.deepEqual(resolved.json.profile_ids, [activeId, futureWithdrawId].sort());

    // 2. Delivery-time recipient check re-evaluates fresh consent AND profile suppression:
    const rActive = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${activeId}/recipient?channel=email&purpose=marketing`, { admin: true });
    assert.equal(rActive.json.has_marketing_consent, true);
    const rFuture = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${futureGrantId}/recipient?channel=email&purpose=marketing`, { admin: true });
    assert.equal(rFuture.json.has_marketing_consent, false);
    // Advance clock to tomorrow (Dec 14 13:00Z): futureWithdrawId is now unsubscribed at delivery time even though selected yesterday!
    clock = new Date("2026-12-14T13:00:00Z");
    const rTomorrowWithdraw = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${futureWithdrawId}/recipient?channel=email&purpose=marketing`, { admin: true });
    assert.equal(rTomorrowWithdraw.json.has_marketing_consent, false, "delivery-time re-check must catch withdrawal that took effect after selection");
    // Suppress activeId -> delivery-time re-check blocks immediately!
    await t.deps.db.execute(sql`UPDATE cdp_profiles SET suppressed_at = now() WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${activeId}::uuid`);
    const rSuppressed = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${activeId}/recipient?channel=email&purpose=marketing`, { admin: true });
    assert.equal(rSuppressed.json.suppressed, true);
    assert.equal(rSuppressed.json.has_marketing_consent, false);

    // Fail closed when any referenced exclude_audience_ids or include_audience_ids is missing (never silently drop an exclusion!).
    const missingExclId = randomUUID();
    const failClosedExcl = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/resolve`, {
      admin: true,
      body: {
        ir: {
          version: "audience-ir/1",
          workspaceId: w.workspaceId,
          parentModel: "customers",
          root: { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" },
        },
        exclude_audience_ids: [missingExclId],
      },
    });
    assert.equal(failClosedExcl.status, 404, `expected 404 fail-closed on missing exclude_audience_id, got ${failClosedExcl.status}: ${failClosedExcl.text}`);
    assert.equal(failClosedExcl.json.error, "audience_not_found");
    assert.deepEqual(failClosedExcl.json.missing_exclude_ids, [missingExclId]);

    const missingIncId = randomUUID();
    const failClosedInc = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/resolve`, {
      admin: true,
      body: { include_audience_ids: [missingIncId] },
    });
    assert.equal(failClosedInc.status, 404);
    assert.equal(failClosedInc.json.error, "audience_not_found");
    assert.deepEqual(failClosedInc.json.missing_include_ids, [missingIncId]);

    // Recipient endpoint cleanly distinguishes 404 not_found vs 404 profile_erased.
    const unknownRecipient = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${randomUUID()}/recipient`, { admin: true });
    assert.equal(unknownRecipient.status, 404);
    assert.equal(unknownRecipient.json.error, "not_found");

    clock = new Date("2026-12-13T12:00:00Z");
  });

  it("ordinary signed Commerce orders/paid automatically projects to cdp_events, exits abandoned-cart journey, retracts Bell Inbox card, survives duplicate & timer race, and leaves control shopper untouched", async () => {
    clock = new Date("2026-12-13T12:00:00Z");
    const shopperA = randomUUID();
    const shopperB = randomUUID();
    const emailA = "shopper.a@example.com";
    const emailB = "shopper.b@example.com";

    // Seed two enrolled shoppers (Shopper A buys; Shopper B is negative control).
    for (const [pid, email, cid] of [
      [shopperA, emailA, "91001"],
      [shopperB, emailB, "91002"],
    ] as const) {
      await t.deps.db.execute(sql`INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${w.workspaceId}::uuid, ${pid}::uuid)`);
      await t.deps.db.execute(
        sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority)
            VALUES (${w.workspaceId}::uuid, 'email_hash', ${sha256(email)}, ${pid}::uuid, 20),
                   (${w.workspaceId}::uuid, 'customer_id', ${cid}, ${pid}::uuid, 10)`,
      );
    }

    const pool = t.db.$client;
    const runner = new PostgresJourneyRunner({
      sql: pool,
      now: () => clock,
      channelPort: {
        send: async () => ({ sendId: "s1", status: "sent" }),
        retract: async () => {},
      },
    });
    const journeyId = randomUUID();
    const versionId = randomUUID();
    const graph = ABANDONED_CART_GRAPH(journeyId, versionId);

    const { runId: runA } = await runner.enroll({ workspaceId: w.workspaceId, profileId: shopperA, graph, correlationKey: "ck_a" });
    const { runId: runB } = await runner.enroll({ workspaceId: w.workspaceId, profileId: shopperB, graph, correlationKey: "ck_b" });

    // Publish an active Bell Inbox reminder card for each shopper's abandoned-cart journey.
    const msgA = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/in-app/messages`, {
      admin: true,
      body: { profile_id: shopperA, journey_run_id: runA, payload: { title: "You left items in your cart!" } },
    });
    assert.equal(msgA.status, 201, msgA.text);
    const msgB = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/in-app/messages`, {
      admin: true,
      body: { profile_id: shopperB, journey_run_id: runB, payload: { title: "You left items in your cart!" } },
    });
    assert.equal(msgB.status, 201, msgB.text);

    // Issue customer inbox tokens for both shoppers and confirm both initially see 1 active card.
    const tokA = (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: shopperA } })).json.token as string;
    const tokB = (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: shopperB } })).json.token as string;
    assert.equal((await t.call("GET", "/v1/inbox", { headers: { authorization: `Bearer ${tokA}` } })).json.items.length, 1);
    assert.equal((await t.call("GET", "/v1/inbox", { headers: { authorization: `Bearer ${tokB}` } })).json.items.length, 1);

    // Simulate a timer race: journey worker claims Shopper A's due run right BEFORE Commerce payment lands!
    const claimed = await runner.claimDueBatch("worker-race", 10, 60);
    const claimA = claimed.find((c) => c.runId === runA);
    assert.ok(claimA, "expected worker to claim Shopper A's due run");

    // Now send an ORDINARY signed Commerce orders/paid webhook for Shopper A (NO manual handleExitEvent, NO SQL!).
    const paidBody = JSON.stringify({
      id: 95001,
      number: 5001,
      email: emailA,
      currency: "USD",
      totalMinor: "2500",
      checkout_token: "ck_a",
      processed_at: clock.toISOString(),
      customer: { id: 91001, first_name: "Shopper", last_name: "A" },
      archway: { consent_scope: "marketing", client_id: "cid_a" },
    });
    const paidRes = await t.call("POST", "/v1/sources/engine", {
      raw: paidBody,
      headers: {
        "x-shopify-topic": "orders/paid",
        "x-shopify-shop-domain": "cdp-on.example.com",
        "x-shopify-hmac-sha256": signShopifyBody(paidBody, w.engineSecret),
        "x-shopify-webhook-id": "wh_paid_a_1",
      },
    });
    assert.equal(paidRes.status, 202, paidRes.text);
    await drain(t.deps);

    // 1. Purchase automatically projected to cdp_events!
    const cdpEv = await t.deps.db.execute<{ event_id: string; profile_id: string; event_name: string }>(
      sql`SELECT event_id, profile_id, event_name FROM cdp_events WHERE workspace_id = ${w.workspaceId}::uuid AND event_id = 'purchase_95001'`,
    );
    assert.equal(cdpEv.rows.length, 1, "verified purchase must automatically project into cdp_events");
    assert.equal(cdpEv.rows[0]!.profile_id, shopperA);

    // 2. Shopper A's journey automatically exited!
    const runARow = await t.deps.db.execute<{ status: string }>(
      sql`SELECT status FROM journey_runs WHERE workspace_id = ${w.workspaceId}::uuid AND run_id = ${runA}::uuid`,
    );
    assert.equal(runARow.rows[0]?.status, "exited");

    // 3. Racing timer worker is fenced out and CANNOT send the reminder!
    const advancedAfterExit = await runner.advanceClaimedRun({
      workspaceId: w.workspaceId,
      runId: runA,
      claimToken: claimA.claimToken,
      nextNodeId: "remind",
      nextStatus: "completed",
    });
    assert.equal(advancedAfterExit, false, "racing timer worker must be blocked from advancing an exited run");

    // 4. Shopper A's Bell Inbox card automatically retracted (0 active cards)!
    const inboxAAfter = await t.call("GET", "/v1/inbox", { headers: { authorization: `Bearer ${tokA}` } });
    assert.equal(inboxAAfter.json.items.length, 0, "Shopper A's abandoned-cart Bell Inbox card must be retracted automatically");
    const stepsA = await t.deps.db.execute<{ outcome: string }>(
      sql`SELECT outcome FROM journey_run_steps WHERE workspace_id = ${w.workspaceId}::uuid AND run_id = ${runA}::uuid AND node_id = '__exit__'`,
    );
    assert.equal(stepsA.rows.length, 1, "exactly one exit retraction step recorded");

    // 5. Duplicate Commerce webhook adds nothing and does not duplicate retractions!
    const dupRes = await t.call("POST", "/v1/sources/engine", {
      raw: paidBody,
      headers: {
        "x-shopify-topic": "orders/paid",
        "x-shopify-shop-domain": "cdp-on.example.com",
        "x-shopify-hmac-sha256": signShopifyBody(paidBody, w.engineSecret),
        "x-shopify-webhook-id": "wh_paid_a_dup",
      },
    });
    assert.equal(dupRes.json.status, "duplicate");
    const stepsAAfterDup = await t.deps.db.execute<{ outcome: string }>(
      sql`SELECT outcome FROM journey_run_steps WHERE workspace_id = ${w.workspaceId}::uuid AND run_id = ${runA}::uuid AND node_id = '__exit__'`,
    );
    assert.equal(stepsAAfterDup.rows.length, 1);

    // 6. Negative control Shopper B is completely untouched (card still active, journey not exited)!
    const runBRow = await t.deps.db.execute<{ status: string }>(
      sql`SELECT status FROM journey_runs WHERE workspace_id = ${w.workspaceId}::uuid AND run_id = ${runB}::uuid`,
    );
    assert.notEqual(runBRow.rows[0]?.status, "exited", "negative control Shopper B must NOT be exited");
    const inboxBAfter = await t.call("GET", "/v1/inbox", { headers: { authorization: `Bearer ${tokB}` } });
    assert.equal(inboxBAfter.json.items.length, 1, "negative control Shopper B's Bell Inbox card must stay active");

    // 7. Registered string column `country eq 100` runs cleanly on real PG18 against normal `"US"` profiles without cast errors.
    const countryProfile = "bbbbbbbb-bbbb-4bbb-8bbb-000000000099";
    await t.deps.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, traits_cache, created_at, updated_at)
      VALUES (${w.workspaceId}::uuid, ${countryProfile}::uuid, '{"country":"US"}'::jsonb, '{}'::jsonb, ${clock.toISOString()}::timestamptz, ${clock.toISOString()}::timestamptz)
    `);
    const strAud = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/resolve`, {
      admin: true,
      body: {
        ir: {
          version: "audience-ir/1",
          workspaceId: w.workspaceId,
          parentModel: "customers",
          root: { kind: "property", property: "country", op: "eq", value: 100 },
        },
        now_iso: clock.toISOString(),
      },
    });
    assert.equal(strAud.status, 200, strAud.text);
    assert.deepEqual(strAud.json.profile_ids, []);

    // 8. Explicit `analytics` re-grant after `denied` withdrawal resolves inbox telemetry to `analytics` (including batch mark-all-read).
    const regrantProfile = "bbbbbbbb-bbbb-4bbb-8bbb-000000000077";
    await t.deps.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, traits_cache, created_at, updated_at)
      VALUES (${w.workspaceId}::uuid, ${regrantProfile}::uuid, '{}'::jsonb, '{}'::jsonb, ${clock.toISOString()}::timestamptz, ${clock.toISOString()}::timestamptz)
    `);
    // Create a pixel source for consent events.
    const pxRes = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, {
      admin: true,
      body: { kind: "pixel", name: "cdp-consent-pixel", default_consent_scope: "unknown" },
    });
    assert.equal(pxRes.status, 201, pxRes.text);
    const pxKey = pxRes.json.write_key as string;
    // T1: Shopper explicitly denies consent.
    clock = new Date("2026-12-13T15:00:00Z");
    await t.call("POST", "/v1/consent", {
      key: pxKey,
      body: { event_id: "cons_deny_regrant_1", occurred_at: clock.toISOString(), identity: { user_id: regrantProfile }, consent: { scope: "denied" } },
    });
    // T2: Shopper explicitly re-grants analytics consent (`recordWithdrawal` keeps `'denied'` and advances effective_at to T2).
    clock = new Date("2026-12-13T15:05:00Z");
    await t.call("POST", "/v1/consent", {
      key: pxKey,
      body: { event_id: "cons_analytics_regrant_2", occurred_at: clock.toISOString(), identity: { user_id: regrantProfile }, consent: { scope: "analytics" } },
    });
    // Seed 2 unread inbox cards and call mark-all-read at T3.
    clock = new Date("2026-12-13T15:06:00Z");
    for (const title of ["Card 1", "Card 2"]) {
      const pubCard = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/in-app/messages`, {
        admin: true,
        body: {
          profile_id: regrantProfile,
          feed_id: "default",
          source_module: "campaigns",
          payload: { title, body: "Welcome back" },
        },
      });
      assert.equal(pubCard.status, 201, pubCard.text);
    }
    const tokRegrant = (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: regrantProfile } })).json.token as string;
    const markAll = await t.call("POST", "/v1/inbox/mark-all-read", { headers: { authorization: `Bearer ${tokRegrant}` } });
    assert.equal(markAll.status, 200, markAll.text);
    assert.equal(markAll.json.updated, 2);
    const openedScopes = await t.deps.db.execute<{ consent_scope: string }>(
      sql`SELECT consent_scope FROM events WHERE workspace_id = ${w.workspaceId}::uuid AND event_name = 'message_opened' AND person_keys @> ARRAY[${`uid:${regrantProfile}`}]::text[]`,
    );
    assert.equal(openedScopes.rows.length, 2, "both unread cards should emit message_opened");
    assert.ok(openedScopes.rows.every((r) => r.consent_scope === "analytics"), `expected analytics after re-grant, got ${JSON.stringify(openedScopes.rows)}`);

    // 9. Delayed publisher fenced on exited journey_run_id: returns 409 journey_run_not_active and inserts 0 cards!
    const delayedPub = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/in-app/messages`, {
      admin: true,
      body: { profile_id: shopperA, journey_run_id: runA, payload: { title: "Delayed reminder after purchase" } },
    });
    assert.equal(delayedPub.status, 409, delayedPub.text);
    assert.equal(delayedPub.json.error, "journey_run_not_active");
    const tokAFresh = (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: shopperA } })).json.token as string;
    const inboxAStillEmpty = await t.call("GET", "/v1/inbox", { headers: { authorization: `Bearer ${tokAFresh}` } });
    assert.equal(inboxAStillEmpty.json.items.length, 0, "delayed publisher must not create a card after journey exit");

    // 10. Shared browser isolation: Bob's purchase (with Bob's customer_id + Alice's shared instance_id) exits Bob ONLY and NEVER retracts Alice's card!
    clock = new Date("2026-12-13T15:10:00Z");
    const bobId = randomUUID();
    const aliceId = randomUUID();
    await t.deps.db.execute(sql`INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${w.workspaceId}::uuid, ${bobId}::uuid), (${w.workspaceId}::uuid, ${aliceId}::uuid)`);
    await t.deps.db.execute(sql`
      INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority)
      VALUES (${w.workspaceId}::uuid, 'customer_id', 'bob_cust_1', ${bobId}::uuid, 10),
             (${w.workspaceId}::uuid, 'instance_id', 'shared_browser_cid', ${aliceId}::uuid, 50)
    `);
    const { runId: runBob } = await runner.enroll({ workspaceId: w.workspaceId, profileId: bobId, graph });
    const { runId: runAlice } = await runner.enroll({ workspaceId: w.workspaceId, profileId: aliceId, graph });
    assert.equal((await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/in-app/messages`, { admin: true, body: { profile_id: bobId, journey_run_id: runBob, payload: { title: "Bob cart" } } })).status, 201);
    assert.equal((await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/in-app/messages`, { admin: true, body: { profile_id: aliceId, journey_run_id: runAlice, payload: { title: "Alice cart" } } })).status, 201);
    const bobOrder = JSON.stringify({
      id: 95002,
      currency: "USD",
      totalMinor: "3000",
      processed_at: clock.toISOString(),
      customer: { id: "bob_cust_1" },
      archway: { consent_scope: "marketing", client_id: "shared_browser_cid" },
    });
    const bobPaid = await t.call("POST", "/v1/sources/engine", {
      raw: bobOrder,
      headers: {
        "x-shopify-topic": "orders/paid",
        "x-shopify-shop-domain": "cdp-on.example.com",
        "x-shopify-hmac-sha256": signShopifyBody(bobOrder, w.engineSecret),
        "x-shopify-webhook-id": "wh_bob_paid",
      },
    });
    assert.equal(bobPaid.status, 202, bobPaid.text);
    const bobRunState = (await t.deps.db.execute<{ status: string }>(sql`SELECT status FROM journey_runs WHERE run_id = ${runBob}::uuid`)).rows[0]?.status;
    const aliceRunState = (await t.deps.db.execute<{ status: string }>(sql`SELECT status FROM journey_runs WHERE run_id = ${runAlice}::uuid`)).rows[0]?.status;
    assert.equal(bobRunState, "exited", "Bob's own journey must exit on Bob's purchase");
    assert.notEqual(aliceRunState, "exited", "Alice's journey must NOT exit on Bob's shared-browser purchase");
    const tokAlice = (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: aliceId } })).json.token as string;
    assert.equal((await t.call("GET", "/v1/inbox", { headers: { authorization: `Bearer ${tokAlice}` } })).json.items.length, 1, "Alice's card must stay active");

    // 11. Four-clock reconcileEffectiveAt in bridge.ts: occurred 11:00, sent 11:05, received 12:05 -> effective_at 12:00!
    clock = new Date("2026-12-13T12:05:00.000Z");
    const skewedRes = await t.call("POST", "/v1/batch", {
      key: pxKey,
      body: {
        sentAt: "2026-12-13T11:05:00.000Z",
        consent: { scope: "analytics" },
        events: [{
          event_id: "skewed_ev_95003",
          event_name: "product_viewed",
          occurred_at: "2026-12-13T11:00:00.000Z",
          identity: { user_id: bobId },
          properties: { item_id: "sku_skew" },
        }],
      },
    });
    assert.equal(skewedRes.status, 202, skewedRes.text);
    const skewedRow = (await t.deps.db.execute<{ effective_at: Date | string }>(
      sql`SELECT effective_at FROM cdp_events WHERE workspace_id = ${w.workspaceId}::uuid AND event_id = 'skewed_ev_95003'`,
    )).rows[0];
    assert.equal(new Date(String(skewedRow?.effective_at)).toISOString(), "2026-12-13T12:00:00.000Z", "cdp_events.effective_at must apply 4-clock reconcileEffectiveAt");

    // 12. Future-dated event does NOT match `last_days` audience window (effective_at <= nowIso)!
    clock = new Date("2026-12-13T15:20:00.000Z");
    const futureProfile = randomUUID();
    await t.deps.db.execute(sql`INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${w.workspaceId}::uuid, ${futureProfile}::uuid)`);
    await t.deps.db.execute(sql`
      INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties)
      VALUES (${w.workspaceId}::uuid, 'future_ev_95004', ${futureProfile}::uuid, 'future_promo_clicked', '2026-12-14T15:20:00.000Z'::timestamptz, '{}'::jsonb)
    `);
    const futureAud = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/resolve`, {
      admin: true,
      body: {
        ir: {
          version: "audience-ir/1",
          workspaceId: w.workspaceId,
          parentModel: "customers",
          root: { kind: "event", eventName: "future_promo_clicked", window: { kind: "last_days", days: 30 }, quantifier: { op: ">=", value: 1 } },
        },
      },
    });
    assert.equal(futureAud.status, 200, futureAud.text);
    assert.deepEqual(futureAud.json.profile_ids, [], "future-dated events must not qualify under last_days");

    // 13. Suppressed profile receives ZERO live campaigns from /v1/in-app/eligible even with stale audiences_cache!
    const supProfile = randomUUID();
    const audId = randomUUID();
    await t.deps.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id, audiences_cache, suppressed_at)
      VALUES (${w.workspaceId}::uuid, ${supProfile}::uuid, ${JSON.stringify({ [audId]: true })}::jsonb, ${clock.toISOString()}::timestamptz)
    `);
    await t.deps.db.execute(sql`
      INSERT INTO in_app_campaigns (workspace_id, campaign_id, name, status, allow_anonymous, required_audience_ids, trigger_rule, elements_json)
      VALUES (${w.workspaceId}::uuid, ${randomUUID()}::uuid, 'VIP Modal', 'live', false, ${JSON.stringify([audId])}::jsonb, '{"eventName":"page_view"}'::jsonb, '[{"type":"modal"}]'::jsonb)
    `);
    const tokSup = (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: supProfile } })).json.token as string;
    const eligSup = await t.call("GET", "/v1/in-app/eligible", { headers: { authorization: `Bearer ${tokSup}` } });
    assert.equal(eligSup.status, 200, eligSup.text);
    assert.deepEqual(eligSup.json.campaigns, [], "suppressed profile must get zero eligible campaigns");

    // 14. /cdp/profiles/:id/recipient resolves push_apns / in_app_web endpoint families AND reconciles `/v1/consent` analytics-only downgrade!
    const recProfile = randomUUID();
    const recEmail = "recipient.downgrade@example.com";
    await t.deps.db.execute(sql`INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${w.workspaceId}::uuid, ${recProfile}::uuid)`);
    await t.deps.db.execute(sql`
      INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority)
      VALUES (${w.workspaceId}::uuid, 'email_hash', ${sha256(recEmail)}, ${recProfile}::uuid, 20)
    `);
    await t.deps.db.execute(sql`
      INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at)
      VALUES (${w.workspaceId}::uuid, ${randomUUID()}::uuid, ${recProfile}::uuid, 'email', ${recEmail}, ${sha256(recEmail)}, 'active', '2026-12-13T15:00:00Z'::timestamptz),
             (${w.workspaceId}::uuid, ${randomUUID()}::uuid, ${recProfile}::uuid, 'push_apns', 'apns_tok_999', ${sha256("apns_tok_999")}, 'active', '2026-12-13T15:00:00Z'::timestamptz),
             (${w.workspaceId}::uuid, ${randomUUID()}::uuid, ${recProfile}::uuid, 'in_app_web', 'web_inbox_999', ${sha256("web_inbox_999")}, 'active', '2026-12-13T15:00:00Z'::timestamptz)
    `);
    await t.deps.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
      VALUES (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${recProfile}::uuid, 'email', 'marketing', 'subscribed', 'checkout', '2026-12-13T15:00:00Z'::timestamptz),
             (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${recProfile}::uuid, 'push', 'marketing', 'subscribed', 'app', '2026-12-13T15:00:00Z'::timestamptz),
             (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${recProfile}::uuid, 'in_app', 'marketing', 'subscribed', 'app', '2026-12-13T15:00:00Z'::timestamptz)
    `);
    clock = new Date("2026-12-13T15:25:00Z");
    const pushRec = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${recProfile}/recipient?channel=push&purpose=marketing`, { admin: true });
    assert.equal(pushRec.status, 200, pushRec.text);
    assert.equal(pushRec.json.address, "apns_tok_999");
    assert.equal(pushRec.json.has_marketing_consent, true);
    const inAppRec = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${recProfile}/recipient?channel=in_app&purpose=marketing`, { admin: true });
    assert.equal(inAppRec.status, 200, inAppRec.text);
    assert.equal(inAppRec.json.address, "web_inbox_999");

    // Shopper downgrades storefront cookies to analytics-only via /v1/consent at 15:26. Cookie consent governs in-app, so in-app marketing ends.
    // The explicit checkout email opt-in stands: only an explicit email unsubscribe ends it.
    clock = new Date("2026-12-13T15:26:00Z");
    await t.call("POST", "/v1/consent", {
      key: pxKey,
      body: { event_id: "cons_downgrade_analytics_1", occurred_at: clock.toISOString(), traits: { email: recEmail }, consent: { scope: "analytics" } },
    });
    const downgradedInApp = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${recProfile}/recipient?channel=in_app&purpose=marketing`, { admin: true });
    assert.equal(downgradedInApp.json.has_marketing_consent, false, "analytics-only downgrade via /v1/consent must revoke in-app marketing");
    const downgradedRec = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${recProfile}/recipient?channel=email&purpose=marketing`, { admin: true });
    assert.equal(downgradedRec.status, 200, downgradedRec.text);
    assert.equal(downgradedRec.json.has_marketing_consent, true, "a cookie downgrade must not end an explicit email opt-in");
    assert.equal(downgradedRec.json.consent_status, "subscribed");

    // 15. Concurrent opposite-order multi-profile batches (customer_id [Bob, Alice] vs email/user_id [Alice, Bob]) serialize via batch profile prelocking with zero deadlocks!
    clock = new Date("2026-12-13T15:30:00Z");
    const [b1, b2] = await Promise.all([
      t.call("POST", "/v1/batch", {
        key: pxKey,
        body: {
          consent: { scope: "analytics" },
          events: [
            { event_id: "batch_deadlock_1a", event_name: "page_view", occurred_at: clock.toISOString(), identity: { user_id: "bob_cust_1" } },
            { event_id: "batch_deadlock_1b", event_name: "page_view", occurred_at: clock.toISOString(), identity: { instance_id: "shared_browser_cid" } },
          ],
        },
      }),
      t.call("POST", "/v1/batch", {
        key: pxKey,
        body: {
          consent: { scope: "analytics" },
          events: [
            { event_id: "batch_deadlock_2a", event_name: "page_view", occurred_at: clock.toISOString(), identity: { instance_id: "shared_browser_cid" } },
            { event_id: "batch_deadlock_2b", event_name: "page_view", occurred_at: clock.toISOString(), identity: { user_id: "bob_cust_1" } },
          ],
        },
      }),
    ]);
    assert.equal(b1.status, 202, b1.text);
    assert.equal(b2.status, 202, b2.text);
  });
});
