// `/v1/links/deferred/resolve` stores an event, and its ingest records a withdrawal of the visitor when the request states `consent_scope: "denied"`. The step reads what the request states before the token is
// used, with the call that the collection routes use, so an earlier marketing order of that visitor stops being readable. The request is read whether or not the token is valid.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { api, attrs, reset, startAttribution } from "./attribution-harness.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); });
after(async () => { await h.t.drop(); });
beforeEach(async () => {
  await reset(h.t);
  await h.t.deps.db.execute(sql`delete from deferred_link_intents`);
});

async function mint(code: string): Promise<string> {
  const link = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/links`, { admin: true, body: { code, target_url: `https://shop.example/${code}` } });
  assert.equal(link.status, 201, link.text);
  const intent = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/links/${String(link.json.id)}/deferred-intents`, { admin: true, body: { mechanism: "app_clip", ttl_seconds: 300 } });
  assert.equal(intent.status, 201, intent.text);
  return String(intent.json.deferred_token);
}
const resolve = (body: Record<string, unknown>) => h.t.call("POST", "/v1/links/deferred/resolve", { key: h.w.writeKey, body: { mechanism: "app_clip", ...body } });

describe("a deferred-link resolve that states a denial of a visitor hides that visitor's earlier order", () => {
  it("instance_id v1 and consent_scope denied: the marketing order of v1 is not readable", async () => {
    await a.postOrder("dl1", attrs("marketing", { cid: "v1" }));
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["dl1"]);
    const token = await mint("dl_a");
    const r = await resolve({ deferred_token: token, instance_id: "v1", consent_scope: "denied" });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual((await a.read()).map((x) => x.order_id), []);
  });
  it("a token that is not valid (404): the denial that the request states is still recorded", async () => {
    await a.postOrder("dl2", attrs("marketing", { cid: "v1" }));
    const r = await resolve({ deferred_token: "no_such_token_0000", instance_id: "v1", consent_scope: "denied" });
    assert.equal(r.status, 404, r.text);
    assert.deepEqual((await a.read()).map((x) => x.order_id), []);
  });
  it("marketing consent hides nothing, and a denial of another visitor hides nothing", async () => {
    await a.postOrder("dl4", attrs("marketing", { cid: "v1" }));
    const t1 = await mint("dl_c");
    assert.equal((await resolve({ deferred_token: t1, instance_id: "v1", consent_scope: "marketing" })).status, 200);
    const t2 = await mint("dl_d");
    assert.equal((await resolve({ deferred_token: t2, instance_id: "v_other", consent_scope: "denied" })).status, 200);
    assert.deepEqual((await a.read()).map((x) => x.order_id), ["dl4"]);
  });
  it("no consent_scope stated: the source default is not a statement, and nothing is hidden", async () => {
    await a.postOrder("dl5", attrs("marketing", { cid: "v1" }));
    const token = await mint("dl_e");
    assert.equal((await resolve({ deferred_token: token, instance_id: "v1" })).status, 200);
    assert.deepEqual((await a.read()).map((x) => x.order_id), ["dl5"]);
  });
});

describe("the profile-bound resolve (cdp_identity_stitch) reads what the request states in the same way", () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let ws: Awaited<ReturnType<typeof seedWorkspace>>;
  before(async () => { t = await createTestApp({ cdpEnabled: true, now: () => new Date("2026-12-06T12:00:00Z") }); ws = await seedWorkspace(t, { slug: "links-oa-cdp" }); });
  after(async () => { await t.drop(); });
  it("instance_id v_stitch and consent_scope denied: the marketing order of v_stitch is not readable", async () => {
    const shop = api(t, ws);
    assert.equal((await t.call("POST", "/v1/identify", { key: ws.writeKey, body: { userId: "shopper_oa_1", traits: { email: "oa.stitch@example.com" }, context: { consent: { categoryPreferences: { Analytics: true, Advertising: true } } } } })).status, 202);
    const profile = await t.deps.db.execute<{ profile_id: string }>(sql`SELECT profile_id FROM cdp_identities WHERE workspace_id = ${ws.workspaceId}::uuid AND id_value_norm = 'shopper_oa_1' LIMIT 1`);
    const token = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: String(profile.rows[0]!.profile_id), ttl_sec: 3600 } });
    assert.equal(token.status, 201, token.text);
    const link = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/links`, { admin: true, body: { code: "oastitch", target_url: "https://shop-oa.example/drop" } });
    assert.equal(link.status, 201, link.text);
    assert.equal((await t.app.request(`http://localhost/l/oastitch?stitch_token=${encodeURIComponent(String(token.json.token))}`)).status, 302);
    await shop.postOrder("dl_cdp", attrs("marketing", { cid: "v_stitch" }));
    assert.deepEqual((await shop.read()).map((r) => r.order_id), ["dl_cdp"]);
    const r = await t.call("POST", "/v1/links/deferred/resolve", { key: ws.writeKey, body: { mechanism: "cdp_identity_stitch", customer_token: String(token.json.token), instance_id: "v_stitch", consent_scope: "denied" } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual((await shop.read()).map((x) => x.order_id), []);
  });
});
