// What the attribution tables still hold about a shopper after a refusal or an erasure, read from the tables and not from the reader: a fact that the reader hides is still stored.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { personKeysOf } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { runWithWorkspaceScope } from "../src/db/client.ts";
import { inTransaction } from "../src/deps.ts";
import { eraseOrders, erasePerson, erasureHashOf, pruneOnce } from "../src/lifecycle.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { runShopifyErasures } from "../src/sources/shopify-shell-erasure.ts";
import { ERASURE_SWEEP_DELAY_MS } from "../src/worker.ts";
import { attrs } from "./attribution-harness.ts";
import { countPoolSql, createTestApp, type TestApp } from "./helpers.ts";

const SECRET = "shopify-shell-test-secret-0123456789abcdef";
const SHOP = { shopId: "4001", shopDomain: "forget-store.myshopify.com" };
const OTHER = { shopId: "4002", shopDomain: "forget-other.myshopify.com" };
const DAY = 86_400_000;
let clock = Date.now();
const ago = (ms: number) => new Date(clock - ms).toISOString();

const EMAIL = "Ann.Buyer@example.com";
const PHONE = "+15555550142";
const CUSTOMER = "8101";
const VISITOR = "cid_forget_1";
/** Every hash that names the shopper, and not one of her orders. */
const HASHES = new Map([
  ...personKeysOf({ email: EMAIL }).map((k) => [erasureHashOf(k), "email"] as const),
  ...personKeysOf({ phone: PHONE }).map((k) => [erasureHashOf(k), "phone"] as const),
  ...personKeysOf({ user_id: CUSTOMER }).map((k) => [erasureHashOf(k), "customer"] as const),
  [erasureHashOf(`iid:${VISITOR}`), "visitor"] as const,
]);

const touches = () => ({ v: 1, truncated: false, items: [{ ts: ago(3_600_000), us: "example", um: "paid", aid: "ad_123", lp: "/p", dir: 0 }] });
const cart = (consent: string, cid = VISITOR) => attrs(consent, { cid, touches: touches(), clicks: { gclid: "gclid_forget" } });
const buyer = { email: EMAIL, phone: PHONE, customer: { id: Number(CUSTOMER), email: EMAIL, phone: PHONE } };
const order = (id: string, over: Record<string, unknown> = {}) => JSON.stringify({
  id: Number(id), order_number: 1001, currency: "USD", total_price: "25.00", processed_at: ago(60_000), checkout_token: `co_${id}`, ...buyer,
  line_items: [{ product_id: 5, variant_id: 6, quantity: 1, price: "25.00" }], note_attributes: cart("marketing"), ...over,
});

let t: TestApp;
let app: ReturnType<typeof createApp>;
let ws: string;
let otherWs: string;
const pixelKeys = new Map<string, string>();

const rows = async (query: string, params: unknown[] = []) => (await t.pool.query(query, params)).rows as Record<string, unknown>[];
const post = async (action: string, body: object) => {
  const path = `/v1/host/shopify/shell/${action}`;
  const raw = JSON.stringify({ ...SHOP, ...(action === "redact-customer" ? {} : { installationGeneration: 1 }), ...body });
  const timestamp = String(Math.floor(clock / 1000));
  const nonce = randomBytes(16).toString("hex");
  const res = await app.request(path, {
    method: "POST", body: raw,
    headers: { "content-type": "application/json", "x-archway-timestamp": timestamp, "x-archway-nonce": nonce, "x-archway-signature": signShopifyShellRequest(SECRET, { path, timestamp, nonce, body: raw }) },
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};
const paid = (body: string, shop = SHOP) => post("order-event", { ...shop, topic: "orders/paid", body });
const accept = async (body: string, shop = SHOP) => { const r = await paid(body, shop); assert.equal(r.status, 200, JSON.stringify(r.json)); return r.json.status; };
/** What the store's web pixel posts from the shopper's browser. */
const pixel = async (scope: string, event_name: string, checkout?: { token: string; email?: string; order?: { id: string } }, cid = VISITOR) => {
  const res = await app.request("/v1/batch", {
    method: "POST", headers: { "content-type": "text/plain;charset=UTF-8", origin: "https://shop.example.com" },
    body: JSON.stringify({ writeKey: pixelKeys.get(SHOP.shopId), sentAt: new Date(clock).toISOString(), events: [{
      event_id: `sh-${randomBytes(8).toString("hex")}`, ...(event_name === "consent_updated" ? { type: "consent" } : {}), event_name, occurred_at: ago(30_000), clientId: cid, consent: { scope },
      ...(checkout ? { data: { checkout: { currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, lineItems: [], ...checkout } } } : {}),
    }] }),
  });
  const text = await res.text();
  assert.match(text, /"status":"accepted"/, text);
};
const redact = async (customer: Record<string, unknown>, orders: number[] = []) => {
  assert.equal((await post("redact-customer", { body: JSON.stringify({ customer, orders_to_redact: orders }) })).status, 200);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
};
const secondPass = async () => { clock += ERASURE_SWEEP_DELAY_MS + 1000; assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 }); };

