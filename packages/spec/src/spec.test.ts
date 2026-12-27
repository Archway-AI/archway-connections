import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { allowsAnalyticsIdentifiers, allowsIdentityLinking, allowsMarketingIdentifiers, ANALYTICS_IDENTIFIER_FIELDS, applyConsentGate, BatchBody, CANONICAL_EVENT_NAMES, canExposeColumnInAnalytics, CanonicalEventDef, CanonicalPropertyDef, canSyncColumn, CLICK_ID_KEYS, CLOCK_SKEW_DEADBAND_MS, consentFromCategories, effectiveScope, EVENT_REGISTRY, EventEnvelope, familyOf, hasStatedConsent, isPoisonIdentityId, isUndecidedConsent, MARKETING_IDENTIFIER_FIELDS, parseEvent, PROTOCOL_VERSION, reconcileEffectiveAt, sanitizeIdentityId, toCanonicalInput, toMajor, toMinor, withoutClickIdParams } from "./index.ts";
import type { ArchwayEvent } from "./index.ts";
import { legacyPersonKeyAliases, personKeys, personKeysOf } from "./index.ts";

const CLICK_ID_URL_PARAMS = ["gclid", "gbraid", "wbraid", "dclid", "gclsrc", "_gl", "fbclid", "ttclid", "msclkid", "ScCid", "sclid", "epik", "rdt_cid", "twclid", "_kx", "kx", "aleid", "alart"];

function event(scope: ArchwayEvent["consent"]["scope"]): ArchwayEvent {
  return EventEnvelope.parse({
    event_id: "evt_00000001", event_name: "purchase", occurred_at: "2026-12-06T10:00:00Z", source: "server",
    identity: { instance_id: "cid_1", session_id: "s_1", user_id: "42" },
    traits: { email: "A@Example.com", phone: "+1 555 010 0100" },
    context: { page_url: "/p?ScCid=1&utm_source=google&_gl=1*a&gclid=g#top", referrer: "https://www.bing.com/?msclkid=m&q=x", click_ids: Object.fromEntries(CLICK_ID_KEYS.map((k) => [k, `${k}_1`])) },
    consent: { scope },
    properties: { order_id: "1001", currency: "USD", value_minor: 1234, customer_id: "42" },
  });
}

