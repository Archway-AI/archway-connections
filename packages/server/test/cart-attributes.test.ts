import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { engineEventFrom } from "../src/sources/engine.ts";
import { readCartAttributes } from "../src/sources/cart-attributes.ts";

const attr = (name: string, value: string) => ({ name, value });
const ORDER_MS = Date.parse("2026-01-04T00:00:00Z");
const touches = {
  v: 1, truncated: true,
  items: [
    { ts: "2026-01-01T10:00:00Z", us: "example", um: "paid", uc: "older", ux: "ad_old", aid: "ad_old", lp: "/old", ref: "https://old.example.test/path?x=1", dir: 0 },
    { ts: "2026-01-02T10:00:00Z", us: "example", um: "paid", uc: "spring", ux: "c1", ut: "t1", aid: "ad_123", lp: "/products/example", ref: "https://ads.example.test", dir: 0 },
    { ts: "2026-01-03T10:00:00Z", lp: "/", dir: 1 },
  ],
};
const full = (consent = "marketing", t: unknown = touches) => [
  attr("note", "gift"),
  attr("__archway_cid", "cid_test_1"),
  attr("__archway_consent", consent),
  attr("__archway_touches", JSON.stringify(t)),
  attr("__archway_click_ids", JSON.stringify({ gclid: "g1", ga: "GA1.1.1.1", unknown_key: "x" })),
];
const read = (note_attributes: unknown) => readCartAttributes({ note_attributes }, ORDER_MS);
const withConsent = (consent: string, ...rest: ReturnType<typeof attr>[]) => [attr("__archway_consent", consent), ...rest];
const order = (extra: Record<string, unknown> = {}) => ({ id: "5001", currency: "USD", totalMinor: "4250", ...extra });