/** What names the shopper in the tables of attribution, and where. A tombstone and the refusal of a visitor hold what a refusal needs, and are not part of this. */
const held = async (workspace = ws): Promise<string[]> => {
  const out = new Set<string>();
  for (const r of await rows("select * from order_attribution where workspace_id = $1", [workspace])) {
    for (const [column, value] of Object.entries(r)) {
      if (["workspace_id", "order_id", "scope", "ordered_at", "received_at"].includes(column) || value === null) continue;
      if (Array.isArray(value) ? value.length > 0 : typeof value === "object" ? Object.keys(value).length > 0 : true) out.add(`fact.${column}`);
    }
  }
  for (const r of await rows("select key_hash from attribution_links where workspace_id = $1", [workspace])) out.add(`link.${HASHES.get(String(r.key_hash)) ?? "order"}`);
  return [...out].sort();
};
const factOf = async (id: string) => (await rows("select * from order_attribution where workspace_id = $1 and order_id = $2", [ws, id]))[0];
const refusals = async (workspace = ws) => (await rows("select kind, scope, (covers_until = 'infinity') as for_good from attribution_refusals where workspace_id = $1 order by 1, 2, 3", [workspace])).map((r) => `${r.kind}:${r.scope}${r.for_good ? "" : ":dated"}`);
const read = async (id: string, shop = SHOP) => {
  const res = await t.call("GET", `/admin/v1/workspaces/shopify-${shop.shopId}/order-attribution?limit=500`, { admin: true });
  assert.equal(res.status, 200, res.text);
  return (res.json.rows as { order_id: string; consent_scope: string; click_ids: object; touches: unknown[] }[]).find((r) => r.order_id === id);
};
/** Runs with the switch "later": the step and the erasures store their refusals and leave the rest to the prune, as requests that overlap do. */
const leftToPrune = async (run: () => Promise<unknown>) => { t.deps.attributionVariant = "later"; try { await run(); } finally { t.deps.attributionVariant = undefined; } };

before(async () => {
  t = await createTestApp({ now: () => new Date(clock) });
  // The app shares the deps object, so that a switch set on `t.deps` reaches it.
  t.deps.shopifyShellSecret = SECRET;
  app = createApp(t.deps);
  for (const shop of [SHOP, OTHER]) {
    const r = await post("provision", shop);
    assert.equal(r.status, 200);
    pixelKeys.set(shop.shopId, (r.json.pixel as { publishableKey: string }).publishableKey);
  }
  const workspaceOf = async (shopId: string) => String((await rows("select workspace_id from shopify_shops where shop_id = $1", [shopId]))[0]!.workspace_id);
  ws = await workspaceOf(SHOP.shopId); otherWs = await workspaceOf(OTHER.shopId);
});
after(() => t.drop());
beforeEach(async () => {
  clock = Date.now();
  await rows("truncate order_attribution, attribution_refusals, attribution_links, delivery_log, deliveries, events, consent_withdrawals, privacy_erasure_tombstones, privacy_erasure_pending_sinks, shopify_erasures, shopify_order_bodies, engine_rejections cascade");
  await rows("delete from source_rate_windows");
});

