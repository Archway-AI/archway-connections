import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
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
});
