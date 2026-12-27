import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH, PostgresWarehouseDriver } from "@archwayai/connections-cdp";
import type { AudienceIR } from "@archwayai/connections-cdp";
import { eq } from "drizzle-orm";
import { projectEventToCdpAndJourneys } from "../src/cdp/bridge.ts";
import { materializeWorkspaceCdp } from "../src/cdp/materializer.ts";
import { runWithWorkspaceScope } from "../src/db/client.ts";
import { events } from "../src/db/schema.ts";
import { inTransaction } from "../src/deps.ts";
import { erasureHashOf } from "../src/lifecycle.ts";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("CDP parity with Campaigns (Live Postgres 18)", () => {
  const now = new Date("2026-12-15T12:00:00Z");
  let t: TestApp;
  let slugs = 0;

  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => now });
  });
  after(async () => {
    await t.drop();
  });

  const workspace = (scope: "marketing" | "analytics" = "marketing") => seedWorkspace(t, { slug: `parity-${++slugs}`, scope });
  const ingest = async (writeKey: string, events: Record<string, unknown>[]) => {
    const r = await t.call("POST", "/v1/batch", { key: writeKey, body: { events } });
    assert.equal(r.status, 202, r.text);
    assert.equal(r.json.accepted, events.length, r.text);
  };
  const query = <T extends Record<string, unknown>>(text: string, values: unknown[]) => t.db.$client.query<T>(text, values);
  const profileOfCustomer = async (workspaceId: string, customerId: string) => {
    const r = await query<{ profile_id: string }>(
      "SELECT profile_id FROM cdp_identities WHERE workspace_id = $1 AND id_type = 'customer_id' AND id_value_norm = $2",
      [workspaceId, customerId],
    );
    assert.equal(r.rowCount, 1, `one profile owns ${customerId}`);
    return r.rows[0]!.profile_id;
  };

  it("keeps birthdate, gender, timezone and locale on the profile", async () => {
    const w = await workspace();
    await ingest(w.writeKey, [evt({
      type: "identify", event_name: "identify", occurred_at: now.toISOString(),
      identity: { user_id: "cust_attrs", instance_id: "cid_attrs" },
      traits: { email: "attrs@example.test", first_name: "Ada", birthdate: "1990-04-02", gender: "female" },
      context: { timezone: "America/Chicago", locale: "en-US" },
    })]);
    const pid = await profileOfCustomer(w.workspaceId, "cust_attrs");
    const r = await query<{ attributes: Record<string, unknown> }>("SELECT attributes FROM cdp_profiles WHERE profile_id = $1", [pid]);
    assert.deepEqual(r.rows[0]!.attributes, {
      first_name: "Ada", birthdate: "1990-04-02", gender: "female", timezone: "America/Chicago", locale: "en-US",
    });
  });

  it("stitches two spellings of one phone number to one profile, one identity and one SMS endpoint", async () => {
    const w = await workspace();
    await ingest(w.writeKey, [evt({
      type: "identify", event_name: "identify", occurred_at: now.toISOString(),
      identity: { instance_id: "cid_phone_a" }, traits: { phone: "+1 (555) 123-4567" },
    })]);
    await ingest(w.writeKey, [evt({
      type: "identify", event_name: "identify", occurred_at: now.toISOString(),
      identity: { instance_id: "cid_phone_b" }, traits: { phone: "5551234567" },
    })]);
    const profiles = await query("SELECT profile_id FROM cdp_profiles WHERE workspace_id = $1", [w.workspaceId]);
    assert.equal(profiles.rowCount, 1);
    const phones = await query("SELECT id_value_norm FROM cdp_identities WHERE workspace_id = $1 AND id_type = 'phone_hash'", [w.workspaceId]);
    assert.equal(phones.rowCount, 1);
    const endpoints = await query("SELECT address_hash FROM cdp_channel_endpoints WHERE workspace_id = $1 AND channel = 'sms'", [w.workspaceId]);
    assert.deepEqual(endpoints.rows, phones.rows.map((r) => ({ address_hash: r.id_value_norm })));
    const keys = await query<{ keys: string[] }>(
      "SELECT array_agg(DISTINCT k) AS keys FROM events, unnest(person_keys) k WHERE workspace_id = $1 AND k LIKE 'ph:%'",
      [w.workspaceId],
    );
    assert.deepEqual(keys.rows[0]!.keys, [`ph:${phones.rows[0]!.id_value_norm}`]);

    // The admin API stores the same canonical hash, so it finds the stitched owner.
    const pid = profiles.rows[0]!.profile_id as string;
    const other = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, { admin: true, body: { phone: "555.123.4567" } });
    assert.equal(other.status, 409, other.text);
    assert.equal(other.json.error, "identity_owned_by_another_profile");
    const endpoint = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${pid}/endpoints`, {
      admin: true, body: { channel: "sms", address_or_token: "1 555 123 4567" },
    });
    assert.equal(endpoint.status, 201, endpoint.text);
    assert.equal((await query("SELECT 1 FROM cdp_channel_endpoints WHERE workspace_id = $1 AND channel = 'sms'", [w.workspaceId])).rowCount, 1);
  });

  it("agrees across recipient lookup, traits_cache and audience membership on explicit consent through a cookie withdrawal", async () => {
    const w = await workspace();
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;
    const earlier = "2026-12-15T10:00:00.000Z";
    const explicit = await t.call("POST", `${base}/profiles`, { admin: true, body: {
      email: "explicit-agree@example.test", phone: "+15550002222",
      consent: [
        { channel: "email", status: "subscribed", effective_at: earlier },
        { channel: "sms", status: "subscribed", effective_at: earlier, source: "import",
          tcpa_evidence: { opt_in_method: "import", sender_id: "SHOP", disclosure_copy_hash: "a".repeat(64) } },
      ],
    } });
    assert.equal(explicit.status, 201, explicit.text);
    const pid = explicit.json.profile_id as string;
    // A storefront names its browser, so the withdrawal reaches the router and the profile the browser is linked to.
    const consent = async (email: string, instance: string, scope: string, occurredAt: string) => {
      const r = await t.call("POST", "/v1/consent", { key: w.writeKey, body: { occurred_at: occurredAt, identity: { instance_id: instance }, traits: { email }, consent: { scope } } });
      assert.equal(r.status, 202, r.text);
    };
    // The shopper accepted cookies first, then opted in to email explicitly.
    const cookieGrant = "2026-12-15T09:00:00.000Z";
    await consent("explicit-agree@example.test", "cid_agree_explicit", "marketing", cookieGrant);
    await consent("cookie-agree@example.test", "cid_agree_cookie", "marketing", cookieGrant);
    const cookieOnly = (await query<{ profile_id: string }>(
      "SELECT profile_id FROM cdp_channel_endpoints WHERE workspace_id = $1 AND address_or_token = 'cookie-agree@example.test'", [w.workspaceId],
    )).rows[0]!.profile_id;
    await consent("explicit-agree@example.test", "cid_agree_explicit", "denied", now.toISOString());
    await consent("cookie-agree@example.test", "cid_agree_cookie", "denied", now.toISOString());

    await materializeWorkspaceCdp(t.deps, w.workspaceId);
    const traits =await query<{ profile_id: string; email_subscribed: string }>(
      "SELECT profile_id, traits_cache->>'email_subscribed' AS email_subscribed FROM cdp_profiles WHERE workspace_id = $1", [w.workspaceId],
    );
    const subscribedByTraits = traits.rows.filter((r) => r.email_subscribed === "true").map((r) => r.profile_id);

    const audience = (channel: string): AudienceIR => ({
      version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers",
      root: { kind: "consent", channel, purpose: "marketing", status: "subscribed" },
    }) as AudienceIR;
    const members = async (channel: string) => {
      const compiled = new PostgresWarehouseDriver().compileAudience(audience(channel), DEFAULT_COMMERCE_SCHEMA_GRAPH, { nowIso: now.toISOString(), reconcileConsentWithdrawals: true });
      return (await query<{ profile_id: string }>(compiled.sql, [...compiled.params])).rows.map((r) => r.profile_id);
    };
    const recipient = async (id: string, channel: string) =>
      (await t.call("GET", `${base}/profiles/${id}/recipient?channel=${channel}&purpose=marketing`, { admin: true })).json.has_marketing_consent;

    assert.deepEqual(subscribedByTraits, [pid], "traits_cache keeps the explicit email opt-in and ends the cookie grant");
    for (const channel of ["email", "sms"]) {
      assert.deepEqual(await members(channel), [pid], `${channel} audience membership`);
      assert.equal(await recipient(pid, channel), true, `${channel} recipient`);
    }
    assert.equal(await recipient(cookieOnly, "email"), false);
  });

  it("registers, observes and revokes push tokens as channel endpoints", async () => {
    const w = await workspace();
    const pushEvent = (eventName: string, customerId: string, device: Record<string, unknown>, properties: Record<string, unknown> = {}) => evt({
      type: "track", event_name: eventName, occurred_at: now.toISOString(),
      identity: { user_id: customerId, instance_id: `cid_${customerId}` }, context: { device }, properties,
    });
    const endpoints = async () => (await query<{ channel: string; address_or_token: string; status: string; platform: string | null; os_permission: string | null }>(
      "SELECT channel, address_or_token, status, platform, os_permission FROM cdp_channel_endpoints WHERE workspace_id = $1 ORDER BY address_or_token",
      [w.workspaceId],
    )).rows;
    await ingest(w.writeKey, [
      pushEvent("push_token_registered", "cust_ios", { platform: "ios", push_token: "apns_tok_1", push_permission: "granted" }, { platform: "ios" }),
      pushEvent("push_token_registered", "cust_android", { push_token: "fcm_tok_1" }, { platform: "android" }),
      pushEvent("push_token_registered", "cust_ios_fcm", { platform: "ios", push_token: "fcm_tok_ios" }, { platform: "ios", provider: "fcm" }),
      // An ordinary event that carries the device token also projects it.
      pushEvent("page_view", "cust_web", { platform: "web", push_token: "web_tok_1" }),
    ]);
    assert.deepEqual(await endpoints(), [
      { channel: "push_apns", address_or_token: "apns_tok_1", status: "active", platform: "ios", os_permission: "granted" },
      { channel: "push_fcm", address_or_token: "fcm_tok_1", status: "active", platform: "android", os_permission: null },
      { channel: "push_fcm", address_or_token: "fcm_tok_ios", status: "active", platform: "ios", os_permission: null },
      { channel: "push_web", address_or_token: "web_tok_1", status: "active", platform: "web", os_permission: null },
    ]);
    const ios = await profileOfCustomer(w.workspaceId, "cust_ios");
    const pushRecipient = async () => (await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${ios}/recipient?channel=push&purpose=marketing`, { admin: true })).json;
    assert.equal((await pushRecipient()).address, "apns_tok_1");

    await ingest(w.writeKey, [pushEvent("push_token_revoked", "cust_ios", { platform: "ios", push_token: "apns_tok_1" }, { platform: "ios", reason: "uninstalled" })]);
    assert.equal((await endpoints())[0]!.status, "revoked");
    assert.equal((await pushRecipient()).address, null);
    // A passive observation does not bring a revoked token back. A new registration does.
    await ingest(w.writeKey, [pushEvent("app_opened", "cust_ios", { platform: "ios", push_token: "apns_tok_1" })]);
    assert.equal((await endpoints())[0]!.status, "revoked");
    await ingest(w.writeKey, [pushEvent("push_token_registered", "cust_ios", { platform: "ios", push_token: "apns_tok_1", push_permission: "provisional" }, { platform: "ios" })]);
    assert.deepEqual((await endpoints())[0], { channel: "push_apns", address_or_token: "apns_tok_1", status: "active", platform: "ios", os_permission: "provisional" });
    assert.equal((await pushRecipient()).address, "apns_tok_1");
  });

  it("keeps explicit email and SMS consent through a cookie withdrawal, and still ends a cookie-derived grant", async () => {
    const w = await workspace();
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;
    const earlier = "2026-12-15T10:00:00.000Z";
    const explicit = await t.call("POST", `${base}/profiles`, { admin: true, body: {
      email: "explicit@example.test", phone: "+15550001111",
      consent: [
        { channel: "email", status: "subscribed", effective_at: earlier },
        { channel: "sms", status: "subscribed", effective_at: earlier, source: "import",
          tcpa_evidence: { opt_in_method: "import", sender_id: "SHOP", disclosure_copy_hash: "a".repeat(64) } },
        { channel: "ads", status: "subscribed", effective_at: earlier },
      ],
    } });
    assert.equal(explicit.status, 201, explicit.text);
    const pid = explicit.json.profile_id as string;
    // A storefront cookie grant is the only email consent this shopper has.
    const consent = async (email: string, scope: string, occurredAt: string) => {
      const r = await t.call("POST", "/v1/consent", { key: w.writeKey, body: { occurred_at: occurredAt, traits: { email }, consent: { scope } } });
      assert.equal(r.status, 202, r.text);
    };
    await consent("cookie@example.test", "marketing", earlier);
    const cookieOnly = (await query<{ profile_id: string }>(
      "SELECT profile_id FROM cdp_channel_endpoints WHERE workspace_id = $1 AND address_or_token = 'cookie@example.test'", [w.workspaceId],
    )).rows[0]!.profile_id;

    await consent("explicit@example.test", "denied", now.toISOString());
    await consent("cookie@example.test", "analytics", now.toISOString());

    const recipient = async (id: string, channel: string) => (await t.call("GET", `${base}/profiles/${id}/recipient?channel=${channel}&purpose=marketing`, { admin: true })).json;
    for (const channel of ["email", "sms"]) {
      const r = await recipient(pid, channel);
      assert.equal(r.consent_status, "subscribed", channel);
      assert.equal(r.has_marketing_consent, true, channel);
    }
    const cookie = await recipient(cookieOnly, "email");
    assert.equal(cookie.consent_status, "unsubscribed");
    assert.equal(cookie.has_marketing_consent, false);
    const written = await query<{ channel: string; status: string }>(
      "SELECT channel, status FROM cdp_consent_ledger WHERE profile_id = $1 AND source = 'v1_consent' ORDER BY channel", [pid],
    );
    assert.deepEqual(written.rows, [
      { channel: "ads", status: "unsubscribed" }, { channel: "analytics", status: "unsubscribed" }, { channel: "in_app", status: "unsubscribed" },
    ], "a cookie withdrawal writes only the channels cookie consent governs");

    // A cohort sync sends identifiers to an ad or CRM destination, so it follows the cookie withdrawal until a newer ads grant.
    // The consent state it compares still keeps the explicit email grant.
    const audience = await t.call("POST", `${base}/audiences`, { admin: true, body: {
      name: "Email marketing", ir: { version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers", root: { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" } },
    } });
    assert.equal(audience.status, 201, audience.text);
    const audienceId = audience.json.audience_id as string;
    await query("UPDATE cdp_profiles SET audiences_cache = jsonb_build_object($2::text, true) WHERE workspace_id = $1", [w.workspaceId, audienceId]);
    const candidates = (asOf: string) => query<{ profile_id: string; member: Record<string, string>; state_kept: boolean }>(
      `SELECT profile_id, member, digest = encode(sha256(convert_to(member::text || $4::jsonb::text, 'UTF8')), 'hex') AS state_kept
       FROM cdp_sync_candidates($1, $2, $3, true, true, NULL, gen_random_uuid())`,
      [w.workspaceId, audienceId, asOf, JSON.stringify([{ channel: "email", purpose: "marketing", status: "subscribed" }])],
    );
    assert.equal((await candidates(now.toISOString())).rowCount, 0);
    const later = new Date(now.getTime() + 30 * 60_000).toISOString();
    const ads = await t.call("POST", `${base}/profiles/${pid}/consent`, { admin: true, body: { channel: "ads", status: "subscribed", effective_at: later } });
    assert.equal(ads.status, 201, ads.text);
    const synced = await candidates(new Date(now.getTime() + 60 * 60_000).toISOString());
    assert.deepEqual(synced.rows.map((r) => [r.profile_id, Object.keys(r.member).sort(), r.state_kept]), [[pid, ["email_hash", "phone_hash"], true]]);

    // Only an explicit channel unsubscribe changes an explicit grant.
    const stop = await t.call("POST", `${base}/profiles/${pid}/consent`, { admin: true, body: { channel: "sms", status: "unsubscribed", source: "sms_keyword" } });
    assert.equal(stop.status, 201, stop.text);
    assert.equal((await recipient(pid, "sms")).has_marketing_consent, false);
    assert.equal((await recipient(pid, "email")).has_marketing_consent, true);
  });

  it("projects bounces, complaints, unsubscribes and Shopify consent once per event", async () => {
    const w = await workspace();
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;
    const earlier = "2026-12-15T10:00:00.000Z";
    const tcpa = { opt_in_method: "import", sender_id: "SHOP", disclosure_copy_hash: "b".repeat(64) };
    const subscriber = async (customerId: string, email: string, phone: string) => {
      const r = await t.call("POST", `${base}/profiles`, { admin: true, body: {
        customer_id: customerId, email, phone,
        consent: [
          { channel: "email", status: "subscribed", effective_at: earlier },
          { channel: "sms", status: "subscribed", effective_at: earlier, tcpa_evidence: tcpa },
        ],
      } });
      assert.equal(r.status, 201, r.text);
      return r.json.profile_id as string;
    };
    const quitter = await subscriber("cust_quit", "quit@example.test", "+15550002001");
    const bouncer = await subscriber("cust_bounce", "bounce@example.test", "+15550002002");
    const recipient = async (id: string, channel: string) => (await t.call("GET", `${base}/profiles/${id}/recipient?channel=${channel}&purpose=marketing`, { admin: true })).json;
    const feedback = (eventName: string, customerId: string, properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => evt({
      type: "track", event_name: eventName, occurred_at: now.toISOString(), identity: { user_id: customerId }, properties, ...extra,
    });
    const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
    const shopify = (customerId: string, email: string, sms: string, extra: Record<string, unknown> = {}) => evt({
      type: "identify", event_name: "identify", occurred_at: minutesAgo(10), source: "server",
      identity: { user_id: `shopify:src:${customerId}` }, traits: { email: `${customerId}@example.test` },
      properties: { email_marketing_consent: email, sms_marketing_consent: sms, provider: "shopify", customer_id: customerId }, ...extra,
    });
    const unsubscribe = feedback("message_unsubscribed", "cust_quit", { channel: "email", message_id: "m_1", list_id: "newsletter" });
    const hardBounce = feedback("message_bounced", "cust_bounce", { channel: "email", bounce_type: "hard" }, { traits: { email: "bounce@example.test" } });
    const shopifyFirst = shopify("4242", "subscribed", "unsubscribed");
    await ingest(w.writeKey, [
      unsubscribe,
      feedback("sms_opt_out", "cust_quit", { keyword: "STOP" }),
      feedback("message_bounced", "cust_bounce", { channel: "email", bounce_type: "soft" }),
      hardBounce,
      feedback("message_complained", "cust_bounce", { channel: "sms" }),
      shopifyFirst,
      // A browser could forge a Shopify record, so its consent fields are not projected.
      shopify("4343", "subscribed", "subscribed", { source: "web" }),
      feedback("page_view", "cust_bounce", {}, { traits: { email: "bounce@example.test" } }),
    ]);

    const quit = { email: await recipient(quitter, "email"), sms: await recipient(quitter, "sms") };
    assert.deepEqual([quit.email.consent_status, quit.sms.consent_status], ["unsubscribed", "unsubscribed"]);
    assert.equal(quit.email.address, "quit@example.test", "an unsubscribe ends consent, not the endpoint");
    const bounced = await recipient(bouncer, "email");
    assert.equal(bounced.address, null, "a hard bounce retires the endpoint even after a later event repeats the address");
    assert.equal(bounced.consent_status, "subscribed");
    assert.equal((await recipient(bouncer, "sms")).consent_status, "suppressed");
    const endpointStatus = async (address: string) => (await query<{ status: string }>(
      "SELECT status FROM cdp_channel_endpoints WHERE workspace_id = $1 AND address_or_token = $2", [w.workspaceId, address],
    )).rows[0]?.status;
    assert.equal(await endpointStatus("bounce@example.test"), "bounced");
    assert.equal(await endpointStatus("+15550002002"), "active");

    const shopifyRows = async () => (await query<{ customer: string; channel: string; status: string }>(
      `SELECT i.id_value_norm AS customer, l.channel, l.status FROM cdp_consent_ledger l
       JOIN cdp_identities i ON i.workspace_id = l.workspace_id AND i.profile_id = l.profile_id AND i.id_type = 'customer_id'
       WHERE l.workspace_id = $1 AND l.source = 'shopify' ORDER BY customer, l.effective_at, l.channel`, [w.workspaceId],
    )).rows;
    assert.deepEqual(await shopifyRows(), [
      { customer: "shopify:src:4242", channel: "email", status: "subscribed" },
      { customer: "shopify:src:4242", channel: "sms", status: "unsubscribed" },
    ]);
    const shopper = await profileOfCustomer(w.workspaceId, "shopify:src:4242");
    assert.equal((await recipient(shopper, "email")).has_marketing_consent, true);
    assert.equal((await recipient(shopper, "sms")).has_marketing_consent, false);

    // A later revision that restates the same choice writes nothing. A changed choice writes one row.
    await ingest(w.writeKey, [shopify("4242", "subscribed", "unsubscribed", { occurred_at: minutesAgo(5) })]);
    assert.equal((await shopifyRows()).length, 2);
    await ingest(w.writeKey, [shopify("4242", "unsubscribed", "unsubscribed", { occurred_at: minutesAgo(1) })]);
    assert.deepEqual((await shopifyRows()).map((r) => `${r.channel}:${r.status}`), ["email:subscribed", "sms:unsubscribed", "email:unsubscribed"]);

    // Projecting a stored event again changes nothing.
    const ledger = async () => (await query<{ n: number }>("SELECT count(*)::int AS n FROM cdp_consent_ledger WHERE workspace_id = $1", [w.workspaceId])).rows[0]!.n;
    const before = await ledger();
    for (const event of [unsubscribe, hardBounce, shopifyFirst]) {
      const [row] = await t.db.select().from(events).where(eq(events.eventId, event.event_id));
      assert.ok(row, event.event_id);
      // The ingest path projects inside the workspace's RLS scope, so this replay does too.
      await runWithWorkspaceScope(w.workspaceId, () => inTransaction(t.deps, (tx) => projectEventToCdpAndJourneys(tx, row)));
    }
    assert.equal(await ledger(), before);
    assert.equal(await endpointStatus("bounce@example.test"), "bounced");
  });

  it("requires TCPA proof for an SMS opt-in, accepts WhatsApp, and confirms a double opt-in once", async () => {
    const w = await workspace();
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;
    const created = await t.call("POST", `${base}/profiles`, { admin: true, body: { email: "doi@example.test", phone: "+15550003001" } });
    assert.equal(created.status, 201, created.text);
    const pid = created.json.profile_id as string;
    const consent = (body: Record<string, unknown>) => t.call("POST", `${base}/profiles/${pid}/consent`, { admin: true, body });
    const keyword = { opt_in_method: "keyword", keyword: "JOIN", sender_id: "12345", disclosure_copy_hash: "f".repeat(64) };
    const earlier = "2026-12-15T11:00:00.000Z";

    const refused = [
      await consent({ channel: "sms", status: "subscribed" }),
      await consent({ channel: "sms", status: "subscribed", tcpa_evidence: { ...keyword, keyword: undefined } }),
      await consent({ channel: "sms", status: "pending_double_opt_in", tcpa_evidence: keyword }),
      await t.call("POST", `${base}/profiles`, { admin: true, body: { consent: [{ channel: "sms", status: "subscribed" }] } }),
    ];
    assert.deepEqual(refused.map((r) => r.status), [400, 400, 400, 400]);
    assert.deepEqual(refused.map((r) => r.json.issues?.[0]?.path?.join(".")), ["tcpa_evidence", "tcpa_evidence.keyword", "tcpa_evidence.doi_sent_at", "consent.0.tcpa_evidence"]);
    assert.equal((await consent({ channel: "whatsapp", status: "subscribed", effective_at: earlier })).status, 201);

    const confirm = () => t.call("POST", `${base}/profiles/${pid}/consent/confirm-doi`, { admin: true, body: {} });
    assert.equal((await confirm()).status, 409, "nothing is pending yet");
    const pending = await consent({ channel: "sms", status: "pending_double_opt_in", effective_at: earlier, tcpa_evidence: { ...keyword, doi_sent_at: earlier } });
    assert.equal(pending.status, 201, pending.text);
    const sms = async () => (await t.call("GET", `${base}/profiles/${pid}/recipient?channel=sms&purpose=marketing`, { admin: true })).json;
    assert.equal((await sms()).consent_status, "pending_double_opt_in");

    const first = await confirm();
    assert.equal(first.status, 201, first.text);
    assert.equal(first.json.confirms, pending.json.consent_id);
    const again = await confirm();
    assert.equal(again.status, 200, again.text);
    assert.equal(again.json.consent_id, first.json.consent_id);
    assert.equal((await sms()).has_marketing_consent, true);
    const rows = await query<{ status: string; evidence: { tcpa?: Record<string, unknown>; confirms?: string } }>(
      "SELECT status, evidence FROM cdp_consent_ledger WHERE profile_id = $1 AND channel = 'sms' ORDER BY effective_at", [pid],
    );
    assert.deepEqual(rows.rows.map((r) => r.status), ["pending_double_opt_in", "subscribed"]);
    assert.deepEqual(rows.rows[1]!.evidence.tcpa, { ...keyword, doi_sent_at: earlier, doi_confirmed_at: now.toISOString() });
    const channels = await query<{ channel: string }>("SELECT DISTINCT channel FROM cdp_consent_ledger WHERE profile_id = $1 ORDER BY channel", [pid]);
    assert.deepEqual(channels.rows.map((r) => r.channel), ["sms", "whatsapp"]);
  });

  it("sends a transactional message without marketing consent, but never to a bounced, complained, suppressed or erased recipient", async () => {
    const w = await workspace();
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;
    const profile = async (customerId: string, consent: Record<string, unknown>[] = []) => {
      const r = await t.call("POST", `${base}/profiles`, { admin: true, body: { customer_id: customerId, email: `${customerId}@example.test`, consent } });
      assert.equal(r.status, 201, r.text);
      return r.json.profile_id as string;
    };
    const earlier = "2026-12-15T10:00:00.000Z";
    const plain = await profile("cust_plain");
    const fan = await profile("cust_fan", [{ channel: "email", status: "subscribed", effective_at: earlier }]);
    const bounced = await profile("cust_bounced");
    const complained = await profile("cust_complained", [{ channel: "email", status: "subscribed", effective_at: earlier }]);
    const suppressed = await profile("cust_suppressed");
    const erased = await profile("cust_erased");
    await ingest(w.writeKey, [
      evt({ event_name: "message_bounced", occurred_at: now.toISOString(), identity: { user_id: "cust_bounced" }, properties: { channel: "email", bounce_type: "hard" } }),
      evt({ event_name: "message_complained", occurred_at: now.toISOString(), identity: { user_id: "cust_complained" }, properties: { channel: "email" } }),
    ]);
    assert.equal((await t.call("PATCH", `${base}/profiles/${suppressed}`, { admin: true, body: { suppressed: true } })).status, 200);
    await query("INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id) VALUES ($1, $2, 'erased')", [w.workspaceId, erasureHashOf("uid:" + erased)]);
    await query("UPDATE cdp_profiles SET traits_cache = $2::jsonb WHERE profile_id = $1", [fan, JSON.stringify({ lifetime_value: 120, vip: true })]);

    const recipient = (id: string, purpose: string) => t.call("GET", `${base}/profiles/${id}/recipient?channel=email&purpose=${purpose}`, { admin: true });
    const sendable = async (id: string) => [(await recipient(id, "transactional")).json.sendable, (await recipient(id, "marketing")).json.sendable];
    assert.deepEqual(await sendable(plain), [true, false], "a transactional message needs no marketing consent");
    assert.deepEqual(await sendable(fan), [true, true]);
    assert.deepEqual(await sendable(bounced), [false, false]);
    assert.deepEqual(await sendable(complained), [false, false]);
    assert.deepEqual(await sendable(suppressed), [false, false]);
    assert.equal((await recipient(erased, "transactional")).status, 404);

    const fanRecipient = (await recipient(fan, "marketing")).json;
    assert.deepEqual(fanRecipient.traits, { lifetime_value: 120, vip: true });
    assert.equal(fanRecipient.has_marketing_consent, true);
    const transactional = (await recipient(plain, "transactional")).json;
    assert.deepEqual([transactional.consent_status, transactional.has_marketing_consent, transactional.traits], ["not_subscribed", false, {}]);
  });

  it("upserts up to 500 profiles per batch with one result per item", async () => {
    const w = await workspace();
    const batch = (profiles: unknown[]) => t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles/batch`, { admin: true, body: { profiles } });
    assert.equal((await batch([])).status, 400);
    assert.equal((await batch(Array.from({ length: 501 }, (_, i) => ({ customer_id: `bulk_${i}` })))).status, 400);
    const full = await batch(Array.from({ length: 500 }, (_, i) => ({ customer_id: `bulk_${i}` })));
    assert.equal(full.status, 200, full.text);
    assert.equal(full.json.results.filter((r: { status: number }) => r.status === 201).length, 500);

    const mixed = await batch([
      { customer_id: "batch_a", phone: "+15550004001", attributes: { tier: "gold" }, consent: [{ channel: "email", status: "subscribed" }] },
      { customer_id: "batch_b", email: "not an email" },
      { customer_id: "batch_c", phone: "(555) 000-4001" },
      { customer_id: "batch_d", consent: [{ channel: "sms", status: "subscribed" }] },
      { customer_id: "batch_e", attributes: { city: "Austin" } },
    ]);
    assert.equal(mixed.status, 200, mixed.text);
    const results = mixed.json.results as Array<{ index: number; status: number; profile_id?: string; error?: string }>;
    assert.deepEqual(results.map((r) => [r.index, r.status, r.error]), [
      [0, 201, undefined], [1, 400, "invalid_body"], [2, 409, "identity_owned_by_another_profile"], [3, 400, "invalid_body"], [4, 201, undefined],
    ]);
    const first = results[0]!.profile_id!;
    assert.equal(await profileOfCustomer(w.workspaceId, "batch_a"), first);
    assert.notEqual(results[4]!.profile_id, undefined);
    const owner = await query<{ profile_id: string }>("SELECT profile_id FROM cdp_channel_endpoints WHERE workspace_id = $1 AND channel = 'sms'", [w.workspaceId]);
    assert.deepEqual(owner.rows, [{ profile_id: first }]);
  });

  it("pages a profile's timeline newest first without gaps or repeats", async () => {
    const w = await workspace();
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;
    const at = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
    const sent = [
      evt({ event_id: "evt_tl_a", event_name: "page_view", occurred_at: at(50), identity: { user_id: "cust_timeline" }, properties: { path: "/a" } }),
      evt({ event_id: "evt_tl_b", event_name: "content_view", occurred_at: at(40), identity: { user_id: "cust_timeline" }, properties: { content_id: "c1" } }),
      // Two events in the same instant are ordered by event_id.
      evt({ event_id: "evt_tl_c1", event_name: "page_view", occurred_at: at(30), identity: { user_id: "cust_timeline" }, properties: { path: "/c1" } }),
      evt({ event_id: "evt_tl_c2", event_name: "page_view", occurred_at: at(30), identity: { user_id: "cust_timeline" }, properties: { path: "/c2" } }),
      evt({ event_id: "evt_tl_d", event_name: "page_view", occurred_at: at(20), identity: { user_id: "cust_timeline" }, properties: { path: "/d" } }),
    ];
    await ingest(w.writeKey, sent);
    const pid = await profileOfCustomer(w.workspaceId, "cust_timeline");
    const timeline = (query = "") => t.call("GET", `${base}/profiles/${pid}/timeline${query}`, { admin: true });

    const all = await timeline();
    assert.equal(all.status, 200, all.text);
    assert.deepEqual(all.json.events.map((e: { event_id: string }) => e.event_id), ["evt_tl_d", "evt_tl_c2", "evt_tl_c1", "evt_tl_b", "evt_tl_a"]);
    const viewed = all.json.events[3];
    assert.deepEqual([viewed.event_name, viewed.effective_at, viewed.properties.content_id], ["content_view", at(40), "c1"]);
    assert.deepEqual(Object.keys(viewed).sort(), ["effective_at", "event_id", "event_name", "properties"]);
    assert.equal(all.json.next_cursor, null);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await timeline(`?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      assert.equal(page.status, 200, page.text);
      assert.ok(page.json.events.length <= 2);
      seen.push(...page.json.events.map((e: { event_id: string }) => e.event_id));
      cursor = page.json.next_cursor;
    } while (cursor);
    assert.deepEqual(seen, ["evt_tl_d", "evt_tl_c2", "evt_tl_c1", "evt_tl_b", "evt_tl_a"]);

    for (const bad of ["?limit=0", "?limit=201", "?limit=two", "?cursor=not-a-cursor"]) assert.equal((await timeline(bad)).status, 400, bad);
    assert.equal((await timeline("?limit=200")).status, 200);
    assert.equal((await t.call("GET", `${base}/profiles/${randomUUID()}/timeline`, { admin: true })).status, 404);
    await query("INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id) VALUES ($1, $2, 'erased')", [w.workspaceId, erasureHashOf("profile:" + pid)]);
    const erased = await timeline();
    assert.deepEqual([erased.status, erased.json.error], [404, "profile_erased"]);
  });

  describe("legacy bare 10-digit phone hashes", () => {
    const legacyHash = createHash("sha256").update("5551234567", "utf8").digest("hex");
    const canonicalHash = createHash("sha256").update("15551234567", "utf8").digest("hex");
    const legacyProfile = async (workspaceId: string) => {
      const pid = randomUUID();
      await query("INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1, $2)", [workspaceId, pid]);
      await query(
        "INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority) VALUES ($1, 'phone_hash', $2, $3, 30)",
        [workspaceId, legacyHash, pid],
      );
      return pid;
    };

    it("still refuses a phone erased under its legacy hash, in any spelling", async () => {
      const w = await workspace();
      await query("INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id) VALUES ($1, $2, 'erased')", [w.workspaceId, erasureHashOf(`ph:${legacyHash}`)]);
      for (const [i, phone] of ["+1 (555) 123-4567", "5551234567"].entries()) {
        const r = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [evt({
          type: "identify", event_name: "identify", event_id: `evt_legacy_erased_${i}`, occurred_at: now.toISOString(),
          identity: { instance_id: `cid_legacy_erased_${i}` }, traits: { phone },
        })] } });
        assert.equal(r.json.accepted, 0, `${phone}: ${r.text}`);
        const upsert = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, { admin: true, body: { phone } });
        assert.deepEqual([upsert.status, upsert.json.error], [409, "profile_erased"], phone);
      }
      assert.equal((await query("SELECT 1 FROM cdp_profiles WHERE workspace_id = $1", [w.workspaceId])).rowCount, 0);
    });

    it("stitches an existing legacy-hash profile instead of creating a duplicate, and gives it the canonical identity", async () => {
      const w = await workspace();
      const pid = await legacyProfile(w.workspaceId);
      await ingest(w.writeKey, [evt({
        type: "identify", event_name: "identify", occurred_at: now.toISOString(),
        identity: { instance_id: "cid_legacy_stitch" }, traits: { phone: "+15551234567" },
      })]);
      const profiles = await query("SELECT profile_id FROM cdp_profiles WHERE workspace_id = $1", [w.workspaceId]);
      assert.deepEqual(profiles.rows, [{ profile_id: pid }]);
      const identities = await query<{ id_value_norm: string }>(
        "SELECT id_value_norm FROM cdp_identities WHERE workspace_id = $1 AND id_type = 'phone_hash' AND profile_id = $2 ORDER BY id_value_norm", [w.workspaceId, pid],
      );
      assert.deepEqual(identities.rows.map((r) => r.id_value_norm), [canonicalHash, legacyHash].sort());
      const resolved = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles/resolve`, { admin: true, body: { phone: "5551234567" } });
      assert.equal(resolved.json.profile?.profile_id, pid, resolved.text);
    });

    it("prefers the canonical identity when both a legacy and a canonical profile exist", async () => {
      const w = await workspace();
      await legacyProfile(w.workspaceId);
      const canonical = randomUUID();
      await query("INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1, $2)", [w.workspaceId, canonical]);
      await query(
        "INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority) VALUES ($1, 'phone_hash', $2, $3, 30)",
        [w.workspaceId, canonicalHash, canonical],
      );
      const resolved = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles/resolve`, { admin: true, body: { phone: "+1 (555) 123-4567" } });
      assert.equal(resolved.json.profile?.profile_id, canonical, resolved.text);
    });

    it("applies a cookie withdrawal to a profile that holds the legacy phone hash", async () => {
      const w = await workspace();
      const pid = await legacyProfile(w.workspaceId);
      await ingest(w.writeKey, [evt({
        type: "track", event_name: "consent_updated", occurred_at: now.toISOString(),
        identity: { instance_id: "cid_legacy_withdraw" }, traits: { phone: "+15551234567" }, consent: { scope: "denied" },
      })]);
      const ledger = await query("SELECT 1 FROM cdp_consent_ledger WHERE workspace_id = $1 AND profile_id = $2 AND status = 'unsubscribed'", [w.workspaceId, pid]);
      assert.ok(ledger.rowCount! > 0);
    });

    for (const phone of ["5551234567", "+1 (555) 123-4567"]) {
      it(`erases an unstitched legacy-hash profile, endpoint, event and withdrawal on an erasure by ${phone}, and refuses it afterwards`, async () => {
        const w = await workspace();
        const pid = await legacyProfile(w.workspaceId);
        await query(
          "INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at) VALUES ($1, $2, $3, 'sms', '5551234567', $4, 'active', $5)",
          [w.workspaceId, randomUUID(), pid, legacyHash, now.toISOString()],
        );
        // Fixture setup on the superuser pool: the runtime pool runs under FORCE RLS and refuses an unscoped insert.
        await t.db.insert(events).values({
          workspaceId: w.workspaceId, sourceId: w.httpSourceId, eventId: "evt_legacy_erase_01", eventName: "page_view", type: "page",
          occurredAt: new Date("2026-12-10T10:00:00Z"), trust: 1, consentScope: "marketing", personKeys: [`ph:${legacyHash}`],
          payload: { event_id: "evt_legacy_erase_01", event_name: "page_view", type: "page", occurred_at: "2026-12-10T10:00:00.000Z", source: "web", identity: {}, traits: {}, context: { click_ids: {} }, consent: { scope: "marketing" }, properties: {} },
        });
        await query("INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at) VALUES ($1, $2, 'denied', $3)", [w.workspaceId, `ph:${legacyHash}`, now.toISOString()]);

        const erased = await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, { admin: true, body: { phone } });
        assert.equal(erased.status, 200, erased.text);

        const count = async (text: string) => Number((await query<{ n: string }>(text, [w.workspaceId])).rows[0]!.n);
        assert.equal(await count("SELECT count(*) AS n FROM cdp_profiles WHERE workspace_id = $1"), 0, "profile");
        assert.equal(await count("SELECT count(*) AS n FROM cdp_identities WHERE workspace_id = $1"), 0, "identity");
        assert.equal(await count("SELECT count(*) AS n FROM cdp_channel_endpoints WHERE workspace_id = $1"), 0, "endpoint");
        assert.equal(await count("SELECT count(*) AS n FROM events WHERE workspace_id = $1"), 0, "event");
        assert.equal(await count("SELECT count(*) AS n FROM consent_withdrawals WHERE workspace_id = $1"), 0, "withdrawal");
        const tombstones = await query<{ person_key_hash: string }>("SELECT person_key_hash FROM privacy_erasure_tombstones WHERE workspace_id = $1", [w.workspaceId]);
        for (const key of [`ph:${legacyHash}`, `ph:${canonicalHash}`]) {
          assert.ok(tombstones.rows.some((r) => r.person_key_hash === erasureHashOf(key)), `tombstone for ${key}`);
        }

        for (const [i, spelling] of ["+1 (555) 123-4567", "5551234567"].entries()) {
          const r = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [evt({
            type: "identify", event_name: "identify", event_id: `evt_legacy_after_${i}`, occurred_at: now.toISOString(),
            identity: { instance_id: `cid_legacy_after_${i}` }, traits: { phone: spelling },
          })] } });
          assert.equal(r.json.accepted, 0, `${spelling}: ${r.text}`);
          const upsert = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, { admin: true, body: { phone: spelling } });
          assert.deepEqual([upsert.status, upsert.json.error], [409, "profile_erased"], spelling);
        }
        assert.equal(await count("SELECT count(*) AS n FROM cdp_profiles WHERE workspace_id = $1"), 0, "no profile after refused writes");
      });
    }
  });
});