describe("what a redaction leaves in the attribution tables", () => {
  const ways: [name: string, customer: Record<string, unknown>, orders: number[]][] = [
    ["by customer id", { id: Number(CUSTOMER) }, []],
    ["by email alone", { email: EMAIL }, []],
    ["by phone alone", { phone: PHONE }, []],
    ["by the order alone", {}, [7001]],
  ];
  for (const [name, customer, orders] of ways) {
    it(`${name}: no fact, and no link`, async () => {
      await accept(order("7001"));
      await redact(customer, orders);
      assert.deepEqual(await held(), []);
      assert.equal(await factOf("7001"), undefined);
      assert.deepEqual([...new Set(await refusals())], ["checkout:analytics", "order:analytics"], "the order and its checkout stay refused");
      await secondPass();
      assert.deepEqual(await held(), []);
    });
  }

  it("the links of a checkout of the pixel go too, with no order", async () => {
    await pixel("marketing", "checkout_started", { token: "co_pixel", email: EMAIL });
    assert.ok((await held()).includes("link.email"));
    await redact({ email: EMAIL });
    assert.deepEqual(await held(), []);
  });

  for (const [name, customer, left] of [["by customer id", { id: Number(CUSTOMER) }, []], ["by email alone", { email: EMAIL }, ["7004"]]] as const) {
    it(`${name}, after the shopper withdrew: ${left.length ? "nothing ties the empty row to the email, so its order id stays" : "the empty row that still names the order goes too"}`, async () => {
      await accept(order("7004"));
      await pixel("denied", "consent_updated");
      assert.equal((await rows("select 1 from order_attribution where order_id = '7004'")).length, 1);
      await redact(customer);
      assert.deepEqual((await rows("select order_id from order_attribution")).map((r) => r.order_id), left);
      assert.deepEqual(await held(), []);
    });
  }

  it("another shopper of the same browser keeps her order", async () => {
    await pixel("marketing", "checkout_completed", { token: "co_7002", email: EMAIL, order: { id: "gid://shopify/Order/7002" } });
    await accept(order("7002"));
    await accept(order("7003", { email: "other@example.com", phone: null, customer: { id: 8202 } }));
    await redact({ id: Number(CUSTOMER), email: EMAIL }, [7002]);
    assert.equal(await factOf("7002"), undefined);
    assert.ok(await read("7003"));
    assert.deepEqual((await held()).filter((x) => x.startsWith("link.")), ["link.order"], "her links name none of the erased keys");
    await secondPass();
    assert.ok(await read("7003"), "also after the second pass");
  });

  it("only in the shop that asked: the same order and shopper in another shop stay", async () => {
    await accept(order("7004"));
    await accept(order("7004", { order_number: 2 }), OTHER);
    await accept(order("7014", { order_number: 3 }), OTHER);
    const before = [await held(otherWs), await rows("select * from attribution_links where workspace_id = $1 order by 2, 3", [otherWs])];
    await redact({ id: Number(CUSTOMER), email: EMAIL }, [7004]);
    await secondPass();
    await pruneOnce(t.deps);
    assert.deepEqual(await held(), []);
    assert.deepEqual([await held(otherWs), await rows("select * from attribution_links where workspace_id = $1 order by 2, 3", [otherWs])], before);
    assert.deepEqual(await refusals(otherWs), []);
    assert.deepEqual(await rows("select kind from attribution_refusals where subject_hash = $1", [erasureHashOf("order:7014")]), [], "the shop that asked learns nothing of an order of the other shop");
    assert.ok(await read("7004", OTHER));
  });

  it("what no stored event and no link says: a fact by its own hashes, and links by their own keys", async () => {
    await accept(order("7008"));
    await rows("delete from attribution_links");
    await redact({ email: EMAIL });
    assert.equal(await read("7008"), undefined, "a fact without links is hidden at once");
    await pruneOnce(t.deps);
    assert.deepEqual(await held(), [], "and emptied by the next prune");
    await rows("truncate privacy_erasure_tombstones, shopify_erasures, attribution_refusals");
    await pixel("marketing", "checkout_started", { token: "co_7009", email: EMAIL });
    await rows("delete from events");
    assert.ok((await held()).includes("link.email"));
    await redact({ email: EMAIL });
    assert.deepEqual(await held(), [], "links without an event");
  });

  it("the admin erasure of a person does the same", async () => {
    await accept(order("7005"));
    await erasePerson(t.deps, ws, { email: EMAIL });
    assert.deepEqual(await held(), []);
  });
});

describe("a copy that arrives after a refusal or a redaction is not stored", () => {
  it("a copy sent again, and a copy that names a new email", async () => {
    const body = order("7101");
    await accept(body);
    await redact({ id: Number(CUSTOMER) });
    await accept(body);
    await accept(order("7101", { email: "new@example.com", customer: null, phone: null }));
    assert.deepEqual([await held(), await factOf("7101")], [[], undefined]);
  });

  it("the first copy of an order that the request listed and nobody had sent", async () => {
    await redact({}, [7102]);
    await accept(order("7102"));
    assert.deepEqual([await held(), await factOf("7102")], [[], undefined]);
  });

  it("the first copy of an order that names an erased email", async () => {
    await redact({ email: EMAIL });
    await accept(order("7103", { customer: null, phone: null }));
    assert.deepEqual([await held(), await factOf("7103")], [[], undefined]);
  });

  it("the retry after a 503", async () => {
    const body = order("7104");
    await rows("create or replace function fail_attribution() returns trigger language plpgsql as $$ begin raise exception 'attribution write refused'; end $$");
    await rows("create trigger fail_attribution before insert on order_attribution for each row execute function fail_attribution()");
    try { assert.equal((await paid(body)).status, 503); } finally { await rows("drop trigger fail_attribution on order_attribution"); }
    await redact({ id: Number(CUSTOMER) });
    await accept(body);
    assert.deepEqual([await held(), await factOf("7104")], [[], undefined]);
  });

  for (const [name, customer] of [["email", { email: EMAIL }], ["customer id", { id: Number(CUSTOMER) }]] as const) {
    it(`an order in progress during a redaction by ${name} goes at the second pass`, async () => {
      let reached = () => {}; let release = () => {};
      const atStep = new Promise<void>((r) => { reached = r; });
      const hold = new Promise<void>((r) => { release = r; });
      t.deps.attributionAfterRefusals = async () => { t.deps.attributionAfterRefusals = undefined; reached(); await hold; };
      const sending = accept(order("7105"));
      await atStep;
      // The step has begun and has written nothing yet. Its inserts read the tables after the redaction has committed, or are swept.
      await redact(customer);
      release();
      await sending;
      await secondPass();
      assert.deepEqual([await held(), await factOf("7105")], [[], undefined]);
    });
  }

  it("rows that a step committed after the redaction read the tables go at the second pass", async () => {
    await redact({ email: EMAIL });
    await leftToPrune(() => accept(order("7106", { customer: null, phone: null })));
    assert.ok((await held()).includes("fact.visitor_id"));
    await secondPass();
    assert.deepEqual([await held(), await factOf("7106")], [[], undefined]);
  });

  it("a listed order that a step committed after the first pass, and that names none of the redacted keys, goes at the second pass", async () => {
    await redact({ id: Number(CUSTOMER) }, [7110]);
    await rows("truncate attribution_refusals");
    await accept(order("7110", { email: null, phone: null, customer: null }));
    assert.ok(await factOf("7110"));
    await secondPass();
    assert.deepEqual([await held(), await factOf("7110")], [[], undefined]);
  });

  it("an erased email is read when the fact is written, not only through the links", async () => {
    await redact({ email: EMAIL });
    t.deps.attributionVariant = "linking";
    try { await accept(order("7111")); } finally { t.deps.attributionVariant = undefined; }
    assert.equal(await factOf("7111"), undefined);
  });

  it("an order on a checkout of a deleted order, when only the stored event names that checkout", async () => {
    await pixel("marketing", "checkout_completed", { token: "co_7115", order: { id: "7115" } });
    await rows("delete from attribution_links");
    await eraseOrders(t.deps, ws, ["7115"]);
    await accept(order("7116", { checkout_token: "co_7115" }));
    assert.deepEqual([await held(), await factOf("7116")], [[], undefined]);
  });

  it("an order that the prune has closed and removed: a copy with a newer time is not stored", async () => {
    await accept(order("7112"));
    clock += 91 * DAY;
    await pruneOnce(t.deps);
    assert.equal(await factOf("7112"), undefined);
    await accept(order("7112"));
    assert.deepEqual([await held(), await factOf("7112")], [[], undefined]);
  });

  it("an order that meets a refused checkout is refused for good itself, and so is the next order of its own", async () => {
    await post("order-event", { topic: "orders/paid", body: order("7113", { note_attributes: cart("denied"), checkout_token: "co_shared" }) });
    await accept(order("7114", { checkout_token: "co_shared" }));
    assert.equal((await rows("select 1 from attribution_refusals where kind = 'order' and subject_hash = $1 and covers_until = 'infinity'", [erasureHashOf("order:7114")])).length, 1);
    await accept(order("7114", { checkout_token: "co_new" }));
    assert.deepEqual([await held(), await factOf("7114")], [[], undefined]);
  });

  it("an order whose pixel denied and whose cart says marketing, in either order of arrival", async () => {
    const denial = (id: string) => pixel("denied", "checkout_started", { token: `co_${id}` });
    await denial("7107");
    await accept(order("7107"));
    assert.deepEqual([await held(), await factOf("7107")], [[], undefined]);
    await accept(order("7108", { note_attributes: cart("marketing", "cid_forget_2") }));
    await denial("7108");
    assert.deepEqual([await held(), await factOf("7108")], [[], undefined]);
  });
});

