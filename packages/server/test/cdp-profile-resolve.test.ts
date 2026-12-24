import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { erasePerson, erasureHashOf } from "../src/lifecycle.ts";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";

const sha256Hex = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
// The admin API needs proof of an SMS marketing opt-in.
const tcpa_evidence = { opt_in_method: "import", sender_id: "SHOP", disclosure_copy_hash: "e".repeat(64) };

describe("POST /admin/v1/workspaces/:ws/cdp/profiles/resolve", () => {
  it("resolves by normalized email, formatted phone, customer_id, external_id, instance_id, and profile_id", async (ctx) => {
    const clock = new Date("2026-12-15T12:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-basic", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const created = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        customer_id: "cust_maya_1",
        email: "maya.lin@example.test",
        phone: "+15125550199",
        external_id: "ext_crm_9001",
        instance_id: "cid_browser_42",
        attributes: {
          first_name: "Maya",
          country: "US",
          tier: "gold",
        },
      },
    });
    assert.equal(created.status, 201, created.text);
    const profileId = created.json.profile_id as string;

    const resolve = (body: Record<string, unknown>) =>
      t.call("POST", `${base}/profiles/resolve`, { admin: true, body });

    const byEmail = await resolve({ email: "  MAYA.LIN@Example.TEST  " });
    assert.equal(byEmail.status, 200, byEmail.text);
    assert.equal(byEmail.json.status, "resolved");
    assert.equal(byEmail.json.as_of, clock.toISOString());
    assert.equal(byEmail.json.profile.profile_id, profileId);
    assert.deepEqual(byEmail.json.profile.matched_by, {
      id_type: "email_hash",
      id_value_norm: sha256Hex("maya.lin@example.test"),
    });
    assert.equal(byEmail.json.profile.attributes.first_name, "Maya");
    assert.equal(byEmail.json.profile.attributes.country, "US");
    assert.equal(byEmail.json.profile.attributes.tier, "gold");
    assert.equal(byEmail.json.profile.identities.length, 5);
    assert.doesNotMatch(JSON.stringify(byEmail.json.profile.identities), /maya\.lin@example\.test|5125550199/);

    const byPhone = await resolve({ phone: " +1 (512) 555-0199 " });
    assert.equal(byPhone.status, 200, byPhone.text);
    assert.equal(byPhone.json.status, "resolved");
    assert.equal(byPhone.json.profile.profile_id, profileId);
    assert.deepEqual(byPhone.json.profile.matched_by, {
      id_type: "phone_hash",
      id_value_norm: sha256Hex("15125550199"),
    });

    const byCustomerId = await resolve({ customer_id: "  cust_maya_1  " });
    assert.equal(byCustomerId.status, 200, byCustomerId.text);
    assert.equal(byCustomerId.json.profile.profile_id, profileId);
    assert.deepEqual(byCustomerId.json.profile.matched_by, {
      id_type: "customer_id",
      id_value_norm: "cust_maya_1",
    });

    const byExternalId = await resolve({ external_id: "ext_crm_9001" });
    assert.equal(byExternalId.status, 200, byExternalId.text);
    assert.equal(byExternalId.json.profile.profile_id, profileId);
    assert.deepEqual(byExternalId.json.profile.matched_by, {
      id_type: "external_id",
      id_value_norm: "ext_crm_9001",
    });

    const byInstanceId = await resolve({ instance_id: "cid_browser_42" });
    assert.equal(byInstanceId.status, 200, byInstanceId.text);
    assert.equal(byInstanceId.json.profile.profile_id, profileId);
    assert.deepEqual(byInstanceId.json.profile.matched_by, {
      id_type: "instance_id",
      id_value_norm: "cid_browser_42",
    });

    const byProfileId = await resolve({ profile_id: profileId.toUpperCase() });
    assert.equal(byProfileId.status, 200, byProfileId.text);
    assert.equal(byProfileId.json.profile.profile_id, profileId);
    assert.deepEqual(byProfileId.json.profile.matched_by, {
      id_type: "profile_id",
      id_value_norm: profileId,
    });

    const byWorkspaceUuid = await t.call("POST", `/admin/v1/workspaces/${w.workspaceId}/cdp/profiles/resolve`, {
      admin: true,
      body: { email: "maya.lin@example.test" },
    });
    assert.equal(byWorkspaceUuid.status, 200, byWorkspaceUuid.text);
    assert.equal(byWorkspaceUuid.json.profile.profile_id, profileId);

    const uuidCustomer = randomUUID();
    const uuidProfile = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: { customer_id: uuidCustomer },
    });
    assert.equal(uuidProfile.status, 201, uuidProfile.text);
    const byUpperUuidCustomer = await resolve({ customer_id: uuidCustomer.toUpperCase() });
    assert.equal(byUpperUuidCustomer.status, 200, byUpperUuidCustomer.text);
    assert.equal(byUpperUuidCustomer.json.status, "resolved");
    assert.equal(byUpperUuidCustomer.json.profile.profile_id, uuidProfile.json.profile_id);

    const missing = await resolve({ email: "nobody@example.test" });
    assert.equal(missing.status, 200, missing.text);
    assert.deepEqual(missing.json, { status: "not_found", as_of: clock.toISOString() });

    const existingGet = await t.call("GET", `${base}/profiles/${profileId}`, { admin: true });
    assert.equal(existingGet.status, 200, existingGet.text);
    assert.equal(existingGet.json.profile_id, profileId);
    assert.equal(existingGet.json.attributes.first_name, "Maya");
  });

  it("enforces deterministic identifier priority order when multiple identifiers match different profiles", async (ctx) => {
    const t = await createTestApp({ cdpEnabled: true });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-priority", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const createProfile = async (body: Record<string, unknown>) => {
      const res = await t.call("POST", `${base}/profiles`, { admin: true, body });
      assert.equal(res.status, 201, res.text);
      return res.json.profile_id as string;
    };

    const pDirect = await createProfile({ attributes: { tier: "direct" } });
    const pCustomer = await createProfile({ customer_id: "cust_prio", attributes: { tier: "customer" } });
    const pEmail = await createProfile({ email: "prio@example.test", attributes: { tier: "email" } });
    const pPhone = await createProfile({ phone: "+14155550100", attributes: { tier: "phone" } });
    const pExternal = await createProfile({ external_id: "ext_prio", attributes: { tier: "external" } });
    const pInstance = await createProfile({ instance_id: "cid_prio", attributes: { tier: "instance" } });

    const resolve = (body: Record<string, unknown>) =>
      t.call("POST", `${base}/profiles/resolve`, { admin: true, body });

    const step0 = await resolve({
      profile_id: pDirect,
      customer_id: "cust_prio",
      email: "prio@example.test",
      phone: "415-555-0100",
      external_id: "ext_prio",
      instance_id: "cid_prio",
    });
    assert.equal(step0.status, 200, step0.text);
    assert.equal(step0.json.profile.profile_id, pDirect);
    assert.equal(step0.json.profile.matched_by.id_type, "profile_id");

    const step1 = await resolve({
      customer_id: "cust_prio",
      email: "prio@example.test",
      phone: "+1 (415) 555-0100",
      external_id: "ext_prio",
      instance_id: "cid_prio",
    });
    assert.equal(step1.status, 200, step1.text);
    assert.equal(step1.json.profile.profile_id, pCustomer);
    assert.equal(step1.json.profile.matched_by.id_type, "customer_id");

    const step2 = await resolve({
      email: "PRIO@EXAMPLE.TEST",
      phone: "+1 (415) 555-0100",
      external_id: "ext_prio",
      instance_id: "cid_prio",
    });
    assert.equal(step2.status, 200, step2.text);
    assert.equal(step2.json.profile.profile_id, pEmail);
    assert.equal(step2.json.profile.matched_by.id_type, "email_hash");

    const step3 = await resolve({
      phone: "+1 (415) 555-0100",
      external_id: "ext_prio",
      instance_id: "cid_prio",
    });
    assert.equal(step3.status, 200, step3.text);
    assert.equal(step3.json.profile.profile_id, pPhone);
    assert.equal(step3.json.profile.matched_by.id_type, "phone_hash");

    const step4 = await resolve({
      external_id: "ext_prio",
      instance_id: "cid_prio",
    });
    assert.equal(step4.status, 200, step4.text);
    assert.equal(step4.json.profile.profile_id, pExternal);
    assert.equal(step4.json.profile.matched_by.id_type, "external_id");

    const step5 = await resolve({ instance_id: "cid_prio" });
    assert.equal(step5.status, 200, step5.text);
    assert.equal(step5.json.profile.profile_id, pInstance);
    assert.equal(step5.json.profile.matched_by.id_type, "instance_id");

    const fallback = await resolve({
      profile_id: randomUUID(),
      customer_id: "missing_customer",
      email: "prio@example.test",
    });
    assert.equal(fallback.status, 200, fallback.text);
    assert.equal(fallback.json.profile.profile_id, pEmail);
    assert.equal(fallback.json.profile.matched_by.id_type, "email_hash");
  });

  it("fails closed on erasure tombstones with zero PII, attributes, consent, account, or events", async (ctx) => {
    const clock = new Date("2026-12-15T12:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-erased", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const created = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        customer_id: "cust_erase_me",
        email: "erase.me@example.test",
        phone: "+15125550188",
        external_id: "ext_erase_me",
        instance_id: "cid_erase_me",
        attributes: { first_name: "Secret", country: "US", tier: "vip" },
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
      },
    });
    assert.equal(created.status, 201, created.text);
    const erasedPid = created.json.profile_id as string;

    await t.db.execute(sql`
      INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties)
      VALUES (${w.workspaceId}::uuid, 'evt_erase_1', ${erasedPid}::uuid, 'page_view', ${clock.toISOString()}::timestamptz, '{"product_id":"sku_erased"}'::jsonb)
    `);

    await erasePerson(t.deps, w.workspaceId, { email: "erase.me@example.test" });

    const resolve = (body: Record<string, unknown>) =>
      t.call("POST", `${base}/profiles/resolve`, { admin: true, body });

    const byPid = await resolve({ profile_id: erasedPid, include_events: true });
    assert.equal(byPid.status, 200, byPid.text);
    assert.deepEqual(byPid.json, { status: "erased", as_of: clock.toISOString(), profile_id: erasedPid });
    assert.deepEqual(Object.keys(byPid.json).sort(), ["as_of", "profile_id", "status"]);
    assert.doesNotMatch(byPid.text, /Secret|sku_erased|vip|subscribed/);

    for (const lookup of [
      { email: "ERASE.ME@example.test" },
      { phone: "+1 (512) 555-0188", include_events: true },
      { customer_id: "cust_erase_me" },
      { external_id: "ext_erase_me" },
      { instance_id: "cid_erase_me" },
    ]) {
      const res = await resolve(lookup);
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(res.json, { status: "erased", as_of: clock.toISOString(), profile_id: null });
      assert.deepEqual(Object.keys(res.json).sort(), ["as_of", "profile_id", "status"]);
    }

    const residual = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        email: "tombstone.row@example.test",
        attributes: { first_name: "Residual", country: "CA" },
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
      },
    });
    assert.equal(residual.status, 201, residual.text);
    const residualPid = residual.json.profile_id as string;
    await t.db.execute(sql`
      INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id)
      VALUES (${w.workspaceId}::uuid, ${erasureHashOf(`profile:${residualPid}`)}, 'direct-tombstone-test')
    `);

    const byResidualEmail = await resolve({ email: "tombstone.row@example.test", include_events: true });
    assert.equal(byResidualEmail.status, 200, byResidualEmail.text);
    assert.deepEqual(byResidualEmail.json, { status: "erased", as_of: clock.toISOString(), profile_id: residualPid });
    assert.doesNotMatch(byResidualEmail.text, /Residual|subscribed/);

    const active = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: { customer_id: "cust_still_active", attributes: { first_name: "Active" } },
    });
    assert.equal(active.status, 201, active.text);

    const mixedWithErased = await resolve({ customer_id: "cust_still_active", email: "erase.me@example.test" });
    assert.equal(mixedWithErased.status, 200, mixedWithErased.text);
    assert.deepEqual(mixedWithErased.json, { status: "erased", as_of: clock.toISOString(), profile_id: null });
    assert.doesNotMatch(mixedWithErased.text, /Active/);
  });

  it("enforces strict workspace isolation across active profiles and erasure tombstones", async (ctx) => {
    const clock = new Date("2026-12-15T12:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const wsA = await seedWorkspace(t, { slug: "tenant-a", scope: "marketing" });
    const wsB = await seedWorkspace(t, { slug: "tenant-b", scope: "marketing" });

    const createdB = await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/profiles`, {
      admin: true,
      body: {
        customer_id: "shared_cust_1",
        email: "tenant.only@example.test",
        phone: "+15125550155",
        external_id: "shared_ext_1",
        instance_id: "shared_cid_1",
        attributes: { first_name: "TenantBOnly", country: "GB" },
      },
    });
    assert.equal(createdB.status, 201, createdB.text);
    const pidB = createdB.json.profile_id as string;

    for (const body of [
      { profile_id: pidB },
      { customer_id: "shared_cust_1" },
      { email: "tenant.only@example.test" },
      { phone: "+1 (512) 555-0155" },
      { external_id: "shared_ext_1" },
      { instance_id: "shared_cid_1" },
    ]) {
      const cross = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/profiles/resolve`, { admin: true, body });
      assert.equal(cross.status, 200, cross.text);
      assert.deepEqual(cross.json, { status: "not_found", as_of: clock.toISOString() });
      assert.doesNotMatch(cross.text, /TenantBOnly/);
    }

    const createdA = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/profiles`, {
      admin: true,
      body: { email: "tenant.only@example.test", attributes: { first_name: "TenantAUser" } },
    });
    assert.equal(createdA.status, 201, createdA.text);

    await erasePerson(t.deps, wsB.workspaceId, { email: "tenant.only@example.test" });

    const resolvedInA = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/profiles/resolve`, {
      admin: true,
      body: { email: "tenant.only@example.test" },
    });
    assert.equal(resolvedInA.status, 200, resolvedInA.text);
    assert.equal(resolvedInA.json.status, "resolved");
    assert.equal(resolvedInA.json.profile.profile_id, createdA.json.profile_id);
    assert.equal(resolvedInA.json.profile.attributes.first_name, "TenantAUser");

    const erasedInB = await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/profiles/resolve`, {
      admin: true,
      body: { email: "tenant.only@example.test" },
    });
    assert.equal(erasedInB.status, 200, erasedInB.text);
    assert.equal(erasedInB.json.status, "erased");
  });

  it("returns privacy-filtered attributes, consent precedence, scores, segments, account, and bounded recent_events", async (ctx) => {
    let clock = new Date("2026-06-26T00:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-360", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const created = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        customer_id: "vip_360_1",
        email: "vip.360@example.test",
        attributes: {
          first_name: "Elena",
          country: "US",
          timezone: "America/Los_Angeles",
          tier: "platinum",
          ssn_last4: "4321",
          raw_email: "vip.360@example.test",
          email_hash: "should_not_appear",
          unregistered_secret: "strip_me",
        },
        consent: [
          { channel: "email", purpose: "marketing", status: "subscribed", effective_at: "2026-06-20T00:00:00.000Z" },
          { channel: "email", purpose: "marketing", status: "unsubscribed", effective_at: "2026-06-22T00:00:00.000Z" },
          { channel: "sms", purpose: "marketing", status: "subscribed", effective_at: "2026-06-20T00:00:00.000Z", tcpa_evidence },
          { channel: "sms", purpose: "marketing", status: "unsubscribed", effective_at: "2026-07-01T00:00:00.000Z" },
          { channel: "analytics", purpose: "analytics", status: "subscribed", effective_at: "2026-06-20T00:00:00.000Z" },
        ],
      },
    });
    assert.equal(created.status, 201, created.text);
    const profileId = created.json.profile_id as string;

    await t.db.execute(sql`
      UPDATE cdp_profiles SET created_at = '2026-01-01T00:00:00Z'::timestamptz
      WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${profileId}::uuid
    `);

    await t.db.execute(sql`
      INSERT INTO commerce_orders (workspace_id, order_id, profile_id, status, currency, total_minor, created_at)
      VALUES
        (${w.workspaceId}::uuid, 'ord_360_1', ${profileId}::uuid, 'paid', 'USD', 8000, '2026-02-01T14:00:00Z'),
        (${w.workspaceId}::uuid, 'ord_360_2', ${profileId}::uuid, 'paid', 'USD', 12000, '2026-06-25T14:00:00Z')
    `);

    for (let i = 1; i <= 15; i++) {
      const minute = String(i).padStart(2, "0");
      await t.db.execute(sql`
        INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, source_trust)
        VALUES (
          ${w.workspaceId}::uuid,
          ${`evt_360_${minute}`},
          ${profileId}::uuid,
          'message_opened',
          ${`2026-06-25T22:${minute}:00.000Z`}::timestamptz,
          ${JSON.stringify({
            channel: "email",
            verified_human: true,
            product_id: `sku_${minute}`,
            raw_email: "leaked@example.test",
            ssn: "000-00-0000",
          })}::jsonb,
          2
        )
      `);
    }

    const groupIngest = await t.call("POST", "/v1/batch", {
      key: w.writeKey,
      body: {
        events: [
          evt({
            type: "group",
            event_name: "group",
            occurred_at: "2026-06-25T10:00:00.000Z",
            identity: { user_id: "vip_360_1" },
            account_id: "acct_acme_corp",
            consent: { scope: "marketing" },
          }),
        ],
      },
    });
    assert.equal(groupIngest.status, 202, groupIngest.text);

    const scoreRes = await t.call("POST", `${base}/scores/compute`, {
      admin: true,
      body: { asOf: clock.toISOString(), currency: "USD" },
    });
    assert.equal(scoreRes.status, 200, scoreRes.text);

    const vipAud = await t.call("POST", `${base}/audiences`, {
      admin: true,
      body: {
        name: "US Platinum",
        ir: {
          version: "audience-ir/1",
          workspaceId: w.workspaceId,
          parentModel: "customers",
          root: {
            kind: "group",
            op: "and",
            children: [
              { kind: "property", property: "country", op: "eq", value: "US" },
              { kind: "property", property: "tier", op: "eq", value: "platinum" },
            ],
          },
        },
      },
    });
    assert.equal(vipAud.status, 201, vipAud.text);

    const nonMatchAud = await t.call("POST", `${base}/audiences`, {
      admin: true,
      body: {
        name: "Canada Only",
        ir: {
          version: "audience-ir/1",
          workspaceId: w.workspaceId,
          parentModel: "customers",
          root: { kind: "property", property: "country", op: "eq", value: "CA" },
        },
      },
    });
    assert.equal(nonMatchAud.status, 201, nonMatchAud.text);

    const mat = await t.call("POST", `${base}/materialize`, { admin: true, body: { emit_cohort_events: false } });
    assert.equal(mat.status, 200, mat.text);

    const resolve = (body: Record<string, unknown>) =>
      t.call("POST", `${base}/profiles/resolve`, { admin: true, body });

    const defaultRes = await resolve({ customer_id: "vip_360_1" });
    assert.equal(defaultRes.status, 200, defaultRes.text);
    assert.equal(defaultRes.json.status, "resolved");
    const p = defaultRes.json.profile;

    assert.deepEqual(
      Object.keys(p).sort(),
      ["account", "attributes", "consent", "identities", "matched_by", "objects", "profile_id", "recent_events", "scores", "segments"],
    );
    assert.deepEqual(p.objects, {});
    assert.deepEqual(p.attributes, {
      first_name: "Elena",
      country: "US",
      timezone: "America/Los_Angeles",
      tier: "platinum",
    });
    assert.equal("ssn_last4" in p.attributes, false);
    assert.equal("raw_email" in p.attributes, false);
    assert.equal("email_hash" in p.attributes, false);
    assert.equal("unregistered_secret" in p.attributes, false);

    assert.deepEqual(p.consent, {
      "email:marketing": "unsubscribed",
      "sms:marketing": "subscribed",
      "analytics:analytics": "subscribed",
    });

    assert.equal(p.scores.engagement_status, "active");
    assert.equal(p.scores.best_send_hour, 15);
    assert.ok(Number(p.scores.predicted_clv_365d) > 0);
    assert.equal("email_subscribed" in p.scores, false);

    assert.deepEqual(p.segments, [{ audience_id: vipAud.json.audience_id, name: "US Platinum" }]);

    assert.ok(p.account !== null);
    assert.equal(p.account.external_id, "acct_acme_corp");
    assert.match(p.account.account_id, /^[0-9a-f-]{36}$/);
    assert.ok(Date.parse(p.account.linked_at) > 0);

    assert.deepEqual(p.recent_events, []);

    const withDefaultEvents = await resolve({ customer_id: "vip_360_1", include_events: true });
    assert.equal(withDefaultEvents.status, 200, withDefaultEvents.text);
    assert.equal(withDefaultEvents.json.profile.recent_events.length, 10);
    assert.equal(withDefaultEvents.json.profile.recent_events[0].event_id, "evt_360_15");
    assert.equal(withDefaultEvents.json.profile.recent_events[9].event_id, "evt_360_06");
    assert.equal(withDefaultEvents.json.profile.recent_events[0].properties.product_id, "sku_15");
    assert.equal("raw_email" in withDefaultEvents.json.profile.recent_events[0].properties, false);
    assert.equal("ssn" in withDefaultEvents.json.profile.recent_events[0].properties, false);

    const withThreeEvents = await resolve({ customer_id: "vip_360_1", include_events: true, events_limit: 3 });
    assert.equal(withThreeEvents.status, 200, withThreeEvents.text);
    assert.equal(withThreeEvents.json.profile.recent_events.length, 3);
    assert.deepEqual(
      withThreeEvents.json.profile.recent_events.map((e: { event_id: string }) => e.event_id),
      ["evt_360_15", "evt_360_14", "evt_360_13"],
    );

    const withMaxEvents = await resolve({ customer_id: "vip_360_1", include_events: true, events_limit: 25 });
    assert.equal(withMaxEvents.status, 200, withMaxEvents.text);
    assert.equal(withMaxEvents.json.profile.recent_events.length, 16);

    await t.call("PUT", `${base}/idr-policy`, { admin: true, body: { enable_account_graph: false } });
    const withoutAccountGraph = await resolve({ customer_id: "vip_360_1" });
    assert.equal(withoutAccountGraph.json.profile.account, null);

    await t.db.execute(sql`
      INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at)
      VALUES (${w.workspaceId}::uuid, 'uid:vip_360_1', 'denied', '2026-06-25T12:00:00.000Z'::timestamptz)
    `);
    const afterWithdrawal = await resolve({ customer_id: "vip_360_1" });
    assert.equal(afterWithdrawal.json.profile.consent["sms:marketing"], "unsubscribed");
    assert.equal(afterWithdrawal.json.profile.consent["analytics:analytics"], "unsubscribed");

    clock = new Date("2026-06-26T01:00:00.000Z");
    await t.call("POST", `${base}/profiles/${profileId}/consent`, {
      admin: true,
      body: { channel: "sms", purpose: "marketing", status: "subscribed", effective_at: clock.toISOString(), tcpa_evidence },
    });
    const afterRegrant = await resolve({ customer_id: "vip_360_1" });
    assert.equal(afterRegrant.json.profile.consent["sms:marketing"], "subscribed");

    await t.call("PATCH", `${base}/profiles/${profileId}`, { admin: true, body: { suppressed: true } });
    const afterSuppress = await resolve({ customer_id: "vip_360_1" });
    assert.equal(afterSuppress.json.profile.consent["sms:marketing"], "suppressed");
  });

  it("enforces custom Data Graph privacy firewall and hides unready segments", async (ctx) => {
    const t = await createTestApp({ cdpEnabled: true });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-custom-graph", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const graph = {
      parentModel: "person",
      models: {
        person: {
          name: "person",
          kind: "parent",
          tableName: "cdp_profiles",
          primaryKey: "profile_id",
          columns: {
            profile_id: { name: "profile_id", valueType: "uuid", sensitivity: "public", allowed_uses: ["segmentation", "personalization"] },
            nickname: { name: "nickname", valueType: "string", sensitivity: "public", allowed_uses: ["segmentation", "personalization"] },
            cohort_only: { name: "cohort_only", valueType: "string", sensitivity: "internal", allowed_uses: ["segmentation"] },
            private_secret: { name: "private_secret", valueType: "string", sensitivity: "secret", allowed_uses: ["personalization"] },
          },
        },
      },
    };
    const putGraph = await t.call("PUT", `${base}/data-graph`, { admin: true, body: { graph } });
    assert.equal(putGraph.status, 200, putGraph.text);

    const created = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        customer_id: "graph_cust_1",
        attributes: {
          nickname: "Ace",
          cohort_only: "seg_only_value",
          private_secret: "top_secret",
          unregistered: "drop_me",
        },
      },
    });
    assert.equal(created.status, 201, created.text);
    const pid = created.json.profile_id as string;

    await t.db.execute(sql`
      INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties)
      VALUES (${w.workspaceId}::uuid, 'evt_cg_1', ${pid}::uuid, 'page_view', now(), '{"page":"home"}'::jsonb)
    `);
    await t.db.execute(sql`
      UPDATE cdp_profiles SET audiences_cache = ${JSON.stringify({ [randomUUID()]: true })}::jsonb
      WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${pid}::uuid
    `);

    const resolved = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { customer_id: "graph_cust_1", include_events: true },
    });
    assert.equal(resolved.status, 200, resolved.text);
    assert.deepEqual(resolved.json.profile.attributes, { nickname: "Ace" });
    assert.deepEqual(resolved.json.profile.segments, []);
    assert.deepEqual(resolved.json.profile.recent_events, []);
  });

  it("rejects invalid or empty bodies with 400, enforces admin auth, and stays unavailable when CDP is disabled", async (ctx) => {
    const t = await createTestApp({ cdpEnabled: true });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-validation" });
    const path = `/admin/v1/workspaces/${w.slug}/cdp/profiles/resolve`;

    assert.equal((await t.call("POST", path, { body: { email: "a@example.test" } })).status, 401);
    assert.equal(
      (await t.call("POST", "/admin/v1/workspaces/nonexistent-ws/cdp/profiles/resolve", { admin: true, body: { email: "a@example.test" } })).status,
      404,
    );

    const invalidBodies: unknown[] = [
      {},
      { include_events: true },
      { events_limit: 5 },
      { profile_id: "not-a-uuid" },
      { email: "not-an-email" },
      { email: "   " },
      { phone: "123" },
      { customer_id: "   " },
      { external_id: "" },
      { instance_id: "" },
      { customer_id: "ok", events_limit: 0 },
      { customer_id: "ok", events_limit: 26 },
      { customer_id: "ok", events_limit: 2.5 },
      { customer_id: "ok", include_events: "yes" },
      { customer_id: "bad\0value" },
    ];
    for (const body of invalidBodies) {
      const res = await t.call("POST", path, { admin: true, body });
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}, got ${res.status}: ${res.text}`);
      assert.equal(res.json.error, "invalid_body");
    }

    const badJson = await t.call("POST", path, { admin: true, raw: "{not-json" });
    assert.equal(badJson.status, 400, badJson.text);
    assert.equal(badJson.json.error, "invalid_body");

    const poison = await t.call("POST", path, { admin: true, body: { customer_id: "null" } });
    assert.equal(poison.status, 200, poison.text);
    assert.equal(poison.json.status, "not_found");

    const nonDigitPhone = await t.call("POST", path, { admin: true, body: { phone: "-------" } });
    assert.equal(nonDigitPhone.status, 200, nonDigitPhone.text);
    assert.equal(nonDigitPhone.json.status, "not_found");

    const off = await createTestApp({ cdpEnabled: false });
    ctx.after(() => off.drop());
    const wOff = await seedWorkspace(off, { slug: "resolve-cdp-off" });
    const offRes = await off.call("POST", `/admin/v1/workspaces/${wOff.slug}/cdp/profiles/resolve`, {
      admin: true,
      body: { email: "a@example.test" },
    });
    assert.equal(offRes.status, 404, offRes.text);
  });

  it("fails closed when a lower-priority identifier matches a profile tombstoned only by profile_id", async (ctx) => {
    const clock = new Date("2026-12-15T12:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-mixed-tombstone", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const active = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        customer_id: "active_high_prio",
        attributes: { first_name: "ActiveWinner", country: "US" },
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
      },
    });
    assert.equal(active.status, 201, active.text);
    const activePid = active.json.profile_id as string;

    const tombstoned = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        email: "tomb.pid.only@example.test",
        instance_id: "cid_tomb_pid_only",
        attributes: { first_name: "ErasedLowerPrio" },
      },
    });
    assert.equal(tombstoned.status, 201, tombstoned.text);
    const tombPid = tombstoned.json.profile_id as string;

    await t.db.execute(sql`
      INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id)
      VALUES (${w.workspaceId}::uuid, ${erasureHashOf(`profile:${tombPid}`)}, 'pid-only-tombstone')
    `);

    const mixedIdentity = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: {
        customer_id: "active_high_prio",
        email: "tomb.pid.only@example.test",
        include_events: true,
      },
    });
    assert.equal(mixedIdentity.status, 200, mixedIdentity.text);
    assert.deepEqual(mixedIdentity.json, {
      status: "erased",
      as_of: clock.toISOString(),
      profile_id: tombPid,
    });
    assert.doesNotMatch(mixedIdentity.text, /ActiveWinner|ErasedLowerPrio|subscribed/);

    const mixedDirectAndLower = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: {
        profile_id: activePid,
        instance_id: "cid_tomb_pid_only",
      },
    });
    assert.equal(mixedDirectAndLower.status, 200, mixedDirectAndLower.text);
    assert.deepEqual(mixedDirectAndLower.json, {
      status: "erased",
      as_of: clock.toISOString(),
      profile_id: tombPid,
    });
    assert.doesNotMatch(mixedDirectAndLower.text, /ActiveWinner|ErasedLowerPrio/);
  });

  it("enforces endpoint-scoped consent matching /recipient precedence across multiple addresses", async (ctx) => {
    const clock = new Date("2026-12-15T12:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-endpoint-consent", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const pid = randomUUID();
    const epA = randomUUID();
    const epB = randomUUID();
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id, attributes)
      VALUES (${w.workspaceId}::uuid, ${pid}::uuid, '{"first_name":"Ada","country":"US"}'::jsonb)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority)
      VALUES
        (${w.workspaceId}::uuid, 'customer_id', 'cust_multi_ep', ${pid}::uuid, 10),
        (${w.workspaceId}::uuid, 'email_hash', ${sha256Hex("a@example.test")}, ${pid}::uuid, 20),
        (${w.workspaceId}::uuid, 'email_hash', ${sha256Hex("b@example.test")}, ${pid}::uuid, 20)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at)
      VALUES
        (${w.workspaceId}::uuid, ${epA}::uuid, ${pid}::uuid, 'email', 'a@example.test', ${sha256Hex("a@example.test")}, 'active', '2026-12-14T10:00:00Z'::timestamptz),
        (${w.workspaceId}::uuid, ${epB}::uuid, ${pid}::uuid, 'email', 'b@example.test', ${sha256Hex("b@example.test")}, 'active', '2026-12-14T11:00:00Z'::timestamptz)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, endpoint_id, channel, purpose, status, source, effective_at)
      VALUES
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid}::uuid, ${epB}::uuid, 'email', 'marketing', 'unsubscribed', 'link', '2026-12-14T11:05:00Z'::timestamptz),
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid}::uuid, ${epA}::uuid, 'email', 'marketing', 'subscribed', 'form', '2026-12-14T11:10:00Z'::timestamptz)
    `);

    const recip = await t.call("GET", `${base}/profiles/${pid}/recipient?channel=email&purpose=marketing`, { admin: true });
    assert.equal(recip.status, 200, recip.text);
    assert.equal(recip.json.consent_status, "unsubscribed");

    for (const body of [{ profile_id: pid }, { customer_id: "cust_multi_ep" }, { email: "b@example.test" }]) {
      const res = await t.call("POST", `${base}/profiles/resolve`, { admin: true, body });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.profile.consent["email:marketing"], "unsubscribed");
    }

    const pid2 = randomUUID();
    const epOld = randomUUID();
    const epNew = randomUUID();
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id)
      VALUES (${w.workspaceId}::uuid, ${pid2}::uuid)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority)
      VALUES
        (${w.workspaceId}::uuid, 'email_hash', ${sha256Hex("old@example.test")}, ${pid2}::uuid, 20),
        (${w.workspaceId}::uuid, 'email_hash', ${sha256Hex("new@example.test")}, ${pid2}::uuid, 20)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at)
      VALUES
        (${w.workspaceId}::uuid, ${epOld}::uuid, ${pid2}::uuid, 'email', 'old@example.test', ${sha256Hex("old@example.test")}, 'active', '2026-12-14T10:00:00Z'::timestamptz),
        (${w.workspaceId}::uuid, ${epNew}::uuid, ${pid2}::uuid, 'email', 'new@example.test', ${sha256Hex("new@example.test")}, 'active', '2026-12-14T11:00:00Z'::timestamptz)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, endpoint_id, channel, purpose, status, source, effective_at)
      VALUES
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid2}::uuid, ${epOld}::uuid, 'email', 'marketing', 'unsubscribed', 'link', '2026-12-14T11:05:00Z'::timestamptz),
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid2}::uuid, ${epNew}::uuid, 'email', 'marketing', 'subscribed', 'form', '2026-12-14T11:10:00Z'::timestamptz)
    `);

    const matchedOld = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { email: "old@example.test" },
    });
    assert.equal(matchedOld.status, 200, matchedOld.text);
    assert.equal(matchedOld.json.profile.consent["email:marketing"], "unsubscribed");

    await t.db.execute(sql`
      UPDATE cdp_channel_endpoints SET status = 'suppressed'
      WHERE workspace_id = ${w.workspaceId}::uuid AND endpoint_id = ${epNew}::uuid
    `);
    const suppressedMatched = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { email: "new@example.test" },
    });
    assert.equal(suppressedMatched.status, 200, suppressedMatched.text);
    assert.equal(suppressedMatched.json.profile.consent["email:marketing"], "suppressed");
  });

  it("strips nested PII objects and scalar-mismatched payloads in attributes and recent_events properties", async (ctx) => {
    const clock = new Date("2026-12-15T12:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-nested-privacy", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const pid = randomUUID();
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id, attributes)
      VALUES (
        ${w.workspaceId}::uuid,
        ${pid}::uuid,
        ${JSON.stringify({
          first_name: "Ada",
          country: "US",
          tier: { raw_email: "smuggled.attr@example.test", ssn: "123-45-6789" },
          locale: ["en-US", { email: "smuggled.arr@example.test" }],
          orders_count: { secret: "not-an-integer" },
        })}::jsonb
      )
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties)
      VALUES (
        ${w.workspaceId}::uuid,
        'evt_nested_1',
        ${pid}::uuid,
        'product_viewed',
        ${clock.toISOString()}::timestamptz,
        ${JSON.stringify({
          product_id: "sku_safe_1",
          category: { raw_email: "smuggled.cat@example.test" },
          meta: {
            raw_email: "nested.email@example.test",
            ssn_last4: "9876",
            phone: "555-0199",
            campaign: "spring",
          },
          items: [
            { product_id: "sku_item_1", email: "item.email@example.test", qty: 2 },
          ],
        })}::jsonb
      )
    `);

    const res = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: pid, include_events: true },
    });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.profile.attributes, { first_name: "Ada", country: "US" });
    assert.equal(res.json.profile.recent_events.length, 1);
    assert.deepEqual(res.json.profile.recent_events[0].properties, {
      product_id: "sku_safe_1",
      meta: { campaign: "spring" },
      items: [{ product_id: "sku_item_1", qty: 2 }],
    });
    assert.doesNotMatch(
      res.text,
      /smuggled\.attr|smuggled\.arr|smuggled\.cat|nested\.email|item\.email|123-45-6789|9876|555-0199|not-an-integer/,
    );
  });

  it("reads Data Graph policy and profile data from one REPEATABLE READ READ ONLY snapshot", async (ctx) => {
    const t = await createTestApp({ cdpEnabled: true });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-snapshot", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const created = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        customer_id: "snap_cust_1",
        attributes: { first_name: "BeforeTightening", country: "US" },
      },
    });
    assert.equal(created.status, 201, created.text);
    const pid = created.json.profile_id as string;

    const tightenedGraph = {
      parentModel: "person",
      models: {
        person: {
          name: "person",
          kind: "parent",
          tableName: "cdp_profiles",
          primaryKey: "profile_id",
          columns: {
            profile_id: { name: "profile_id", valueType: "uuid", sensitivity: "public", allowed_uses: ["segmentation", "personalization"] },
            country: { name: "country", valueType: "string", sensitivity: "public", allowed_uses: ["segmentation", "personalization"] },
            first_name: { name: "first_name", valueType: "string", sensitivity: "secret", allowed_uses: ["personalization"] },
          },
        },
      },
    };

    const origConnect = t.runtimePool.connect.bind(t.runtimePool) as (...args: unknown[]) => unknown;
    let injected = false;
    let sawRepeatableRead = false;
    (t.runtimePool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
      if (typeof args[0] === "function") return origConnect(...args);
      return (origConnect(...args) as Promise<{ query: (...qArgs: unknown[]) => Promise<unknown>; release: () => void }>).then((client) => {
        if (injected) return client;
        const origQuery = client.query.bind(client);
        client.query = async (...qArgs: unknown[]) => {
          const text = typeof qArgs[0] === "string" ? qArgs[0] : "";
          if (text.includes("REPEATABLE READ READ ONLY")) sawRepeatableRead = true;
          const result = await origQuery(...qArgs);
          if (!injected && text.includes("cdp_data_graphs") && text.includes("cdp_managed_trait_keys")) {
            injected = true;
            const putRes = await t.call("PUT", `${base}/data-graph`, { admin: true, body: { graph: tightenedGraph } });
            assert.equal(putRes.status, 200, putRes.text);
            await t.db.execute(sql`
              UPDATE cdp_profiles
              SET attributes = '{"first_name":"SensitiveAfterTightening","country":"US"}'::jsonb
              WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${pid}::uuid
            `);
          }
          return result;
        };
        return client;
      });
    };

    try {
      const inFlight = await t.call("POST", `${base}/profiles/resolve`, {
        admin: true,
        body: { customer_id: "snap_cust_1" },
      });
      assert.equal(inFlight.status, 200, inFlight.text);
      assert.equal(sawRepeatableRead, true);
      assert.equal(injected, true);
      assert.deepEqual(inFlight.json.profile.attributes, { first_name: "BeforeTightening", country: "US" });
      assert.doesNotMatch(inFlight.text, /SensitiveAfterTightening/);
    } finally {
      (t.runtimePool as unknown as { connect: unknown }).connect = origConnect;
    }

    const afterTightening = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { customer_id: "snap_cust_1" },
    });
    assert.equal(afterTightening.status, 200, afterTightening.text);
    assert.deepEqual(afterTightening.json.profile.attributes, { country: "US" });
    assert.doesNotMatch(afterTightening.text, /SensitiveAfterTightening/);
  });

  it("evaluates consent cutoff and withdrawal ordering at full PostgreSQL microsecond precision", async (ctx) => {
    const clock = new Date("2026-06-26T00:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-microsecond-consent", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const created = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: { customer_id: "micro_cust_1" },
    });
    assert.equal(created.status, 201, created.text);
    const pid = created.json.profile_id as string;

    await t.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
      VALUES
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid}::uuid, 'email', 'marketing', 'subscribed', 'test', '2026-06-25T23:59:59.999200Z'::timestamptz),
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid}::uuid, 'email', 'marketing', 'unsubscribed', 'test', '2026-06-26T00:00:00.000500Z'::timestamptz),
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid}::uuid, 'sms', 'marketing', 'subscribed', 'test', '2026-06-25T10:00:00.000200Z'::timestamptz),
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid}::uuid, 'sms', 'marketing', 'unsubscribed', 'test', '2026-06-25T10:00:00.000800Z'::timestamptz),
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid}::uuid, 'push', 'marketing', 'subscribed', 'test', '2026-06-25T10:00:00.000200Z'::timestamptz),
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid}::uuid, 'in_app', 'marketing', 'subscribed', 'test', '2026-06-25T10:00:00.000900Z'::timestamptz)
    `);
    await t.db.execute(sql`
      INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at)
      VALUES (${w.workspaceId}::uuid, 'uid:micro_cust_1', 'denied', '2026-06-25T10:00:00.000600Z'::timestamptz)
    `);

    const res = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { customer_id: "micro_cust_1" },
    });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.profile.consent, {
      "email:marketing": "subscribed",
      "sms:marketing": "unsubscribed",
      "push:marketing": "unsubscribed",
      "in_app:marketing": "subscribed",
    });
  });

  it("overrides ads consent when scoped to or backed by an inactive endpoint", async (ctx) => {
    const clock = new Date("2026-12-15T12:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-ads-inactive-ep", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const pid1 = randomUUID();
    const epSup = randomUUID();
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${w.workspaceId}::uuid, ${pid1}::uuid)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority)
      VALUES (${w.workspaceId}::uuid, 'email_hash', ${sha256Hex("sup.ads@example.test")}, ${pid1}::uuid, 20)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at)
      VALUES (${w.workspaceId}::uuid, ${epSup}::uuid, ${pid1}::uuid, 'email', 'sup.ads@example.test', ${sha256Hex("sup.ads@example.test")}, 'suppressed', '2026-12-14T11:00:00Z'::timestamptz)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, endpoint_id, channel, purpose, status, source, effective_at)
      VALUES (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid1}::uuid, ${epSup}::uuid, 'ads', 'marketing', 'subscribed', 'form', '2026-12-14T11:05:00Z'::timestamptz)
    `);

    const supAds = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { email: "sup.ads@example.test" },
    });
    assert.equal(supAds.status, 200, supAds.text);
    assert.equal(supAds.json.profile.consent["ads:marketing"], "suppressed");

    const supAdsByPid = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: pid1 },
    });
    assert.equal(supAdsByPid.status, 200, supAdsByPid.text);
    assert.equal(supAdsByPid.json.profile.consent["ads:marketing"], "suppressed");

    const pid2 = randomUUID();
    const epBounced = randomUUID();
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${w.workspaceId}::uuid, ${pid2}::uuid)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority)
      VALUES (${w.workspaceId}::uuid, 'phone_hash', ${sha256Hex("15125550133")}, ${pid2}::uuid, 30)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at)
      VALUES (${w.workspaceId}::uuid, ${epBounced}::uuid, ${pid2}::uuid, 'sms', '+15125550133', ${sha256Hex("15125550133")}, 'bounced', '2026-12-14T11:00:00Z'::timestamptz)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, endpoint_id, channel, purpose, status, source, effective_at)
      VALUES (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid2}::uuid, ${epBounced}::uuid, 'ads', 'marketing', 'subscribed', 'form', '2026-12-14T11:05:00Z'::timestamptz)
    `);

    const bouncedAds = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { phone: "+1 (512) 555-0133" },
    });
    assert.equal(bouncedAds.status, 200, bouncedAds.text);
    assert.equal(bouncedAds.json.profile.consent["ads:marketing"], "unsubscribed");

    const bouncedAdsByPid = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: pid2 },
    });
    assert.equal(bouncedAdsByPid.status, 200, bouncedAdsByPid.text);
    assert.equal(bouncedAdsByPid.json.profile.consent["ads:marketing"], "unsubscribed");

    const pid3 = randomUUID();
    const epSupProfileLevel = randomUUID();
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${w.workspaceId}::uuid, ${pid3}::uuid)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at)
      VALUES (${w.workspaceId}::uuid, ${epSupProfileLevel}::uuid, ${pid3}::uuid, 'email', 'sup.prof@example.test', ${sha256Hex("sup.prof@example.test")}, 'suppressed', '2026-12-14T11:00:00Z'::timestamptz)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
      VALUES (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid3}::uuid, 'ads', 'marketing', 'subscribed', 'form', '2026-12-14T11:05:00Z'::timestamptz)
    `);
    const profileLevelSupAds = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: pid3 },
    });
    assert.equal(profileLevelSupAds.status, 200, profileLevelSupAds.text);
    assert.equal(profileLevelSupAds.json.profile.consent["ads:marketing"], "suppressed");

    const epActiveSms = randomUUID();
    await t.db.execute(sql`
      INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at)
      VALUES (${w.workspaceId}::uuid, ${epActiveSms}::uuid, ${pid1}::uuid, 'sms', '+15125550144', ${sha256Hex("15125550144")}, 'active', '2026-12-14T11:00:00Z'::timestamptz)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, endpoint_id, channel, purpose, status, source, effective_at)
      VALUES (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pid1}::uuid, ${epActiveSms}::uuid, 'ads', 'marketing', 'subscribed', 'form', '2026-12-14T11:05:00Z'::timestamptz)
    `);
    const tiedAds = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { email: "sup.ads@example.test" },
    });
    assert.equal(tiedAds.status, 200, tiedAds.text);
    assert.equal(tiedAds.json.profile.consent["ads:marketing"], "suppressed");
  });

  it("parses and recursively sanitizes string-encoded JSON event properties", async (ctx) => {
    const clock = new Date("2026-12-15T12:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-string-props", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const pid = randomUUID();
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${w.workspaceId}::uuid, ${pid}::uuid)
    `);
    const stringifiedProps = JSON.stringify({
      product_id: "sku_str_1",
      meta: {
        raw_email: "leaked.str@example.test",
        ssn_last4: "5555",
        campaign: "winter",
      },
    });
    const nestedStringProps = {
      product_id: "sku_str_2",
      detail: JSON.stringify({
        email: "nested.json.str@example.test",
        tag: "clean",
      }),
    };
    await t.db.execute(sql`
      INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties)
      VALUES
        (${w.workspaceId}::uuid, 'evt_str_3', ${pid}::uuid, 'page_view', '2026-12-15T11:03:00Z'::timestamptz, to_jsonb(${stringifiedProps}::text)),
        (${w.workspaceId}::uuid, 'evt_str_2', ${pid}::uuid, 'page_view', '2026-12-15T11:02:00Z'::timestamptz, ${JSON.stringify(nestedStringProps)}::jsonb),
        (${w.workspaceId}::uuid, 'evt_str_1', ${pid}::uuid, 'page_view', '2026-12-15T11:01:00Z'::timestamptz, to_jsonb('not-valid-json'::text))
    `);

    const res = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: pid, include_events: true },
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.profile.recent_events.length, 3);
    assert.deepEqual(res.json.profile.recent_events[0].properties, {
      product_id: "sku_str_1",
      meta: { campaign: "winter" },
    });
    assert.deepEqual(res.json.profile.recent_events[1].properties, {
      product_id: "sku_str_2",
      detail: JSON.stringify({ tag: "clean" }),
    });
    assert.equal("properties" in res.json.profile.recent_events[2], false);
    assert.doesNotMatch(res.text, /leaked\.str|nested\.json\.str|5555/);
  });

  it("normalizes legacy whitespace-padded and case-variant UUID withdrawal keys", async (ctx) => {
    const clock = new Date("2026-12-15T12:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-legacy-wd", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const makeProfile = async (extra: Record<string, unknown>) => {
      const r = await t.call("POST", `${base}/profiles`, {
        admin: true,
        body: {
          ...extra,
          consent: [
            { channel: "email", purpose: "marketing", status: "subscribed", effective_at: "2026-12-14T10:00:00Z" },
            { channel: "in_app", purpose: "marketing", status: "subscribed", effective_at: "2026-12-14T10:00:00Z" },
            { channel: "analytics", purpose: "analytics", status: "subscribed", effective_at: "2026-12-14T10:00:00Z" },
          ],
        },
      });
      assert.equal(r.status, 201, r.text);
      return r.json.profile_id as string;
    };

    const pCust = await makeProfile({ customer_id: "cust_padded_1" });
    const pInst = await makeProfile({ instance_id: "cid_padded_1" });
    const pPid = await makeProfile({ email: "pid.case@example.test" });
    const extUuid = randomUUID();
    const pExt = await makeProfile({ external_id: extUuid });

    await t.db.execute(sql`
      INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at)
      VALUES
        (${w.workspaceId}::uuid, 'uid:  cust_padded_1  ', 'denied', '2026-12-14T11:00:00Z'::timestamptz),
        (${w.workspaceId}::uuid, 'iid:  cid_padded_1  ', 'denied', '2026-12-14T11:00:00Z'::timestamptz),
        (${w.workspaceId}::uuid, ${`uid:  ${pPid.toUpperCase()}  `}, 'denied', '2026-12-14T11:00:00Z'::timestamptz),
        (${w.workspaceId}::uuid, ${`uid:  ${extUuid.toUpperCase()}  `}, 'denied', '2026-12-14T11:00:00Z'::timestamptz)
    `);

    for (const pid of [pCust, pInst, pPid, pExt]) {
      const res = await t.call("POST", `${base}/profiles/resolve`, {
        admin: true,
        body: { profile_id: pid },
      });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.profile.consent["email:marketing"], "unsubscribed", `expected unsubscribed for ${pid}`);
      assert.equal(res.json.profile.consent["analytics:analytics"], "unsubscribed", `expected analytics unsubscribed for ${pid}`);

      // /recipient matches every padded withdrawal key on a cookie-governed channel, and keeps the explicit email opt-in.
      const inApp = await t.call("GET", `${base}/profiles/${pid}/recipient?channel=in_app&purpose=marketing`, {
        admin: true,
      });
      assert.equal(inApp.status, 200, inApp.text);
      assert.equal(inApp.json.consent_status, "unsubscribed", `expected /recipient in_app unsubscribed for ${pid}`);
      const recip = await t.call("GET", `${base}/profiles/${pid}/recipient?channel=email&purpose=marketing`, {
        admin: true,
      });
      assert.equal(recip.status, 200, recip.text);
      assert.equal(recip.json.consent_status, "subscribed", `expected /recipient email subscribed for ${pid}`);
    }
  });

  it("checks tombstones on orphaned identities referencing a supplied profile_id", async (ctx) => {
    const clock = new Date("2026-12-15T12:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-orphan-pid", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const orphanPid = randomUUID();
    const orphanEmailHash = sha256Hex("orphan.erased@example.test");
    await t.db.execute(sql`
      INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority)
      VALUES (${w.workspaceId}::uuid, 'email_hash', ${orphanEmailHash}, ${orphanPid}::uuid, 20)
    `);
    await t.db.execute(sql`
      INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id)
      VALUES (${w.workspaceId}::uuid, ${erasureHashOf(`em:${orphanEmailHash}`)}, 'orphan-identity-tombstone')
    `);

    const directOrphan = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: orphanPid },
    });
    assert.equal(directOrphan.status, 200, directOrphan.text);
    assert.deepEqual(directOrphan.json, { status: "erased", as_of: clock.toISOString(), profile_id: orphanPid });

    const active = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: { customer_id: "active_neighbor", attributes: { first_name: "KeepPrivate" } },
    });
    assert.equal(active.status, 201, active.text);

    const mixedOrphan = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: orphanPid, customer_id: "active_neighbor" },
    });
    assert.equal(mixedOrphan.status, 200, mixedOrphan.text);
    assert.deepEqual(mixedOrphan.json, { status: "erased", as_of: clock.toISOString(), profile_id: orphanPid });
    assert.doesNotMatch(mixedOrphan.text, /KeepPrivate/);
  });

  it("matches /recipient on equal-timestamp consent and endpoint tie-breakers after profile merge", async (ctx) => {
    const clock = new Date("2026-12-15T12:00:00.000Z");
    const t = await createTestApp({ cdpEnabled: true, now: () => clock });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-tie-break", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const tieTs = "2026-12-14T12:00:00.000Z";
    const pA = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        email: "merge.a@example.test",
        consent: [{ channel: "email", purpose: "marketing", status: "subscribed", effective_at: tieTs }],
      },
    });
    const pB = await t.call("POST", `${base}/profiles`, {
      admin: true,
      body: {
        email: "merge.b@example.test",
        consent: [{ channel: "email", purpose: "marketing", status: "unsubscribed", effective_at: tieTs }],
      },
    });
    assert.equal(pA.status, 201, pA.text);
    assert.equal(pB.status, 201, pB.text);
    const idA = pA.json.profile_id as string;
    const idB = pB.json.profile_id as string;

    const merged = await t.call("POST", `${base}/profiles/merge`, {
      admin: true,
      body: { from_profile_id: idB, to_profile_id: idA, reason: "governed_manual_merge" },
    });
    assert.equal(merged.status, 201, merged.text);

    const recipAfterMerge = await t.call("GET", `${base}/profiles/${idA}/recipient?channel=email&purpose=marketing`, { admin: true });
    const resolveAfterMerge = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: idA },
    });
    assert.equal(recipAfterMerge.status, 200, recipAfterMerge.text);
    assert.equal(resolveAfterMerge.status, 200, resolveAfterMerge.text);
    assert.equal(recipAfterMerge.json.consent_status, "unsubscribed");
    assert.equal(resolveAfterMerge.json.profile.consent["email:marketing"], "unsubscribed");

    await t.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
      VALUES (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${idA}::uuid, 'email', 'marketing', 'suppressed', 'admin', ${tieTs}::timestamptz)
    `);
    const recipSup = await t.call("GET", `${base}/profiles/${idA}/recipient?channel=email&purpose=marketing`, { admin: true });
    const resolveSup = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: idA },
    });
    assert.equal(recipSup.json.consent_status, "suppressed");
    assert.equal(resolveSup.json.profile.consent["email:marketing"], "suppressed");

    const pidEpTie = randomUUID();
    const epLow = "00000000-0000-4000-8000-000000000001";
    const epHigh = "00000000-0000-4000-8000-000000000002";
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${w.workspaceId}::uuid, ${pidEpTie}::uuid)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at)
      VALUES
        (${w.workspaceId}::uuid, ${epHigh}::uuid, ${pidEpTie}::uuid, 'email', 'high@example.test', ${sha256Hex("high@example.test")}, 'active', ${tieTs}::timestamptz),
        (${w.workspaceId}::uuid, ${epLow}::uuid, ${pidEpTie}::uuid, 'email', 'low@example.test', ${sha256Hex("low@example.test")}, 'active', ${tieTs}::timestamptz)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, endpoint_id, channel, purpose, status, source, effective_at)
      VALUES
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pidEpTie}::uuid, ${epLow}::uuid, 'email', 'marketing', 'unsubscribed', 'link', '2026-12-14T12:05:00Z'::timestamptz),
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pidEpTie}::uuid, ${epHigh}::uuid, 'email', 'marketing', 'subscribed', 'form', '2026-12-14T12:10:00Z'::timestamptz)
    `);
    const recipEpTie = await t.call("GET", `${base}/profiles/${pidEpTie}/recipient?channel=email&purpose=marketing`, { admin: true });
    const resolveEpTie = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: pidEpTie },
    });
    assert.equal(recipEpTie.json.address, "low@example.test");
    assert.equal(recipEpTie.json.consent_status, "unsubscribed");
    assert.equal(resolveEpTie.json.profile.consent["email:marketing"], "unsubscribed");

    const pidDoi = randomUUID();
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES (${w.workspaceId}::uuid, ${pidDoi}::uuid)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at)
      VALUES (${w.workspaceId}::uuid, ${randomUUID()}::uuid, ${pidDoi}::uuid, 'email', 'doi@example.test', ${sha256Hex("doi@example.test")}, 'active', ${tieTs}::timestamptz)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
      VALUES
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pidDoi}::uuid, 'email', 'marketing', 'subscribed', 'form', ${tieTs}::timestamptz),
        (${randomUUID()}::uuid, ${w.workspaceId}::uuid, ${pidDoi}::uuid, 'email', 'marketing', 'pending_double_opt_in', 'form', ${tieTs}::timestamptz)
    `);

    const recipDoiBefore = await t.call("GET", `${base}/profiles/${pidDoi}/recipient?channel=email&purpose=marketing`, { admin: true });
    const resolveDoiBefore = await t.call("POST", `${base}/profiles/resolve`, { admin: true, body: { profile_id: pidDoi } });
    assert.equal(recipDoiBefore.json.consent_status, "pending_double_opt_in");
    assert.equal(resolveDoiBefore.json.profile.consent["email:marketing"], "pending_double_opt_in");

    await t.db.execute(sql`
      INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at)
      VALUES (${w.workspaceId}::uuid, ${`uid:${pidDoi}`}, 'denied', '2026-12-14T12:05:00.000Z'::timestamptz)
    `);

    const recipDoiAfter = await t.call("GET", `${base}/profiles/${pidDoi}/recipient?channel=email&purpose=marketing`, { admin: true });
    const resolveDoiAfter = await t.call("POST", `${base}/profiles/resolve`, { admin: true, body: { profile_id: pidDoi } });
    // A cookie withdrawal leaves the explicit form rows alone on /recipient; /profiles/resolve still applies it to email.
    assert.equal(recipDoiAfter.json.consent_status, "pending_double_opt_in");
    assert.equal(resolveDoiAfter.json.profile.consent["email:marketing"], "unsubscribed");
  });

  it("validates strict uuid/timestamp scalar attributes and custom Data Graph score valueTypes", async (ctx) => {
    const t = await createTestApp({ cdpEnabled: true });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "resolve-strict-types", scope: "marketing" });
    const base = `/admin/v1/workspaces/${w.slug}/cdp`;

    const customGraph = {
      parentModel: "person",
      models: {
        person: {
          name: "person",
          kind: "parent",
          tableName: "cdp_profiles",
          primaryKey: "profile_id",
          columns: {
            profile_id: { name: "profile_id", valueType: "uuid", sensitivity: "public", allowed_uses: ["segmentation", "personalization"] },
            nickname: { name: "nickname", valueType: "string", sensitivity: "public", allowed_uses: ["personalization"] },
            account_ref: { name: "account_ref", valueType: "uuid", sensitivity: "public", allowed_uses: ["personalization"] },
            last_login_at: { name: "last_login_at", valueType: "timestamp", sensitivity: "public", allowed_uses: ["personalization"] },
          },
        },
      },
      traits: {
        engagement_score: { name: "engagement_score", valueType: "string", sensitivity: "public", allowed_uses: ["personalization"] },
        rfm_recency: { name: "rfm_recency", valueType: "integer", sensitivity: "public", allowed_uses: ["personalization"] },
        rfm_segment: { name: "rfm_segment", valueType: "uuid", sensitivity: "public", allowed_uses: ["personalization"] },
        p_alive: { name: "p_alive", valueType: "timestamp", sensitivity: "public", allowed_uses: ["personalization"] },
        predicted_orders_90d: { name: "predicted_orders_90d", valueType: "boolean", sensitivity: "public", allowed_uses: ["personalization"] },
        send_time_distribution: { name: "send_time_distribution", valueType: "jsonb", sensitivity: "public", allowed_uses: ["personalization"] },
      },
    };
    const putGraph = await t.call("PUT", `${base}/data-graph`, { admin: true, body: { graph: customGraph } });
    assert.equal(putGraph.status, 200, putGraph.text);

    const pid = randomUUID();
    const validUuid = "550e8400-e29b-41d4-a716-446655440000";
    const validTs = "2026-12-15T12:00:00.000Z";
    const earlyYearTs = "0050-06-15T10:00:00Z";
    const dist24 = Array.from({ length: 24 }, (_, hour) => (hour === 15 ? 0.5 : 0));
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, traits_cache)
      VALUES (
        ${w.workspaceId}::uuid,
        ${pid}::uuid,
        ${JSON.stringify({
          nickname: "Ada",
          account_ref: "not-a-uuid@example.test",
          last_login_at: "2026-12-15",
        })}::jsonb,
        ${JSON.stringify({
          engagement_score: "high",
          rfm_recency: 5,
          rfm_segment: validUuid,
          p_alive: earlyYearTs,
          predicted_orders_90d: true,
          send_time_distribution: dist24,
        })}::jsonb
      )
    `);

    const invalidAttrRes = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: pid },
    });
    assert.equal(invalidAttrRes.status, 200, invalidAttrRes.text);
    assert.deepEqual(invalidAttrRes.json.profile.attributes, { nickname: "Ada" });
    assert.deepEqual(invalidAttrRes.json.profile.scores, {
      engagement_score: "high",
      rfm_recency: 5,
      rfm_segment: validUuid,
      p_alive: earlyYearTs,
      predicted_orders_90d: true,
      send_time_distribution: dist24,
    });

    await t.db.execute(sql`
      UPDATE cdp_profiles
      SET attributes = ${JSON.stringify({
            nickname: "Ada",
            account_ref: validUuid,
            last_login_at: validTs,
          })}::jsonb,
          traits_cache = ${JSON.stringify({
            engagement_score: 99,
            rfm_recency: 5.5,
            rfm_segment: "champions",
            p_alive: "0001-02-29T00:00:00Z",
            predicted_orders_90d: 1,
            send_time_distribution: [0.5],
          })}::jsonb
      WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${pid}::uuid
    `);

    const flippedRes = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: pid },
    });
    assert.equal(flippedRes.status, 200, flippedRes.text);
    assert.deepEqual(flippedRes.json.profile.attributes, {
      nickname: "Ada",
      account_ref: validUuid,
      last_login_at: validTs,
    });
    assert.deepEqual(flippedRes.json.profile.scores, {});

    for (const badDist of [[], ["unknown"], Array.from({ length: 24 }, () => "x"), { bad: 1 }]) {
      await t.db.execute(sql`
        UPDATE cdp_profiles
        SET traits_cache = ${JSON.stringify({ send_time_distribution: badDist })}::jsonb
        WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${pid}::uuid
      `);
      const badDistRes = await t.call("POST", `${base}/profiles/resolve`, {
        admin: true,
        body: { profile_id: pid },
      });
      assert.equal(badDistRes.status, 200, badDistRes.text);
      assert.deepEqual(badDistRes.json.profile.scores, {});
    }

    const stringDistGraph = {
      ...customGraph,
      traits: {
        ...customGraph.traits,
        send_time_distribution: { name: "send_time_distribution", valueType: "string", sensitivity: "public", allowed_uses: ["personalization"] },
      },
    };
    const putStringDist = await t.call("PUT", `${base}/data-graph`, { admin: true, body: { graph: stringDistGraph } });
    assert.equal(putStringDist.status, 200, putStringDist.text);
    await t.db.execute(sql`
      UPDATE cdp_profiles
      SET traits_cache = '{"send_time_distribution":"bad"}'::jsonb
      WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${pid}::uuid
    `);
    const stringDistRes = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: pid },
    });
    assert.equal(stringDistRes.status, 200, stringDistRes.text);
    assert.deepEqual(stringDistRes.json.profile.scores, {});

    await t.db.execute(sql`
      UPDATE cdp_profiles
      SET attributes = ${JSON.stringify({
            nickname: "Ada",
            last_login_at: "2026-12-15 12:00:00Z",
          })}::jsonb
      WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${pid}::uuid
    `);
    const spaceTsRes = await t.call("POST", `${base}/profiles/resolve`, {
      admin: true,
      body: { profile_id: pid },
    });
    assert.deepEqual(spaceTsRes.json.profile.attributes, { nickname: "Ada" });
  });
});