describe("reading the cart attributes of a paid order", () => {
  it("keeps exact platform parents only on the readable touch, separate from the campaign label", () => {
    const touch = { ...touches.items[1], cmp: "120200000000000013", aset: "120200000000000014" };
    const cart = (consent: string, item: object) => read(full(consent, { v: 1, items: [item] }));
    const saved = cart("analytics", touch).touches![0]!;
    assert.deepEqual([saved.utm_campaign, saved.campaign_id, saved.adset_id, saved.ad_id],
      ["spring", touch.cmp, touch.aset, "ad_123"]);
    assert.equal(cart("denied", touch).touches, undefined);
    assert.equal(cart("unknown", touch).touches, undefined);
    const invalid = cart("marketing", { ...touch, cmp: Number(touch.cmp), aset: "bad?fbclid=x" }).touches![0]!;
    assert.equal(invalid.campaign_id, undefined);
    assert.equal(invalid.adset_id, undefined);
    assert.equal(invalid.ad_id, "ad_123");
  });
  it("reads the visitor, the touches in readable names, and the known click ids at marketing", () => {
    const cart = read(full());
    assert.equal(cart.consentScope, "marketing");
    assert.equal(cart.visitorId, "cid_test_1");
    assert.deepEqual(cart.clickIds, { gclid: "g1", ga: "GA1.1.1.1" });
    assert.deepEqual(cart.touches, [
      { at: "2026-01-01T10:00:00.000Z", direct: false, utm_source: "example", utm_medium: "paid", utm_campaign: "older", utm_content: "ad_old", ad_id: "ad_old", landing_path: "/old", referrer_origin: "https://old.example.test" },
      { at: "2026-01-02T10:00:00.000Z", direct: false, utm_source: "example", utm_medium: "paid", utm_campaign: "spring", utm_content: "c1", utm_term: "t1", ad_id: "ad_123", landing_path: "/products/example", referrer_origin: "https://ads.example.test" },
      { at: "2026-01-03T10:00:00.000Z", direct: true, landing_path: "/" },
    ]);
  });

  it("reads no click ids at analytics, and nothing but the consent at denied or without a valid consent attribute", () => {
    const analytics = read(full("analytics"));
    assert.equal(analytics.consentScope, "analytics");
    assert.equal(analytics.clickIds, undefined);
    assert.equal(analytics.visitorId, "cid_test_1");
    assert.equal(analytics.touches?.length, 3);
    assert.deepEqual(read(full("denied")), { consentScope: "denied" });
    const rest = full().filter((a) => a.name !== "__archway_consent");
    // No consent attribute states nothing. A consent attribute that is present and is not one of the three values is read as a refusal.
    assert.deepEqual(read(rest), {});
    for (const note_attributes of [[...rest, attr("__archway_consent", "Marketing")], [...rest, attr("__archway_consent", "granted")], [...rest, attr("__archway_consent", "")]]) {
      assert.deepEqual(read(note_attributes), { consentScope: "denied", unreadable: true });
    }
  });

  it("never changes the event: a cart with attributes maps to the event of the same order without them", () => {
    const plain = engineEventFrom("orders/paid", order(), new Date("2026-01-04T00:00:00Z"));
    const withAttrs = engineEventFrom("orders/paid", order({ note_attributes: [...full(), attr("id", "9"), attr("total_price", "1.00"), attr("__archway_order_id", "9")] }), new Date("2026-01-04T00:00:00Z"));
    assert.ok(plain && "event" in plain && withAttrs && "event" in withAttrs);
    assert.equal("cart" in plain, false);
    assert.deepEqual(withAttrs.event, plain.event);
    assert.equal(withAttrs.ownConsent, plain.ownConsent);
    assert.equal(withAttrs.cart?.consentScope, "marketing");
    // Only a paid order has facts to read.
    const refund = engineEventFrom("refunds/create", { id: "r1", order_id: "5001", currency: "USD", amountMinor: "100", note_attributes: full() }, new Date("2026-01-04T00:00:00Z"));
    assert.ok(refund && !("cart" in refund));
    const unconsented = engineEventFrom("orders/paid", order({ note_attributes: [attr("__archway_cid", "cid_test_1")] }), new Date("2026-01-04T00:00:00Z"));
    assert.ok(unconsented && !("cart" in unconsented));
  });

  it("ignores malformed, oversized and hostile attributes", () => {
    const many = { v: 1, truncated: false, items: Array.from({ length: 11 }, () => touches.items[1]) };
    const big = { v: 1, truncated: false, items: [{ ...touches.items[1], uc: "x".repeat(5000) }] };
    const only = (name: string, value: string) => withConsent("marketing", attr(name, value));
    const cases: unknown[] = [
      "not an array", { name: "x" }, [null, 1, "a", [], { name: 1, value: 2 }],
      [...only("__archway_touches", "{broken"), attr("__archway_click_ids", "[1,2]"), attr("__archway_cid", "has space")],
      [...only("__archway_touches", JSON.stringify(many)), attr("__archway_click_ids", JSON.stringify({ gclid: "g".repeat(2100) }))],
      only("__archway_touches", JSON.stringify(big)),
      [...only("__archway_touches", JSON.stringify({ ...touches, v: 2 })), attr("__archway_click_ids", '{"__proto__":{"gclid":"x"},"constructor":"y","toString":"z"}')],
      only("__archway_touches", JSON.stringify({ v: 1, items: [{ ts: "yesterday", dir: 0 }, { ts: "2026-01-01T00:00:00Z", dir: 7 }, null, "x"] })),
    ];
    // A list that is not a list, and an Archway attribute whose value is no text, are read as a refusal that is flagged unreadable (what the step cannot read, it refuses; a cart that says denied has no flag).
    assert.deepEqual(read("not an array"), { consentScope: "denied", unreadable: true });
    assert.deepEqual(read([{ name: "__archway_touches", value: 5 }]), { consentScope: "denied", unreadable: true });
    for (const note_attributes of cases) {
      const cart = read(note_attributes);
      assert.equal(cart.touches, undefined, JSON.stringify(note_attributes).slice(0, 80));
      assert.equal(cart.clickIds, undefined);
      assert.equal(cart.visitorId, undefined);
    }
    // Attributes before the Archway ones do not push them out of what is read: the whole list is read. (The old reading, the first hundred, is `limit`.)
    const padded = [...Array.from({ length: 150 }, (_, i) => attr("a" + i, "v")), ...full()];
    assert.deepEqual(read(padded), read(full()));
    assert.deepEqual(readCartAttributes({ note_attributes: padded }, Date.parse("2026-01-04T00:00:00Z"), 100), {});
  });

  it("drops a NUL or a lone surrogate in any cart value, which the database would refuse", () => {
    const item = (extra: Record<string, unknown>) => ({ ts: "2026-01-02T10:00:00Z", us: "example", uc: "spring", aid: "ad_1", lp: "/p", ref: "https://r.example.test", dir: 0, ...extra });
    const note_attributes = (t: unknown, clicks: unknown, cid = "cid_test_1") => withConsent("marketing", attr("__archway_cid", cid), attr("__archway_touches", JSON.stringify(t)), attr("__archway_click_ids", JSON.stringify(clicks)));
    for (const value of ["a\u0000b", "a\ud800b", "\udc00"]) {
      const cart = read(note_attributes({ v: 1, items: [item({ us: value, uc: value, lp: value, ref: value, aid: value })] }, { gclid: value, fbclid: "f1" }));
      assert.deepEqual(cart.clickIds, { fbclid: "f1" });
      assert.deepEqual(cart.touches, [{ at: "2026-01-02T10:00:00.000Z", direct: false }]);
      assert.equal(cart.visitorId, "cid_test_1");
      assert.equal(read(note_attributes({ v: 1, items: [item({})] }, {}, "cid" + value)).visitorId, undefined);
      assert.equal(read(withConsent("marketing", attr("__archway_touches", value), attr("__archway_click_ids", value))).touches, undefined);
    }
    // A JSON escape produces the bad character after parsing.
    const escaped = '{"v":1,"items":[{"ts":"2026-01-02T10:00:00Z","us":"a\\u0000b","uc":"ok","lp":"/p\\ud800","dir":0}]}';
    const cart = read(withConsent("marketing", attr("__archway_touches", escaped), attr("__archway_click_ids", '{"gclid":"x\\u0000y","ttclid":"t1"}')));
    assert.deepEqual(cart.touches, [{ at: "2026-01-02T10:00:00.000Z", direct: false, utm_campaign: "ok" }]);
    assert.deepEqual(cart.clickIds, { ttclid: "t1" });
  });

  it("keeps the first of a repeated attribute name, so a later duplicate cannot change what was read", () => {
    assert.equal(read([attr("__archway_consent", "analytics"), attr("__archway_consent", "marketing")]).consentScope, "analytics");
    assert.equal(read([attr("__archway_consent", "analytics"), attr("__archway_cid", "first"), attr("__archway_cid", "second")]).visitorId, "first");
  });

  it("reads every repeated consent: the strictest of them wins, and a value outside the three is a refusal", () => {
    const cid = attr("__archway_cid", "cid_test_1");
    for (const order of [["marketing", "denied"], ["denied", "marketing"], ["marketing", "analytics", "denied"], ["marketing", "denied", "analytics"]]) {
      assert.deepEqual(read([...order.map((v) => attr("__archway_consent", v)), cid]), { consentScope: "denied" }, order.join(" then "));
    }
    assert.equal(read([attr("__archway_consent", "marketing"), attr("__archway_consent", "analytics"), cid]).consentScope, "analytics");
    assert.equal(read([attr("__archway_consent", "analytics"), attr("__archway_consent", "marketing"), cid]).consentScope, "analytics");
    assert.equal(read([attr("__archway_consent", "marketing"), attr("__archway_consent", "marketing"), cid]).consentScope, "marketing");
    for (const odd of ["Denied", "no", "", " denied "]) {
      assert.deepEqual(read([attr("__archway_consent", "marketing"), attr("__archway_consent", odd), cid]), { consentScope: "denied", unreadable: true }, `a repeated consent of ${JSON.stringify(odd)} after marketing`);
      assert.deepEqual(read([attr("__archway_consent", odd), attr("__archway_consent", "marketing"), cid]), { consentScope: "denied", unreadable: true }, `a repeated consent of ${JSON.stringify(odd)} before marketing`);
    }
    // The name is compared in lower case and trimmed, as for the other attributes; the other attributes stay first-wins.
    assert.equal(read([attr("__archway_consent", "marketing"), attr(" __ARCHWAY_Consent ", "denied")]).consentScope, "denied");
    assert.equal(read([attr("__archway_consent", "marketing"), attr("__archway_consent", "marketing"), attr("__archway_cid", "first"), attr("__archway_cid", "second")]).visitorId, "first");
  });

  it("ignores click ids over 2048 bytes in total even when each value is allowed", () => {
    const ids = Object.fromEntries(["gclid", "fbclid", "ttclid", "msclkid", "wbraid"].map((k) => [k, "v".repeat(500)]));
    assert.equal(read(withConsent("marketing", attr("__archway_click_ids", JSON.stringify(ids)))).clickIds, undefined);
  });

  it("reads only own click-id keys, whatever the prototype or a __proto__ key holds", () => {
    Object.defineProperty(Object.prototype, "gclid", { value: "polluted", configurable: true, enumerable: false });
    try {
      assert.deepEqual(read(withConsent("marketing", attr("__archway_click_ids", '{"fbclid":"f1"}'))).clickIds, { fbclid: "f1" });
      assert.deepEqual(read(withConsent("marketing", attr("__archway_click_ids", '{"__proto__":{"gclid":"x"},"fbclid":"f1"}'))).clickIds, { fbclid: "f1" });
    } finally {
      delete (Object.prototype as Record<string, unknown>).gclid;
    }
  });

  it("drops a bad part of a touch and keeps the rest", () => {
    const cart = read(withConsent("analytics", attr("__archway_touches", JSON.stringify({ v: 1, items: [
      { ts: "2026-01-02T10:00:00Z", us: 5, uc: "ok", aid: "bad id!", lp: "/p?secret=1", ref: "ftp://nope.example.test", dir: 0 },
    ] }))));
    assert.deepEqual(cart.touches, [{ at: "2026-01-02T10:00:00.000Z", direct: false, utm_campaign: "ok" }]);
  });

  it("reduces a referrer to its origin, drops a non-http one, and rejects impossible and late dates", () => {
    const touch = (extra: Record<string, unknown>) => withConsent("analytics", attr("__archway_touches", JSON.stringify({ v: 1, items: [{ ts: "2026-01-02T10:00:00Z", dir: 0, ...extra }] })));
    assert.equal(read(touch({ ref: "https://shop.example.test:8443/a/b?c=1#d" })).touches?.[0]?.referrer_origin, "https://shop.example.test:8443");
    assert.equal(read(touch({ ref: "javascript:alert(1)" })).touches?.[0]?.referrer_origin, undefined);
    for (const ts of ["2026-02-30T10:00:00Z", "2026-01-02T25:00:00Z", "2026-01-02", "2026-01-04T00:06:00Z"]) assert.equal(read(touch({ ts })).touches, undefined, ts);
    assert.ok(read(touch({ ts: "2026-01-04T00:04:00Z" })).touches, "a touch a few minutes after the order is still allowed");
  });
});