describe("an order and a refusal", () => {
  it("a cart that denies: no fact and no link, and a later copy that agrees is refused", async () => {
    await accept(order("7201", { note_attributes: cart("denied") }));
    assert.deepEqual([await held(), await factOf("7201")], [[], undefined]);
    await accept(order("7201"));
    assert.deepEqual([await held(), await factOf("7201")], [[], undefined]);
  });

  it("a visitor who withdraws, before or after the order: no value and no link to the shopper, and a copy sent again changes nothing", async () => {
    await accept(order("7202"));
    await pixel("denied", "consent_updated");
    assert.deepEqual([await held(), await read("7202")], [[], undefined]);
    await accept(order("7205"));
    assert.deepEqual([await held(), await read("7205")], [[], undefined], "the withdrawal is later than the order");
    await accept(order("7202"));
    await accept(order("7202", { processed_at: ago(0) }));
    assert.deepEqual([await held(), await read("7202")], [[], undefined], "nor does a copy with another time");
  });

  it("a withdrawal in the millisecond of the order covers it, in either order of arrival, and not an order placed a millisecond later", async () => {
    // The withdrawal of the pixel is dated 30 seconds ago.
    const same = { processed_at: ago(30_000) };
    await accept(order("7206", same));
    assert.ok(await read("7206"));
    await pixel("denied", "consent_updated");
    assert.deepEqual([await held(), await read("7206")], [[], undefined], "the order arrived first");
    await accept(order("7207", same));
    assert.deepEqual([await held(), await read("7207")], [[], undefined], "the withdrawal arrived first");
    await accept(order("7208", { processed_at: ago(29_999) }));
    assert.ok(await read("7208"));
  });

  it("a visitor who withdraws from one of two orders of a checkout: the other order keeps its links, so a later redaction still reaches it", async () => {
    await accept(order("7209", { checkout_token: "co_two" }));
    await accept(order("7210", { checkout_token: "co_two", note_attributes: cart("marketing", "cid_two"), archway: { client_id: "cid_two", consent_scope: "marketing" } }));
    const links = async () => (await rows("select key_hash from attribution_links where anchor_hash = $1 order by 1", [erasureHashOf("order:7210")])).map((r) => r.key_hash);
    const before = await links();
    assert.ok(before.length > 1);
    await pixel("denied", "consent_updated");
    await pruneOnce(t.deps);
    assert.deepEqual([await read("7209"), Boolean(await read("7210"))], [undefined, true]);
    assert.deepEqual(await links(), before);
  });
  it("a visitor that only a link joins to the order: the order is hidden, and its values and links go, at once", async () => {
    await pixel("marketing", "checkout_started", { token: "co_7206" });
    await accept(order("7206", { note_attributes: cart("marketing", "cid_of_the_cart") }));
    await pixel("denied", "consent_updated");
    assert.equal(await read("7206"), undefined);
    assert.deepEqual(await held(), ["link.order", "link.visitor"], "only what leads to the withdrawal");
  });
  it("a visitor that two links join to the order, through a checkout that the fact does not name: the same", async () => {
    await accept(order("7211", { checkout_token: null, note_attributes: cart("marketing", "cid_of_the_cart") }));
    await pixel("marketing", "checkout_completed", { token: "co_7211", order: { id: "7211" } }, "cid_of_the_cart");
    await pixel("marketing", "checkout_started", { token: "co_7211" });
    assert.ok(await read("7211"));
    await pixel("denied", "consent_updated");
    assert.equal(await read("7211"), undefined);
    assert.deepEqual(await held(), ["link.order", "link.visitor"]);
  });
  it("an order that leads to a refused order through its checkout goes at once, with its links", async () => {
    await accept(order("7212", { checkout_token: null }));
    await pixel("marketing", "checkout_completed", { token: "co_7212", order: { id: "7212" } });
    assert.ok(await read("7212"));
    await pixel("denied", "checkout_started", { token: "co_7212" });
    assert.deepEqual([await held(), await factOf("7212")], [[], undefined]);
  });
  it("a checkout that has links and no order yet, denied: its links go at once", async () => {
    await pixel("marketing", "checkout_started", { token: "co_7213", email: EMAIL });
    assert.ok((await held()).includes("link.email"));
    await pixel("denied", "checkout_started", { token: "co_7213" });
    assert.deepEqual(await held(), []);
  });
  it("a visitor that only the signed body names: her withdrawal empties the order at once", async () => {
    await accept(order("7208", { note_attributes: cart("marketing", "cid_of_the_cart"), archway: { client_id: VISITOR, consent_scope: "marketing" } }));
    assert.ok(await read("7208"));
    await pixel("denied", "consent_updated");
    assert.equal(await read("7208"), undefined);
    assert.deepEqual((await held()).filter((x) => x.startsWith("fact.")), []);
  });
  it("every person key and the checkout of a stored fact are also keys of the links of its order, which is how an erasure finds the fact", async () => {
    await accept(order("7214"));
    await accept(order("7215", { note_attributes: [] }));
    await accept(order("7216", { note_attributes: cart("analytics"), buyer_accepts_marketing: false, archway: { client_id: "cid_of_the_body", consent_scope: "analytics" } }));
    await accept(order("7217", { note_attributes: cart("marketing", "cid_of_the_cart"), archway: { client_id: VISITOR, consent_scope: "marketing" }, billing_address: { phone: "+15555550143" }, contact_email: "other@example.com" }));
    assert.equal((await rows("select 1 from order_attribution where order_hash is not null")).length, 4);
    assert.deepEqual(await rows(`select a.order_id, k.hash from order_attribution a cross join lateral unnest(a.person_hashes || a.checkout_hash) k(hash)
      where k.hash is not null and not exists (select 1 from attribution_links l where l.workspace_id = a.workspace_id and l.anchor_hash = a.order_hash and l.key_hash = k.hash)`), []);
  });
  it("a message that links an order to a visitor who withdrew empties the order at once", async () => {
    await pixel("denied", "consent_updated");
    await accept(order("7207", { note_attributes: cart("marketing", "cid_of_the_cart"), email: null, phone: null, customer: null }));
    assert.ok(await read("7207"));
    clock -= 60_000;
    await pixel("marketing", "checkout_started", { token: "co_7207" });
    clock += 60_000;
    assert.equal(await read("7207"), undefined);
    assert.deepEqual((await held()).filter((x) => x.startsWith("fact.")), []);
  });
  it("a visitor who lowers her consent to analytics: the click ids go at once, the touches stay, and the same copy changes nothing", async () => {
    const body = order("7203");
    await accept(body);
    await pixel("analytics", "consent_updated");
    const fact = await factOf("7203");
    assert.deepEqual([fact?.scope, fact?.click_ids, (fact?.touches as unknown[]).length], ["analytics", {}, 1]);
    await accept(body);
    assert.equal((await read("7203"))?.consent_scope, "analytics");
  });

  it("a first copy that arrives after the consent was lowered is stored without its click ids", async () => {
    await pixel("analytics", "consent_updated");
    await accept(order("7204"));
    const fact = await factOf("7204");
    assert.deepEqual([fact?.scope, fact?.click_ids, (fact?.touches as unknown[]).length], ["analytics", {}, 1]);
  });
});

