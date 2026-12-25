// The seven commerce and lead-ad source connectors, end to end through the real app on PostgreSQL 18: provision a source over the admin API,
// deliver signed webhooks to the public route, and read the stored canonical events.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const EMAIL = "ada.lovelace@example.com";
const PHONE = "+14155550123";
const secret = (name: string) => `whsec_${name}_commerce_lead_secret_0123456789`;
const iso = (secAgo: number) => new Date(Date.now() - secAgo * 1000).toISOString();
const sec = (secAgo: number) => Math.floor(Date.now() / 1000) - secAgo;
const hmac = (body: string, enc: "hex" | "base64", key: string) => createHmac("sha256", key).update(body).digest(enc);

type Stored = { event_name: string; consent_scope: string; payload: { traits: Record<string, unknown>; properties: Record<string, unknown>; identity: { user_id: string | null } } };

describe("commerce and lead-ad source connectors, end to end", () => {
  let t: TestApp;
  let ws: Awaited<ReturnType<typeof seedWorkspace>>;
  const sources = new Map<string, { id: string; secret: string }>();
  const kinds = ["skio", "loop_subscriptions", "okendo", "yotpo", "smile_loyalty", "meta_lead_ads", "tiktok_lead_ads"] as const;
  const path = (provider: string, id = sources.get(provider)!.id) => `/v1/sources/connectors/${provider}/${id}/webhook`;
  const stored = async (key: string): Promise<Stored | undefined> =>
    (await t.db.execute<Stored>(sql`SELECT event_name, consent_scope, payload FROM events WHERE workspace_id = ${ws.workspaceId}::uuid AND event_id = ${key}`)).rows[0];
  const post = (provider: string, raw: string, headers: Record<string, string>) => t.call("POST", path(provider), { raw, headers });

  before(async () => {
    t = await createTestApp();
    ws = await seedWorkspace(t, { slug: "leadcomm", scope: "marketing" });
    for (const kind of kinds) {
      const hmacSecret = secret(kind);
      const res = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources`, { admin: true, body: { kind: `connector_${kind}`, name: `${kind}-live`, default_consent_scope: "marketing", hmac_secret: hmacSecret } });
      assert.equal(res.status, 201, res.text);
      sources.set(kind, { id: res.json.id, secret: hmacSecret });
    }
  });
  after(async () => {
    await t.drop();
  });

  it("lists the seven specs in the admin catalog", async () => {
    const res = await t.call("GET", "/admin/v1/sources/connectors", { admin: true });
    const providers = (res.json.connectors as { provider: string }[]).map((c) => c.provider);
    for (const kind of kinds) assert.ok(providers.includes(kind), kind);
  });

  // The five envelope connectors: one signed event each, through to the stored canonical row.
  const envelopes = [
    { provider: "skio", header: "x-skio-hmac-sha256", enc: "hex" as const, eventName: "subscription_cancelled", body: () => ({ id: "skio_evt_1", type: "subscription.cancelled", createdAt: iso(10), data: { subscription: { id: "sub_77", status: "CANCELLED", currencyCode: "USD", total: "29.99", cancellationReason: "Too expensive", customer: { id: "cus_77", email: EMAIL } } } }), props: { subscription_id: "sub_77", reason: "Too expensive", currency: "USD", value_minor: 2999 } },
    { provider: "loop_subscriptions", header: "x-loop-signature", enc: "base64" as const, eventName: "subscription_charge_succeeded", body: () => ({ id: "loop_evt_1", topic: "charge/succeeded", createdAt: iso(10), data: { charge: { id: "ch_5", subscriptionId: "loop_9", total: "15.00", currency: "EUR" }, customer: { id: "lc_1", email: EMAIL } } }), props: { charge_id: "ch_5", subscription_id: "loop_9", currency: "EUR", value_minor: 1500 } },
    { provider: "okendo", header: "x-okendo-hmac-sha256", enc: "hex" as const, eventName: "review_published", body: () => ({ id: "ok_evt_1", type: "review.published", createdAt: iso(10), data: { review: { id: "rev_3", rating: 5, productId: "prod_1", title: "Loved it", reviewer: { id: "rv_1", email: EMAIL } } } }), props: { review_id: "rev_3", rating: 5, product_id: "prod_1" } },
    { provider: "yotpo", header: "x-yotpo-hmac-sha256", enc: "base64" as const, eventName: "loyalty_points_earned", body: () => ({ id: "yo_evt_1", topic: "points.earned", timestamp: sec(10), data: { customer: { id: "y_1", email: EMAIL }, pointsTransaction: { id: "pt_8", points: 120, actionType: "purchase" } } }), props: { transaction_id: "pt_8", points: 120, action: "purchase" } },
    { provider: "smile_loyalty", header: "x-smile-hmac-sha256", enc: "hex" as const, eventName: "loyalty_tier_changed", body: () => ({ id: "sm_evt_1", event: "vip.tier.changed", occurred_at: iso(10), data: { customer: { id: "s_1", email: EMAIL }, vip_tier: "Gold", previous_tier: "Silver" } }), props: { member_id: "s_1", tier: "Gold", previous_tier: "Silver" } },
  ];
  for (const e of envelopes) {
    it(`${e.provider}: accepts a signed delivery, stores the canonical event, and deduplicates a redelivery`, async () => {
      const raw = JSON.stringify(e.body());
      const headers = { [e.header]: hmac(raw, e.enc, sources.get(e.provider)!.secret) };
      const first = await post(e.provider, raw, headers);
      assert.equal(first.status, 202, first.text);
      assert.deepEqual([first.json.status, first.json.provider, first.json.events.length, first.json.events[0].event_name, first.json.events[0].status], ["accepted", e.provider, 1, e.eventName, "accepted"]);
      const row = await stored(first.json.events[0].idempotency_key);
      assert.ok(row, "stored");
      assert.equal(row.event_name, e.eventName);
      assert.equal(row.consent_scope, "marketing");
      assert.equal(row.payload.traits.email, EMAIL);
      assert.equal(row.payload.properties.provider, e.provider);
      for (const [k, v] of Object.entries(e.props)) assert.equal(row.payload.properties[k], v, k);
      assert.ok(row.payload.identity.user_id?.startsWith(`${e.provider}:${sources.get(e.provider)!.id}:`));
      assert.ok(!JSON.stringify(row.payload.properties).includes("@") && !JSON.stringify(row.payload.properties).includes("Loved it"));

      const again = await post(e.provider, raw, headers);
      assert.equal(again.status, 202);
      assert.equal(again.json.events[0].status, "deduplicated");
      assert.equal(again.json.events[0].idempotency_key, first.json.events[0].idempotency_key);
    });

    it(`${e.provider}: rejects a tampered body, a missing signature, a wrong secret and a stale delivery with 401`, async () => {
      const raw = JSON.stringify(e.body());
      const good = { [e.header]: hmac(raw, e.enc, sources.get(e.provider)!.secret) };
      assert.equal((await post(e.provider, raw.replace(/"id":"[^"]+"/, '"id":"tampered"'), good)).status, 401);
      assert.equal((await post(e.provider, raw, {})).status, 401);
      assert.equal((await post(e.provider, raw, { [e.header]: hmac(raw, e.enc, "another-secret-entirely") })).status, 401);
      const stale = JSON.stringify({ ...e.body(), createdAt: iso(600), created_at: iso(600), occurred_at: iso(600), timestamp: sec(600) });
      assert.equal((await post(e.provider, stale, { [e.header]: hmac(stale, e.enc, sources.get(e.provider)!.secret) })).status, 401);
    });
  }

  it("a connector's sealed secret does not open for another provider", async () => {
    const raw = JSON.stringify(envelopes[0]!.body());
    const res = await t.call("POST", path("okendo", sources.get("skio")!.id), { raw, headers: { "x-okendo-hmac-sha256": hmac(raw, "hex", sources.get("skio")!.secret) } });
    assert.equal(res.status, 401);
  });

  it("answers an unsupported topic with a 202 receipt that stores nothing", async () => {
    const raw = JSON.stringify({ id: "skio_evt_x", type: "customer.deleted", createdAt: iso(5), data: {} });
    const res = await post("skio", raw, { "x-skio-hmac-sha256": hmac(raw, "hex", sources.get("skio")!.secret) });
    assert.equal(res.status, 202);
    assert.deepEqual([res.json.status, res.json.received, res.json.ignored, res.json.events], ["ignored", 1, 1, []]);
  });

  describe("meta_lead_ads", () => {
    const headerFor = (raw: string, key = sources.get("meta_lead_ads")!.secret) => ({ "x-hub-signature-256": `sha256=${hmac(raw, "hex", key)}` });
    const lead = (leadgenId: string, fieldData?: unknown[]) => JSON.stringify({
      object: "page",
      entry: [{ id: "page_9", time: sec(10), changes: [{ field: "leadgen", value: { leadgen_id: leadgenId, form_id: "F9", page_id: "page_9", ad_id: "A9", adgroup_id: "G9", created_time: sec(15), ...(fieldData ? { field_data: fieldData } : {}) } }] }],
    });
    const answers = (...extra: { name: string; values: string[] }[]) => [{ name: "email", values: [EMAIL] }, { name: "phone_number", values: [PHONE] }, { name: "full_name", values: ["Ada Lovelace"] }, ...extra];
    const handshake = (query: Record<string, string>, id = sources.get("meta_lead_ads")!.id, provider = "meta_lead_ads") =>
      t.call("GET", `${path(provider, id)}?${new URLSearchParams(query)}`);

    it("completes the GET handshake: echoes the challenge as plain text for the right token", async () => {
      const res = await handshake({ "hub.mode": "subscribe", "hub.verify_token": sources.get("meta_lead_ads")!.secret, "hub.challenge": "1158201444" });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.text, "1158201444");
      assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    });

    it("refuses the handshake for a wrong token, a wrong mode, no token, a markup challenge and an unknown source", async () => {
      const ok = { "hub.mode": "subscribe", "hub.verify_token": sources.get("meta_lead_ads")!.secret, "hub.challenge": "42" };
      for (const bad of [
        { ...ok, "hub.verify_token": "wrong-token-value-0123456789" }, { ...ok, "hub.mode": "unsubscribe" }, { "hub.mode": "subscribe", "hub.challenge": "42" },
        { ...ok, "hub.challenge": "<script>alert(1)</script>" }, { ...ok, "hub.challenge": "" },
      ]) {
        const res = await handshake(bad);
        assert.equal(res.status, 401, JSON.stringify(bad));
        assert.deepEqual(res.json, { error: "unauthorized" });
      }
      assert.equal((await handshake(ok, "11111111-1111-4111-8111-111111111111")).status, 401);
      assert.equal((await handshake(ok, "not-a-uuid")).status, 401);
      // A source of another provider is not a Meta source, and only Meta has a handshake.
      assert.equal((await handshake({ ...ok, "hub.verify_token": sources.get("skio")!.secret }, sources.get("skio")!.id)).status, 401);
      assert.equal((await handshake(ok, sources.get("skio")!.id, "skio")).status, 404);
      assert.equal((await handshake(ok, sources.get("meta_lead_ads")!.id, "constructor")).status, 404);
    });

    it("verifies the handshake token separately from the app secret when the secret is `<app secret>::<token>`", async () => {
      const split = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources`, {
        admin: true, body: { kind: "connector_meta_lead_ads", name: "meta-split", default_consent_scope: "marketing", hmac_secret: "split_app_secret_value_0123::split_verify_token_value" },
      });
      assert.equal(split.status, 201, split.text);
      const q = (token: string) => ({ "hub.mode": "subscribe", "hub.verify_token": token, "hub.challenge": "777" });
      assert.equal((await handshake(q("split_verify_token_value"), split.json.id)).status, 200);
      assert.equal((await handshake(q("split_app_secret_value_0123"), split.json.id)).status, 401);
      const raw = lead("split_lead_1");
      assert.equal((await t.call("POST", path("meta_lead_ads", split.json.id), { raw, headers: { "x-hub-signature-256": `sha256=${hmac(raw, "hex", "split_app_secret_value_0123")}` } })).status, 202);
    });

    it("stores a lead with explicit email opt-in at marketing scope, and deduplicates the redelivery", async () => {
      const raw = lead("lead_optin_1", answers({ name: "email_marketing_consent", values: ["yes"] }));
      const res = await post("meta_lead_ads", raw, headerFor(raw));
      assert.equal(res.status, 202, res.text);
      assert.deepEqual([res.json.events.length, res.json.events[0].event_name, res.json.events[0].status], [1, "lead_submitted", "accepted"]);
      const row = (await stored(res.json.events[0].idempotency_key))!;
      assert.equal(row.consent_scope, "marketing");
      assert.deepEqual([row.payload.traits.email, row.payload.traits.phone, row.payload.traits.first_name, row.payload.traits.last_name], [EMAIL, PHONE, "Ada", "Lovelace"]);
      assert.deepEqual(row.payload.properties, {
        provider: "meta_lead_ads", leadgen_id: "lead_optin_1", form_id: "F9", page_id: "page_9", ad_id: "A9", adgroup_id: "G9", created_time: row.payload.properties.created_time,
        answer_count: 4, email_marketing_consent: "subscribed",
      });
      assert.equal((await post("meta_lead_ads", raw, headerFor(raw))).json.events[0].status, "deduplicated");
    });

    it("stores a lead with no opt-in field at analytics scope: identity kept, marketing not granted", async () => {
      const raw = lead("lead_noopt_1", answers());
      const res = await post("meta_lead_ads", raw, headerFor(raw));
      assert.equal(res.status, 202, res.text);
      const row = (await stored(res.json.events[0].idempotency_key))!;
      assert.equal(row.consent_scope, "analytics");
      assert.equal(row.payload.traits.email, EMAIL);
      assert.equal(row.payload.properties.email_marketing_consent, undefined);
      // An id-only webhook (field_data is fetched from the Graph API later) is the same.
      const bare = lead("lead_bare_1");
      const bareRes = await post("meta_lead_ads", bare, headerFor(bare));
      assert.equal((await stored(bareRes.json.events[0].idempotency_key))!.consent_scope, "analytics");
    });

    it("stores an explicit decline at analytics scope and an SMS-only opt-in at marketing", async () => {
      const no = lead("lead_no_1", answers({ name: "marketing_opt_in", values: ["no"] }));
      const noRes = await post("meta_lead_ads", no, headerFor(no));
      const noRow = (await stored(noRes.json.events[0].idempotency_key))!;
      assert.deepEqual([noRow.consent_scope, noRow.payload.properties.email_marketing_consent], ["analytics", "unsubscribed"]);
      const sms = lead("lead_sms_1", answers({ name: "sms_consent", values: ["yes"] }));
      const smsRes = await post("meta_lead_ads", sms, headerFor(sms));
      const smsRow = (await stored(smsRes.json.events[0].idempotency_key))!;
      assert.deepEqual([smsRow.consent_scope, smsRow.payload.properties.sms_marketing_consent, smsRow.payload.properties.email_marketing_consent], ["marketing", "subscribed", undefined]);
    });

    it("rejects a tampered body, a missing header, an unprefixed signature and a wrong app secret with 401", async () => {
      const raw = lead("lead_bad_1", answers());
      assert.equal((await post("meta_lead_ads", raw.replace("lead_bad_1", "lead_bad_2"), headerFor(raw))).status, 401);
      assert.equal((await post("meta_lead_ads", raw, {})).status, 401);
      assert.equal((await post("meta_lead_ads", raw, { "x-hub-signature-256": hmac(raw, "hex", sources.get("meta_lead_ads")!.secret) })).status, 401);
      assert.equal((await post("meta_lead_ads", raw, headerFor(raw, "someone-elses-app-secret"))).status, 401);
      const rows = await t.db.execute<{ n: string }>(sql`SELECT count(*)::text AS n FROM events WHERE workspace_id = ${ws.workspaceId}::uuid AND payload -> 'properties' ->> 'leadgen_id' IN ('lead_bad_1', 'lead_bad_2')`);
      assert.equal(rows.rows[0]!.n, "0", "a rejected delivery stores nothing");
    });

    it("ignores a non-leadgen change with a 202 receipt", async () => {
      const raw = JSON.stringify({ object: "page", entry: [{ id: "page_9", time: sec(5), changes: [{ field: "feed", value: { item: "post" } }] }] });
      const res = await post("meta_lead_ads", raw, headerFor(raw));
      assert.deepEqual([res.status, res.json.status, res.json.ignored], [202, "ignored", 1]);
    });
  });

  describe("tiktok_lead_ads", () => {
    const sign = (raw: string, t0 = sec(0), key = sources.get("tiktok_lead_ads")!.secret) => ({ "tiktok-signature": `t=${t0},s=${hmac(`${t0}.${raw}`, "hex", key)}` });
    const lead = (leadId: string, questions?: unknown[]) => JSON.stringify({
      event: "lead.created", data: { lead_id: leadId, form_id: "tf_1", advertiser_id: "adv_1", campaign_id: "camp_1", adgroup_id: "ag_1", ad_id: "ad_1", create_time: sec(12), ...(questions ? { questions } : {}) },
    });
    const answers = (...extra: unknown[]) => [{ type: "EMAIL", name: "Email", value: EMAIL }, { type: "PHONE_NUMBER", value: PHONE }, { type: "FULL_NAME", value: "Ada Lovelace" }, ...extra];

    it("stores a lead with an explicit opt-in at marketing scope and deduplicates the redelivery", async () => {
      const raw = lead("tt_optin_1", answers({ name: "Email marketing opt in", value: "Yes" }));
      const res = await post("tiktok_lead_ads", raw, sign(raw));
      assert.equal(res.status, 202, res.text);
      assert.deepEqual([res.json.events[0].event_name, res.json.events[0].status], ["lead_submitted", "accepted"]);
      const row = (await stored(res.json.events[0].idempotency_key))!;
      assert.equal(row.consent_scope, "marketing");
      assert.deepEqual([row.payload.traits.email, row.payload.traits.first_name, row.payload.traits.last_name], [EMAIL, "Ada", "Lovelace"]);
      assert.equal(row.payload.properties.lead_id, "tt_optin_1");
      assert.equal(row.payload.properties.email_marketing_consent, "subscribed");
      assert.ok(!JSON.stringify(row.payload.properties).includes("@"));
      assert.equal((await post("tiktok_lead_ads", raw, sign(raw))).json.events[0].status, "deduplicated");
    });

    it("stores a lead with no opt-in field at analytics scope", async () => {
      const raw = lead("tt_noopt_1", answers());
      const res = await post("tiktok_lead_ads", raw, sign(raw));
      const row = (await stored(res.json.events[0].idempotency_key))!;
      assert.deepEqual([row.consent_scope, row.payload.traits.email, row.payload.properties.email_marketing_consent], ["analytics", EMAIL, undefined]);
    });

    it("rejects a stale or future timestamp, a tampered body, a missing header and a wrong secret with 401", async () => {
      const raw = lead("tt_bad_1", answers());
      assert.equal((await post("tiktok_lead_ads", raw, sign(raw, sec(301)))).status, 401);
      assert.equal((await post("tiktok_lead_ads", raw, sign(raw, sec(-301)))).status, 401);
      assert.equal((await post("tiktok_lead_ads", raw.replace("tt_bad_1", "tt_bad_2"), sign(raw))).status, 401);
      assert.equal((await post("tiktok_lead_ads", raw, {})).status, 401);
      assert.equal((await post("tiktok_lead_ads", raw, sign(raw, sec(0), "not-the-app-secret"))).status, 401);
    });
  });

  it("previews every new connector's sample through the admin route with no canonical-schema issues and no writes", async () => {
    const samples: [string, Record<string, unknown>][] = [
      ["skio", { id: "e1", type: "subscription.paused", createdAt: iso(5), data: { subscription: { id: "s1", customer: { id: "c1", email: EMAIL } } } }],
      ["loop_subscriptions", { id: "e2", topic: "order/created", createdAt: iso(5), data: { order: { id: "o1", subscriptionId: "s1", total: "9.00", currency: "USD" } } }],
      ["okendo", { id: "e3", type: "review.created", createdAt: iso(5), data: { review: { id: "r1", rating: 4 } } }],
      ["yotpo", { id: "e4", topic: "tier.changed", timestamp: sec(5), data: { customer: { id: "y1" }, tier: "Gold" } }],
      ["smile_loyalty", { id: "e5", event: "referral.created", occurred_at: iso(5), data: { referral: { id: "rf1", referrer: { id: "s1" } } } }],
      ["meta_lead_ads", JSON.parse(`{"object":"page","entry":[{"id":"p","time":${sec(5)},"changes":[{"field":"leadgen","value":{"leadgen_id":"pv1","created_time":${sec(5)}}}]}]}`)],
      ["tiktok_lead_ads", { event: "lead.created", data: { lead_id: "pv2", create_time: sec(5) } }],
    ];
    for (const [provider, payload] of samples) {
      const raw = JSON.stringify(payload);
      const header = provider === "meta_lead_ads" ? { "x-hub-signature-256": `sha256=${hmac(raw, "hex", sources.get(provider)!.secret)}` } : undefined;
      const res = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources/connectors/${provider}/preview`, {
        admin: true, body: { payload, ...(header ? { signature: { source_id: sources.get(provider)!.id, headers: header, raw_body: raw } } : {}) },
      });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.mapped.ok, true, provider);
      assert.equal(res.json.mapped.events.length, 1, provider);
      assert.deepEqual(res.json.mapped.events[0].canonical_issues, [], provider);
      assert.equal(res.json.writes, 0);
      if (header) assert.deepEqual(res.json.signature, { checked: true, ok: true });
      assert.ok(!res.text.includes(EMAIL), "no trait value in a preview");
    }
  });
});

describe("lead-ad consent capture into the CDP profile", () => {
  let t: TestApp;
  let ws: Awaited<ReturnType<typeof seedWorkspace>>;
  const leadSecret = secret("meta_cdp");
  let sourceId = "";
  const lead = (leadgenId: string, email: string, extra: { name: string; values: string[] }[] = []) => JSON.stringify({
    object: "page",
    entry: [{ id: "page_9", time: sec(10), changes: [{ field: "leadgen", value: {
      leadgen_id: leadgenId, form_id: "F9", page_id: "page_9", created_time: sec(15),
      field_data: [{ name: "email", values: [email] }, { name: "full_name", values: ["Ada Lovelace"] }, ...extra],
    } }] }],
  });
  const deliver = (raw: string) => t.call("POST", `/v1/sources/connectors/meta_lead_ads/${sourceId}/webhook`, {
    raw, headers: { "x-hub-signature-256": `sha256=${hmac(raw, "hex", leadSecret)}` },
  });
  const ledger = async (leadgenId: string) => (await t.db.execute<{ channel: string; status: string; source: string }>(sql`
    SELECT l.channel, l.status, l.source FROM cdp_consent_ledger l
    WHERE l.workspace_id = ${ws.workspaceId}::uuid
      AND l.profile_id IN (
        SELECT DISTINCT ON (e.event_id) c.profile_id FROM events e
        JOIN cdp_events c ON c.workspace_id = e.workspace_id AND c.event_id = e.event_id
        WHERE e.workspace_id = ${ws.workspaceId}::uuid AND e.payload -> 'properties' ->> 'leadgen_id' = ${leadgenId})
    ORDER BY l.channel`)).rows;

  before(async () => {
    t = await createTestApp({ cdpEnabled: true });
    ws = await seedWorkspace(t, { slug: "leadcdp", scope: "marketing" });
    const res = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources`, { admin: true, body: { kind: "connector_meta_lead_ads", name: "meta-cdp", default_consent_scope: "marketing", hmac_secret: leadSecret } });
    assert.equal(res.status, 201, res.text);
    sourceId = res.json.id;
  });
  after(async () => {
    await t.drop();
  });

  it("writes an explicit email opt-in to the profile's consent ledger as subscribed, once", async () => {
    const raw = lead("cdp_optin_1", "optin@example.com", [{ name: "email_marketing_consent", values: ["yes"] }]);
    assert.equal((await deliver(raw)).status, 202);
    assert.equal((await deliver(raw)).status, 202);
    assert.deepEqual(await ledger("cdp_optin_1"), [{ channel: "email", status: "subscribed", source: "meta_lead_ads" }]);
  });

  it("writes an explicit decline as unsubscribed and grants nothing without an opt-in field", async () => {
    assert.equal((await deliver(lead("cdp_no_1", "decline@example.com", [{ name: "marketing_opt_in", values: ["no"] }]))).status, 202);
    assert.deepEqual(await ledger("cdp_no_1"), [{ channel: "email", status: "unsubscribed", source: "meta_lead_ads" }]);
    assert.equal((await deliver(lead("cdp_none_1", "silent@example.com"))).status, 202);
    assert.deepEqual(await ledger("cdp_none_1"), []);
  });
});
