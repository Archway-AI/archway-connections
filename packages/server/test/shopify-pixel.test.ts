// A Shopify store's web pixel: its own key, the shopper's consent, and one purchase shared with the paid order.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, describe, it } from "node:test";
import { personKeys } from "@archwayai/connections-spec";
import { createApp } from "../src/app.ts";
import { runShopifyErasures } from "../src/sources/shopify-shell-erasure.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { drain } from "../src/worker.ts";
import { createTestApp, fakeAdapter, fixtureCredentials, type TestApp } from "./helpers.ts";

const SECRET = "shopify-pixel-test-secret-0123456789abcdef";
type Shop = { shopId: string; shopDomain: string };
type Scope = "marketing" | "analytics" | "denied";

const consent = (scope: Scope) => {
  const state = (on: boolean) => (on ? "granted" : "denied");
  return {
    scope, analytics_storage: state(scope !== "denied"), ad_storage: state(scope === "marketing"),
    ad_user_data: state(scope === "marketing"), ad_personalization: state(scope === "marketing"), sale_of_data: state(scope === "marketing"),
  };
};
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe("Shopify web pixel", () => {
  let t: TestApp;
  let app: ReturnType<typeof createApp>;
  let nextShop = 2000;

  before(async () => {
    t = await createTestApp({
      credentials: fixtureCredentials({ CONNECTIONS_SHOP_FAKE_MARKETING_TOKEN: "tok_m", CONNECTIONS_SHOP_FAKE_ANALYTICS_TOKEN: "tok_a" }),
      adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing"), fake_analytics: fakeAdapter("fake_analytics", "analytics") } });
    app = createApp({ ...t.deps, shopifyShellSecret: SECRET });
  });
  after(() => t.drop());

  const rows = async (sql: string, params: unknown[] = []) => (await t.pool.query(sql, params)).rows;
  const bridge = async (action: string, body: Record<string, unknown>, generation = 1) => {
    const path = `/v1/host/shopify/shell/${action}`;
    const raw = JSON.stringify(action === "redact-customer" ? body : { installationGeneration: generation, ...body });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString("hex");
    const res = await app.request(path, {
      method: "POST", body: raw,
      headers: { "content-type": "application/json", "x-archway-timestamp": timestamp, "x-archway-nonce": nonce, "x-archway-signature": signShopifyShellRequest(SECRET, { path, timestamp, nonce, body: raw }) },
    });
    return { status: res.status, json: (await res.json()) as { status?: string; error?: string; pixel?: { publishableKey: string; lastEventAt: string | null } } };
  };
  const provision = async (shop: Shop, generation = 1) => (await bridge("provision", shop, generation)).json.pixel!;

  /** A new store with a pixel and, unless told otherwise, one ad platform and one analytics destination. */
  async function store(destinations = true) {
    const shopId = String(++nextShop);
    const shop = { shopId, shopDomain: `store-${shopId}.myshopify.com` };
    const { publishableKey } = await provision(shop);
    if (destinations) {
      for (const type of ["fake_marketing", "fake_analytics"]) {
        const made = await t.call("POST", `/admin/v1/workspaces/shopify-${shopId}/destinations`, { admin: true, body: { type, name: type, config: {}, credential_ref: "shop", enabled: true } });
        assert.equal(made.status, 201);
      }
    }
    return { ...shop, shop, key: publishableKey };
  }

  /** What the extension posts: a text/plain body that carries the key, and no other header. */
  const send = async (key: string, events: unknown[], path = "/v1/batch") => {
    const res = await app.request(path, {
      method: "POST", headers: { "content-type": "text/plain;charset=UTF-8", origin: "https://shop.example.com" },
      body: JSON.stringify({ writeKey: key, sentAt: new Date().toISOString(), events }),
    });
    const json = (await res.json()) as { accepted?: number; results?: { status: string }[] };
    return { status: res.status, headers: res.headers, json };
  };
  let seq = 0;
  const visit = (scope: Scope, over: Record<string, unknown> = {}) => ({
    event_id: `sh-event-${++seq}`, event_name: "page_viewed", occurred_at: ago(3 * MINUTE), clientId: "browser-1", data: {},
    context: { document: { location: { href: "https://shop.example.com/products/mug" } } }, consent: consent(scope), ...over,
  });
  const checkout = (name: "checkout_started" | "checkout_completed", orderId: string, scope: Scope, over: Record<string, unknown> = {}) =>
    visit(scope, {
      event_id: name === "checkout_completed" ? `purchase_${orderId}` : `sh-checkout-start-${orderId}`, event_name: name,
      occurred_at: ago(name === "checkout_started" ? 2 * MINUTE : 30_000),
      data: { checkout: { token: `tok-${orderId}`, currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, email: "buyer@example.com", ...(name === "checkout_completed" ? { order: { id: `gid://shopify/Order/${orderId}` } } : {}), lineItems: [] } },
      ...over,
    });
  const withdrawal = (scope: Scope, at = ago(MINUTE)) => ({ event_id: `consent-${++seq}`, type: "consent", event_name: "consent_updated", occurred_at: at, clientId: "browser-1", consent: consent(scope) });
  const paid = (shop: Shop, orderId: string, over: Record<string, unknown> = {}) =>
    bridge("order-event", {
      ...shop, topic: "orders/paid",
      body: JSON.stringify({ id: Number(orderId), currency: "USD", total_price: "25.00", processed_at: ago(MINUTE), checkout_token: `tok-${orderId}`, email: "buyer@example.com", customer: { id: 7001 }, line_items: [], ...over }),
    });
  const refunded = (shop: Shop, orderId: string) =>
    bridge("order-event", {
      ...shop, topic: "order_transactions/create",
      body: `{"id":9${orderId},"order_id":${orderId},"kind":"refund","status":"success","amount":"5.00","currency":"USD","processed_at":"${ago(1000)}"}`,
    });
  const personKeysOf = async (shopId: string) =>
    (await rows("select e.person_keys from events e join shopify_shops h on h.workspace_id = e.workspace_id where h.shop_id = $1", [shopId])).flatMap((r) => r.person_keys as string[]);
  const events = (shopId: string) =>
    rows("select e.event_id, e.event_name, e.consent_scope, e.payload from events e join shopify_shops h on h.workspace_id = e.workspace_id where h.shop_id = $1 order by e.received_at, e.event_id", [shopId]);
  const purchaseOf = async (shopId: string) => (await events(shopId)).filter((e) => e.event_name === "purchase");
  /** How often each destination was told about this order. */
  async function told(orderId: string) {
    await drain(t.deps);
    const count = (type: string) => t.vendor.requests.filter((r) => r.url.includes(`/${type}?`))
      .flatMap((r) => (JSON.parse(r.body) as { items: { id: string }[] }).items).filter((i) => i.id === `purchase_${orderId}`).length;
    return { ads: count("fake_marketing"), analytics: count("fake_analytics") };
  }

  describe("its key", () => {
    it("is one per store, returned again, sealed at rest, and created once by calls made at once", async () => {
      const shop = { shopId: "1900", shopDomain: "twice.myshopify.com" };
      const results = await Promise.all([provision(shop), provision(shop), provision(shop)]);
      const keys = new Set(results.map((r) => r.publishableKey));
      assert.equal(keys.size, 1);
      assert.equal((await provision(shop)).publishableKey, [...keys][0]);
      assert.equal((await rows("select s.id from sources s join shopify_shops h on h.workspace_id = s.workspace_id where h.shop_id = '1900' and s.kind = 'pixel'")).length, 1);
      assert.ok(!JSON.stringify(await rows("select * from shopify_shops")).includes([...keys][0]!));
      assert.notEqual((await store(false)).key, (await store(false)).key);
    });

    it("is created for a store provisioned before pixels existed", async () => {
      const s = await store(false);
      await rows("delete from sources where id = (select pixel_source_id from shopify_shops where shop_id = $1)", [s.shopId]);
      await rows("update shopify_shops set pixel_key_sealed = null, pixel_enabled_at = null where shop_id = $1", [s.shopId]);
      const next = await provision(s.shop);
      assert.notEqual(next.publishableKey, s.key);
      assert.equal((await send(next.publishableKey, [visit("analytics")])).status, 202);
    });

    it("writes only to its own store, only as a batch of a few events, with no preflight", async () => {
      const [a, b] = [await store(false), await store(false)];
      const res = await send(a.key, [visit("analytics")]);
      assert.equal(res.status, 202);
      assert.equal(res.headers.get("access-control-allow-origin"), "*");
      assert.equal(res.headers.get("access-control-allow-credentials"), null);
      assert.equal((await events(a.shopId)).length, 1);
      assert.equal((await events(b.shopId)).length, 0);
      assert.equal((await send("wk_wrong", [visit("analytics")])).status, 401);
      for (const path of ["/v1/track", "/v1/identify", "/v1/alias", "/v1/consent", "/v1/b"]) assert.equal((await send(a.key, [visit("analytics")], path)).status, 401, path);
      assert.equal((await send(a.key, Array.from({ length: 11 }, () => visit("analytics")))).status, 400);
    });

    it("does not give other sources any origin", async () => {
      await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug: "plain", name: "plain" } });
      const made = await t.call("POST", "/admin/v1/workspaces/plain/sources", { admin: true, body: { kind: "pixel", name: "web" } });
      const res = await send(made.json.write_key, [visit("analytics")]);
      assert.equal(res.status, 202);
      assert.equal(res.headers.get("access-control-allow-origin"), null);
    });

    it("has a rate limit of its own: a flood leaves other stores and this store's orders working", async () => {
      const [a, b] = [await store(false), await store(false)];
      await rows("update sources set rate_limit_per_minute = 2 where id = (select pixel_source_id from shopify_shops where shop_id = $1)", [a.shopId]);
      const statuses = [];
      for (let i = 0; i < 4; i++) statuses.push((await send(a.key, [visit("analytics")])).status);
      assert.deepEqual(statuses, [202, 202, 429, 429]);
      assert.equal((await send(b.key, [visit("analytics")])).status, 202);
      assert.equal((await paid(a.shop, "8000")).status, 200);
      assert.equal((await rows("select rate_limit_per_minute from sources where id = (select pixel_source_id from shopify_shops where shop_id = $1)", [b.shopId]))[0].rate_limit_per_minute, 6000);
    });
  });

  describe("consent and one purchase", () => {
    let order = 100;
    const cases = [
      { name: "agrees to marketing", scope: "marketing" as const, ads: 1, stored: "marketing" },
      { name: "agrees to analytics only", scope: "analytics" as const, ads: 0, stored: "analytics" },
      { name: "refuses", scope: null, ads: 0, stored: "unknown" },
    ];
    for (const c of cases) {
      for (const first of ["browser", "order"] as const) {
        it(`a shopper who ${c.name}, ${first} first`, async () => {
          const s = await store();
          const id = String(++order);
          const browser = async () => { if (c.scope) assert.equal((await send(s.key, [checkout("checkout_completed", id, c.scope)])).status, 202); };
          const server = async () => assert.equal((await paid(s.shop, id)).status, 200);
          if (first === "browser") { await browser(); await server(); }
          else { await server(); await drain(t.deps); await browser(); }
          const purchases = await purchaseOf(s.shopId);
          assert.deepEqual(purchases.map((p) => [p.event_id, p.consent_scope]), [[`purchase_${id}`, c.stored]]);
          assert.deepEqual(await told(id), { ads: c.ads, analytics: c.scope ? 1 : 0 });
          const all = await events(s.shopId);
          assert.equal(all.filter((e) => e.event_name === "purchase_observed").length, c.scope ? 1 : 0);
        });
      }
    }

    for (const lowered of ["analytics", "denied"] as const) {
      for (const first of ["browser", "order"] as const) {
        it(`consent lowered to ${lowered} mid visit, ${first} first`, async () => {
          const s = await store();
          const id = String(++order);
          const before = async () => {
            await send(s.key, [visit("marketing"), checkout("checkout_started", id, "marketing")]);
            await send(s.key, [withdrawal(lowered)]);
          };
          const after = async () => { if (lowered === "analytics") await send(s.key, [checkout("checkout_completed", id, "analytics")]); };
          if (first === "browser") { await before(); await after(); await paid(s.shop, id); }
          else { await before(); await paid(s.shop, id); await after(); }
          assert.equal((await told(id)).ads, 0);
          assert.ok((await purchaseOf(s.shopId)).every((p) => p.consent_scope !== "marketing"));
        });
      }
    }

    it("gives a paid order the choice made at checkout when the thank you page never loads", async () => {
      const s = await store();
      await send(s.key, [checkout("checkout_started", "299", "marketing")]);
      await paid(s.shop, "299");
      assert.deepEqual(await told("299"), { ads: 1, analytics: 1 });
    });

    it("consent raised during the visit applies to the purchase", async () => {
      const s = await store();
      await send(s.key, [visit("analytics")]);
      await send(s.key, [checkout("checkout_completed", "300", "marketing")]);
      await paid(s.shop, "300");
      assert.deepEqual(await told("300"), { ads: 1, analytics: 1 });
    });

    it("keeps the choice when the payment settles days after the checkout", async () => {
      for (const first of ["browser", "order"] as const) {
        const s = await store();
        const id = first === "browser" ? "301" : "302";
        const browser = () => send(s.key, [checkout("checkout_completed", id, "marketing", { occurred_at: ago(3 * DAY) })]);
        if (first === "browser") await browser();
        await paid(s.shop, id, { processed_at: ago(MINUTE) });
        if (first === "order") await browser();
        assert.deepEqual(await told(id), { ads: 1, analytics: 1 }, first);
      }
    });

    it("honours a withdrawal made between the checkout and a late payment", async () => {
      for (const lowered of ["analytics", "denied"] as const) {
        for (const [index, first] of (["browser", "order"] as const).entries()) {
          const s = await store();
          const id = `${lowered === "analytics" ? 31 : 32}${index}0`;
          const browser = () => send(s.key, [checkout("checkout_completed", id, "marketing", { occurred_at: ago(3 * DAY) })]);
          if (first === "browser") await browser();
          await send(s.key, [withdrawal(lowered, ago(DAY))]);
          await paid(s.shop, id);
          if (first === "order") await browser();
          assert.equal((await told(id)).ads, 0, `${lowered}, ${first} first`);
          assert.ok((await purchaseOf(s.shopId)).every((p) => p.consent_scope !== "marketing"), `${lowered}, ${first} first`);
        }
      }
    });

    it("keeps the choice when the browser clock is wrong", async () => {
      for (const [id, first] of [["303", "browser"], ["304", "order"]] as const) {
        const s = await store();
        const browser = () => send(s.key, [checkout("checkout_completed", id, "marketing", { occurred_at: ago(-20 * MINUTE) })]);
        if (first === "browser") await browser();
        await paid(s.shop, id);
        if (first === "order") await browser();
        assert.equal((await told(id)).ads, 1, first);
      }
    });

    it("never raises a purchase that already has a lower choice", async () => {
      const s = await store();
      await send(s.key, [checkout("checkout_started", "305", "analytics")]);
      await paid(s.shop, "305");
      await send(s.key, [checkout("checkout_completed", "305", "marketing")]);
      assert.equal((await told("305")).ads, 0);
      assert.equal((await purchaseOf(s.shopId))[0]!.consent_scope, "analytics");
    });

    it("counts a repeated checkout once", async () => {
      const s = await store();
      const event = checkout("checkout_completed", "306", "marketing");
      await send(s.key, [event]);
      assert.equal((await send(s.key, [event])).json.results![0]!.status, "duplicate");
      await paid(s.shop, "306");
      assert.equal((await paid(s.shop, "306")).json.status, "duplicate");
      assert.equal((await events(s.shopId)).filter((e) => e.event_id === "purchase_306").length, 2, "one observation, one purchase");
      assert.deepEqual(await told("306"), { ads: 1, analytics: 1 });
    });
  });

  describe("contact details and addresses", () => {
    const address = { firstName: "Ada", lastName: "Lovelace", address1: "12 Example Street", city: "Springfield", provinceCode: "IL", zip: "62704", countryCode: "US", phone: "+15550100200" };
    const paidInFull = (shop: Shop, id: string) =>
      paid(shop, id, {
        email: "buyer@example.com", phone: "+15550100300",
        customer: { id: 7001, email: "buyer@example.com", first_name: "Ada", last_name: "Lovelace", phone: "+15550100400", default_address: { address1: "12 Example Street" } },
        billing_address: { first_name: "Ada", address1: "12 Example Street", city: "Springfield", province_code: "IL", zip: "62704", country_code: "US", phone: "+15550100200" },
      });
    /** A checkout from an old or altered pixel: it sends everything, whatever the shopper chose. */
    const everything = (name: "checkout_started" | "checkout_completed", id: string, scope: Scope) => {
      const event = checkout(name, id, scope);
      const data = event.data as { checkout: Record<string, unknown> };
      Object.assign(data.checkout, { email: "buyer@example.com", phone: "+15550100500", shippingAddress: address });
      return {
        ...event,
        traits: { email: "buyer@example.com", phone: "+15550100600", city: "Springfield", extra: { address1: "12 Example Street" } },
        identity: { user_id: "buyer@example.com" },
      };
    };
    const forbidden = /Example Street|Springfield|62704|\+1555|"IL"|"US"/;
    const contact = /buyer@example\.com|Ada|Lovelace/;
    const sentToAds = () => t.vendor.requests.filter((r) => r.url.includes("/fake_marketing?")).map((r) => r.body).join("");

    for (const first of ["browser", "order"] as const) {
      it(`analytics only, ${first} first: stores no email or name and sends the ad platform nothing`, async () => {
        const s = await store();
        const id = first === "browser" ? "700" : "701";
        await drain(t.deps);
        t.vendor.requests.length = 0;
        if (first === "browser") await send(s.key, [everything("checkout_completed", id, "analytics")]);
        await paidInFull(s.shop, id);
        if (first === "order") await send(s.key, [everything("checkout_completed", id, "analytics")]);
        await drain(t.deps);
        const stored = JSON.stringify(await events(s.shopId));
        assert.ok(!contact.test(stored), stored);
        assert.ok(!forbidden.test(stored), stored);
        assert.equal(sentToAds(), "");
        const [purchase] = await purchaseOf(s.shopId);
        assert.equal(purchase!.consent_scope, "analytics");
        // An order that arrives first is stored before any consent, without its customer ID. The order ID still finds it.
        assert.equal(purchase!.payload.identity.user_id, first === "browser" ? "7001" : null);
        assert.equal(purchase!.payload.properties.order_id, id);
        await refunded(s.shop, id);
        const after = JSON.stringify(await events(s.shopId));
        assert.ok(!contact.test(after) && !forbidden.test(after), after);
        assert.deepEqual((await personKeysOf(s.shopId)).filter((k) => /^(em|ph):/.test(k)), []);
      });

      it(`marketing, ${first} first: matches and keeps email and name, never phone or address`, async () => {
        const s = await store();
        const id = first === "browser" ? "702" : "703";
        if (first === "browser") await send(s.key, [everything("checkout_completed", id, "marketing")]);
        await paidInFull(s.shop, id);
        if (first === "order") await send(s.key, [everything("checkout_completed", id, "marketing")]);
        assert.deepEqual(await told(id), { ads: 1, analytics: 1 });
        const all = await events(s.shopId);
        const [purchase] = await purchaseOf(s.shopId);
        assert.equal(purchase!.consent_scope, "marketing");
        assert.deepEqual(purchase!.payload.traits, { email: "buyer@example.com", first_name: "Ada", last_name: "Lovelace" });
        await refunded(s.shop, id);
        assert.deepEqual((await personKeysOf(s.shopId)).filter((k) => k.startsWith("ph:")), []);
        assert.ok(!forbidden.test(JSON.stringify(all)), JSON.stringify(all));
      });
    }

    it("an order that took analytics stores no contact details when a later checkout agrees to marketing", async () => {
      const s = await store();
      await send(s.key, [everything("checkout_started", "704", "analytics")]);
      await paidInFull(s.shop, "704");
      await send(s.key, [everything("checkout_completed", "704", "marketing")]);
      const [purchase] = await purchaseOf(s.shopId);
      assert.equal(purchase!.consent_scope, "analytics");
      assert.deepEqual(purchase!.payload.traits, {});
    });

    it("keeps ad click parameters under marketing only", async () => {
      for (const [scope, kept] of [["marketing", true], ["analytics", false]] as const) {
        const s = await store(false);
        await send(s.key, [visit(scope, { context: { document: { location: { href: "https://shop.example.com/?msclkid=1&rdt_cid=2&_kx=3&utm_source=mail&sid=4" } } } })]);
        const [row] = await events(s.shopId);
        assert.equal(row!.payload.context.page_url, kept ? "https://shop.example.com/?msclkid=1&rdt_cid=2&_kx=3&utm_source=mail" : "https://shop.example.com/?utm_source=mail");
      }
    });

    it("keeps ad ids in a page address and a referrer at analytics and marketing, click ids at marketing only, and neither when refused", async () => {
      const ads = "ad_id=1&fbadid=2&tw_adid=3&adset_id=4&campaign_id=5&placement=feed&utm_id=6";
      const address = `https://shop.example.com/?utm_source=mail&${ads}&gclid=7&sid=8`;
      for (const [scope, kept] of [["marketing", `&${ads}&gclid=7`], ["analytics", `&${ads}`], ["denied", ""]] as const) {
        const s = await store(false);
        await send(s.key, [visit(scope, { context: { document: { location: { href: address }, referrer: address } } })]);
        const [row] = await events(s.shopId);
        const expected = `https://shop.example.com/?utm_source=mail${kept}`;
        assert.deepEqual([row!.payload.context.page_url, row!.payload.context.referrer], [expected, expected], scope);
      }
    });

    it("drops contact details from a search, a page address and unknown fields", async () => {
      const s = await store(false);
      await send(s.key, [
        visit("analytics", { event_name: "search_submitted", data: { searchResult: { query: "buyer@example.com" } } }),
        visit("marketing", { data: { customer: { email: "buyer@example.com" } } }),
        visit("marketing", {
          event_name: "checkout_started", data: undefined, properties: { shippingAddress: address, checkout: { email: "buyer@example.com" } },
          context: { document: { location: { href: "https://shop.example.com/a?email=buyer%40example.com&utm_source=mail&utm_content=buyer@example.com" } } } },
        ),
      ]);
      const stored = JSON.stringify(await events(s.shopId));
      assert.equal((await events(s.shopId)).length, 3);
      assert.ok(!contact.test(stored) && !forbidden.test(stored), stored);
      assert.ok(stored.includes("utm_source=mail"));
    });

    it("leaves other sources as they were", async () => {
      await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug: "other", name: "other" } });
      const made = await t.call("POST", "/admin/v1/workspaces/other/sources", { admin: true, body: { kind: "http", name: "web" } });
      await send(made.json.write_key, [{ ...visit("analytics"), traits: { email: "buyer@example.com", city: "Springfield" }, data: undefined }]);
      const [row] = await rows("select payload from events e join workspaces w on w.id = e.workspace_id where w.slug = 'other'");
      assert.deepEqual(row.payload.traits, { email: "buyer@example.com", city: "Springfield" });
    });
  });

  describe("stop, erase and status", () => {
    it("stops the pixel key when tracking is turned off, keeps orders, and provision starts it again", async () => {
      const s = await store(false);
      assert.equal((await bridge("disable-pixel", s.shop)).json.status, "pixel_disabled");
      assert.equal((await send(s.key, [visit("analytics")])).status, 401);
      assert.equal((await paid(s.shop, "705")).status, 200);
      const again = await provision(s.shop);
      assert.equal(again.publishableKey, s.key);
      assert.equal((await send(s.key, [visit("analytics")])).status, 202);
      await provision(s.shop, 2);
      assert.equal((await bridge("disable-pixel", s.shop, 1)).json.error, "stale_installation");
      assert.equal((await send(s.key, [visit("analytics")])).status, 202);
    });

    it("disables the key on uninstall and gives tracking back to a reinstall", async () => {
      const s = await store(false);
      await send(s.key, [visit("analytics")]);
      assert.equal((await bridge("uninstall", s.shop)).status, 200);
      assert.equal((await send(s.key, [visit("analytics")])).status, 401);
      assert.equal((await bridge("provision", s.shop)).json.error, "stale_installation");
      const again = await provision(s.shop, 2);
      assert.equal(again.publishableKey, s.key);
      assert.equal(again.lastEventAt, null, "events from the earlier installation do not count");
      assert.equal((await send(s.key, [visit("analytics")])).status, 202);
    });

    it("erases browser events with the store, and a later install gets a new key", async () => {
      const s = await store(false);
      await send(s.key, [visit("analytics")]);
      const [{ workspace_id }] = await rows("select workspace_id from shopify_shops where shop_id = $1", [s.shopId]);
      assert.equal((await bridge("redact-shop", s.shop)).status, 200);
      assert.equal((await send(s.key, [visit("analytics")])).status, 401);
      await runShopifyErasures(t.deps);
      assert.equal((await rows("select 1 from events where workspace_id = $1", [workspace_id])).length, 0);
      const next = await provision(s.shop, 2);
      assert.notEqual(next.publishableKey, s.key);
      assert.equal((await send(next.publishableKey, [visit("analytics")])).status, 202);
    });

    it("erases a buyer's visits, including those before checkout, and keeps other browsers", async () => {
      const s = await store(false);
      await send(s.key, [visit("analytics", { event_id: "anon-view" }), visit("analytics", { event_id: "other-view", clientId: "browser-2" })]);
      await send(s.key, [checkout("checkout_completed", "400", "analytics")]);
      await paid(s.shop, "400");
      await bridge("redact-customer", { ...s.shop, body: JSON.stringify({ customer: { id: 7001, email: "buyer@example.com" }, orders_to_redact: [400] }) });
      await runShopifyErasures(t.deps);
      assert.deepEqual((await events(s.shopId)).map((e) => e.event_id), ["other-view"]);
    });

    it("is not held back by one event from a clock far ahead", async () => {
      const s = await store(false);
      await send(s.key, [visit("analytics", { occurred_at: ago(-10 * DAY) })]);
      assert.equal((await provision(s.shop)).lastEventAt, null);
      await send(s.key, [visit("analytics")]);
      assert.ok((await provision(s.shop)).lastEventAt);
    });

    it("reports the latest visit and never counts a consent change", async () => {
      const s = await store(false);
      assert.equal((await provision(s.shop)).lastEventAt, null);
      await send(s.key, [withdrawal("denied")]);
      assert.equal((await provision(s.shop)).lastEventAt, null);
      await send(s.key, [visit("analytics")]);
      const at = (await provision(s.shop)).lastEventAt!;
      assert.ok(Date.now() - Date.parse(at) < MINUTE);
      assert.equal((await provision((await store(false)).shop)).lastEventAt, null);
    });
  });

  describe("review findings", () => {
    const scopeOf = async (shopId: string) => (await purchaseOf(shopId)).map((p) => p.consent_scope);
    /** A checkout event anyone can write: the store's public key and an order number, without the checkout's token. */
    const forged = (orderId: string, token?: string, over: Record<string, unknown> = {}) =>
      checkout("checkout_completed", orderId, "marketing", { data: { checkout: { ...(token ? { token } : {}), currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, order: { id: `gid://shopify/Order/${orderId}` }, lineItems: [] } }, ...over });
    /** The forged event is stored like any other: it just must not count for the order. */
    const plant = async (key: string, event: unknown) => assert.equal((await send(key, [event])).json.results![0]!.status, "accepted");

    for (const [what, token] of [["no checkout token", undefined], ["a wrong checkout token", "tok-guess"]] as const) {
      for (const first of ["browser", "order"] as const) {
        it(`a pixel event with ${what}, ${first} first, never raises an order`, async () => {
          const s = await store();
          const id = first === "browser" ? (token ? "9101" : "9102") : (token ? "9103" : "9104");
          if (first === "browser") await plant(s.key, forged(id, token));
          assert.equal((await paid(s.shop, id)).status, 200);
          await drain(t.deps);
          if (first === "order") await plant(s.key, forged(id, token));
          assert.deepEqual(await scopeOf(s.shopId), ["unknown"]);
          assert.deepEqual(await told(id), { ads: 0, analytics: 0 });
        });
      }
    }

    it("never raises an order whose payload has no checkout token, or one paid long before the event", async () => {
      const s = await store();
      await paid(s.shop, "9110", { checkout_token: null });
      await send(s.key, [checkout("checkout_completed", "9110", "marketing")]);
      await paid(s.shop, "9111");
      await rows("update events set received_at = received_at - interval '8 days' where event_id = 'purchase_9111'");
      await send(s.key, [checkout("checkout_completed", "9111", "marketing")]);
      assert.deepEqual(await scopeOf(s.shopId), ["unknown", "unknown"]);
      assert.deepEqual(await told("9111"), { ads: 0, analytics: 0 });
    });

    it("keeps a keyed hash of the token, outside the payload, only while the order has no consent", async () => {
      const s = await store(false);
      await paid(s.shop, "9120");
      const refs = () => rows("select checkout_ref, payload from events where event_id = 'purchase_9120' and event_name = 'purchase'");
      const [stored] = await refs();
      assert.match(stored.checkout_ref, /^[0-9a-f]{64}$/);
      assert.ok(!JSON.stringify(stored.payload).includes("tok-9120"));
      await send(s.key, [checkout("checkout_completed", "9120", "analytics")]);
      assert.equal((await refs())[0].checkout_ref, null);
    });

    it("lets the real checkout through after many forged ones", async () => {
      const s = await store();
      for (let i = 0; i < 12; i++) await plant(s.key, forged("9130", "tok-guess", { event_id: `sh-forged-${i}`, occurred_at: ago(1000) }));
      await send(s.key, [checkout("checkout_completed", "9130", "analytics", { event_id: "purchase_9130", occurred_at: ago(DAY / 2) })]);
      await paid(s.shop, "9130");
      assert.deepEqual(await scopeOf(s.shopId), ["analytics"]);
    });

    it("adds nothing from a forged event to an order that already has consent", async () => {
      const s = await store();
      await send(s.key, [checkout("checkout_completed", "9140", "marketing")]);
      await paid(s.shop, "9140");
      await plant(s.key, forged("9140", undefined, { event_id: "sh-forged-click", context: { click_ids: { gclid: "forged" } } }));
      assert.ok(!JSON.stringify((await purchaseOf(s.shopId))[0].payload).includes("forged"));
    });

    for (const scope of ["analytics", null] as const) {
      it(`redacts an order by customer ID alone, order first, ${scope ?? "no"} consent`, async () => {
        const s = await store(false);
        const id = scope ? "9201" : "9202";
        await paid(s.shop, id);
        if (scope) await send(s.key, [checkout("checkout_completed", id, scope)]);
        await refunded(s.shop, id);
        assert.ok(!JSON.stringify(await events(s.shopId)).includes("7001"));
        const asked: string[][] = [];
        const before = t.deps.erasureSinks;
        t.deps.erasureSinks = [{ name: "copy", erase: async (o: { orderIds?: readonly string[] }) => { asked.push([...(o.orderIds ?? [])]); } }] as never;
        try {
          await bridge("redact-customer", { ...s.shop, body: JSON.stringify({ customer: { id: 7001 } }) });
          assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
          assert.deepEqual((await events(s.shopId)).filter((e) => e.event_id.includes(id)), []);
          await rows("update shopify_erasures set run_after = now() - interval '1 second' where shop_id = $1", [s.shop.shopId]);
          asked.length = 0;
          assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
          assert.deepEqual(asked, [[id]]);
        } finally {
          t.deps.erasureSinks = before;
        }
      });
    }

    it("asks copies only for the buyer's own orders when another buyer shares the browser", async () => {
      const s = await store(false);
      // Order first, so the order keeps no customer ID. The other buyer's order was never paid.
      await paid(s.shop, "9210");
      await send(s.key, [checkout("checkout_completed", "9210", "analytics")]);
      await send(s.key, [checkout("checkout_completed", "9211", "analytics")]);
      const asked: string[][] = [];
      const before = t.deps.erasureSinks;
      t.deps.erasureSinks = [{ name: "copy", erase: async (o: { orderIds?: readonly string[] }) => { if (o.orderIds?.length) asked.push([...o.orderIds]); } }] as never;
      try {
        await bridge("redact-customer", { ...s.shop, body: JSON.stringify({ customer: { id: 7001 } }) });
        assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
        await rows("update shopify_erasures set run_after = now() - interval '1 second' where shop_id = $1", [s.shop.shopId]);
        assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
        // Both passes name the buyer's order, and never the other one.
        assert.deepEqual([...new Set(asked.flat())], ["9210"]);
        assert.ok(asked.length >= 2);
      } finally {
        t.deps.erasureSinks = before;
      }
    });

    it("redacts a buyer with more events than a statement has parameters", async () => {
      const s = await store(false);
      await send(s.key, [visit("analytics", { event_id: "bulk-anon" }), checkout("checkout_completed", "9300", "analytics")]);
      await paid(s.shop, "9300");
      const copy = (source: string, id: string) => rows(
        `insert into events (workspace_id, source_id, event_id, event_name, type, occurred_at, trust, consent_scope, payload, person_keys)
         select e.workspace_id, e.source_id, ${id}, e.event_name, e.type, e.occurred_at, e.trust, e.consent_scope, e.payload, e.person_keys
         from events e join shopify_shops h on h.workspace_id = e.workspace_id, generate_series(1, 66000) g where h.shop_id = $1 and e.event_id = $2`,
        [s.shopId, source]);
      await copy("bulk-anon", "'bulk-anon-' || g");
      await copy("purchase_9300", "'refund_9300_' || g || '_' || e.source_id");
      await bridge("redact-customer", { ...s.shop, body: JSON.stringify({ customer: { id: 7001, email: "buyer@example.com" }, orders_to_redact: [9300] }) });
      assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
      assert.equal((await events(s.shopId)).length, 0);
    });

    it("redacts more identified events than a statement has parameters", async () => {
      const s = await store(false);
      await paid(s.shop, "9310");
      await rows("update events set person_keys = $2::text[] where event_id = $1", ["purchase_9310", personKeys({ identity: { user_id: "7001" }, traits: {} } as never)]);
      await rows(
        `insert into events (workspace_id, source_id, event_id, event_name, type, occurred_at, trust, consent_scope, payload, person_keys)
         select workspace_id, source_id, 'bulk-known-' || g, 'custom', type, occurred_at, trust, consent_scope, payload, person_keys
         from events, generate_series(1, 66000) g where event_id = 'purchase_9310'`);
      await bridge("redact-customer", { ...s.shop, body: JSON.stringify({ customer: { id: 7001 } }) });
      assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
      assert.equal((await events(s.shopId)).length, 0);
    });

    it("takes only the pixel's own events with its public key", async () => {
      const s = await store(false);
      const refused = [
        visit("analytics", { event_name: "refund" }), visit("analytics", { event_name: "subscription_cancelled" }),
        visit("analytics", { event_name: "identify", type: "identify", userId: "x" }), visit("analytics", { event_name: "alias", type: "alias", previousId: "a", userId: "b" }),
        visit("analytics", { event_name: "group", type: "group", groupId: "g" }), visit("analytics", { type: "identify" }), visit("analytics", { event: "Order Refunded" }),
        visit("analytics", { event_id: "purchase_9400" }),
        visit("analytics", { event_id: "refund_9400_1" }), checkout("checkout_completed", "9400", "analytics", { event_id: "refund_9400_2" }),
      ];
      for (const event of refused) {
        const res = await send(s.key, [event]);
        assert.equal(res.json.results?.[0]?.status, "rejected", JSON.stringify(event));
      }
      assert.equal((await events(s.shopId)).length, 0);
      assert.equal((await send(s.key, [checkout("checkout_completed", "9400", "analytics")])).json.results![0]!.status, "accepted");
      assert.equal((await send(s.key, [withdrawal("denied")])).status, 202);
    });

    it("masks an email or key in a page path or collection title", async () => {
      const s = await store(false);
      const href = (path: string) => ({ document: { location: { href: `https://shop.example.com${path}` }, referrer: `https://shop.example.com${path}` } });
      const paths: [string, string][] = [
        ["/account/name@example.com", "/account/redacted"],
        ["/a/name%2540example.com/b", "/a/redacted/b"],
        ["/checkouts/cn/Z2NwLXVzLWVhc3QxOjAxSEI/thank-you", "/checkouts/cn/redacted/thank-you"],
        ["/12345/orders/0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c", "/12345/orders/redacted"],
        ["/account/reset/123456789012/4f2a9c", "/account/reset/redacted/4f2a9c"],
        ["/s/3f2504e0-4f89-11d3-9a0c-0305e82c3301", "/s/redacted"],
        ["/products/the-very-long-handle-of-a-2024-blue-mug", "/products/the-very-long-handle-of-a-2024-blue-mug"],
        ["/collections/summer-2026", "/collections/summer-2026"],
      ];
      for (const [i, [path]] of paths.entries()) await send(s.key, [visit("analytics", { event_id: `path-view-${i}`, context: href(path) })]);
      await send(s.key, [visit("analytics", { event_id: "titled-view", event_name: "collection_viewed", data: { collection: { id: "1", title: "Gifts for name@example.com today" } } })]);
      const stored = new Map((await events(s.shopId)).map((e) => [e.event_id, e.payload]));
      for (const [i, [path, masked]] of paths.entries()) {
        const context = stored.get(`path-view-${i}`).context;
        assert.deepEqual([context.page_url, context.referrer], [`https://shop.example.com${masked}`, `https://shop.example.com${masked}`], path);
      }
      assert.equal(stored.get("titled-view").properties.title, "Gifts for redacted today");
    });

    it("has a rollback step that stops every pixel key", async () => {
      const [a, b] = [await store(false), await store(false)];
      await rows(await readFile(new URL("../../../docs/rollback-shopify-pixel.sql", import.meta.url), "utf8"));
      for (const s of [a, b]) assert.equal((await send(s.key, [visit("analytics")])).status, 401);
      assert.equal((await paid(a.shop, "9500")).status, 200);
      assert.match(await readFile(new URL("../../../docs/shopify-app-bridge.md", import.meta.url), "utf8"), /rollback-shopify-pixel\.sql/);
    });

    it("stores an order when Postgres ends the first attempt for a deadlock", async () => {
      const s = await store(false);
      await t.runtimePool.query("create sequence deadlock_once");
      await t.runtimePool.query(`create function deadlock_once() returns trigger language plpgsql as $$
        begin if nextval('deadlock_once') = 1 then raise exception 'deadlock' using errcode = '40P01'; end if; return new; end $$`);
      await t.runtimePool.query("create trigger deadlock_once before insert on events for each row execute function deadlock_once()");
      try {
        assert.equal((await paid(s.shop, "9600")).status, 200);
        assert.equal((await purchaseOf(s.shopId)).length, 1);
      } finally {
        await t.runtimePool.query("drop trigger deadlock_once on events; drop function deadlock_once; drop sequence deadlock_once");
      }
    });
  });
});