describe("an order that states no consent", () => {
  const unasked = (id: string) => order(id, { note_attributes: cart("marketing").filter((a) => a.name !== "__archway_consent") });
  it("is stored as none and refuses nothing: another order of its checkout stays readable", async () => {
    await accept(unasked("7301"));
    assert.equal((await factOf("7301"))?.scope, "none");
    assert.deepEqual(await refusals(), []);
    await accept(order("7302", { checkout_token: "co_7301" }));
    assert.ok(await read("7302"));
    assert.equal(await read("7301"), undefined);
  });
  it("keeps the consent that the signed body states for itself", async () => {
    await accept(order("7304", { note_attributes: [], archway: { client_id: VISITOR, consent_scope: "marketing" } }));
    assert.equal((await read("7304"))?.consent_scope, "marketing");
  });
  it("is forgotten by a redaction by email, and a late copy is not stored", async () => {
    const body = unasked("7303");
    await accept(body);
    await redact({ email: EMAIL });
    assert.deepEqual([await held(), await factOf("7303")], [[], undefined]);
    await accept(body);
    assert.deepEqual([await held(), await factOf("7303")], [[], undefined]);
  });
});

describe("the checkout token", () => {
  it("is stored as its hash, and one that PostgreSQL cannot hold does not stop the order", async () => {
    await accept(order("7401"));
    const fact = await factOf("7401");
    assert.deepEqual([fact?.checkout_id, fact?.checkout_hash], [null, erasureHashOf("checkout:co_7401")]);
    for (const [id, token] of [["7402", "co\u0000nul"], ["7403", "co\ud800broken"]] as const) {
      await accept(order(id, { checkout_token: token }));
      assert.ok(await read(id), id);
    }
  });
});

