import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { ADAPTERS, discordAdapter, ga4Adapter, webhookAdapter } from "@archwayai/connections-destinations";
import { and, eq, sql } from "drizzle-orm";
import { deliveries, destinations } from "../src/db/schema.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, fixtureCredentials, seedWorkspace } from "./helpers.ts";

const NOW = new Date("2026-12-23T12:00:00Z");
const DISCORD_WEBHOOK_URL = "https://discord.com/api/webhooks/123456789012345678/abcDEF_0123456789-liveIntegrationTokenXYZ";

describe("live router & worker transform pipeline + discord destination", () => {
  it("shapes delivered payloads, suppresses drop_event without retry loops, enforces post-transform consent re-gating, and rejects invalid transform configs", async (ctx) => {
    const fastDiscord = { ...discordAdapter, limits: { maxBatchSize: 1, requestsPerSecond: 10 } };
    const app = await createTestApp({
      adapters: { ...ADAPTERS, webhook: webhookAdapter, discord: fastDiscord },
      credentials: fixtureCredentials({
        CONNECTIONS_TRWS_WEBHOOK_SIGNING_SECRET: "whsec_transform_test_secret_123456",
        CONNECTIONS_TRWS_DISCORD_WEBHOOK_URL: DISCORD_WEBHOOK_URL,
      }),
      now: () => NOW,
    });
    ctx.after(() => app.drop());
    app.vendor.respond = () => ({ status: 200, body: { ok: true } });

    const ws = await seedWorkspace(app, { slug: "trws", scope: "marketing" });
    const destRoot = `/admin/v1/workspaces/${ws.slug}/destinations`;

    // (d) Invalid transform configs fail closed on admin creation AND config-as-code apply.
    const invalidDest = await app.call("POST", destRoot, {
      admin: true,
      body: {
        type: "webhook",
        name: "Bad Transform",
        enabled: true,
        credential_ref: "trws",
        config: {
          url: "https://hooks.example.com/bad",
          transform: {
            version: "archway.transform/1",
            ops: [{ op: "set", target: "consent.scope", value: "marketing" }],
          },
        },
      },
    });
    assert.equal(invalidDest.status, 400, invalidDest.text);

    const invalidCac = await app.call("POST", `/admin/v1/workspaces/${ws.slug}/config/apply`, {
      admin: true,
      body: {
        schemaVersion: "archway.connections.config/1",
        destinations: [
          {
            type: "webhook",
            name: "Bad CaC Transform",
            enabled: false,
            config: {
              url: "https://hooks.example.com/bad-cac",
              transform: {
                version: "archway.transform/1",
                ops: [{ op: "copy", from: "context.click_ids.gclid", target: "properties.leak" }],
              },
            },
          },
        ],
      },
    });
    assert.equal(invalidCac.status, 400, invalidCac.text);

    // (a) + (b) Create a webhook destination with declarative rename_event + rename + hash_sha256 + allowlist_properties + drop_event.
    const webhookDest = await app.call("POST", destRoot, {
      admin: true,
      body: {
        type: "webhook",
        name: "Shaped Hook",
        enabled: true,
        credential_ref: "trws",
        config: {
          url: "https://hooks.example.com/shaped",
          mode: "single",
          transform: {
            version: "archway.transform/1",
            name: "shaped hook",
            ops: [
              { op: "drop_event", reason: "internal_noise", when: "properties.internal == true" },
              { op: "rename_event", to: "sign_up", when: 'event_name == "signup_completed"' },
              { op: "rename", from: "properties.value_minor", target: "properties.value_cents" },
              { op: "hash_sha256", from: "traits.email", target: "properties.email_sha256" },
              { op: "allowlist_properties", keys: ["value_cents", "email_sha256"] },
            ],
          },
        },
      },
    });
    assert.equal(webhookDest.status, 201, webhookDest.text);

    // (c) Create a marketing-category destination to verify GPC caps marketing -> analytics and blocks delivery.
    const marketingDest = await app.call("POST", destRoot, {
      admin: true,
      body: {
        type: "webhook",
        name: "Marketing Hook",
        enabled: true,
        consent_category: "marketing",
        credential_ref: "trws",
        config: {
          url: "https://hooks.example.com/marketing",
          mode: "single",
          transform: {
            version: "archway.transform/1",
            ops: [{ op: "set", target: "properties.tag", value: "ads" }],
          },
        },
      },
    });
    assert.equal(marketingDest.status, 201, marketingDest.text);

    // Create a Discord destination to verify end-to-end delivery and mention escaping through the worker.
    const discordDest = await app.call("POST", destRoot, {
      admin: true,
      body: {
        type: "discord",
        name: "Growth Discord",
        enabled: true,
        credential_ref: "trws",
        config: {
          titlePrefix: "[Growth]",
          includeProperties: ["value_cents"],
          transform: {
            version: "archway.transform/1",
            ops: [
              { op: "drop_event", reason: "internal_noise", when: "properties.internal == true" },
              { op: "rename_event", to: "sign_up", when: 'event_name == "signup_completed"' },
              { op: "rename", from: "properties.value_minor", target: "properties.value_cents" },
            ],
          },
        },
      },
    });
    assert.equal(discordDest.status, 201, discordDest.text);

    const batch = await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: [
          {
            event_id: "evt_shape_keep_1",
            event_name: "signup_completed",
            occurred_at: "2026-12-23T11:58:00Z",
            identity: { instance_id: "iid_1", user_id: "usr_1" },
            traits: { email: "Buyer@Example.COM" },
            consent: { scope: "marketing" },
            properties: { value_minor: 7500, debug_junk: "@everyone <@123>" },
          },
          {
            event_id: "evt_shape_drop_1",
            event_name: "signup_completed",
            occurred_at: "2026-12-23T11:58:30Z",
            identity: { instance_id: "iid_2" },
            consent: { scope: "marketing" },
            properties: { internal: true, value_minor: 100 },
          },
          {
            event_id: "evt_shape_gpc_1",
            event_name: "signup_completed",
            occurred_at: "2026-12-23T11:59:00Z",
            identity: { instance_id: "iid_3", user_id: "usr_3" },
            traits: { email: "gpc@example.com" },
            context: { click_ids: { gclid: "gclid_must_strip", ga: "GA1.1.9.9" } },
            consent: { scope: "marketing", gpc: true },
            properties: { value_minor: 2500 },
          },
        ],
      },
    });
    assert.equal(batch.status, 202, batch.text);
    assert.equal(batch.json.accepted, 3);
    // GPC event is blocked at routing time for the marketing-category destination.
    assert.equal(batch.json.results[2].routed[marketingDest.json.id], "blocked_consent");

    const cycle1 = await runWorkerOnce(app.deps);
    assert.ok(cycle1.delivered >= 4);
    assert.ok(cycle1.skipped >= 2);
    // Second cycle claims zero rows: dropped events never enter a retry loop.
    const cycle2 = await runWorkerOnce(app.deps);
    assert.equal(cycle2.claimed, 0);

    // Verify dropped row status is cleanly `skipped` with attempts = 1 (no retries).
    const [droppedRow] = await app.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.destinationId, webhookDest.json.id), eq(deliveries.eventId, "evt_shape_drop_1")));
    assert.equal(droppedRow?.status, "skipped");
    assert.equal(droppedRow?.attempts, 1);

    // Verify Shaped Hook received the transformed event for evt_shape_keep_1 and never received evt_shape_drop_1.
    const shapedReqs = app.vendor.requests.filter((r) => r.url === "https://hooks.example.com/shaped");
    assert.equal(shapedReqs.length, 2);
    const keepBody = shapedReqs
      .map((r) => JSON.parse(r.body) as { event: { event_id: string; event_name: string; properties: Record<string, unknown>; context: { click_ids: Record<string, unknown> } } })
      .find((b) => b.event.event_id === "evt_shape_keep_1");
    assert.ok(keepBody);
    assert.equal(keepBody.event.event_name, "sign_up");
    assert.deepEqual(keepBody.event.properties, {
      value_cents: 7500,
      email_sha256: createHash("sha256").update("buyer@example.com").digest("hex"),
    });

    // Verify GPC event had gclid stripped even after transform on the analytics destination.
    const gpcBody = shapedReqs
      .map((r) => JSON.parse(r.body) as { event: { event_id: string; context: { click_ids: Record<string, unknown> } } })
      .find((b) => b.event.event_id === "evt_shape_gpc_1");
    assert.ok(gpcBody);
    assert.deepEqual(gpcBody.event.context.click_ids, { ga: "GA1.1.9.9" });

    // Verify Marketing Hook NEVER received the GPC event.
    const marketingReqs = app.vendor.requests.filter((r) => r.url === "https://hooks.example.com/marketing");
    assert.equal(marketingReqs.some((r) => r.body.includes("evt_shape_gpc_1")), false);

    // Verify Discord received shaped embed with ?wait=true, allowed_mentions: { parse: [] }, and no raw email (selected by event_id independent of claim order).
    const discordReqs = app.vendor.requests.filter((r) => r.url === `${DISCORD_WEBHOOK_URL}?wait=true`);
    assert.equal(discordReqs.length, 2);
    const discordKeepReq = discordReqs.find((r) => r.body.includes("evt_shape_keep_1"));
    assert.ok(discordKeepReq, "expected Discord request for evt_shape_keep_1");
    const discordKeep = JSON.parse(discordKeepReq.body) as {
      allowed_mentions: { parse: string[] };
      embeds: Array<{ title: string; fields: Array<{ name: string; value: string }> }>;
    };
    assert.deepEqual(discordKeep.allowed_mentions, { parse: [] });
    assert.equal(discordKeep.embeds[0]?.title, "[Growth] sign_up");
    assert.equal(discordKeepReq.body.includes("Buyer@Example.COM"), false);

    // Verify worker consent re-gate blocks delivery if destination consent_category is tightened after queueing,
    // and preserves maybe_delivered for a reclaimed row whose earlier send already started.
    await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: [
          {
            event_id: "evt_tightened_1",
            event_name: "signup_completed",
            occurred_at: "2026-12-23T11:59:30Z",
            identity: { instance_id: "iid_4" },
            consent: { scope: "analytics" },
            properties: { value_minor: 500 },
          },
          {
            event_id: "evt_tightened_started_1",
            event_name: "signup_completed",
            occurred_at: "2026-12-23T11:59:40Z",
            identity: { instance_id: "iid_5" },
            consent: { scope: "analytics" },
            properties: { value_minor: 600 },
          },
        ],
      },
    });
    await app.db
      .update(deliveries)
      .set({ sendStartedAt: new Date("2026-12-23T11:59:45Z") })
      .where(and(eq(deliveries.destinationId, webhookDest.json.id), eq(deliveries.eventId, "evt_tightened_started_1")));
    await app.db
      .update(destinations)
      .set({ consentCategory: "marketing" })
      .where(eq(destinations.id, webhookDest.json.id));
    await runWorkerOnce(app.deps);
    const [tightenedRow] = await app.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.destinationId, webhookDest.json.id), eq(deliveries.eventId, "evt_tightened_1")));
    assert.equal(tightenedRow?.status, "blocked_consent");
    const [startedRow] = await app.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.destinationId, webhookDest.json.id), eq(deliveries.eventId, "evt_tightened_started_1")));
    assert.equal(startedRow?.status, "maybe_delivered");

    // Verify reclaimed row with sendStartedAt stays maybe_delivered on transform drop_event.
    await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: [
          {
            event_id: "evt_drop_started_1",
            event_name: "signup_completed",
            occurred_at: "2026-12-23T11:59:45Z",
            identity: { instance_id: "iid_drop_started" },
            consent: { scope: "marketing" },
            properties: { internal: true },
          },
        ],
      },
    });
    await app.db
      .update(deliveries)
      .set({ sendStartedAt: new Date("2026-12-23T11:59:46Z") })
      .where(and(eq(deliveries.destinationId, webhookDest.json.id), eq(deliveries.eventId, "evt_drop_started_1")));
    await runWorkerOnce(app.deps);
    const [dropStartedRow] = await app.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.destinationId, webhookDest.json.id), eq(deliveries.eventId, "evt_drop_started_1")));
    assert.equal(dropStartedRow?.status, "maybe_delivered");
  });

  it("blocks queued events against later marketing withdrawals when destination consent_category is tightened", async (ctx) => {
    const app = await createTestApp({
      adapters: { webhook: webhookAdapter },
      credentials: fixtureCredentials({
        CONNECTIONS_WDWS_WEBHOOK_SIGNING_SECRET: "whsec_wd_test_secret_123456",
      }),
      now: () => NOW,
    });
    ctx.after(() => app.drop());
    app.vendor.respond = () => ({ status: 200, body: { ok: true } });

    const ws = await seedWorkspace(app, { slug: "wdws", scope: "marketing" });
    const destRes = await app.call("POST", `/admin/v1/workspaces/${ws.slug}/destinations`, {
      admin: true,
      body: {
        type: "webhook",
        name: "Analytics Then Marketing",
        enabled: true,
        credential_ref: "wdws",
        config: { url: "https://hooks.example.com/wd", mode: "single" },
      },
    });
    assert.equal(destRes.status, 201, destRes.text);

    // Event arrives with marketing consent and queues for the analytics destination.
    await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: [
          {
            event_id: "evt_before_withdraw_1",
            event_name: "signup_completed",
            occurred_at: "2026-12-23T11:50:00Z",
            identity: { instance_id: "iid_wd_1", user_id: "usr_wd_1" },
            consent: { scope: "marketing" },
          },
        ],
      },
    });

    // Person withdraws marketing consent (stays at analytics), so the analytics destination keeps the row pending.
    await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: [
          {
            event_id: "evt_withdraw_marketing_1",
            type: "consent",
            event_name: "consent_updated",
            occurred_at: "2026-12-23T11:55:00Z",
            identity: { instance_id: "iid_wd_1", user_id: "usr_wd_1" },
            consent: { scope: "analytics" },
          },
        ],
      },
    });

    // Operator later tightens destination to marketing before the worker runs.
    await app.db
      .update(destinations)
      .set({ consentCategory: "marketing" })
      .where(eq(destinations.id, destRes.json.id));

    await runWorkerOnce(app.deps);
    assert.equal(app.vendor.requests.length, 0);
    const [blockedRow] = await app.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.destinationId, destRes.json.id), eq(deliveries.eventId, "evt_before_withdraw_1")));
    assert.equal(blockedRow?.status, "blocked_consent");
    assert.match(blockedRow?.lastError ?? "", /^consent withdrawn: needs marketing/);
  });

  it("rechecks consent_category atomically in markSending and hands rows back without sending when tightened mid-cycle", async (ctx) => {
    let tightenOnCredRead: (() => Promise<void>) | undefined;
    const baseCreds = fixtureCredentials({
      CONNECTIONS_RACEWS_WEBHOOK_SIGNING_SECRET: "whsec_race_test_secret_123456",
    });
    const app = await createTestApp({
      adapters: { webhook: webhookAdapter },
      credentials: {
        async get(req) {
          const creds = await baseCreds.get(req);
          if (tightenOnCredRead) {
            const fn = tightenOnCredRead;
            tightenOnCredRead = undefined;
            await fn();
          }
          return creds;
        },
      },
      now: () => NOW,
    });
    ctx.after(() => app.drop());
    app.vendor.respond = () => ({ status: 200, body: { ok: true } });

    const ws = await seedWorkspace(app, { slug: "racews", scope: "analytics" });
    const destRes = await app.call("POST", `/admin/v1/workspaces/${ws.slug}/destinations`, {
      admin: true,
      body: {
        type: "webhook",
        name: "Race Hook",
        enabled: true,
        credential_ref: "racews",
        config: { url: "https://hooks.example.com/race", mode: "single" },
      },
    });
    assert.equal(destRes.status, 201, destRes.text);

    const ingestRes = await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: [
          {
            event_id: "evt_midcycle_tighten_1",
            event_name: "signup_completed",
            occurred_at: "2026-12-23T11:59:50Z",
            identity: { instance_id: "iid_race" },
            consent: { scope: "analytics" },
          },
        ],
      },
    });
    assert.equal(ingestRes.status, 202, ingestRes.text);

    // Simulate operator tightening consent_category to marketing after claim() loaded the destination snapshot, right before markSending().
    tightenOnCredRead = async () => {
      await app.db
        .update(destinations)
        .set({ consentCategory: "marketing" })
        .where(eq(destinations.id, destRes.json.id));
    };

    const r1 = await runWorkerOnce(app.deps);
    assert.equal(r1.delivered, 0);
    assert.equal(r1.deferred, 1);
    assert.equal(app.vendor.requests.length, 0);

    const [afterHandBack] = await app.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.destinationId, destRes.json.id), eq(deliveries.eventId, "evt_midcycle_tighten_1")));
    assert.equal(afterHandBack?.status, "pending");
    assert.equal(afterHandBack?.sendStartedAt, null);

    // Next cycle reloads the tightened destination consent_category and blocks without sending.
    const r2 = await runWorkerOnce(app.deps);
    assert.equal(r2.delivered, 0);
    assert.equal(app.vendor.requests.length, 0);
    const [afterBlock] = await app.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.destinationId, destRes.json.id), eq(deliveries.eventId, "evt_midcycle_tighten_1")));
    assert.equal(afterBlock?.status, "blocked_consent");
  });

  it("uses per-scope withdrawal timestamps from consent_withdrawal_times and caps delivered consent to analytics", async (ctx) => {
    const app = await createTestApp({
      adapters: { webhook: webhookAdapter },
      credentials: fixtureCredentials({
        CONNECTIONS_TSWS_WEBHOOK_SIGNING_SECRET: "whsec_ts_test_secret_123456",
      }),
      now: () => NOW,
    });
    ctx.after(() => app.drop());
    app.vendor.respond = () => ({ status: 200, body: { ok: true } });

    const ws = await seedWorkspace(app, { slug: "tsws", scope: "marketing" });
    const destRes = await app.call("POST", `/admin/v1/workspaces/${ws.slug}/destinations`, {
      admin: true,
      body: {
        type: "webhook",
        name: "Per-Scope Hook",
        enabled: true,
        credential_ref: "tsws",
        config: {
          url: "https://hooks.example.com/per-scope",
          mode: "single",
          transform: {
            version: "archway.transform/1",
            ops: [{ op: "set", target: "properties.shaped", value: true }],
          },
        },
      },
    });
    assert.equal(destRes.status, 201, destRes.text);

    // 10:00 denial, followed by an 11:00 marketing event (after the denial, without analytics_storage), followed by a 11:55 reduction to analytics.
    // The 10:00 denial does NOT cover the 11:00 event; only the 11:55 analytics withdrawal does.
    await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: [
          {
            event_id: "evt_deny_1000",
            type: "consent",
            event_name: "consent_updated",
            occurred_at: "2026-12-23T10:00:00Z",
            identity: { instance_id: "iid_ts_1", user_id: "usr_ts_1" },
            consent: { scope: "denied" },
          },
        ],
      },
    });
    await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: [
          {
            event_id: "evt_marketing_1100",
            event_name: "signup_completed",
            occurred_at: "2026-12-23T11:00:00Z",
            identity: { instance_id: "iid_ts_1", user_id: "usr_ts_1" },
            context: { click_ids: { gclid: "gclid_must_be_stripped", ga: "GA1.1.7.8" } },
            consent: { scope: "marketing" },
          },
        ],
      },
    });
    await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: [
          {
            event_id: "evt_analytics_1200",
            type: "consent",
            event_name: "consent_updated",
            occurred_at: "2026-12-23T11:55:00Z",
            identity: { instance_id: "iid_ts_1", user_id: "usr_ts_1" },
            consent: { scope: "analytics" },
          },
        ],
      },
    });

    const r = await runWorkerOnce(app.deps);
    assert.ok(r.delivered >= 1);
    const req = app.vendor.requests
      .map((entry) => JSON.parse(entry.body) as { event: { event_id: string; consent_scope: string; context: { click_ids: Record<string, unknown> } } })
      .find((entry) => entry.event.event_id === "evt_marketing_1100");
    assert.ok(req, "11:00 event must still be delivered to analytics destination under 11:55 analytics withdrawal");
    assert.equal(req.event.consent_scope, "analytics");
    assert.deepEqual(req.event.context.click_ids, { ga: "GA1.1.7.8" });

    // Verify /test-send translates a malformed stored transform to 422 invalid_transform (not 200 skipped).
    await app.db
      .update(destinations)
      .set({
        config: {
          url: "https://hooks.example.com/per-scope",
          mode: "single",
          transform: { version: "archway.transform/999", ops: [] },
        },
      })
      .where(eq(destinations.id, destRes.json.id));
    const testSendBad = await app.call("POST", `/admin/v1/workspaces/${ws.slug}/destinations/${destRes.json.id}/test-send`, {
      admin: true,
      body: {
        event: {
          event_id: "evt_testsend_bad_tr",
          event_name: "signup_completed",
          occurred_at: "2026-12-23T11:59:00Z",
          identity: { instance_id: "iid_ts_bad" },
          consent: { scope: "marketing" },
        },
      },
    });
    assert.equal(testSendBad.status, 422, testSendBad.text);
    assert.equal(testSendBad.json.error, "invalid_transform");
  });

  it("rechecks withdrawals under shared person locks in markSending and hands back stale-consent rows without sending", async (ctx) => {
    const app = await createTestApp({
      adapters: { webhook: webhookAdapter },
      credentials: fixtureCredentials({
        CONNECTIONS_WDRACE_WEBHOOK_SIGNING_SECRET: "whsec_wdrace_test_secret_123456",
      }),
      now: () => NOW,
    });
    ctx.after(() => app.drop());
    app.vendor.respond = () => ({ status: 200, body: { ok: true } });

    const ws = await seedWorkspace(app, { slug: "wdrace", scope: "marketing" });
    const destRes = await app.call("POST", `/admin/v1/workspaces/${ws.slug}/destinations`, {
      admin: true,
      body: {
        type: "webhook",
        name: "Withdrawal Race Hook",
        enabled: true,
        credential_ref: "wdrace",
        config: { url: "https://hooks.example.com/wdrace", mode: "single" },
      },
    });
    assert.equal(destRes.status, 201, destRes.text);

    // Queue two symmetric marketing events in one cycle (defaultConcurrency = 1, single mode -> Wave 0 then Wave 1, both mapped before Wave 0 sends).
    // Withdraw whichever event did NOT send first so the test is completely independent of PostgreSQL claim return order.
    const candidates = [
      { eventId: "evt_wdrace_a", instanceId: "iid_wdrace_a", userId: "usr_wdrace_a", ga: "GA1.1.5.1" },
      { eventId: "evt_wdrace_b", instanceId: "iid_wdrace_b", userId: "usr_wdrace_b", ga: "GA1.1.5.2" },
    ] as const;
    const ingestRes = await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: candidates.map((c, idx) => ({
          event_id: c.eventId,
          event_name: "signup_completed",
          occurred_at: `2026-12-23T11:5${idx}:00Z`,
          identity: { instance_id: c.instanceId, user_id: c.userId },
          context: { click_ids: { gclid: `gclid_stale_${idx}`, ga: c.ga } },
          consent: {
            scope: "marketing",
            analytics_storage: "granted",
            ad_storage: "granted",
            ad_user_data: "granted",
            ad_personalization: "granted",
          },
        })),
      },
    });
    assert.equal(ingestRes.status, 202, ingestRes.text);

    // While Wave 0 is in flight (after both rows were mapped with marketing consent and before Wave 1 calls markSending),
    // identify which event sent first and record a marketing -> analytics withdrawal for the other event's person.
    let deferredCandidate: (typeof candidates)[number] | undefined;
    const baseFetch = app.deps.fetch;
    const racingDeps = {
      ...app.deps,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const res = await baseFetch(input, init);
        if (!deferredCandidate) {
          const sentBody = typeof init?.body === "string" ? init.body : "";
          const sentEventId = (JSON.parse(sentBody) as { event: { event_id: string } }).event.event_id;
          deferredCandidate = candidates.find((c) => c.eventId !== sentEventId);
          assert.ok(deferredCandidate, `unexpected Wave 0 event_id: ${sentEventId}`);
          const wd = await app.call("POST", "/v1/b", {
            key: ws.writeKey,
            body: {
              events: [
                {
                  event_id: "evt_wdrace_withdraw",
                  type: "consent",
                  event_name: "consent_updated",
                  occurred_at: "2026-12-23T11:55:00Z",
                  identity: { instance_id: deferredCandidate.instanceId, user_id: deferredCandidate.userId },
                  consent: { scope: "analytics" },
                },
              ],
            },
          });
          assert.equal(wd.status, 202, wd.text);
        }
        return res;
      }) as typeof fetch,
    };

    // Wave 0 delivers; Wave 1's markSending detects the stale consent, atomically releases the row back to pending without stamping send_started_at, and sends nothing for Wave 1.
    const r1 = await runWorkerOnce(racingDeps, { limit: 2, defaultConcurrency: 1 });
    assert.equal(r1.delivered, 1);
    assert.equal(r1.deferred, 1);
    assert.ok(deferredCandidate);
    const wave1ReqsAfterCycle1 = app.vendor.requests.filter((entry) => entry.body.includes(deferredCandidate!.eventId));
    assert.equal(wave1ReqsAfterCycle1.length, 0);

    const [afterHandBack] = await app.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.destinationId, destRes.json.id), eq(deliveries.eventId, deferredCandidate.eventId)));
    assert.equal(afterHandBack?.status, "pending");
    assert.equal(afterHandBack?.sendStartedAt, null);

    // Next cycle re-evaluates the deferred event under the analytics withdrawal, caps consent_scope to analytics, strips gclid, and delivers safely.
    const r2 = await runWorkerOnce(app.deps);
    assert.ok(r2.delivered >= 1);
    const wave1Body = app.vendor.requests
      .map((entry) => JSON.parse(entry.body) as { event: { event_id: string; consent_scope: string; context: { click_ids: Record<string, unknown> } } })
      .find((entry) => entry.event.event_id === deferredCandidate!.eventId);
    assert.ok(wave1Body);
    assert.equal(wave1Body.event.consent_scope, "analytics");
    assert.deepEqual(wave1Body.event.context.click_ids, { ga: deferredCandidate.ga });
  });

  it("applies legacy bare 10-digit phone withdrawals in claim and markSending, caps GPC for GA4, and clears retry send markers", async (ctx) => {
    const fastDiscord = { ...discordAdapter, limits: { maxBatchSize: 1, requestsPerSecond: 10 } };
    const app = await createTestApp({
      adapters: { webhook: webhookAdapter, ga4: ga4Adapter, discord: fastDiscord },
      credentials: fixtureCredentials({
        CONNECTIONS_LPH_WEBHOOK_SIGNING_SECRET: "whsec_lph_test_secret_123456",
        CONNECTIONS_LPH_GA4_API_SECRET: "ga4_lph_secret_123456",
        CONNECTIONS_LPH_DISCORD_WEBHOOK_URL: DISCORD_WEBHOOK_URL,
      }),
      now: () => NOW,
    });
    ctx.after(() => app.drop());
    app.vendor.respond = () => ({ status: 200, body: { ok: true } });

    const ws = await seedWorkspace(app, { slug: "lph", scope: "marketing" });
    const hookDest = await app.call("POST", `/admin/v1/workspaces/${ws.slug}/destinations`, {
      admin: true,
      body: {
        type: "webhook",
        name: "Legacy Phone Hook",
        enabled: true,
        credential_ref: "lph",
        config: { url: "https://hooks.example.com/lph", mode: "single" },
      },
    });
    assert.equal(hookDest.status, 201, hookDest.text);

    const ga4Dest = await app.call("POST", `/admin/v1/workspaces/${ws.slug}/destinations`, {
      admin: true,
      body: {
        type: "ga4",
        name: "GPC & Legacy Phone GA4",
        enabled: true,
        credential_ref: "lph",
        config: { measurementId: "G-LPH12345", includeUserData: true },
      },
    });
    assert.equal(ga4Dest.status, 201, ga4Dest.text);

    const discordDest = await app.call("POST", `/admin/v1/workspaces/${ws.slug}/destinations`, {
      admin: true,
      body: {
        type: "discord",
        name: "Retry Marker Discord",
        enabled: true,
        credential_ref: "lph",
        config: { titlePrefix: "[Alert]" },
      },
    });
    assert.equal(discordDest.status, 201, discordDest.text);

    // 1. Ingest a marketing event carrying canonical phone "+1 (555) 123-4567" and a GPC marketing event with explicit ad grants.
    const ingest = await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: [
          {
            event_id: "evt_lph_claim_1",
            event_name: "sign_up",
            occurred_at: "2026-12-23T11:30:00Z",
            identity: { instance_id: "iid_lph_1", user_id: "usr_lph_1" },
            traits: { email: "lph@example.com", phone: "+1 (555) 123-4567" },
            context: { click_ids: { gclid: "gclid_lph_strip", ga: "GA1.1.10.20" } },
            consent: {
              scope: "marketing",
              analytics_storage: "granted",
              ad_storage: "granted",
              ad_user_data: "granted",
              ad_personalization: "granted",
            },
          },
          {
            event_id: "evt_lph_bom_1",
            event_name: "sign_up",
            occurred_at: "2026-12-23T11:30:30Z",
            identity: { instance_id: "iid_lph_bom", user_id: "usr_lph_bom" },
            traits: { email: "bom@example.com", phone: "\ufeff+00442079460958" },
            context: { click_ids: { gclid: "gclid_bom_strip", ga: "GA1.1.50.60" } },
            consent: {
              scope: "marketing",
              analytics_storage: "granted",
              ad_storage: "granted",
              ad_user_data: "granted",
              ad_personalization: "granted",
            },
          },
          {
            event_id: "evt_lph_gpc_1",
            event_name: "sign_up",
            occurred_at: "2026-12-23T11:31:00Z",
            identity: { instance_id: "iid_lph_gpc", user_id: "usr_lph_gpc" },
            traits: { email: "gpc-ga4@example.com", phone: "+1 (555) 999-0000" },
            context: { click_ids: { gclid: "gclid_gpc_strip", ga: "GA1.1.30.40" } },
            consent: {
              scope: "marketing",
              gpc: true,
              analytics_storage: "granted",
              ad_storage: "granted",
              ad_user_data: "granted",
              ad_personalization: "granted",
            },
          },
        ],
      },
    });
    assert.equal(ingest.status, 202, ingest.text);

    // Record analytics-only withdrawals under legacy bare 10-digit hash AND the BOM-prefixed +00... hash
    // (which diverges if SQL fails to strip leading U+FEFF before checking "+").
    const legacyPhoneKey = `ph:${createHash("sha256").update("5551234567", "utf8").digest("hex")}`;
    const legacyBomPhoneKey = `ph:${createHash("sha256").update("0000442079460958", "utf8").digest("hex")}`;
    await app.db.execute(sql`
      INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at)
      VALUES
        (${ws.workspaceId}::uuid, ${legacyPhoneKey}, 'analytics', '2026-12-23T11:45:00Z'),
        (${ws.workspaceId}::uuid, ${legacyBomPhoneKey}, 'analytics', '2026-12-23T11:45:00Z')
    `);

    const r1 = await runWorkerOnce(app.deps);
    assert.equal(r1.deferred, 0, "claim() and markSendingSubWave() must derive identical legacy phone keys including U+FEFF BOM prefix");
    assert.ok(r1.delivered >= 6);

    const bomHook = app.vendor.requests
      .filter((req) => req.url === "https://hooks.example.com/lph")
      .map((req) => JSON.parse(req.body) as { event: { event_id: string; consent_scope: string; context: { click_ids: Record<string, unknown> } } })
      .find((entry) => entry.event.event_id === "evt_lph_bom_1");
    assert.ok(bomHook, "expected webhook delivery for BOM-prefixed phone event");
    assert.equal(bomHook.event.consent_scope, "analytics");
    assert.deepEqual(bomHook.event.context.click_ids, { ga: "GA1.1.50.60" });

    // Webhook must see consent_scope = analytics and stripped gclid for the legacy-phone event.
    const lphHook = app.vendor.requests
      .filter((req) => req.url === "https://hooks.example.com/lph")
      .map((req) => JSON.parse(req.body) as { event: { event_id: string; consent_scope: string; context: { click_ids: Record<string, unknown> } } })
      .find((entry) => entry.event.event_id === "evt_lph_claim_1");
    assert.ok(lphHook);
    assert.equal(lphHook.event.consent_scope, "analytics");
    assert.deepEqual(lphHook.event.context.click_ids, { ga: "GA1.1.10.20" });

    // GA4 must deny ad consent and omit hashed user_data for BOTH the legacy-phone-withdrawn event AND the GPC event.
    const ga4Payloads = app.vendor.requests
      .filter((req) => req.url.startsWith("https://www.google-analytics.com/mp/collect"))
      .map((req) => JSON.parse(req.body) as { client_id: string; consent?: Record<string, string>; user_data?: unknown });
    const lphGa4 = ga4Payloads.find((p) => p.client_id === "10.20");
    assert.ok(lphGa4, "expected GA4 payload for legacy-phone event");
    assert.deepEqual(lphGa4.consent, { ad_user_data: "DENIED", ad_personalization: "DENIED" });
    assert.equal(lphGa4.user_data, undefined);

    const gpcGa4 = ga4Payloads.find((p) => p.client_id === "30.40");
    assert.ok(gpcGa4, "expected GA4 payload for GPC event");
    assert.deepEqual(gpcGa4.consent, { ad_user_data: "DENIED", ad_personalization: "DENIED" });
    assert.equal(gpcGa4.user_data, undefined);

    // 2. Simulate lost commit response on markSendingSubWave attempt 1 followed by a legacy-phone denial before retry:
    //    attempt 2 must clear this sub-wave's marker before retrying so Discord never becomes maybe_delivered.
    await app.db.update(destinations).set({ enabled: false }).where(eq(destinations.id, hookDest.json.id));
    await app.db.update(destinations).set({ enabled: false }).where(eq(destinations.id, ga4Dest.json.id));
    app.vendor.requests.length = 0;

    const retryEvtRes = await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: [
          {
            event_id: "evt_discord_lost_commit_1",
            event_name: "signup_completed",
            occurred_at: "2026-12-23T11:50:00Z",
            identity: { instance_id: "iid_lost_commit_1" },
            traits: { phone: "+1 (555) 777-8888" },
            consent: { scope: "marketing" },
          },
        ],
      },
    });
    assert.equal(retryEvtRes.status, 202, retryEvtRes.text);

    const legacyRetryPhoneKey = `ph:${createHash("sha256").update("5557778888", "utf8").digest("hex")}`;
    let simulatedLostCommit = false;
    const baseDb = app.deps.db;
    const flakyDb = new Proxy(baseDb, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof baseDb.transaction>) => {
            const out = await target.transaction(...args);
            if (!simulatedLostCommit) {
              const [markedRow] = await app.db
                .select({ sendStartedAt: deliveries.sendStartedAt })
                .from(deliveries)
                .where(and(eq(deliveries.destinationId, discordDest.json.id), eq(deliveries.eventId, "evt_discord_lost_commit_1")));
              if (markedRow?.sendStartedAt) {
                simulatedLostCommit = true;
                await app.db.execute(sql`
                  INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at)
                  VALUES (${ws.workspaceId}::uuid, ${legacyRetryPhoneKey}, 'denied', '2026-12-23T11:55:00Z')
                `);
                throw Object.assign(new Error("connection reset after commit"), { code: "ECONNRESET" });
              }
            }
            return out;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const flakyCycle = await runWorkerOnce({ ...app.deps, db: flakyDb });
    assert.equal(simulatedLostCommit, true);
    assert.equal(flakyCycle.delivered, 0);
    assert.equal(flakyCycle.deferred, 1);
    assert.equal(app.vendor.requests.length, 0);

    const [afterRetryRelease] = await app.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.destinationId, discordDest.json.id), eq(deliveries.eventId, "evt_discord_lost_commit_1")));
    assert.equal(afterRetryRelease?.status, "pending");
    assert.equal(afterRetryRelease?.sendStartedAt, null, "retry must clear sub-wave send_started_at before releasing stale row");

    const nextCycle = await runWorkerOnce(app.deps);
    assert.equal(nextCycle.maybe_delivered, 0);
    assert.equal(app.vendor.requests.length, 0);
    const [finalRow] = await app.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.destinationId, discordDest.json.id), eq(deliveries.eventId, "evt_discord_lost_commit_1")));
    assert.equal(finalRow?.status, "blocked_consent");

    // 3. Shutdown abort during markSendingSubWave must not start HTTP requests and must clear this sub-wave's send marker before handing back.
    const abortEvtRes = await app.call("POST", "/v1/b", {
      key: ws.writeKey,
      body: {
        events: [
          {
            event_id: "evt_discord_abort_mark_1",
            event_name: "signup_completed",
            occurred_at: "2026-12-23T11:51:00Z",
            identity: { instance_id: "iid_abort_mark_1" },
            consent: { scope: "marketing" },
          },
        ],
      },
    });
    assert.equal(abortEvtRes.status, 202, abortEvtRes.text);

    const ac = new AbortController();
    let abortedAfterMark = false;
    const abortingDb = new Proxy(baseDb, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof baseDb.transaction>) => {
            const out = await target.transaction(...args);
            if (!abortedAfterMark) {
              const [markedRow] = await app.db
                .select({ sendStartedAt: deliveries.sendStartedAt })
                .from(deliveries)
                .where(and(eq(deliveries.destinationId, discordDest.json.id), eq(deliveries.eventId, "evt_discord_abort_mark_1")));
              if (markedRow?.sendStartedAt) {
                abortedAfterMark = true;
                ac.abort();
              }
            }
            return out;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const abortedCycle = await runWorkerOnce({ ...app.deps, db: abortingDb }, { signal: ac.signal });
    assert.equal(abortedAfterMark, true);
    assert.equal(abortedCycle.delivered, 0);
    assert.equal(abortedCycle.deferred, 1);
    assert.equal(app.vendor.requests.length, 0);

    const [afterAbortRow] = await app.db
      .select()
      .from(deliveries)
      .where(and(eq(deliveries.destinationId, discordDest.json.id), eq(deliveries.eventId, "evt_discord_abort_mark_1")));
    assert.equal(afterAbortRow?.status, "pending");
    assert.equal(afterAbortRow?.sendStartedAt, null);

    // Next normal cycle delivers Discord cleanly (never maybe_delivered) once next_attempt_at is reached.
    await app.db
      .update(deliveries)
      .set({ nextAttemptAt: NOW })
      .where(and(eq(deliveries.destinationId, discordDest.json.id), eq(deliveries.eventId, "evt_discord_abort_mark_1")));
    const resumedCycle = await runWorkerOnce(app.deps);
    assert.equal(resumedCycle.delivered, 1);
    assert.equal(resumedCycle.maybe_delivered, 0);
    assert.equal(app.vendor.requests.length, 1);
  });
});