describe("consent gate", () => {
  for (const [scope, marketing, linking] of [["marketing", true, true], ["analytics", false, true], ["unknown", false, false], ["denied", false, false]] as const) {
    it(`${scope}: marketing identifiers ${marketing}, identity linking ${linking}`, () => {
      assert.equal(allowsMarketingIdentifiers(scope), marketing);
      assert.equal(allowsIdentityLinking(scope), linking);
    });
  }
  it("returns a marketing event unchanged", () => {
    const e = event("marketing");
    assert.equal(applyConsentGate(e), e);
  });
  it("analytics keeps identity and the _ga client id, and drops every other click id and click-id URL parameter", () => {
    const g = applyConsentGate(event("analytics"));
    assert.deepEqual(g.context.click_ids, { ga: "ga_1" });
    assert.equal(g.context.page_url, "/p?utm_source=google#top");
    assert.equal(g.context.referrer, "https://www.bing.com/?q=x");
    assert.equal(g.identity.user_id, "42");
    assert.equal(g.traits.email, "A@Example.com");
    assert.equal(g.properties.order_id, "1001");
  });
  it("the _ga client id is the only analytics identifier, and every other click id key needs marketing", () => {
    assert.deepEqual([...ANALYTICS_IDENTIFIER_FIELDS], ["ga"]);
    assert.deepEqual([...CLICK_ID_KEYS].filter((k) => !(ANALYTICS_IDENTIFIER_FIELDS as readonly string[]).includes(k)).sort(), [...MARKETING_IDENTIFIER_FIELDS].sort());
    const kept = applyConsentGate(event("analytics")).context.click_ids;
    for (const key of CLICK_ID_KEYS) assert.equal(key in kept, key === "ga", `${key} at analytics scope`);
  });
  it("marketing keeps the _ga client id with the ad click ids, and a GPC-capped marketing event keeps only the _ga client id", () => {
    assert.equal(applyConsentGate(event("marketing")).context.click_ids.ga, "ga_1");
    const capped = EventEnvelope.parse({ ...event("marketing"), consent: { scope: "marketing", gpc: true } });
    assert.deepEqual(applyConsentGate(capped).context.click_ids, { ga: "ga_1" });
  });
  it("analytics_storage granted with ad storage denied is analytics scope: the _ga client id stays, the gclid goes", () => {
    const e = EventEnvelope.parse({ ...event("marketing"), consent: { scope: "marketing", analytics_storage: "granted", ad_storage: "denied", ad_user_data: "denied" } });
    assert.deepEqual(applyConsentGate(e).context.click_ids, { ga: "ga_1" });
  });
  it("allowsAnalyticsIdentifiers follows analytics storage: marketing and analytics yes, unknown and denied no", () => {
    for (const [scope, want] of [["marketing", true], ["analytics", true], ["unknown", false], ["denied", false]] as const) assert.equal(allowsAnalyticsIdentifiers(scope), want, scope);
  });
  for (const scope of ["unknown", "denied"] as const) {
    it(`${scope} also drops the _ga client id`, () => assert.deepEqual(applyConsentGate(event(scope)).context.click_ids, {}));
    it(`${scope} also drops user id, traits and order, customer links`, () => {
      const g = applyConsentGate(event(scope));
      assert.equal(g.identity.user_id, null);
      assert.deepEqual(g.traits, {});
      assert.equal(g.properties.order_id, undefined);
      assert.equal(g.properties.customer_id, undefined);
      assert.equal(g.properties.value_minor, 1234);
      assert.equal(g.identity.instance_id, "cid_1");
    });
  }
  for (const param of CLICK_ID_URL_PARAMS) {
    it(`removes ${param} from a URL`, () => assert.equal(withoutClickIdParams(`https://shop.example/p?${param}=x&keep=1`), "https://shop.example/p?keep=1"));
  }
  it("effective scope is lowered by purposes and by GPC, never raised", () => {
    assert.equal(effectiveScope({ scope: "marketing", ad_storage: "denied", ad_user_data: "denied", analytics_storage: "granted" }), "analytics");
    assert.equal(effectiveScope({ scope: "analytics", ad_storage: "granted", ad_user_data: "granted" }), "analytics");
    assert.equal(effectiveScope({ scope: "marketing", gpc: true }), "analytics");
    assert.equal(effectiveScope({ scope: "marketing", analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" }), "denied");
    assert.equal(effectiveScope(undefined), "unknown");
  });
});

describe("money", () => {
  it("converts decimals to minor units without float error", () => {
    assert.equal(toMinor("19.99", "USD"), 1999);
    assert.equal(toMinor("0.1", "USD"), 10);
    assert.equal(toMinor("1000", "JPY"), 1000);
    assert.equal(toMinor("1.234", "KWD"), 1234);
    assert.equal(toMinor("1.005", "USD"), 101);
    assert.equal(toMinor("abc", "USD"), undefined);
    assert.equal(toMajor(1999, "USD"), 19.99);
    assert.equal(toMajor(1000, "JPY"), 1000);
  });
});

describe("normalise and validate", () => {
  it("accepts the pixel collector's Shopify-named batch event and converts data", () => {
    const r = parseEvent({
      event_id: "purchase_1001", name: "checkout_completed", timestamp: "2026-12-06T10:00:00.000Z", clientId: "cid_1", sessionId: "s_1",
      context: { document: { location: { href: "https://shop.example/thank-you?gclid=g1" } }, archway: { v: 1, clickIds: { gclid: "g1", fbp: "fb.1.2.3" } } },
      data: { checkout: { currencyCode: "USD", totalPrice: { amount: 25.5, currencyCode: "USD" }, email: "a@example.com", order: { id: "1001" }, token: "tok1",
        lineItems: [{ id: "l1", quantity: 2, title: "Book", variant: { id: "gid://shopify/ProductVariant/9", sku: "BK", price: { amount: 12.75, currencyCode: "USD" }, product: { id: "gid://shopify/Product/7", title: "Book" } } }] } },
    }, { consent: { scope: "marketing" } });
    assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
    assert.equal(r.event.event_id, "purchase_1001");
    assert.equal(r.event.event_name, "purchase_observed");
    assert.equal(r.event.identity.instance_id, "cid_1");
    assert.equal(r.event.properties.value_minor, 2550);
    assert.equal(r.event.traits.email, "a@example.com");
    assert.equal((r.event.properties.items as { item_id: string }[])[0]!.item_id, "7");
    assert.equal(r.event.context.click_ids.gclid, "g1");
    assert.equal(r.event.consent.scope, "marketing");
  });
  it("converts the pixel's category booleans to a scope", () => {
    const base = { event_id: "evt_00000002", name: "page_viewed" };
    const scope = (consent: unknown) => { const r = parseEvent({ ...base, consent }); assert.ok(r.ok); return r.event.consent.scope; };
    assert.equal(scope({ analytics: true, marketing: true }), "marketing");
    assert.equal(scope({ analytics: true, marketing: false }), "analytics");
    assert.equal(scope({ analytics: false, marketing: false }), "denied");
    assert.equal(scope(undefined), "unknown");
  });
  it("rejects a purchase without an order id, a bad event id and a tenant forged by the producer", () => {
    const bad = parseEvent({ event_id: "evt_00000003", event_name: "purchase", properties: { currency: "USD", value_minor: 5 } });
    assert.ok(!bad.ok && bad.issues.some((i) => i.path === "properties.order_id"));
    assert.ok(!parseEvent({ event_id: "x y", event_name: "page_view" }).ok);
    const ok = parseEvent({ event_id: "evt_00000004", event_name: "page_view", tenant_id: "someone-else" });
    assert.ok(ok.ok && ok.event.tenant_id === undefined);
  });
  it("lets custom event names through unchecked", () => {
    const r = parseEvent({ event_id: "evt_00000005", event_name: "quiz_finished", properties: { score: 3 } });
    assert.ok(r.ok);
  });
  it("applies property defaults for known events (item quantity 1) and leaves custom events alone", () => {
    const r = parseEvent({ event_id: "evt_00000006", event_name: "product_added", properties: { items: [{ item_id: "7" }] } });
    assert.ok(r.ok);
    assert.equal((r.event.properties.items as { quantity: number }[])[0]!.quantity, 1);
  });
});

describe("event ids", () => {
  it("accepts a bare UUID and a derived purchase_<order id>, and rejects spaces and short ids", () => {
    for (const id of ["0f8fad5b-d9cb-469f-a165-70867728950e", "purchase_5551234567890", "purchase_gid:shopify:Order:99", "checkout.completed:abc-123"]) {
      assert.ok(parseEvent({ event_id: id, event_name: "page_view" }).ok, id);
    }
    for (const id of ["short", "has space 123", "_leading_underscore", ""]) assert.ok(!parseEvent({ event_id: id, event_name: "page_view" }).ok, id);
  });
});

describe("person keys", () => {
  it("orders email, user id, instance id, phone; hashes email and phone; ignores case and phone punctuation", () => {
    const k = personKeysOf({ email: " A@Example.com ", user_id: "42", instance_id: "cid_1", phone: "+1 (555) 010-0100" });
    assert.deepEqual(k.map((x) => x.split(":")[0]), ["em", "uid", "iid", "ph"]);
    assert.ok(!k.join(" ").includes("example.com"));
    assert.deepEqual(personKeysOf({ email: "a@example.com" }), personKeysOf({ email: "A@EXAMPLE.COM" }));
    assert.deepEqual(personKeysOf({}), []);
  });
  it("a denied visitor keeps only the instance key once the gate has run", () => {
    assert.deepEqual(personKeys(applyConsentGate(event("denied"))).map((x) => x.split(":")[0]), ["iid"]);
    assert.deepEqual(personKeys(applyConsentGate(event("marketing"))).map((x) => x.split(":")[0]), ["em", "uid", "iid", "ph"]);
  });
});

describe("@archwayai/pixel wire compatibility", () => {
  it("accepts archway.event.v1 protocol, consent_scope, aleid/alart click IDs, page_title, and products -> items", () => {
    const r = parseEvent({
      protocol_version: "archway.event.v1",
      event_id: "0f8fad5b-d9cb-469f-a165-70867728950e",
      type: "track",
      event_name: "purchase_observed",
      occurred_at: "2026-12-11T12:00:00.000Z",
      sequence: 4,
      tenant_id: "public-shop-label",
      source: "web",
      environment: "production",
      build: "pixel-3.0.0",
      identity: { instance_id: "cid_pixel_1", session_id: "sess_1", user_id: "u_77" },
      context: {
        page_path: "/thank-you",
        referrer_origin: "https://google.com",
        page_title: "Order Confirmed",
        click_ids: { gclid: "g_123", aleid: "al_456", alart: "ar_789" },
        user_agent: "Mozilla/5.0",
        locale: "en-US",
        library: { name: "@archwayai/pixel", version: "3.0.0" },
      },
      consent: {
        policy_revision: "2026-12",
        analytics_storage: "granted",
        ad_storage: "granted",
        ad_user_data: "granted",
        ad_personalization: "granted",
        functionality_storage: "granted",
        sale_of_data: true,
        consent_scope: "marketing",
        region: "US-CA",
        source: "cmp",
      },
      properties: {
        conversion_key: "order:ord_9001",
        order_id: "ord_9001",
        currency: "USD",
        value_minor: 5400,
        products: [{ product_id: "sku_bowl", name: "Stoneware Bowl", price_minor: 2700, quantity: 2 }],
      },
    });
    assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
    assert.equal(r.event.event_id, "purchase_ord_9001");
    assert.equal(r.event.event_name, "purchase_observed");
    assert.equal(r.event.tenant_id, undefined);
    assert.equal(r.event.consent.scope, "marketing");
    assert.equal(r.event.consent.region, "US-CA");
    assert.equal(r.event.context.title, "Order Confirmed");
    assert.equal(r.event.context.click_ids.aleid, "al_456");
    assert.equal(r.event.context.click_ids.alart, "ar_789");
    assert.equal((r.event.properties.items as { item_id: string; price_minor: number; quantity: number }[])[0]?.item_id, "sku_bowl");
  });

  it("extracts @archwayai/pixel identify & group properties.traits into consent-gated traits", () => {
    const idEvt = parseEvent({
      protocol_version: "archway.event.v1",
      event_id: "0f8fad5b-d9cb-469f-a165-708677289511",
      type: "identify",
      event_name: "identify",
      occurred_at: "2026-12-11T12:00:00.000Z",
      identity: { instance_id: "cid_1", session_id: null, user_id: "u_1" },
      consent: { consent_scope: "analytics", analytics_storage: "granted", ad_storage: "denied" },
      properties: { traits: { email: "buyer@example.com", plan: "pro" } },
    });
    assert.ok(idEvt.ok, JSON.stringify(!idEvt.ok && idEvt.issues));
    assert.equal(idEvt.event.traits.email, "buyer@example.com");
    assert.equal(idEvt.event.traits.extra?.plan, "pro");
    assert.equal("traits" in idEvt.event.properties, false);

    const grpEvt = parseEvent({
      protocol_version: "archway.event.v1",
      event_id: "0f8fad5b-d9cb-469f-a165-708677289512",
      type: "group",
      event_name: "group",
      occurred_at: "2026-12-11T12:00:00.000Z",
      identity: { instance_id: "cid_1", session_id: null, user_id: "u_1" },
      consent: { consent_scope: "denied" },
      properties: { group_id: "org_acme", traits: { email: "billing@acme.example", seats: 12 } },
    });
    assert.ok(grpEvt.ok);
    const gated = applyConsentGate(grpEvt.event);
    assert.deepEqual(gated.traits, {});
    assert.equal("traits" in gated.properties, false);
    assert.equal(gated.properties.group_id, "org_acme");
  });

  it("maps @archwayai/pixel consent_changed and product_viewed aliases", () => {
    const c = parseEvent({ protocol_version: "archway.event.v1", event_id: "0f8fad5b-d9cb-469f-a165-708677289513", type: "consent", event_name: "consent_changed", consent: { consent_scope: "denied" } });
    assert.ok(c.ok);
    assert.equal(c.event.event_name, "consent_updated");
    const p = parseEvent({ protocol_version: "archway.event.v1", event_id: "0f8fad5b-d9cb-469f-a165-708677289514", type: "track", event_name: "product_viewed", properties: { currency: "USD", product: { product_id: "p_1", price_minor: 1500 } } });
    assert.ok(p.ok);
    assert.equal(p.event.event_name, "product_view");
    assert.equal((p.event.properties.items as { item_id: string }[])[0]?.item_id, "p_1");
  });

  it("dedups encode:'archway' browser UUID purchase_observed via conversion_key and strips Shopify GIDs without leaking denied order IDs", () => {
    const consented = parseEvent({
      protocol_version: "archway.event.v1",
      event_id: "00000000-0000-4000-8000-000000000101",
      type: "track",
      event_name: "purchase_observed",
      source: "web",
      consent: { consent_scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted" },
      properties: {
        conversion_key: "order:gid://shopify/Order/5551234567",
        order_id: "gid://shopify/Order/5551234567",
        currency: "USD",
        value_minor: 2400,
      },
    });
    assert.ok(consented.ok, JSON.stringify(!consented.ok && consented.issues));
    assert.equal(consented.event.event_id, "purchase_5551234567");
    assert.equal(consented.event.properties.order_id, "5551234567");

    // Derives bare order_id from conversion_key (stripping optional GID query/fragment) even when properties.order_id is omitted.
    const fromConvKeyOnly = parseEvent({
      protocol_version: "archway.event.v1",
      event_id: "00000000-0000-4000-8000-000000000102",
      type: "track",
      event_name: "purchase_observed",
      source: "web",
      consent: { consent_scope: "analytics", analytics_storage: "granted", ad_storage: "denied" },
      properties: {
        conversion_key: "order:gid://shopify/Order/5551234568?key=secret#frag",
        currency: "USD",
        value_minor: 2400,
      },
    });
    assert.ok(fromConvKeyOnly.ok, JSON.stringify(!fromConvKeyOnly.ok && fromConvKeyOnly.issues));
    assert.equal(fromConvKeyOnly.event.event_id, "purchase_5551234568");
    assert.equal(fromConvKeyOnly.event.properties.order_id, "5551234568");

    // Denied or permanently unknown purchases MUST NOT embed order_id into event_id when identity linking is disallowed.
    for (const scope of ["denied", "unknown"] as const) {
      const unlinked = parseEvent({
        protocol_version: "archway.event.v1",
        event_id: "00000000-0000-4000-8000-000000000103",
        type: "track",
        event_name: "purchase_observed",
        source: "web",
        consent: { consent_scope: scope },
        properties: {
          conversion_key: "order:gid://shopify/Order/5551234569",
          order_id: "gid://shopify/Order/5551234569",
          currency: "USD",
          value_minor: 2400,
        },
      });
      assert.ok(unlinked.ok);
      assert.equal(unlinked.event.event_id, "00000000-0000-4000-8000-000000000103");
      const gated = applyConsentGate(unlinked.event);
      assert.equal(gated.properties.order_id, undefined);
      assert.equal(gated.properties.conversion_key, undefined);
    }

    // Custom non-UUID event_id and events without conversion_key keep their caller event_id while still normalizing GID order_id.
    const customId = parseEvent({
      protocol_version: "archway.event.v1",
      event_id: "px_custom_order_1",
      type: "track",
      event_name: "purchase_observed",
      source: "web",
      consent: { consent_scope: "marketing" },
      properties: { conversion_key: "order:gid://shopify/Order/5551234570", order_id: "gid://shopify/Order/5551234570", currency: "USD", value_minor: 2400 },
    });
    assert.ok(customId.ok);
    assert.equal(customId.event.event_id, "px_custom_order_1");
    assert.equal(customId.event.properties.order_id, "5551234570");

    const noConvKey = parseEvent({
      protocol_version: "archway.event.v1",
      event_id: "00000000-0000-4000-8000-000000000104",
      type: "track",
      event_name: "purchase_observed",
      source: "web",
      consent: { consent_scope: "marketing" },
      properties: { order_id: "gid://shopify/Order/5551234571", currency: "USD", value_minor: 2400 },
    });
    assert.ok(noConvKey.ok);
    assert.equal(noConvKey.event.event_id, "00000000-0000-4000-8000-000000000104");
    assert.equal(noConvKey.event.properties.order_id, "5551234571");

    // Whitespace-only order_id falls back cleanly to conversion_key.
    const wsOrderId = parseEvent({
      protocol_version: "archway.event.v1",
      event_id: "00000000-0000-4000-8000-000000000105",
      type: "track",
      event_name: "purchase_observed",
      source: "web",
      consent: { consent_scope: "marketing" },
      properties: { order_id: "   ", conversion_key: "order:gid://shopify/Order/5551234572", currency: "USD", value_minor: 2400 },
    });
    assert.ok(wsOrderId.ok, JSON.stringify(!wsOrderId.ok && wsOrderId.issues));
    assert.equal(wsOrderId.event.properties.order_id, "5551234572");
    assert.equal(wsOrderId.event.event_id, "purchase_5551234572");

    // Trust=2 shopify_checkout source MUST NOT derive purchase_<orderId> (prevents colliding with Commerce orders/paid).
    const checkoutSrc = parseEvent({
      protocol_version: "archway.event.v1",
      event_id: "00000000-0000-4000-8000-000000000106",
      type: "track",
      event_name: "purchase_observed",
      source: "shopify_checkout",
      consent: { consent_scope: "marketing" },
      properties: { conversion_key: "order:5551234573", order_id: "5551234573", currency: "USD", value_minor: 2400 },
    });
    assert.ok(checkoutSrc.ok);
    assert.equal(checkoutSrc.event.event_id, "00000000-0000-4000-8000-000000000106");

    // Unsafe characters (slash, non-ASCII), symbol-only, or >100-char order IDs keep their caller UUID to avoid collisions.
    for (const [idx, rawOrder] of [
      ["0107", "shop/order-1"],
      ["0108", "___"],
      ["0109", "注文一"],
      ["0110", `ord_${"a".repeat(105)}`],
    ] as const) {
      const uuid = `00000000-0000-4000-8000-00000000${idx}`;
      const r = parseEvent({
        protocol_version: "archway.event.v1",
        event_id: uuid,
        type: "track",
        event_name: "purchase_observed",
        source: "web",
        consent: { consent_scope: "marketing" },
        properties: { conversion_key: `order:${rawOrder}`, order_id: rawOrder, currency: "USD", value_minor: 2400 },
      });
      assert.ok(r.ok, rawOrder);
      assert.equal(r.event.event_id, uuid, `unsafe/long order_id ${rawOrder} must keep caller UUID`);
    }
  });

  it("promotes held pre-consent unknown events under explicit batchConsent while preserving GPC caps, opt-outs, validation, and fail-closed defaults.consent", () => {
    const heldConsent = {
      consent_scope: "unknown",
      analytics_storage: "unknown",
      ad_storage: "unknown",
      ad_user_data: "unknown",
      ad_personalization: "unknown",
      functionality_storage: "unknown",
      sale_of_data: "unknown",
      source: "unknown",
    };
    const marketingBatch = {
      scope: "marketing" as const,
      analytics_storage: "granted" as const,
      ad_storage: "granted" as const,
      ad_user_data: "granted" as const,
      ad_personalization: "granted" as const,
      region: "US-CA",
    };
    const analyticsBatch = {
      scope: "analytics" as const,
      analytics_storage: "granted" as const,
      ad_storage: "denied" as const,
      ad_user_data: "denied" as const,
    };
    const deniedBatch = {
      scope: "denied" as const,
      analytics_storage: "denied" as const,
      ad_storage: "denied" as const,
    };

    assert.equal(isUndecidedConsent({ scope: "unknown", analytics_storage: "unknown", ad_storage: "unknown" }), true);
    assert.equal(isUndecidedConsent({ scope: "unknown", gpc: true }), true);
    assert.equal(isUndecidedConsent({ scope: "unknown", source: "cmp" } as never), true);
    assert.equal(isUndecidedConsent({ scope: "unknown", analytics: false } as never), false);
    assert.equal(isUndecidedConsent({ scope: "unknown", categoryPreferences: { Analytics: false } } as never), false);
    assert.equal(isUndecidedConsent({ scope: "unknown", ad_storage: "denied" }), false);
    assert.equal(isUndecidedConsent({ scope: "unknown", analytics_storage: "granted" }), false);
    assert.equal(isUndecidedConsent({ scope: "unknown", functionality_storage: "denied" } as never), false);
    assert.equal(isUndecidedConsent({ scope: "unknown", gpc: "true" } as never), false);
    assert.equal(isUndecidedConsent({ scope: "unknown", policy_revision: "\u0000" }), false);
    assert.equal(isUndecidedConsent({ scope: "denied" }), false);

    const heldPage = {
      protocol_version: "archway.event.v1",
      event_id: "00000000-0000-4000-8000-000000000201",
      type: "page",
      event_name: "page_view",
      consent: heldConsent,
      context: { page_path: "/landing", click_ids: { gclid: "g_held", ga: "GA1.1.5.6" } },
    };

    // Fallback `defaults.consent` alone MUST NEVER override explicit per-event `unknown` (fail-closed backwards compatibility).
    const viaFallbackConsentOnly = parseEvent(heldPage, { consent: marketingBatch });
    assert.ok(viaFallbackConsentOnly.ok);
    assert.equal(effectiveScope(viaFallbackConsentOnly.event.consent), "unknown");

    // Explicit `batchConsent` promotes held pre-consent events to decided batch scope.
    const viaBatchConsent = parseEvent(heldPage, { consent: { scope: "unknown" }, batchConsent: marketingBatch });
    assert.ok(viaBatchConsent.ok);
    assert.equal(effectiveScope(viaBatchConsent.event.consent), "marketing");
    assert.equal(viaBatchConsent.event.consent.region, "US-CA");

    const viaAnalyticsBatch = parseEvent(heldPage, { consent: { scope: "unknown" }, batchConsent: analyticsBatch });
    assert.ok(viaAnalyticsBatch.ok);
    assert.equal(effectiveScope(viaAnalyticsBatch.event.consent), "analytics");

    const viaDeniedBatch = parseEvent(heldPage, { consent: { scope: "unknown" }, batchConsent: deniedBatch });
    assert.ok(viaDeniedBatch.ok);
    assert.equal(effectiveScope(viaDeniedBatch.event.consent), "denied");

    // Held pre-consent GPC visitor (`gpc: true`): promotes to analytics under analytics/marketing batch (preserving `gpc: true` cap!), never marketing.
    const gpcHeldPage = { ...heldPage, consent: { ...heldConsent, gpc: true } };
    const gpcUnderAnalytics = parseEvent(gpcHeldPage, { batchConsent: { ...analyticsBatch, gpc: true } });
    assert.ok(gpcUnderAnalytics.ok);
    assert.equal(effectiveScope(gpcUnderAnalytics.event.consent), "analytics");
    assert.equal(gpcUnderAnalytics.event.consent.gpc, true);

    const gpcUnderMarketing = parseEvent(gpcHeldPage, { batchConsent: marketingBatch });
    assert.ok(gpcUnderMarketing.ok);
    assert.equal(gpcUnderMarketing.event.consent.gpc, true);
    assert.equal(effectiveScope(gpcUnderMarketing.event.consent), "analytics");

    const gpcUnderDenied = parseEvent(gpcHeldPage, { batchConsent: deniedBatch });
    assert.ok(gpcUnderDenied.ok);
    assert.equal(effectiveScope(gpcUnderDenied.event.consent), "denied");

    // Legacy Segment `{ categoryPreferences: {}, gpc: true }` preserves `gpc: true` and stays unknown (never escalates).
    const segGpc = parseEvent({ ...heldPage, consent: { categoryPreferences: {}, gpc: true } }, { batchConsent: marketingBatch });
    assert.ok(segGpc.ok);
    assert.equal(segGpc.event.consent.gpc, true);
    assert.equal(effectiveScope(segGpc.event.consent), "unknown");

    // Held pre-consent purchase_observed promoted under marketing batch also derives purchase_<orderId>
    const heldPurchase = parseEvent({
      protocol_version: "archway.event.v1",
      event_id: "00000000-0000-4000-8000-000000000202",
      type: "track",
      event_name: "purchase_observed",
      source: "web",
      consent: heldConsent,
      properties: { conversion_key: "order:gid://shopify/Order/777001", order_id: "gid://shopify/Order/777001", currency: "USD", value_minor: 2400 },
    }, { batchConsent: marketingBatch });
    assert.ok(heldPurchase.ok);
    assert.equal(effectiveScope(heldPurchase.event.consent), "marketing");
    assert.equal(heldPurchase.event.event_id, "purchase_777001");

    // Explicit per-event denied, analytics, denied purposes (with or without scope), or sale_of_data opt-outs MUST NEVER promote to marketing.
    for (const [label, eventConsent, expectedScope] of [
      ["explicit denied", { consent_scope: "denied", analytics_storage: "denied", ad_storage: "denied" }, "denied"],
      ["explicit analytics", { consent_scope: "analytics", analytics_storage: "granted", ad_storage: "denied" }, "analytics"],
      ["purpose refusal without scope", { ad_storage: "denied" }, "denied"],
      ["Segment empty categoryPreferences with ad_storage denied", { categoryPreferences: {}, ad_storage: "denied" }, "denied"],
      ["unknown with denied ad_storage only", { consent_scope: "unknown", ad_storage: "denied" }, "denied"],
      ["unknown with mixed unknown/denied purposes", { consent_scope: "unknown", analytics_storage: "unknown", ad_storage: "denied" }, "unknown"],
      ["unknown with denied functionality_storage", { ...heldConsent, functionality_storage: "denied" }, "unknown"],
      ["unknown with legacy analytics:false", { scope: "unknown", analytics: false }, "unknown"],
      ["unknown with categoryPreferences Analytics:false", { scope: "unknown", categoryPreferences: { Analytics: false } }, "unknown"],
      ["unknown with analytics_storage granted", { consent_scope: "unknown", analytics_storage: "granted" }, "unknown"],
      ["unknown with sale_of_data:false", { consent_scope: "unknown", sale_of_data: false }, "unknown"],
      ["legacy sale_of_data:false only", { sale_of_data: false }, "unknown"],
      ["Segment empty categoryPreferences with sale_of_data:false", { categoryPreferences: {}, sale_of_data: false }, "unknown"],
    ] as const) {
      const r = parseEvent({ ...heldPage, consent: eventConsent }, { batchConsent: marketingBatch });
      assert.ok(r.ok, label);
      assert.equal(effectiveScope(r.event.consent), expectedScope, label);
    }

    // Explicit malformed per-event consent (non-object, invalid scope, invalid fields) MUST fail validation rather than inheriting batchConsent.
    for (const [label, badConsent] of [
      ["string consent", "denied"],
      ["null consent", null],
      ["invalid scope", { scope: "deny" }],
      ["invalid consent_scope", { consent_scope: "deny" }],
      ["non-boolean legacy analytics", { analytics: "no" }],
      ["string gpc", { scope: "unknown", gpc: "true" }],
      ["boolean ad_storage", { scope: "unknown", ad_storage: false }],
      ["boolean ad_storage without scope", { ad_storage: false }],
      ["null-byte policy_revision", { scope: "unknown", policy_revision: "\u0000" }],
      ["Segment string gpc", { categoryPreferences: {}, gpc: "true" }],
    ] as const) {
      const r = parseEvent({ ...heldPage, consent: badConsent }, { batchConsent: marketingBatch });
      assert.equal(r.ok, false, `malformed consent (${label}) must be rejected`);
    }

    // Undecided batch consent (effectiveScope === "unknown") does not overwrite an undecided event
    const undecidedBatch = parseEvent(heldPage, { batchConsent: { scope: "marketing", analytics_storage: "unknown", ad_storage: "unknown" } });
    assert.ok(undecidedBatch.ok);
    assert.equal(effectiveScope(undecidedBatch.event.consent), "unknown");
  });

  it("extracts legacy encode:'engine' context.archway.click_ids (snake_case), campaign, and user_id without swallowing malformed inputs", () => {
    const engineEvt = parseEvent({
      event_id: "purchase_5551234567",
      name: "checkout_completed",
      timestamp: "2026-12-14T12:00:00.000Z",
      clientId: "cid_eng_1",
      sessionId: "sess_eng_1",
      context: {
        document: { location: { href: "https://shop.example/thank-you" }, referrer: "https://google.com", title: "Thanks" },
        archway: {
          v: 1,
          user_id: "cust_eng_42",
          click_ids: { gclid: "g_eng_1", fbclid: "fb_eng_1", ga: "GA1.1.9.8", aleid: "al_eng_1" },
          campaign: { source: "meta", medium: "cpc", campaign: "fall_drop", term: "boots", content: "ad_1" },
        },
      },
      data: {
        checkout: {
          currencyCode: "USD",
          totalPrice: { amount: 24, currencyCode: "USD" },
          order: { id: "gid://shopify/Order/5551234567" },
          lineItems: [],
        },
      },
    }, { consent: { scope: "marketing" } });
    assert.ok(engineEvt.ok, JSON.stringify(!engineEvt.ok && engineEvt.issues));
    assert.equal(engineEvt.event.event_name, "purchase_observed");
    assert.equal(engineEvt.event.identity.user_id, "cust_eng_42");
    assert.deepEqual(engineEvt.event.context.click_ids, { gclid: "g_eng_1", fbclid: "fb_eng_1", ga: "GA1.1.9.8", aleid: "al_eng_1" });
    assert.deepEqual(engineEvt.event.context.campaign, { source: "meta", medium: "cpc", name: "fall_drop", term: "boots", content: "ad_1" });

    // Empty top-level click_ids/campaign objects and empty archway.click_ids fall back cleanly; non-empty top-level values take precedence.
    const emptyTopLevel = parseEvent({
      event_id: "evt_eng_empty_01",
      name: "page_viewed",
      context: {
        click_ids: {},
        campaign: {},
        archway: { click_ids: {}, clickIds: { gclid: "g_fallback" }, campaign: { source: "email", campaign: "winback" } },
      },
    }, { consent: { scope: "marketing" } });
    assert.ok(emptyTopLevel.ok);
    assert.deepEqual(emptyTopLevel.event.context.click_ids, { gclid: "g_fallback" });
    assert.deepEqual(emptyTopLevel.event.context.campaign, { source: "email", name: "winback" });

    const explicitTopLevel = parseEvent({
      event_id: "evt_eng_top_01",
      name: "page_viewed",
      context: {
        click_ids: { gclid: "g_top" },
        campaign: { source: "google", name: "brand" },
        archway: { click_ids: { gclid: "g_fallback" }, campaign: { source: "email", campaign: "winback" } },
      },
    }, { consent: { scope: "marketing" } });
    assert.ok(explicitTopLevel.ok);
    assert.deepEqual(explicitTopLevel.event.context.click_ids, { gclid: "g_top" });
    assert.deepEqual(explicitTopLevel.event.context.campaign, { source: "google", name: "brand" });

    // Malformed legacy click_ids / clickIds / campaign MUST reach schema validation and be rejected (never silently dropped).
    for (const [label, archway] of [
      ["malformed snake click_ids", { click_ids: "broken" }],
      ["malformed camel clickIds", { clickIds: "broken" }],
      ["malformed snake click_ids must not fall through to camel", { click_ids: "broken", clickIds: { gclid: "ok" } }],
      ["malformed campaign", { campaign: "broken" }],
    ] as const) {
      const bad = parseEvent({ event_id: "evt_eng_bad_01", name: "page_viewed", context: { archway } }, { consent: { scope: "marketing" } });
      assert.equal(bad.ok, false, `${label} must be rejected`);
    }
  });
});

describe("Segment SDK compatibility (analytics-next / swift / kotlin / node)", () => {
  it("normalizes Segment track, Order Completed (client vs server), camelCase traits, context.page, and context.consent", () => {
    const webOrder = {
      type: "track",
      event: "Order Completed",
      messageId: "ajs-next-12345678",
      anonymousId: "anon_seg_1",
      userId: "user_seg_1",
      timestamp: "2026-12-11T12:00:00Z",
      context: {
        library: { name: "analytics.js", version: "next-1.70.0" },
        page: { url: "https://store.example.com/checkout", path: "/checkout", title: "Checkout", referrer: "https://store.example.com/cart" },
        userAgent: "Browser/1",
        consent: { categoryPreferences: { Advertising: true, Analytics: true } },
      },
      traits: { firstName: "Jane", lastName: "Doe", address: { city: "Austin", state: "TX", postalCode: "78701", country: "US" }, tier: "vip" },
      properties: { order_id: "seg_ord_1", currency: "USD", revenue: 49.95, products: [{ product_id: "sku_1", name: "Mug", price: 49.95, quantity: 1 }] },
    };
    assert.equal(hasStatedConsent(webOrder), true);
    const rWeb = parseEvent(webOrder);
    assert.ok(rWeb.ok, JSON.stringify(!rWeb.ok && rWeb.issues));
    assert.equal(rWeb.event.event_name, "purchase_observed");
    assert.equal(rWeb.event.source, "web");
    assert.equal(rWeb.event.consent.scope, "marketing");
    assert.equal(rWeb.event.context.page_url, "https://store.example.com/checkout");
    assert.equal(rWeb.event.context.title, "Checkout");
    assert.equal(rWeb.event.properties.value_minor, 4995);
    assert.equal((rWeb.event.properties.items as { price_minor: number }[])[0]?.price_minor, 4995);
    assert.equal(rWeb.event.traits.first_name, "Jane");
    assert.equal(rWeb.event.traits.postal_code, "78701");
    assert.equal(rWeb.event.traits.extra?.tier, "vip");

    const srvOrder = parseEvent({ ...webOrder, context: { ...webOrder.context, library: { name: "analytics-node", version: "2.1.0" } } });
    assert.ok(srvOrder.ok);
    assert.equal(srvOrder.event.source, "server");
    assert.equal(srvOrder.event.event_name, "purchase");
  });

  it("infers iOS/Android sources, supports screen type, and converts Segment display names to snake_case", () => {
    const iosScreen = parseEvent({
      type: "screen",
      name: "Product Detail",
      category: "Catalog",
      messageId: "swift-msg-0001",
      anonymousId: "ios_anon_1",
      context: { library: { name: "analytics-swift", version: "1.6.0" }, os: { name: "iOS", version: "18.2" } },
      properties: { sku: "bowl-1" },
    });
    assert.ok(iosScreen.ok, JSON.stringify(!iosScreen.ok && iosScreen.issues));
    assert.equal(iosScreen.event.type, "screen");
    assert.equal(iosScreen.event.event_name, "screen_view");
    assert.equal(iosScreen.event.source, "ios");
    assert.equal(iosScreen.event.properties.name, "Product Detail");
    assert.equal(iosScreen.event.properties.category, "Catalog");

    const androidCustom = parseEvent({
      type: "track",
      event: "Button Clicked",
      messageId: "kotlin-msg-0001",
      anonymousId: "and_anon_1",
      context: { library: { name: "analytics-kotlin", version: "1.19.0" }, os: { name: "Android", version: "15" } },
    });
    assert.ok(androidCustom.ok);
    assert.equal(androidCustom.event.source, "android");
    assert.equal(androidCustom.event.event_name, "button_clicked");
  });

  it("BatchBody accepts both Archway { events } and Segment { batch }", () => {
    const a = BatchBody.safeParse({ events: [{ event_id: "evt_1" }] });
    const b = BatchBody.safeParse({ batch: [{ messageId: "msg_1" }], sentAt: "2026-12-11T12:00:00Z" });
    assert.equal(a.success, true);
    assert.equal(b.success, true);
    if (b.success) assert.equal(b.data.events.length, 1);
  });

  it("fails closed when analytics is explicitly denied alongside Advertising: true", () => {
    const segMixed = parseEvent({
      type: "track",
      event: "Page Viewed",
      messageId: "seg-mixed-0001",
      context: {
        click_ids: { ga: "GA1.1.1.2", gclid: "g1" },
        consent: { categoryPreferences: { Advertising: true, Analytics: false } },
      },
    });
    assert.ok(segMixed.ok);
    assert.equal(segMixed.event.consent.scope, "denied");
    assert.equal(effectiveScope(segMixed.event.consent), "denied");
    assert.deepEqual(applyConsentGate(segMixed.event).context.click_ids, {});

    const boolMixed = parseEvent({ event_id: "evt_mixed_0001", event_name: "page_view", consent: { analytics: false, marketing: true } });
    assert.ok(boolMixed.ok);
    assert.equal(boolMixed.event.consent.scope, "denied");
  });

  it("strips previous_id on denied and unknown alias events", () => {
    for (const scope of ["denied", "unknown"] as const) {
      const r = parseEvent({ type: "alias", messageId: `als_${scope}_01`, previousId: "anon_secret_42", userId: "u_99", consent: { scope } });
      assert.ok(r.ok);
      const gated = applyConsentGate(r.event);
      assert.equal("previous_id" in gated.properties, false, `${scope} must strip previous_id`);
      assert.equal(gated.identity.user_id, null);
    }
  });

  it("sanitizes Origin + page_path fallback by stripping query/fragment and blocking cross-origin backslash paths", () => {
    const clean = parseEvent(
      { event_id: "evt_origin_01", event_name: "page_view", context: { page_path: "/checkout?email=buyer%40example.com#tok" } },
      { origin: "https://shop.example.com" },
    );
    assert.ok(clean.ok);
    assert.equal(clean.event.context.page_url, "https://shop.example.com/checkout");

    const crossOrigin = parseEvent(
      { event_id: "evt_origin_02", event_name: "page_view", context: { page_path: "/\\evil.example/steal" } },
      { origin: "https://shop.example.com" },
    );
    assert.ok(crossOrigin.ok);
    assert.equal(crossOrigin.event.context.page_url, undefined);
  });

  it("normalizes explicit aliases on typed page/screen events", () => {
    const p = parseEvent({ type: "page", event_name: "page_viewed", event_id: "evt_typed_page_1" });
    assert.ok(p.ok);
    assert.equal(p.event.event_name, "page_view");

    const s = parseEvent({ type: "screen", event: "Screen Viewed", messageId: "evt_typed_scr_1" });
    assert.ok(s.ok);
    assert.equal(s.event.event_name, "screen_view");
  });

  it("normalizes flat Segment Product Viewed / Added / Removed / Clicked / Added to Wishlist properties into items", () => {
    for (const [segName, canonical] of [
      ["Product Viewed", "product_view"],
      ["Product Added", "product_added"],
      ["Product Removed", "product_removed"],
      ["Product Clicked", "product_list_item_selected"],
      ["Product Added to Wishlist", "product_added_to_wishlist"],
    ] as const) {
      const r = parseEvent({
        type: "track",
        event: segName,
        messageId: `seg_flat_${canonical}`,
        properties: { product_id: "sku_mug_9", name: "Ceramic Mug", price: 19.5, quantity: 2, currency: "USD" },
      });
      assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
      assert.equal(r.event.event_name, canonical);
      const items = r.event.properties.items as { item_id: string; name: string; price_minor: number; quantity: number }[];
      assert.equal(items.length, 1);
      assert.deepEqual(items[0], { item_id: "sku_mug_9", name: "Ceramic Mug", price_minor: 1950, quantity: 2 });
    }
  });
});

describe("archway.event.v1 convergence", () => {
  it("uses archway.event.v1 as canonical protocol_version and normalizes legacy measurement.v1-draft.1", () => {
    assert.equal(PROTOCOL_VERSION, "archway.event.v1");
    const legacy = parseEvent({ protocol_version: "measurement.v1-draft.1", event_id: "evt_legacy_01", event_name: "page_view" });
    assert.ok(legacy.ok, JSON.stringify(!legacy.ok && legacy.issues));
    assert.equal(legacy.event.protocol_version, "archway.event.v1");

    const native = parseEvent({ protocol_version: "archway.event.v1", event_id: "evt_native_01", event_name: "page_view" });
    assert.ok(native.ok);
    assert.equal(native.event.protocol_version, "archway.event.v1");
  });

  it("registers all 9 families (91 canonical events) including messaging, experiment, reviews, support, fulfillment, SMS, subscriptions, and pixel commerce/content events", () => {
    assert.equal(CANONICAL_EVENT_NAMES.length, 91);
    assert.equal(Object.keys(EVENT_REGISTRY).length, 91);
    const counts = new Map<string, number>();
    for (const name of CANONICAL_EVENT_NAMES) {
      const fam = familyOf(name);
      counts.set(fam, (counts.get(fam) ?? 0) + 1);
    }
    assert.deepEqual(Object.fromEntries(counts), {
      page: 2,
      commerce: 33,
      lifecycle: 14,
      content: 5,
      system: 4,
      messaging: 19,
      experiment: 1,
      reviews: 9,
      support: 4,
    });

    const msg = parseEvent({
      event_id: "msg_evt_0001",
      event_name: "message_clicked",
      properties: { channel: "email", message_id: "m_1", campaign_id: "c_1", url: "https://shop.example/sale" },
    });
    assert.ok(msg.ok, JSON.stringify(!msg.ok && msg.issues));

    const exp = parseEvent({
      event_id: "exp_evt_0001",
      event_name: "experiment_exposed",
      properties: { experiment_id: "exp_holdout_1", variant_id: "holdout", is_holdout: true },
    });
    assert.ok(exp.ok, JSON.stringify(!exp.ok && exp.issues));

    const rev = parseEvent({
      event_id: "rev_evt_0001",
      event_name: "review_submitted",
      properties: { review_id: "rev_1", product_id: "p_1", rating: 5, verified_buyer: true },
    });
    assert.ok(rev.ok, JSON.stringify(!rev.ok && rev.issues));

    const csat = parseEvent({
      event_id: "sup_evt_0001",
      event_name: "csat_submitted",
      properties: { ticket_id: "tkt_1", score: 5, channel: "email" },
    });
    assert.ok(csat.ok, JSON.stringify(!csat.ok && csat.issues));

    const badCsat = parseEvent({
      event_id: "sup_evt_0002",
      event_name: "csat_submitted",
      properties: { ticket_id: "tkt_1", score: 9 },
    });
    assert.equal(badCsat.ok, false);
  });

  it("coerces poison-ID sentinels to null across EventEnvelope, parseEvent, and personKeysOf", () => {
    for (const bad of ["null", "NULL", "undefined", "none", "anonymous", "guest", "-1", "0", "00000", "00000000-0000-0000-0000-000000000000", "   "]) {
      assert.equal(isPoisonIdentityId(bad), true, bad);
      assert.equal(sanitizeIdentityId(bad), null, bad);
    }
    assert.equal(sanitizeIdentityId("cust_12345"), "cust_12345");

    const parsed = parseEvent({
      event_id: "evt_poison_01",
      event_name: "page_view",
      identity: { instance_id: "00000000-0000-0000-0000-000000000000", session_id: "undefined", user_id: "null" },
    });
    assert.ok(parsed.ok, JSON.stringify(!parsed.ok && parsed.issues));
    assert.deepEqual(parsed.event.identity, { instance_id: null, session_id: null, user_id: null });
    assert.deepEqual(personKeysOf({ user_id: "anonymous", instance_id: "0" }), []);

    // Direct EventEnvelope.safeParse also coerces empty-string identity values to null cleanly.
    const emptyDirect = EventEnvelope.safeParse({
      event_id: "evt_poison_02",
      event_name: "page_view",
      occurred_at: "2026-12-11T12:00:00Z",
      identity: { instance_id: "", session_id: "   ", user_id: "" },
    });
    assert.equal(emptyDirect.success, true);
    if (emptyDirect.success) assert.deepEqual(emptyDirect.data.identity, { instance_id: null, session_id: null, user_id: null });

    // Non-string canonical identity values (e.g. number 42) are rejected by EventEnvelope rather than silently dropped to null.
    const nonStringId = parseEvent({
      event_id: "evt_poison_03",
      event_name: "page_view",
      identity: { user_id: 42 },
    });
    assert.equal(nonStringId.ok, false);

    // Non-poison untrimmed legacy IDs include both canonical trimmed key and legacy untrimmed key for historical erasure/withdrawal matching.
    assert.deepEqual(personKeysOf({ instance_id: " cid_12345 " }), ["iid:cid_12345", "iid: cid_12345 "]);
  });

  it("normalizes Segment Coupon Applied/Removed (coupon_id -> coupon) and Experiment Viewed (variation_id -> variant_id)", () => {
    const couponApplied = parseEvent({
      type: "track",
      event: "Coupon Applied",
      messageId: "seg-coupon-001",
      properties: { coupon_id: "SAVE20", cart_id: "cart_1" },
    });
    assert.ok(couponApplied.ok, JSON.stringify(!couponApplied.ok && couponApplied.issues));
    assert.equal(couponApplied.event.event_name, "coupon_applied");
    assert.equal(couponApplied.event.properties.coupon, "SAVE20");

    // Explicit canonical coupon takes precedence over coupon_id.
    const couponExplicit = parseEvent({
      type: "track",
      event: "Coupon Removed",
      messageId: "seg-coupon-002",
      properties: { coupon: "EXPLICIT10", coupon_id: "OTHER" },
    });
    assert.ok(couponExplicit.ok);
    assert.equal(couponExplicit.event.properties.coupon, "EXPLICIT10");

    const expViewed = parseEvent({
      type: "track",
      event: "Experiment Viewed",
      messageId: "seg-exp-001",
      properties: { experiment_id: "exp_checkout", variation_id: "var_b" },
    });
    assert.ok(expViewed.ok, JSON.stringify(!expViewed.ok && expViewed.issues));
    assert.equal(expViewed.event.event_name, "experiment_exposed");
    assert.equal(expViewed.event.properties.variant_id, "var_b");

    // Explicit canonical variant_id takes precedence over variation_id.
    const expExplicit = parseEvent({
      type: "track",
      event: "Experiment Viewed",
      messageId: "seg-exp-002",
      properties: { experiment_id: "exp_checkout", variant_id: "var_canonical", variation_id: "var_legacy" },
    });
    assert.ok(expExplicit.ok);
    assert.equal(expExplicit.event.properties.variant_id, "var_canonical");
  });

  it("reconciles 4-clock skew with a 60-second deadband and preserves sent_at", () => {
    assert.equal(CLOCK_SKEW_DEADBAND_MS, 60_000);
    const within = reconcileEffectiveAt({
      occurredAt: "2026-12-11T12:00:00.000Z",
      sentAt: "2026-12-11T12:00:10.000Z",
      receivedAt: "2026-12-11T12:00:55.000Z",
    });
    assert.equal(within.adjusted, false);
    assert.equal(within.effectiveAt, "2026-12-11T12:00:00.000Z");

    // Client clock was 5 minutes slow: sent 11:55, server received 12:00 (+300s skew) -> occurred 11:50 shifts to 11:55.
    const skewed = reconcileEffectiveAt({
      occurredAt: "2026-12-11T11:50:00.000Z",
      sentAt: "2026-12-11T11:55:00.000Z",
      receivedAt: "2026-12-11T12:00:00.000Z",
    });
    assert.equal(skewed.adjusted, true);
    assert.equal(skewed.skewMs, 300_000);
    assert.equal(skewed.effectiveAt, "2026-12-11T11:55:00.000Z");

    const parsed = parseEvent(
      { event_id: "evt_clock_01", event_name: "page_view", occurred_at: "2026-12-11T11:50:00.000Z" },
      { sentAt: "2026-12-11T11:55:00.000Z" },
    );
    assert.ok(parsed.ok);
    assert.equal(parsed.event.sent_at, "2026-12-11T11:55:00.000Z");
  });

  it("normalizes context.device and strips device.id and push_token below analytics consent", () => {
    const parsed = parseEvent({
      type: "screen",
      name: "Inbox",
      messageId: "mob_dev_0001",
      consent: { scope: "denied" },
      context: {
        device: { id: "idfa_secret", type: "ios", token: "apns_tok_1", push_permission: "granted" },
        os: { name: "iOS", version: "18.2" },
        app: { version: "4.1.0" },
      },
    });
    assert.ok(parsed.ok, JSON.stringify(!parsed.ok && parsed.issues));
    assert.equal(parsed.event.context.device?.id, "idfa_secret");
    assert.equal(parsed.event.context.device?.push_token, "apns_tok_1");
    assert.equal(parsed.event.context.device?.platform, "ios");
    assert.equal(parsed.event.context.device?.os_version, "18.2");
    assert.equal(parsed.event.context.device?.app_version, "4.1.0");

    const gated = applyConsentGate(parsed.event);
    assert.equal(gated.context.device?.id, undefined);
    assert.equal(gated.context.device?.push_token, undefined);
    assert.equal(gated.context.device?.platform, "ios");
    assert.equal(gated.context.device?.os_version, "18.2");
  });

  it("enforces 5-level ColumnPrivacy firewall and validates taxonomy definitions", () => {
    assert.equal(canSyncColumn("approved"), true);
    assert.equal(canSyncColumn("sync_only"), true);
    assert.equal(canSyncColumn("sync_blocked"), false);
    assert.equal(canSyncColumn("redacted"), false);
    assert.equal(canSyncColumn("blocked"), false);

    assert.equal(canExposeColumnInAnalytics("approved"), true);
    assert.equal(canExposeColumnInAnalytics("sync_blocked"), true);
    assert.equal(canExposeColumnInAnalytics("sync_only"), false);
    assert.equal(canExposeColumnInAnalytics("redacted"), false);
    assert.equal(canExposeColumnInAnalytics("blocked"), false);

    const evDef = CanonicalEventDef.parse({
      event_type_id: "evt_type_purchase",
      canonical_name: "purchase",
      display_name: "Order Completed (Verified)",
      family: "commerce",
      aliases: ["Order Completed"],
    });
    assert.equal(evDef.status, "active");

    const propDef = CanonicalPropertyDef.parse({
      property_id: "prop_value_minor",
      name: "value_minor",
      value_type: "integer",
      privacy: "approved",
      unit: "minor_currency",
    });
    assert.equal(propDef.privacy, "approved");
  });

  it("sanitizes alias previous_id targets in normalization and direct EventEnvelope validation", () => {
    const trimmed = parseEvent({ type: "alias", messageId: "als_trim_01", previousId: "  anon_123  ", userId: "u_1", consent: { scope: "analytics" } });
    assert.ok(trimmed.ok);
    assert.equal(trimmed.event.properties.previous_id, "anon_123");

    const poisoned = parseEvent({ type: "alias", messageId: "als_poison_01", previousId: "0", userId: "u_1", consent: { scope: "analytics" } });
    assert.ok(poisoned.ok);
    assert.equal(poisoned.event.properties.previous_id, undefined);

    const directEnv = EventEnvelope.parse({
      event_id: "als_direct_01",
      type: "alias",
      event_name: "alias",
      occurred_at: "2026-12-11T12:00:00Z",
      identity: { user_id: "u_1" },
      properties: { previous_id: "null" },
    });
    assert.equal(directEnv.properties.previous_id, undefined);

    const directTrim = EventEnvelope.parse({
      event_id: "als_direct_02",
      type: "alias",
      event_name: "alias",
      occurred_at: "2026-12-11T12:00:00Z",
      identity: { user_id: "u_1" },
      properties: { previous_id: "  old_anon_9  " },
    });
    assert.equal(directTrim.properties.previous_id, "old_anon_9");

    // Oversized whitespace-padded raw IDs (>128 chars) must NOT emit oversized legacy aliases.
    const hugePadded = `${" ".repeat(200)}cid_12345`;
    assert.deepEqual(personKeysOf({ instance_id: hugePadded }), ["iid:cid_12345"]);
    assert.deepEqual(legacyPersonKeyAliases({ identity: { instance_id: hugePadded } }, { identity: { instance_id: "cid_12345", session_id: null, user_id: null } }), []);
    assert.deepEqual(legacyPersonKeyAliases({ identity: { instance_id: " cid_12345 " } }, { identity: { instance_id: "cid_12345", session_id: null, user_id: null } }), ["iid: cid_12345 "]);
  });
});

describe("Wave 2 normalization security & parity regressions", () => {
  it("blocks __proto__ prototype mutation across top-level event, context, consent, and null __proto__", () => {
    const topRaw = JSON.parse('{"event_id":"evt_12345678","event_name":"page_view","__proto__":{"tenant_id":"spoofed_tenant","environment":"test","build":"spoofed"}}');
    const canonicalTop = toCanonicalInput(topRaw, { environment: "production" });
    assert.equal(Object.getPrototypeOf(canonicalTop), Object.prototype);
    assert.equal(canonicalTop.tenant_id, undefined);
    const parsedTop = parseEvent(topRaw, { environment: "production" });
    assert.ok(parsedTop.ok, JSON.stringify(!parsedTop.ok && parsedTop.issues));
    assert.equal((parsedTop.event as Record<string, unknown>).tenant_id, undefined);
    assert.equal(parsedTop.event.environment, "production");
    assert.equal(parsedTop.event.build, "unknown");

    const ctxRaw = JSON.parse('{"event_id":"evt_12345679","event_name":"page_view","context":{"__proto__":{"ip":"1.2.3.4","click_ids":{"fbclid":"evil"},"device":{"id":"evil"}}}}');
    const canonicalCtx = toCanonicalInput(ctxRaw);
    assert.equal(Object.getPrototypeOf(canonicalCtx.context), Object.prototype);
    const parsedCtx = parseEvent(ctxRaw);
    assert.ok(parsedCtx.ok, JSON.stringify(!parsedCtx.ok && parsedCtx.issues));
    assert.equal(parsedCtx.event.context.ip, undefined);
    assert.deepEqual(parsedCtx.event.context.click_ids, {});
    assert.equal(parsedCtx.event.context.device, undefined);

    for (const json of [
      '{"scope":"unknown","__proto__":{"gpc":true}}',
      '{"consent_scope":"unknown","__proto__":{"gpc":true}}',
    ]) {
      const c = consentFromCategories(JSON.parse(json));
      assert.ok(c);
      assert.equal(Object.getPrototypeOf(c), Object.prototype);
      assert.equal(c.gpc, undefined);
      assert.equal(isUndecidedConsent(c), false);
    }

    const nullProtoRaw = JSON.parse('{"event_id":"evt_12345680","event_name":"page_view","__proto__":null}');
    const canonicalNull = toCanonicalInput(nullProtoRaw);
    assert.equal(Object.getPrototypeOf(canonicalNull), Object.prototype);
    const parsedNull = parseEvent(nullProtoRaw);
    assert.ok(parsedNull.ok, JSON.stringify(!parsedNull.ok && parsedNull.issues));
  });

  it("strips own consent_scope: undefined and returns an unaliased clone from consentFromCategories", () => {
    const withUndef = consentFromCategories({ scope: "unknown", consent_scope: undefined });
    assert.ok(withUndef);
    assert.equal(Object.hasOwn(withUndef, "consent_scope"), false);
    assert.equal(isUndecidedConsent(withUndef), true);

    const input: { scope: "marketing" | "denied" } = { scope: "marketing" };
    const cloned = consentFromCategories(input);
    assert.ok(cloned);
    assert.notEqual(cloned, input);
    input.scope = "denied";
    assert.equal(cloned.scope, "marketing");
  });

  it("omits traits.extra when only Object.prototype keys are supplied", () => {
    const withEmail = parseEvent({
      event_id: "evt_proto_trait_1",
      event_name: "page_view",
      traits: { email: "a@b.com", toString: "foo" },
      consent: { scope: "marketing" },
    });
    assert.ok(withEmail.ok, JSON.stringify(!withEmail.ok && withEmail.issues));
    assert.equal(withEmail.event.traits.email, "a@b.com");
    assert.equal(withEmail.event.traits.extra, undefined);

    const onlyProto = parseEvent(JSON.parse('{"event_id":"evt_proto_trait_2","event_name":"page_view","traits":{"toString":"foo","__proto__":{"polluted":"yes"}},"consent":{"scope":"marketing"}}'));
    assert.ok(onlyProto.ok, JSON.stringify(!onlyProto.ok && onlyProto.issues));
    assert.equal(onlyProto.event.traits.extra, undefined);
  });

  it("treats explicit null context fields identically to omitted fields and applies fallbacks", () => {
    const allNull = parseEvent({
      event_id: "evt_null_ctx_1",
      event_name: "page_view",
      context: { page_url: null, page_path: null, referrer: null, title: null, user_agent: null, locale: null },
    });
    assert.ok(allNull.ok, JSON.stringify(!allNull.ok && allNull.issues));
    assert.equal(allNull.event.context.page_url, undefined);
    assert.equal(allNull.event.context.page_path, undefined);
    assert.equal(allNull.event.context.referrer, undefined);
    assert.equal(allNull.event.context.title, undefined);
    assert.equal(allNull.event.context.user_agent, undefined);
    assert.equal(allNull.event.context.locale, undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(allNull.event.context)), { click_ids: {} });

    const withFallback = parseEvent({
      event_id: "evt_null_ctx_2",
      event_name: "page_view",
      context: { page_url: null, page: { url: "https://shop.example/a" } },
    });
    assert.ok(withFallback.ok, JSON.stringify(!withFallback.ok && withFallback.issues));
    assert.equal(withFallback.event.context.page_url, "https://shop.example/a");
  });
});