describe("an order that cannot be stored", () => {
  const bad = { total_price: "not a price", currency: "nope" };
  /** While `run` runs, every write of the step fails. */
  const failing = async (run: () => Promise<unknown>) => {
    await rows("create or replace function fail_attribution() returns trigger language plpgsql as $$ begin raise exception 'attribution write refused'; end $$");
    for (const table of ["order_attribution", "attribution_links", "attribution_refusals"]) await rows(`create trigger fail_attribution before insert on ${table} for each row execute function fail_attribution()`);
    try { await run(); } finally {
      for (const table of ["order_attribution", "attribution_links", "attribution_refusals"]) await rows(`drop trigger fail_attribution on ${table}`);
    }
  };
  it("answers 503 when attribution fails, also when it states no refusal, and 200 when the same body is sent again", async () => {
    const body = order("7501", bad);
    await failing(async () => {
      const r = await paid(body);
      assert.deepEqual([r.status, r.json], [503, { error: "retry" }]);
    });
    const r = await paid(body);
    assert.deepEqual([r.status, r.json.status], [200, "rejected"]);
    assert.equal((await rows("select 1 from engine_rejections")).length, 2, "each post that is rejected adds one rejection");
  });
  it("names an email that the stored order lacks: 503 until the link is stored, and an erasure by that email then finds the order", async () => {
    await accept(order("7502", { email: null, phone: null, customer: null }));
    const body = order("7502", { ...bad, phone: null, customer: null });
    await failing(async () => { assert.equal((await paid(body)).status, 503); });
    assert.equal(await accept(body), "rejected");
    await erasePerson(t.deps, ws, { email: EMAIL });
    assert.deepEqual([await read("7502"), await held()], [undefined, []]);
  });
  it("states a refusal: 503 for as long as it is not stored, also after a day, and the same body sent again stores it", async () => {
    await accept(order("7503"));
    const body = order("7503", { ...bad, note_attributes: cart("denied") });
    await failing(async () => {
      for (const hours of [0, 23, 1, 1, 23]) {
        clock += hours * 3_600_000;
        const r = await paid(body);
        assert.deepEqual([r.status, r.json], [503, { error: "retry" }]);
      }
    });
    assert.ok(await read("7503"));
    assert.equal(await accept(body), "rejected");
    assert.deepEqual([await read("7503"), await held()], [undefined, []]);
  });
});

