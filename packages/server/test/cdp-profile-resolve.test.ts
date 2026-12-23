import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { erasePerson, erasureHashOf } from "../src/lifecycle.ts";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";

const sha256Hex = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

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
          { channel: "sms", purpose: "marketing", status: "subscribed", effective_at: "2026-06-20T00:00:00.000Z" },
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
      ["account", "attributes", "consent", "identities", "matched_by", "profile_id", "recent_events", "scores", "segments"],
    );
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
      body: { channel: "sms", purpose: "marketing", status: "subscribed", effective_at: clock.toISOString() },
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
});
