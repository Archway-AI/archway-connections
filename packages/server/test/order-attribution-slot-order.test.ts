// The allowance of a source is taken where main takes it: directly after the source is found, before the body is read, for every route. Two requests that overlap take their slots in the order in which
// their sources were found, so the answers come in the order of the requests. A collection route keeps the result of the slot and answers 429 after the step has recorded what the request states.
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

const count = async (table: string) => (await h.t.deps.db.execute(sql.raw(`select count(*)::int as n from ${table}`))).rows[0]!.n as number;

/** A request whose body is withheld until `release` is called. `started` resolves when the handler asks for the body, which is after the middleware found the source. */
function slowRequest(path: string, key: string, text: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) { started(); await released; controller.enqueue(new TextEncoder().encode(text)); controller.close(); },
  }, { highWaterMark: 0 });
  const response = h.t.app.request(path, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "content-length": String(text.length) }, body, duplex: "half" } as RequestInit);
  return { response, reading, release };
}

describe("two overlapping requests take their slots in the order of their arrival", () => {
  // The answer of an admitted `{}`: /v1/track and /v1/b reject it (400), /v1/page accepts it (202). The refused request answers 429 on each.
  for (const [path, admitted] of [["/v1/track", 400], ["/v1/b", 400], ["/v1/page", 202]] as const) {
    it(`${path}: the first request ends last and is admitted (${admitted}), the second ends first and is refused (429), as on main`, async () => {
      const source = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/sources`, { admin: true, body: { kind: "http", name: `overlap ${path}`, rate_limit_per_minute: 1 } });
      const key = source.json.write_key as string;
      setClock("2026-12-06T12:00:00Z");
      // Request 1 finds its source and is held while its body is read. Request 2 then arrives, and ends before request 1 does.
      const first = slowRequest(path, key, "{}");
      await first.reading;
      const second = await h.t.call("POST", path, { key, body: {} });
      first.release();
      const one = await first.response;
      assert.deepEqual([one.status, second.status], [admitted, 429], `${await one.text()} / ${second.text}`);
    });
  }
  it("the same two requests, the first one ending first, give the same answers", async () => {
    const source = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/sources`, { admin: true, body: { kind: "http", name: "in order", rate_limit_per_minute: 1 } });
    const key = source.json.write_key as string;
    setClock("2026-12-06T12:00:00Z");
    const one = await h.t.call("POST", "/v1/track", { key, body: {} });
    const two = await h.t.call("POST", "/v1/track", { key, body: {} });
    assert.deepEqual([one.status, two.status], [400, 429]);
  });
});

describe("a signed webhook takes its slot when it is authenticated, before its step", () => {
  it("two overlapping webhooks: the first one is held in its step, the second one ends first and is refused, the first is admitted", async () => {
    const secret = "whsec_slot_order_overlap_secret";
    const made = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/sources`, { admin: true, body: { kind: "shopify", name: "webhook overlap", hmac_secret: secret, default_consent_scope: "marketing", rate_limit_per_minute: 1 } });
    assert.equal(made.status, 201, made.text);
    const send = (body: Record<string, unknown>) => {
      const raw = JSON.stringify(body);
      return h.t.call("POST", `/v1/sources/webhooks/shopify/${made.json.id as string}`, { raw, headers: { "x-shopify-hmac-sha256": createHmac("sha256", secret).update(raw).digest("base64"), "x-shopify-topic": "orders/paid", "x-shopify-webhook-id": `wh_${Math.random().toString(36).slice(2)}` } });
    };
    const body = (id: string) => ({ id, updated_at: "2026-12-06T11:59:00Z", order_number: 7, total_price: "42.50", subtotal_price: "42.50", currency: "USD", email: "slot.overlap@example.test" });
    let reached!: () => void;
    const inStep = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    // The first request is held inside its step, after its refusals are written. The second request runs while it is held.
    h.t.deps.attributionAfterRefusals = async () => { if (!first) return; first = false; reached(); await held; };
    try {
      const one = send(body("slot_w1"));
      await inStep;
      const two = await send(body("slot_w2"));
      release();
      assert.deepEqual([(await one).status, two.status], [202, 429]);
    } finally { h.t.deps.attributionAfterRefusals = undefined; release(); }
  });
});

describe("an over-cap request records what it states and stores no event", () => {
  it("a denial that arrives while the allowance is used up: 429, no event, and the order is not readable", async () => {
    const source = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/sources`, { admin: true, body: { kind: "http", name: "over cap", rate_limit_per_minute: 1 } });
    const key = source.json.write_key as string;
    await a.postOrder("slot1", attrs("marketing", { cid: "v_slot" }));
    assert.equal((await h.t.call("POST", "/v1/track", { key, body: { event_id: "slot_page_view_1", event_name: "page_view", occurred_at: "2026-12-06T11:30:00Z", identity: { instance_id: "v_other" }, consent: { scope: "marketing" } } })).status, 202);
    const stored = await count("events");
    const denied = await h.t.call("POST", "/v1/track", { key, body: { event_id: "slot_denial_01", event_name: "consent_updated", occurred_at: "2026-12-06T11:30:00Z", identity: { instance_id: "v_slot" }, consent: DENIED } });
    assert.equal(denied.status, 429, denied.text);
    assert.equal(await count("events"), stored);
    assert.deepEqual((await a.read()).map((r) => r.order_id), []);
  });
  it("a signed webhook takes its slot before the step, and the step still records an over-cap body", async () => {
    const secret = "whsec_slot_order_secret_for_the_test";
    const made = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/sources`, { admin: true, body: { kind: "shopify", name: "webhook slot", hmac_secret: secret, default_consent_scope: "marketing", rate_limit_per_minute: 1 } });
    assert.equal(made.status, 201, made.text);
    const send = (body: Record<string, unknown>) => {
      const raw = JSON.stringify(body);
      return h.t.call("POST", `/v1/sources/webhooks/shopify/${made.json.id as string}`, { raw, headers: { "x-shopify-hmac-sha256": createHmac("sha256", secret).update(raw).digest("base64"), "x-shopify-topic": "orders/paid", "x-shopify-webhook-id": `wh_${Math.random().toString(36).slice(2)}` } });
    };
    const body = (id: string, email?: string) => ({ id, updated_at: "2026-12-06T11:59:00Z", order_number: 7, total_price: "42.50", subtotal_price: "42.50", currency: "USD", ...(email ? { email } : {}) });
    await a.postOrder("slot2", attrs("marketing", { cid: "v_slot" }));
    const { erasePerson } = await import("../src/lifecycle.ts");
    await erasePerson(h.t.deps, h.w.workspaceId, { email: "slot.erased@example.test" });
    assert.equal((await send(body("slot_other"))).status, 202);
    const over = await send(body("slot2", "slot.erased@example.test"));
    assert.equal(over.status, 429, over.text);
    assert.deepEqual((await a.read()).map((r) => r.order_id), []);
  });
});