describe("the prune after a refusal", () => {
  it("one pass brings every row in line with the refusals and erasures, and a second pass changes nothing", async () => {
    await leftToPrune(async () => {
      await accept(order("7601", { note_attributes: cart("denied") }));
      await accept(order("7602"));
      await pixel("marketing", "checkout_started", { token: "co_old", email: EMAIL });
      await erasePerson(t.deps, ws, { email: EMAIL }, undefined, undefined, { keepOtherPeople: true });
      await eraseOrders(t.deps, ws, ["7603"]);
      await accept(order("7603", { email: null, phone: null, customer: { id: 8303 } }));
    });
    await accept(order("7604", { email: "kept@example.com", phone: null, customer: null, note_attributes: cart("marketing", "cid_kept") }));
    await rows("update order_attribution set checkout_id = 'co_plain' where order_id = '7604'");
    const kept = await read("7604");
    assert.ok((await held()).includes("link.email"));
    await pruneOnce(t.deps);
    assert.deepEqual((await rows("select order_id, checkout_id from order_attribution where order_hash is not null")), [{ order_id: "7604", checkout_id: null }]);
    assert.deepEqual((await held()).filter((x) => /email|phone|customer|visitor$/.test(x)), []);
    assert.deepEqual(await read("7604"), kept);
    const state = async () => [await rows("select * from order_attribution order by 2"), await rows("select * from attribution_links order by 2, 3, 4"), await rows("select * from attribution_refusals order by 2, 3, 4, 5")];
    const once = await state();
    await pruneOnce(t.deps);
    assert.deepEqual(await state(), once);
  });

  it("in the shop of the refusal only: the prune reads every shop, and the same order, shopper and checkout in another shop stay", async () => {
    await leftToPrune(async () => {
      for (const shop of [SHOP, OTHER]) for (const id of ["7621", "7622", "7623"]) await accept(order(id, { order_number: Number(shop.shopId) }), shop);
      await accept(order("7621", { note_attributes: cart("denied") }));
      await eraseOrders(t.deps, ws, ["7622"]);
      await accept(order("7622"));
      await erasePerson(t.deps, ws, { email: EMAIL });
    });
    const other = async () => [await rows("select * from order_attribution where workspace_id = $1 order by 2", [otherWs]), await rows("select * from attribution_links where workspace_id = $1 order by 2, 3, 4", [otherWs]), await refusals(otherWs)];
    const before = await other();
    assert.ok(before.every((x, i) => (i === 2 ? x.length === 0 : x.length > 0)));
    await pruneOnce(t.deps);
    assert.deepEqual(await held(), []);
    assert.deepEqual(await other(), before);
    await accept(order("7624", { order_number: 2 }), OTHER);
    assert.ok(await read("7624", OTHER), "and the next order of the same shopper is stored there");
    await accept(order("7625", { note_attributes: cart("denied") }));
    await accept(order("7625", { order_number: 2 }), OTHER);
    assert.ok(await read("7625", OTHER), "also one that was refused in the first shop");
  });

  it("the links of an order that a withdrawal hides, with a fact that still has its values and with an empty one", async () => {
    await leftToPrune(async () => { await accept(order("7641")); await accept(order("7642", { checkout_token: "co_7642" })); await pixel("denied", "consent_updated"); });
    await rows(`insert into attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until) values ($1, 'closed', $2, 'analytics', '', 'infinity')`, [ws, erasureHashOf("order:7642")]);
    await rows("update order_attribution set scope = 'none', visitor_id = null, touches = null, click_ids = null, checkout_id = null, order_hash = null, checkout_hash = null, visitor_hash = null, person_hashes = '{}', cart_hash = null, click_hash = null where order_id = '7642'");
    await accept(order("7643", { note_attributes: cart("marketing", "cid_kept") }));
    const kept = (await rows("select count(*)::int as n from attribution_links where anchor_hash in ($1, $2)", [erasureHashOf("order:7643"), erasureHashOf("checkout:co_7643")]))[0]!.n;
    assert.ok(Number(kept) > 0);
    await pruneOnce(t.deps);
    const left = async () => (await rows("select anchor_hash, key_hash from attribution_links where anchor_hash <> all ($1) order by 1, 2", [[erasureHashOf("order:7643"), erasureHashOf("checkout:co_7643")]])).map((r) => HASHES.get(String(r.key_hash)) ?? "order");
    assert.deepEqual([...new Set(await left())].filter((x) => x !== "visitor" && x !== "order"), []);
    assert.equal((await rows("select count(*)::int as n from attribution_links where anchor_hash in ($1, $2)", [erasureHashOf("order:7643"), erasureHashOf("checkout:co_7643")]))[0]!.n, kept, "an order that is readable keeps its links");
    const once = await rows("select * from attribution_links order by 2, 3, 4");
    await pruneOnce(t.deps, undefined, { batch: 1 });
    assert.deepEqual(await rows("select * from attribution_links order by 2, 3, 4"), once);
  });

  it("the click ids of an order that is read at analytics", async () => {
    await leftToPrune(async () => { await accept(order("7631")); await pixel("analytics", "consent_updated"); });
    assert.deepEqual((await factOf("7631"))?.click_ids, { gclid: "gclid_forget" });
    await pruneOnce(t.deps);
    assert.deepEqual([(await factOf("7631"))?.click_ids, (await read("7631"))?.consent_scope], [{}, "analytics"]);
  });

  for (const batch of [1, 2, 5, 5000]) {
    it(`the values and links of three orders of a visitor who withdrew, in one pass with a batch of ${batch}: nothing is left`, async () => {
      await leftToPrune(async () => {
        // The ids decide the order of the hashes, and so which rows share a batch.
        for (const id of ["1", "2", "3"]) {
          const email = `s${id}@example.com`;
          await accept(order(id, { email, phone: null, customer: { id: Number(id), email } }));
        }
        await pixel("denied", "consent_updated");
      });
      const links = async () => (await rows("select count(*)::int n from attribution_links where workspace_id = $1", [ws]))[0]!.n;
      assert.equal(await links(), 18);
      const result = await pruneOnce(t.deps, undefined, { batch });
      assert.equal(result.attributionUnfinished, undefined);
      assert.deepEqual([await links(), await held()], [0, []]);
    });
  }

  it("says that it is not finished when it stops at its limit, and the next pass goes on", async () => {
    await leftToPrune(async () => { for (const id of ["7661", "7662", "7663"]) await accept(order(id)); });
    await rows("update order_attribution set checkout_id = 'co_plain'");
    await rows("analyze order_attribution"); // PostgreSQL then plans a join that asks for the page once for each fact.
    assert.equal((await pruneOnce(t.deps, undefined, { batch: 1, maxBatches: 2 })).attributionUnfinished, true);
    assert.equal((await rows("select 1 from order_attribution where checkout_id is not null")).length, 1);
    assert.equal((await pruneOnce(t.deps, undefined, { batch: 1, maxBatches: 2 })).attributionUnfinished, undefined);
    assert.equal((await rows("select 1 from order_attribution where checkout_id is not null")).length, 0);
  });

  it("works in batches of one", async () => {
    await leftToPrune(async () => { for (const id of ["7611", "7612", "7613"]) await accept(order(id, { note_attributes: cart("denied") })); });
    await pruneOnce(t.deps, undefined, { batch: 1 });
    assert.deepEqual(await held(), []);
  });
});

