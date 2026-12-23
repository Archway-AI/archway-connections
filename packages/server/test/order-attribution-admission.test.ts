// What a request states is recorded whether or not the request is admitted or accepted. A source whose allowance is used up still answers 429 and stores no event, and a signed copy that the mapper rejects
// still states its consent. These tests run on an app of their own, because they use up the allowance of a source and of a shop.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { api, attrs, DENIED, reset, setClock, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

const V = "v_adm";
const count = async (table: string) => (await h.t.deps.db.execute(sql.raw(`select count(*)::int as n from ${table}`))).rows[0]!.n as number;
const ids = async () => (await a.read()).map((r) => r.order_id);

describe("a request that is not admitted still states what it states", () => {
  it("a denial through /v1/track after the allowance of the source is used up: 429, no event stored, and the order is not readable", async () => {
    const source = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/sources`, { admin: true, body: { kind: "http", name: "one a minute", rate_limit_per_minute: 1 } });
    const key = source.json.write_key as string;
    await a.postOrder("adm1", attrs("marketing", { cid: V }));
    assert.deepEqual(await ids(), ["adm1"]);
    const event = (over: Record<string, unknown>) => ({ event_id: `adm_${Math.random().toString(36).slice(2, 12)}`, event_name: "page_view", occurred_at: "2026-12-06T11:30:00Z", identity: { instance_id: V }, consent: { scope: "marketing" }, ...over });
    assert.equal((await h.t.call("POST", "/v1/track", { key, body: event({}) })).status, 202);
    const stored = await count("events");
    const denied = await h.t.call("POST", "/v1/track", { key, body: event({ event_name: "consent_updated", consent: DENIED }) });
    assert.equal(denied.status, 429, denied.text);
    assert.equal(await count("events"), stored, "the denied request stored no event");
    assert.deepEqual(await ids(), []);
  });

  it("a signed order whose allowance is used up: the engine route of the shop answers 429, and the order is not readable", async () => {
    // The shop of another workspace, because the allowance of a shop lasts for the minute and the clock of the tests does not move.
    const shop = api(h.t, h.mk);
    await shop.postOrder("adm2", attrs("marketing", { cid: V }));
    // The route counts every post of the shop, before it looks at the topic.
    for (let i = 0; i < 599; i++) assert.equal((await shop.post("products/update", { id: i })).status, 200);
    const r = await shop.post("orders/paid", shop.order("adm2", attrs("denied", { cid: V })));
    assert.equal(r.status, 429, r.text);
    assert.deepEqual((await shop.read()).map((x) => x.order_id), []);
  });

  it("a copy with a denied cart whose totals disagree: the rejection is recorded as before, and the order is not readable", async () => {
    await a.postOrder("adm3", attrs("marketing", { cid: V }));
    const r = await a.post("orders/paid", a.order("adm3", attrs("denied", { cid: V }), { total_price: "10.00" }));
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.code, "order_amount_conflict");
    assert.equal((await h.t.deps.db.execute(sql`select count(*)::int as n from engine_rejections where code = 'order_amount_conflict'`)).rows[0]!.n, 1);
    assert.deepEqual(await ids(), []);
  });

  it("a signed webhook whose allowance is used up: 429, and an erased email that it names with the order still hides the order", async () => {
    const secret = "whsec_adm_secret_for_the_test";
    const made = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/sources`, { admin: true, body: { kind: "shopify", name: "webhook one a minute", hmac_secret: secret, default_consent_scope: "marketing", rate_limit_per_minute: 1 } });
    assert.equal(made.status, 201, made.text);
    const send = (body: Record<string, unknown>) => {
      const raw = JSON.stringify(body);
      return h.t.call("POST", `/v1/sources/webhooks/shopify/${made.json.id as string}`, { raw, headers: { "x-shopify-hmac-sha256": createHmac("sha256", secret).update(raw).digest("base64"), "x-shopify-topic": "orders/paid", "x-shopify-webhook-id": `wh_${Math.random().toString(36).slice(2)}` } });
    };
    const body = (id: string, email?: string) => ({ id, updated_at: "2026-12-06T11:59:00Z", order_number: 7, total_price: "42.50", subtotal_price: "42.50", currency: "USD", ...(email ? { email } : {}) });
    await a.postOrder("adm4", attrs("marketing", { cid: V }));
    const { erasePerson } = await import("../src/lifecycle.ts");
    await erasePerson(h.t.deps, h.w.workspaceId, { email: "adm.erased@example.test" });
    assert.equal((await send(body("adm_other"))).status, 202);
    const over = await send(body("adm4", "adm.erased@example.test"));
    assert.equal(over.status, 429, over.text);
    assert.deepEqual(await ids(), []);
  });
});

describe("the allowance of a source is taken at the time that the request arrived, not at the time that its body ended", () => {
  // One request a minute. The first request is at 12:00:00. The second one is authenticated at 12:00:59, inside the window, with a body that ends at 12:01:01, after the window. It is the same request whether the body
  // is slow or not, so it is refused (429) as it is on main, where the slot is taken as soon as the source is found.
  for (const path of ["/v1/track", "/v1/b", "/v1/page"]) {
    it(`${path}: a body that ends after the window still counts in the window of its arrival`, async () => {
      const source = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/sources`, { admin: true, body: { kind: "http", name: `slow body ${path}`, rate_limit_per_minute: 1 } });
      const key = source.json.write_key as string;
      setClock("2026-12-06T12:00:00Z");
      const first = await h.t.call("POST", path, { key, body: {} });
      assert.notEqual(first.status, 429, first.text);
      setClock("2026-12-06T12:00:59Z");
      const text = "{}";
      // The body is read when the handler asks for it, which is after the source was found. The clock moves while it is read.
      const body = new ReadableStream<Uint8Array>({
        pull(controller) { setClock("2026-12-06T12:01:01Z"); controller.enqueue(new TextEncoder().encode(text)); controller.close(); },
      }, { highWaterMark: 0 });
      const res = await h.t.app.request(path, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "content-length": String(text.length) }, body, duplex: "half" } as RequestInit);
      assert.equal(res.status, 429, await res.text());
    });
  }
  it("a second request that arrives after the window is admitted", async () => {
    const source = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/sources`, { admin: true, body: { kind: "http", name: "after the window", rate_limit_per_minute: 1 } });
    const key = source.json.write_key as string;
    setClock("2026-12-06T12:00:00Z");
    assert.notEqual((await h.t.call("POST", "/v1/track", { key, body: {} })).status, 429);
    setClock("2026-12-06T12:01:01Z");
    assert.notEqual((await h.t.call("POST", "/v1/track", { key, body: {} })).status, 429);
  });
});