describe("what a refusal reads", () => {
  type Plan = { "Node Type": string; "Relation Name"?: string; "Index Cond"?: string; Plans?: Plan[] };
  /** Every read of a fact or a link in the statements that `send` runs, with the condition that its index answers. Planned as the role of the server, under row level security, with the values of the statement. */
  const readsOf = async (send: () => Promise<unknown>): Promise<string[]> => {
    const seen: { text: string; values: unknown[] }[] = [];
    const plain = pg.Client.prototype.query;
    (pg.Client.prototype as { query: unknown }).query = function (this: pg.Client, ...args: unknown[]) {
      const q = args[0] as string | { text: string; values?: unknown[] };
      const text = typeof q === "string" ? q : q.text;
      if (/order_attribution|attribution_links/.test(text)) seen.push({ text, values: (args[1] as unknown[] | undefined) ?? (typeof q === "string" ? [] : q.values ?? []) });
      return (plain as (...a: unknown[]) => unknown).apply(this, args);
    };
    try { await send(); } finally { pg.Client.prototype.query = plain; }
    assert.ok(seen.length > 0);
    const reads = new Set<string>();
    await runWithWorkspaceScope(ws, () => inTransaction(t.deps, async (tx) => {
      for (const { text, values } of seen) {
        let n = 0;
        const parts = text.split(/\$\d+/);
        const order = [...text.matchAll(/\$(\d+)/g)].map((m) => values[Number(m[1]) - 1]);
        const query = parts.reduce((q, part) => sql`${q}${sql.param(order[n++])}${sql.raw(part)}`, sql`explain (format json) ${sql.raw(parts.shift()!)}`);
        const walk = (node: Plan) => {
          if (/^(order_attribution|attribution_links)$/.test(node["Relation Name"] ?? "") && !/^Bitmap Heap|^ModifyTable/.test(node["Node Type"])) reads.add(`${node["Relation Name"]}: ${node["Node Type"] === "Seq Scan" ? "all rows" : node["Index Cond"]}`);
          if (node["Node Type"] === "Bitmap Index Scan") reads.add(`bitmap: ${node["Index Cond"]}`);
          node.Plans?.forEach(walk);
        };
        walk((await tx.db.execute<{ "QUERY PLAN": { Plan: Plan }[] }>(query)).rows[0]!["QUERY PLAN"][0]!.Plan);
      }
    }));
    return [...reads];
  };
  for (const [name, send] of [
    ["a withdrawal of a visitor", () => pixel("denied", "consent_updated")],
    ["a refusal of an order", () => accept(order("7671", { note_attributes: cart("denied") }))],
    ["an erasure by email", () => erasePerson(t.deps, ws, { email: EMAIL })],
  ] as const) {
    it(`${name} finds every fact and link by a hash, an order id or a row that it holds already, and reads no table from end to end`, async () => {
      for (const id of ["7671", "7672"]) await accept(order(id));
      // Orders of other shoppers, so that reading a whole table costs more than an index.
      const h = (key: string) => `encode(sha256(convert_to('erasure:' || ${key}, 'UTF8')), 'hex')`;
      await rows(`insert into order_attribution (workspace_id, order_id, scope, visitor_id, touches, click_ids, order_hash, checkout_hash, visitor_hash, person_hashes, cart_hash, click_hash, ordered_at)
        select $1, 's' || i, 'marketing', 'v' || i, '[]', '{}', ${h("'order:s' || i")}, ${h("'checkout:s' || i")}, ${h("'iid:v' || i")}, array[${h("'em:' || i")}], 'x', 'y', now() from generate_series(1, 20000) i`, [ws]);
      await rows(`insert into attribution_links (workspace_id, anchor_hash, key_hash, day)
        select $1, a, k, current_date from generate_series(1, 20000) i cross join lateral (values (${h("'order:s' || i")}, ${h("'checkout:s' || i")}), (${h("'checkout:s' || i")}, ${h("'order:s' || i")}), (${h("'order:s' || i")}, ${h("'em:' || i")})) l(a, k)`, [ws]);
      for (const table of ["order_attribution", "attribution_links", "attribution_refusals"]) await rows(`analyze ${table}`);
      const reads = await readsOf(send);
      assert.ok(reads.length > 3, JSON.stringify(reads));
      assert.deepEqual(reads.filter((r) => !/(_hash|order_id)"? = /.test(r)), []);
    });
  }
});

describe("what a paid order costs", () => {
  const statementsOf = async (send: () => Promise<unknown>): Promise<number> => {
    const counter = countPoolSql(t.deps.db.$client, /order_attribution|attribution_refusals|attribution_links/);
    try { await send(); return counter.count; } finally { counter.restore(); }
  };
  it("with consent, an email, a phone and a customer: one read and two inserts", async () => {
    assert.equal(await statementsOf(() => accept(order("7701"))), 3);
  });
  it("refused by its own cart: one insert of refusals", async () => {
    assert.equal(await statementsOf(() => accept(order("7702", { note_attributes: cart("denied") }))), 1);
  });
});
