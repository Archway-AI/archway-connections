import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import {
  getSourceConnectorSpec, LOOP_SIGNATURE_HEADER, mapConnectorWebhook, META_SIGNATURE_HEADER, OKENDO_SIGNATURE_HEADER, SKIO_SIGNATURE_HEADER,
  SMILE_SIGNATURE_HEADER, SourceConnectorSpecSchema, TIKTOK_SIGNATURE_HEADER, verifyConnectorWebhook, verifyMetaLeadAdsHandshake, YOTPO_SIGNATURE_HEADER,
} from "./index.ts";
import type { ConnectorMappedEvent, ConnectorMapResult, SourceConnectorProvider } from "./index.ts";

const NOW = new Date("2026-06-01T12:00:00.000Z");
const NOW_SEC = NOW.getTime() / 1000;
const SECRET = "whsec_commerce_lead_test_secret_0123456789";
const EMAIL = "ada.lovelace@example.com";
const PHONE = "+14155550123";
const ISO = (secAgo: number) => new Date((NOW_SEC - secAgo) * 1000).toISOString();

const hmac = (body: string, enc: "hex" | "base64", secret = SECRET) => createHmac("sha256", secret).update(body).digest(enc);

function only(result: ConnectorMapResult): ConnectorMappedEvent {
  assert.ok(result.ok, result.ok ? "" : result.reason);
  assert.equal(result.events.length, 1, JSON.stringify(result.ignored));
  return result.events[0]!;
}
function ignoredOnly(result: ConnectorMapResult): string {
  assert.ok(result.ok, result.ok ? "" : result.reason);
  assert.equal(result.events.length, 0);
  assert.equal(result.ignored.length, 1);
  return result.ignored[0]!.reason;
}
/** Raw identity data may appear in traits only. */
function assertClean(e: ConnectorMappedEvent) {
  const t = JSON.stringify(e.properties);
  assert.ok(!t.includes("@") && !t.includes(PHONE) && !t.includes("Lovelace") && !t.includes("Ada"), `PII in properties of ${e.eventName}`);
  for (const v of Object.values(e.properties)) assert.ok(v === null || ["string", "number", "boolean"].includes(typeof v));
}

const ADA = { id: "cus_1", email: EMAIL, phone: PHONE, firstName: "Ada", lastName: "Lovelace" };
const ADA_TRAITS = { email: EMAIL, phone: PHONE, first_name: "Ada", last_name: "Lovelace" };

describe("commerce and lead specs", () => {
  it("every new spec parses, names one header, and is listed", () => {
    const expected: [SourceConnectorProvider, string, "hex" | "base64"][] = [
      ["skio", SKIO_SIGNATURE_HEADER, "hex"], ["loop_subscriptions", LOOP_SIGNATURE_HEADER, "base64"], ["okendo", OKENDO_SIGNATURE_HEADER, "hex"],
      ["yotpo", YOTPO_SIGNATURE_HEADER, "base64"], ["smile_loyalty", SMILE_SIGNATURE_HEADER, "hex"], ["meta_lead_ads", META_SIGNATURE_HEADER, "hex"],
      ["tiktok_lead_ads", TIKTOK_SIGNATURE_HEADER, "hex"],
    ];
    for (const [provider, headerName, encoding] of expected) {
      const spec = getSourceConnectorSpec(provider);
      assert.ok(spec, provider);
      SourceConnectorSpecSchema.parse(spec);
      assert.deepEqual(spec.signature.headers, [headerName]);
      assert.equal(spec.signature.encoding, encoding);
      assert.equal(headerName, headerName.toLowerCase());
    }
    assert.equal(LOOP_SIGNATURE_HEADER, "x-loop-signature");
    assert.equal(META_SIGNATURE_HEADER, "x-hub-signature-256");
    assert.deepEqual(getSourceConnectorSpec("meta_lead_ads")?.consent, ["email_marketing", "sms_marketing"]);
    assert.deepEqual(getSourceConnectorSpec("tiktok_lead_ads")?.consent, ["email_marketing", "sms_marketing"]);
  });
});

// The five envelope connectors share one verifier, so each runs the same signature cases.
const ENVELOPES: [SourceConnectorProvider, string, "hex" | "base64"][] = [
  ["skio", SKIO_SIGNATURE_HEADER, "hex"], ["loop_subscriptions", LOOP_SIGNATURE_HEADER, "base64"], ["okendo", OKENDO_SIGNATURE_HEADER, "hex"],
  ["yotpo", YOTPO_SIGNATURE_HEADER, "base64"], ["smile_loyalty", SMILE_SIGNATURE_HEADER, "hex"],
];
for (const [provider, headerName, enc] of ENVELOPES) {
  describe(`${provider} signature`, () => {
    const body = JSON.stringify({ id: "evt_1", type: "x.y", created_at: ISO(10), data: { amount: "1200" } });
    const verify = (headers: Record<string, string>, raw = body, secret = SECRET, now = NOW) => verifyConnectorWebhook(provider, { secret, headers, rawBody: raw, now });
    const sign = (raw = body, secret = SECRET) => ({ [headerName]: hmac(raw, enc, secret) });

    it("accepts a valid signature, in any header case, and reports the signed time", () => {
      assert.deepEqual(verify(sign()), { ok: true, signedAt: ISO(10) });
      assert.equal(verify({ [headerName.toUpperCase()]: hmac(body, enc) }).ok, true);
      assert.equal(verifyConnectorWebhook(provider, { secret: SECRET, headers: new Headers(sign()), rawBody: new TextEncoder().encode(body), now: NOW }).ok, true);
    });
    it("rejects a tampered body, a wrong secret, a missing header, a malformed header and a missing secret", () => {
      assert.deepEqual(verify(sign(), body.replace("1200", "9900")), { ok: false, reason: "signature_mismatch" });
      assert.deepEqual(verify(sign(body, "other-secret")), { ok: false, reason: "signature_mismatch" });
      assert.deepEqual(verify({}), { ok: false, reason: "missing_signature" });
      assert.deepEqual(verify({ [headerName]: "not-a-signature" }), { ok: false, reason: "malformed_signature" });
      assert.deepEqual(verify({ [headerName]: hmac(body, enc === "hex" ? "base64" : "hex") }), { ok: false, reason: "malformed_signature" });
      assert.deepEqual(verify(sign(), body, ""), { ok: false, reason: "missing_secret" });
    });
    it("rejects a stale or future signed time, a missing time and a body that is not an object", () => {
      const at = (secAgo: number) => JSON.stringify({ id: "e", type: "x", created_at: ISO(secAgo) });
      assert.equal(verify(sign(at(299)), at(299)).ok, true);
      assert.deepEqual(verify(sign(at(301)), at(301)), { ok: false, reason: "stale_timestamp" });
      assert.deepEqual(verify(sign(at(-301)), at(-301)), { ok: false, reason: "stale_timestamp" });
      const noTime = JSON.stringify({ id: "e", type: "x" });
      assert.deepEqual(verify(sign(noTime), noTime), { ok: false, reason: "missing_timestamp" });
      assert.deepEqual(verify(sign("[1]"), "[1]"), { ok: false, reason: "invalid_payload" });
      assert.deepEqual(verify(sign("not json"), "not json"), { ok: false, reason: "invalid_payload" });
    });
    it("reads a unix-seconds or unix-millisecond time", () => {
      for (const t of [NOW_SEC - 5, (NOW_SEC - 5) * 1000]) {
        const b = JSON.stringify({ id: "e", type: "x", timestamp: t });
        assert.deepEqual(verify(sign(b), b), { ok: true, signedAt: ISO(5) });
      }
    });
  });
}

describe("skio mapping", () => {
  const map = (payload: unknown) => mapConnectorWebhook("skio", { payload });
  const sub = (over: Record<string, unknown> = {}) => ({ id: "sub_1", status: "ACTIVE", currencyCode: "USD", total: "29.99", interval: "MONTH", intervalCount: 1, customer: ADA, ...over });
  const delivery = (type: string, data: unknown, id = "evt_1") => ({ id, type, createdAt: ISO(10), data });

  it("maps a created subscription, once per subscription, money in minor units, identity only in traits", () => {
    const e = only(map(delivery("subscription.created", { subscription: sub({ createdAt: ISO(60) }) })));
    assert.deepEqual(e, {
      provider: "skio", eventKey: "subscription_created:sub_1", eventName: "subscription_created", type: "track", occurredAt: ISO(60), cursorAt: ISO(60), userId: "cus_1",
      traits: ADA_TRAITS,
      properties: { subscription_id: "sub_1", customer_id: "cus_1", status: "ACTIVE", interval: "MONTH", interval_count: 1, currency: "USD", value_minor: 2999 },
    });
    assertClean(e);
    // A redelivery under a new delivery id is the same fact.
    assert.equal(only(map(delivery("subscription.created", { subscription: sub() }, "evt_other"))).eventKey, e.eventKey);
  });

  it("maps paused, cancelled and reactivated, keyed by delivery id so a repeat is a new event", () => {
    const paused = only(map(delivery("subscription.paused", { subscription: sub({ status: "PAUSED", pausedAt: ISO(30) }) }, "evt_p")));
    assert.equal(paused.eventName, "subscription_paused");
    assert.equal(paused.eventKey, "subscription_paused:evt_p");
    assert.equal(paused.occurredAt, ISO(30));
    assert.equal(paused.properties.status, "PAUSED");
    assert.notEqual(only(map(delivery("subscription.paused", { subscription: sub() }, "evt_p2"))).eventKey, paused.eventKey);

    for (const topic of ["subscription.cancelled", "subscription.canceled", "SUBSCRIPTION_CANCELLED"]) {
      const cancelled = only(map(delivery(topic, { subscription: sub({ status: "CANCELLED", cancelledAt: ISO(20), cancellationReason: "Too expensive" }) }, "evt_c")));
      assert.equal(cancelled.eventName, "subscription_cancelled", topic);
      assert.equal(cancelled.occurredAt, ISO(20));
      assert.equal(cancelled.properties.reason, "Too expensive");
    }
    const back = only(map(delivery("subscription.reactivated", { subscription: sub({ reactivatedAt: ISO(5) }) }, "evt_r")));
    assert.deepEqual([back.eventName, back.eventKey, back.occurredAt], ["subscription_reactivated", "subscription_reactivated:evt_r", ISO(5)]);
    assert.equal(only(map(delivery("subscription.resumed", { subscription: sub() }, "evt_r"))).eventName, "subscription_reactivated");
  });

  it("without a delivery id, keys by subscription and time", () => {
    const { id: _id, ...noId } = delivery("subscription.paused", { subscription: sub() });
    assert.equal(only(map(noId)).eventKey, `subscription_paused:sub_1:${ISO(10)}`);
  });

  it("maps a successful billing attempt once per attempt and a failed one with its code", () => {
    const data = (over: Record<string, unknown>) => ({ billingAttempt: { id: "ba_1", subscriptionId: "sub_1", orderId: 1001, total: "29.99", currencyCode: "USD", ...over }, subscription: sub() });
    const ok = only(map(delivery("billing.succeeded", data({ processedAt: ISO(15) }), "evt_b1")));
    assert.deepEqual(ok, {
      provider: "skio", eventKey: "subscription_charge_succeeded:ba_1", eventName: "subscription_charge_succeeded", type: "track", occurredAt: ISO(15), cursorAt: ISO(15), userId: "cus_1",
      traits: ADA_TRAITS,
      properties: { charge_id: "ba_1", subscription_id: "sub_1", customer_id: "cus_1", order_id: "1001", currency: "USD", value_minor: 2999 },
    });
    assert.equal(only(map(delivery("billing.succeeded", data({}), "evt_b2"))).eventKey, ok.eventKey, "the same attempt under another delivery id");

    const failed = only(map(delivery("billing.failed", data({ id: "ba_2", errorCode: "card_declined", attempt: 2, errorMessage: "Card ending 4242 declined for Ada" }), "evt_b3")));
    assert.equal(failed.eventName, "subscription_charge_failed");
    assert.equal(failed.eventKey, "subscription_charge_failed:evt_b3");
    assert.deepEqual(failed.properties, { charge_id: "ba_2", subscription_id: "sub_1", customer_id: "cus_1", order_id: "1001", currency: "USD", value_minor: 2999, attempt: 2, failure_code: "card_declined" });
    assert.ok(!JSON.stringify(failed).includes("4242"), "the vendor's message is never copied");
  });

  it("reads zero-decimal currencies and integer minor-unit fields, and refuses a success with no total", () => {
    const yen = only(map(delivery("billing.succeeded", { billingAttempt: { id: "ba_3", subscriptionId: "sub_1", total: "3000", currencyCode: "JPY" } })));
    assert.equal(yen.properties.value_minor, 3000);
    const cents = only(map(delivery("billing.succeeded", { billingAttempt: { id: "ba_4", subscriptionId: "sub_1", amountCents: 1250, currencyCode: "USD" } })));
    assert.equal(cents.properties.value_minor, 1250);
    assert.match(ignoredOnly(map(delivery("billing.succeeded", { billingAttempt: { id: "ba_5", subscriptionId: "sub_1" } }))), /^invalid:/);
  });

  it("ignores unknown topics and unmappable records, and refuses a body that is not an event", () => {
    assert.match(ignoredOnly(map(delivery("customer.deleted", {}))), /unsupported topic customer\.deleted/);
    assert.match(ignoredOnly(map(delivery("subscription.created", { subscription: {} }))), /needs a subscription id/);
    assert.equal(map([]).ok, false);
    assert.equal(map({ id: "x", createdAt: ISO(1) }).ok, false, "no topic");
    assert.match(ignoredOnly(map({ id: "x", type: "subscription.created", data: { subscription: sub() } })), /needs a time/);
  });
});

describe("loop_subscriptions mapping", () => {
  const map = (payload: unknown) => mapConnectorWebhook("loop_subscriptions", { payload });
  const delivery = (topic: string, data: unknown, id = "ev_1") => ({ id, topic, createdAt: ISO(10), data });
  const sub = { id: "loop_1", status: "ACTIVE", currency: "EUR", price: "12.50", billingInterval: "WEEK", billingIntervalCount: 2, customer: ADA };

  it("maps the lifecycle, accepting slash topics", () => {
    const created = only(map(delivery("subscription/created", { subscription: sub })));
    assert.deepEqual(created, {
      provider: "loop_subscriptions", eventKey: "subscription_created:loop_1", eventName: "subscription_created", type: "track", occurredAt: ISO(10), cursorAt: ISO(10),
      userId: "cus_1", traits: ADA_TRAITS,
      properties: { subscription_id: "loop_1", customer_id: "cus_1", status: "ACTIVE", interval: "WEEK", interval_count: 2, currency: "EUR", value_minor: 1250 },
    });
    const names = Object.fromEntries(["updated", "paused", "cancelled", "canceled", "reactivated", "activated"].map((t) => [t, only(map(delivery(`subscription/${t}`, { subscription: sub }, `ev_${t}`))).eventName]));
    assert.deepEqual(names, {
      updated: "subscription_updated", paused: "subscription_paused", cancelled: "subscription_cancelled", canceled: "subscription_cancelled",
      reactivated: "subscription_reactivated", activated: "subscription_reactivated",
    });
  });

  it("maps an order and its charge", () => {
    const order = only(map(delivery("order/created", { order: { id: "ord_9", subscriptionId: "loop_1", total: "15.00", currency: "EUR", shopifyOrderId: 5550001 }, customer: ADA })));
    assert.deepEqual(order, {
      provider: "loop_subscriptions", eventKey: "subscription_order_created:ord_9", eventName: "subscription_order_created", type: "track", occurredAt: ISO(10), cursorAt: ISO(10),
      userId: "cus_1", traits: ADA_TRAITS,
      properties: { charge_id: "ord_9", subscription_id: "loop_1", customer_id: "cus_1", order_id: "5550001", currency: "EUR", value_minor: 1500 },
    });
    const paid = only(map(delivery("charge/succeeded", { charge: { id: "ch_1", subscriptionId: "loop_1", total: "15.00", currency: "EUR" } })));
    assert.equal(paid.eventKey, "subscription_charge_succeeded:ch_1");
    const failed = only(map(delivery("charge/failed", { charge: { id: "ch_2", subscriptionId: "loop_1", failureCode: "insufficient_funds" } }, "ev_f")));
    assert.deepEqual(failed.properties, { charge_id: "ch_2", subscription_id: "loop_1", failure_code: "insufficient_funds" });
    assert.equal(failed.eventKey, "subscription_charge_failed:ev_f");
  });
});

describe("okendo mapping", () => {
  const map = (payload: unknown) => mapConnectorWebhook("okendo", { payload });
  const review = (over: Record<string, unknown> = {}) => ({
    id: "rev_1", rating: 5, status: "pending", productId: "prod_7", verifiedBuyer: true, title: "Best serum ever", body: "Ada Lovelace swears by it", createdAt: ISO(120),
    media: [{ url: "a" }, { url: "b" }], attributes: { skin: "dry", age: "30s" }, reviewer: { email: EMAIL, firstName: "Ada", lastName: "Lovelace" }, ...over,
  });
  const delivery = (type: string, r: unknown, id = "ok_1") => ({ id, type, createdAt: ISO(10), data: { review: r } });

  it("maps a created review with counts for UGC and attributes, and none of the text", () => {
    const e = only(map(delivery("review.created", review())));
    assert.deepEqual(e, {
      provider: "okendo", eventKey: "review_created:rev_1", eventName: "review_created", type: "track", occurredAt: ISO(120), cursorAt: ISO(120), userId: undefined,
      traits: { email: EMAIL, first_name: "Ada", last_name: "Lovelace" },
      properties: { review_id: "rev_1", product_id: "prod_7", rating: 5, status: "pending", verified_buyer: true, media_count: 2, has_media: true, attribute_count: 2 },
    });
    assertClean(e);
    assert.ok(!JSON.stringify(e).includes("serum") && !JSON.stringify(e).includes("swears"));
  });

  it("maps published once per review, rating changes and attribute changes per delivery", () => {
    const published = only(map(delivery("review.published", review({ status: "published", publishedAt: ISO(40) }), "ok_2")));
    assert.deepEqual([published.eventName, published.eventKey, published.occurredAt], ["review_published", "review_published:rev_1", ISO(40)]);
    assert.equal(only(map(delivery("review.published", review(), "ok_3"))).eventKey, published.eventKey);

    const rating = only(map(delivery("review.rating_updated", review({ rating: 4, previousRating: 2, updatedAt: ISO(5) }), "ok_4")));
    assert.deepEqual([rating.eventName, rating.eventKey, rating.occurredAt, rating.properties.rating, rating.properties.previous_rating], ["review_rating_updated", "review_rating_updated:ok_4", ISO(5), 4, 2]);
    assert.match(ignoredOnly(map(delivery("review.rating_updated", review({ rating: 9 })))), /rating from 0 to 5/);

    const attrs = only(map(delivery("review.ugc.updated", review({ media: [{}], attributes: [] }), "ok_5")));
    assert.equal(attrs.eventName, "review_attributes_updated");
    assert.deepEqual([attrs.properties.media_count, attrs.properties.attribute_count], [1, 0]);
  });

  it("ignores other topics and reviews without an id", () => {
    assert.match(ignoredOnly(map(delivery("review.deleted", review()))), /unsupported topic/);
    assert.match(ignoredOnly(map(delivery("review.created", review({ id: undefined })))), /needs a review id/);
  });
});

describe("yotpo mapping", () => {
  const map = (payload: unknown) => mapConnectorWebhook("yotpo", { payload });
  const member = { id: "y_1", email: EMAIL, firstName: "Ada", lastName: "Lovelace" };
  const delivery = (topic: string, data: unknown, id = "yo_1") => ({ id, topic, timestamp: NOW_SEC - 10, data });

  it("maps reviews", () => {
    const e = only(map(delivery("review_created", { review: { id: 77, rating: 4, productId: "p_1", reviewer: { email: EMAIL }, createdAt: ISO(50) } })));
    assert.deepEqual(e, {
      provider: "yotpo", eventKey: "review_created:77", eventName: "review_created", type: "track", occurredAt: ISO(50), cursorAt: ISO(50), userId: undefined,
      traits: { email: EMAIL }, properties: { review_id: "77", product_id: "p_1", rating: 4 },
    });
    assert.equal(only(map(delivery("review.published", { review: { id: 77 } }))).eventKey, "review_published:77");
  });

  it("maps points earned, redeemed and tier changes", () => {
    const earned = only(map(delivery("points.earned", { customer: member, pointsTransaction: { id: "pt_1", points: 100, actionType: "purchase", pointsBalance: 450, createdAt: ISO(20) } })));
    assert.deepEqual(earned, {
      provider: "yotpo", eventKey: "loyalty_points_earned:pt_1", eventName: "loyalty_points_earned", type: "track", occurredAt: ISO(20), cursorAt: ISO(20), userId: "y_1",
      traits: { email: EMAIL, first_name: "Ada", last_name: "Lovelace" },
      properties: { transaction_id: "pt_1", member_id: "y_1", points: 100, points_balance: 450, action: "purchase" },
    });
    assertClean(earned);

    const redeemed = only(map(delivery("redemption.created", { customer: member, redemption: { id: "rd_1", pointsAmount: -500, rewardId: "rw_1", discountAmount: "5.00", currency: "USD" } })));
    assert.equal(redeemed.eventName, "loyalty_points_redeemed");
    assert.deepEqual(redeemed.properties, { transaction_id: "rd_1", member_id: "y_1", points: 500, reward_id: "rw_1", currency: "USD", value_minor: 500 });

    const tier = only(map(delivery("vip.tier.changed", { customer: member, tier: { name: "Gold" }, previousTier: "Silver" }, "yo_t")));
    assert.deepEqual([tier.eventName, tier.eventKey, tier.properties], ["loyalty_tier_changed", "loyalty_tier_changed:yo_t", { member_id: "y_1", tier: "Gold", previous_tier: "Silver" }]);
  });

  it("ignores a points event with no amount and a tier change with no member", () => {
    assert.match(ignoredOnly(map(delivery("points.earned", { customer: member, pointsTransaction: { id: "pt_2" } }))), /non-zero points/);
    assert.match(ignoredOnly(map(delivery("tier.changed", { tier: "Gold" }))), /needs a member id/);
  });
});

describe("smile_loyalty mapping", () => {
  const map = (payload: unknown) => mapConnectorWebhook("smile_loyalty", { payload });
  const member = { id: "s_1", email: EMAIL };
  const delivery = (topic: string, data: unknown, id = "sm_1") => ({ id, event: topic, occurred_at: ISO(10), data });

  it("maps points and VIP tier changes", () => {
    const earned = only(map(delivery("points.earned", { customer: member, points_transaction: { id: 9001, points_change: 250, reason: "Order placed", points_balance: 1000 } })));
    assert.deepEqual(earned, {
      provider: "smile_loyalty", eventKey: "loyalty_points_earned:9001", eventName: "loyalty_points_earned", type: "track", occurredAt: ISO(10), cursorAt: ISO(10), userId: "s_1",
      traits: { email: EMAIL }, properties: { transaction_id: "9001", member_id: "s_1", points: 250, points_balance: 1000, action: "Order placed" },
    });
    const spent = only(map(delivery("reward_fulfillment.created", { customer: member, redemption: { id: "ful_1", points_spent: 300, reward_id: "r_5" } }, "sm_2")));
    assert.deepEqual([spent.eventName, spent.eventKey, spent.properties.points], ["loyalty_points_redeemed", "loyalty_points_redeemed:ful_1", 300]);
    const tier = only(map(delivery("vip_tier.changed", { customer: member, vip_tier: "Gold", previous_tier: { name: "Silver" } }, "sm_3")));
    assert.deepEqual(tier.properties, { member_id: "s_1", tier: "Gold", previous_tier: "Silver" });
  });

  it("maps referrals, once per referral", () => {
    const referral = { id: "ref_1", status: "completed", referrer: { id: "s_1", email: EMAIL }, referred: { id: "s_2" }, completedAt: ISO(30) };
    const done = only(map(delivery("referral.completed", { referral }, "sm_4")));
    assert.deepEqual(done, {
      provider: "smile_loyalty", eventKey: "referral_completed:ref_1", eventName: "referral_completed", type: "track", occurredAt: ISO(30), cursorAt: ISO(30), userId: "s_1",
      traits: { email: EMAIL }, properties: { referral_id: "ref_1", status: "completed", referrer_id: "s_1", referred_customer_id: "s_2" },
    });
    assert.equal(only(map(delivery("referral.completed", { referral }, "sm_5"))).eventKey, done.eventKey);
    assert.equal(only(map(delivery("referral.created", { referral: { ...referral, status: "pending" } }, "sm_6"))).eventKey, "referral_created:ref_1");
  });
});

// Lead ads

const metaSign = (body: string, secret = SECRET) => `sha256=${hmac(body, "hex", secret)}`;
const metaBody = (over: { fieldData?: unknown; extraChanges?: unknown[]; createdTime?: unknown } = {}) => JSON.stringify({
  object: "page",
  entry: [{
    id: "page_1", time: NOW_SEC - 10,
    changes: [
      {
        field: "leadgen",
        value: {
          leadgen_id: "444", form_id: "F1", page_id: "P1", ad_id: "A1", adgroup_id: "G1", created_time: over.createdTime ?? NOW_SEC - 20,
          ...(over.fieldData === undefined ? {} : { field_data: over.fieldData }),
        },
      },
      ...(over.extraChanges ?? []),
    ],
  }],
});
const field = (name: string, ...values: string[]) => ({ name, values });

describe("meta_lead_ads signature", () => {
  const body = metaBody();
  const verify = (headers: Record<string, string>, raw = body, secret = SECRET) => verifyConnectorWebhook("meta_lead_ads", { secret, headers, rawBody: raw, now: NOW });

  it("accepts sha256=<hex of the raw body> and reports the first entry time", () => {
    assert.deepEqual(verify({ "X-Hub-Signature-256": metaSign(body) }), { ok: true, signedAt: ISO(10) });
  });
  it("uses the part before :: as the app secret", () => {
    assert.equal(verify({ [META_SIGNATURE_HEADER]: metaSign(body, "app_secret_value") }, body, "app_secret_value::verify_token_value").ok, true);
    assert.equal(verify({ [META_SIGNATURE_HEADER]: metaSign(body, "app_secret_value::verify_token_value") }, body, "app_secret_value::verify_token_value").ok, false);
  });
  it("rejects tampered, unsigned, malformed, unprefixed and wrong-secret deliveries", () => {
    assert.deepEqual(verify({ [META_SIGNATURE_HEADER]: metaSign(body) }, body.replace("444", "445")), { ok: false, reason: "signature_mismatch" });
    assert.deepEqual(verify({ [META_SIGNATURE_HEADER]: metaSign(body, "other") }), { ok: false, reason: "signature_mismatch" });
    assert.deepEqual(verify({}), { ok: false, reason: "missing_signature" });
    assert.deepEqual(verify({ [META_SIGNATURE_HEADER]: hmac(body, "hex") }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ [META_SIGNATURE_HEADER]: "sha256=abc" }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ [META_SIGNATURE_HEADER]: `sha1=${hmac(body, "hex")}` }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ [META_SIGNATURE_HEADER]: metaSign(body) }, body, ""), { ok: false, reason: "missing_secret" });
    assert.deepEqual(verify({ [META_SIGNATURE_HEADER]: metaSign("[]") }, "[]"), { ok: false, reason: "invalid_payload" });
    assert.deepEqual(verify({ [META_SIGNATURE_HEADER]: metaSign("{}") }, "{}"), { ok: false, reason: "invalid_payload" });
  });
  it("has no signed time to enforce, so an old delivery verifies and its event id absorbs the replay", () => {
    const old = JSON.stringify({ object: "page", entry: [{ id: "p", time: NOW_SEC - 86_400, changes: [] }] });
    assert.deepEqual(verify({ [META_SIGNATURE_HEADER]: metaSign(old) }, old), { ok: true, signedAt: ISO(86_400) });
    const noTime = JSON.stringify({ object: "page", entry: [{ id: "p", changes: [] }] });
    assert.deepEqual(verify({ [META_SIGNATURE_HEADER]: metaSign(noTime) }, noTime), { ok: true, signedAt: NOW.toISOString() });
  });
});

describe("meta_lead_ads handshake", () => {
  const hs = (over: Partial<Parameters<typeof verifyMetaLeadAdsHandshake>[0]> = {}) =>
    verifyMetaLeadAdsHandshake({ secret: "app_secret_value::verify_token_value", mode: "subscribe", verifyToken: "verify_token_value", challenge: "1158201444", ...over });

  it("echoes the challenge for subscribe with the configured token", () => {
    assert.deepEqual(hs(), { ok: true, challenge: "1158201444" });
    assert.deepEqual(hs({ secret: "single_secret_value", verifyToken: "single_secret_value" }), { ok: true, challenge: "1158201444" });
  });
  it("refuses a wrong token, the app secret when a separate token is set, a wrong mode, a missing or markup challenge, and no secret", () => {
    assert.deepEqual(hs({ verifyToken: "wrong" }), { ok: false, reason: "bad_token" });
    assert.deepEqual(hs({ verifyToken: undefined }), { ok: false, reason: "bad_token" });
    assert.deepEqual(hs({ verifyToken: "app_secret_value" }), { ok: false, reason: "bad_token" });
    assert.deepEqual(hs({ mode: "unsubscribe" }), { ok: false, reason: "bad_mode" });
    assert.deepEqual(hs({ mode: undefined }), { ok: false, reason: "bad_mode" });
    assert.deepEqual(hs({ challenge: undefined }), { ok: false, reason: "bad_challenge" });
    assert.deepEqual(hs({ challenge: "<script>alert(1)</script>" }), { ok: false, reason: "bad_challenge" });
    assert.deepEqual(hs({ secret: "" }), { ok: false, reason: "missing_secret" });
  });
});

describe("meta_lead_ads mapping", () => {
  const map = (payload: unknown) => mapConnectorWebhook("meta_lead_ads", { payload: typeof payload === "string" ? JSON.parse(payload) : payload });

  it("maps a lead with its answers: identity in traits, explicit opt-in as consent", () => {
    const e = only(map(metaBody({ fieldData: [field("email", EMAIL), field("phone_number", PHONE), field("full_name", "Ada Lovelace"), field("email_marketing_consent", "Yes"), field("favorite_color", "teal")] })));
    assert.deepEqual(e, {
      provider: "meta_lead_ads", eventKey: "lead:444", eventName: "lead_submitted", type: "track", occurredAt: ISO(20), cursorAt: ISO(20),
      traits: ADA_TRAITS, consent: { email_marketing: "subscribed" }, requiresOptIn: true,
      properties: { leadgen_id: "444", form_id: "F1", page_id: "P1", ad_id: "A1", adgroup_id: "G1", created_time: ISO(20), answer_count: 5, email_marketing_consent: "subscribed" },
    });
    assertClean(e);
    assert.ok(!JSON.stringify(e).includes("teal"), "free-text answers are not copied");
  });

  it("maps a lead without answers (the webhook carries ids only) and grants no marketing", () => {
    const e = only(map(metaBody()));
    assert.deepEqual(e.traits, {});
    assert.deepEqual(e.consent, {});
    assert.equal(e.requiresOptIn, true);
    assert.deepEqual(e.properties, { leadgen_id: "444", form_id: "F1", page_id: "P1", ad_id: "A1", adgroup_id: "G1", created_time: ISO(20) });
  });

  it("captures marketing consent only from an explicit opt-in field", () => {
    const consent = (...fields: ReturnType<typeof field>[]) => only(map(metaBody({ fieldData: fields }))).consent;
    assert.deepEqual(consent(field("email", EMAIL)), {}, "an email address is not consent");
    assert.deepEqual(consent(field("email", EMAIL), field("phone_number", PHONE)), {});
    assert.deepEqual(consent(field("marketing_opt_in", "true")), { email_marketing: "subscribed" });
    assert.deepEqual(consent(field("I agree to receive marketing emails", "checked")), { email_marketing: "subscribed" });
    assert.deepEqual(consent(field("sms_consent", "yes")), { sms_marketing: "subscribed" }, "SMS needs its own field");
    assert.deepEqual(consent(field("email_updates", "yes"), field("sms_opt_in", "yes")), { email_marketing: "subscribed", sms_marketing: "subscribed" });
    assert.deepEqual(consent(field("marketing_opt_in", "no")), { email_marketing: "unsubscribed" });
    assert.deepEqual(consent(field("marketing_opt_in", "yes"), field("newsletter", "no")), { email_marketing: "unsubscribed" }, "a no beats a yes");
    assert.deepEqual(consent(field("marketing_opt_in", "maybe")), {}, "an unreadable answer grants nothing");
    assert.deepEqual(consent(field("marketing_budget", "5000")), {});
  });

  it("maps every leadgen change, ignoring other fields and unreadable changes by position", () => {
    const second = { field: "leadgen", value: { leadgen_id: "445", created_time: NOW_SEC - 5 } };
    const result = map(metaBody({ extraChanges: [{ field: "feed", value: { item: "post" } }, "junk", { field: "leadgen", value: {} }, second] }));
    assert.ok(result.ok);
    assert.deepEqual(result.events.map((e) => e.eventKey), ["lead:444", "lead:445"]);
    assert.deepEqual(result.ignored.map((i) => i.index), [1, 2, 3]);
    assert.match(result.ignored[0]!.reason, /unsupported field feed/);
    assert.match(result.ignored[2]!.reason, /needs a leadgen_id/);
    assert.deepEqual(only(map({ entry: [{ id: "p", time: NOW_SEC - 7, changes: [{ field: "leadgen", value: { leadgen_id: 9 } }] }] })).occurredAt, ISO(7), "falls back to the entry time");
  });

  it("keys the lead by its leadgen id, so a redelivery is the same event", () => {
    assert.equal(only(map(metaBody())).eventKey, only(map(metaBody({ createdTime: NOW_SEC - 1 }))).eventKey);
  });

  it("refuses a body with no entry list", () => {
    assert.equal(map({ object: "page" }).ok, false);
    assert.equal(map([]).ok, false);
  });
});

describe("tiktok_lead_ads signature", () => {
  const body = JSON.stringify({ event: "lead.created", data: { lead_id: "tt_1", create_time: NOW_SEC - 10 } });
  const header = (raw = body, t = NOW_SEC, secret = SECRET) => `t=${t},s=${hmac(`${t}.${raw}`, "hex", secret)}`;
  const verify = (headers: Record<string, string>, raw = body, secret = SECRET) => verifyConnectorWebhook("tiktok_lead_ads", { secret, headers, rawBody: raw, now: NOW });

  it("accepts t=<unix>,s=<hex of t.body> and reports the signed time", () => {
    assert.deepEqual(verify({ "Tiktok-Signature": header() }), { ok: true, signedAt: NOW.toISOString() });
    assert.equal(verify({ [TIKTOK_SIGNATURE_HEADER]: header(body, NOW_SEC - 300) }).ok, true);
  });
  it("accepts one valid s among several during a secret roll", () => {
    const valid = header().split(",")[1]!;
    assert.equal(verify({ [TIKTOK_SIGNATURE_HEADER]: `t=${NOW_SEC},s=${"0".repeat(64)},${valid}` }).ok, true);
  });
  it("rejects tampered, stale, future, missing, malformed and wrong-secret deliveries", () => {
    assert.deepEqual(verify({ [TIKTOK_SIGNATURE_HEADER]: header() }, body.replace("tt_1", "tt_2")), { ok: false, reason: "signature_mismatch" });
    assert.deepEqual(verify({ [TIKTOK_SIGNATURE_HEADER]: header(body, NOW_SEC - 301) }), { ok: false, reason: "stale_timestamp" });
    assert.deepEqual(verify({ [TIKTOK_SIGNATURE_HEADER]: header(body, NOW_SEC + 301) }), { ok: false, reason: "stale_timestamp" });
    assert.deepEqual(verify({}), { ok: false, reason: "missing_signature" });
    assert.deepEqual(verify({ [TIKTOK_SIGNATURE_HEADER]: `s=${"a".repeat(64)}` }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ [TIKTOK_SIGNATURE_HEADER]: `t=${NOW_SEC},t=${NOW_SEC},s=${"a".repeat(64)}` }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ [TIKTOK_SIGNATURE_HEADER]: `t=${NOW_SEC}` }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ [TIKTOK_SIGNATURE_HEADER]: `t=${NOW_SEC},s=zz` }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ [TIKTOK_SIGNATURE_HEADER]: header(body, NOW_SEC, "other") }), { ok: false, reason: "signature_mismatch" });
    assert.deepEqual(verify({ [TIKTOK_SIGNATURE_HEADER]: header() }, body, ""), { ok: false, reason: "missing_secret" });
    // The time is bound to the signature: a fresh t on an old signature fails.
    const old = header(body, NOW_SEC - 1000).split(",")[1]!;
    assert.deepEqual(verify({ [TIKTOK_SIGNATURE_HEADER]: `t=${NOW_SEC},${old}` }), { ok: false, reason: "signature_mismatch" });
  });
});

describe("tiktok_lead_ads mapping", () => {
  const map = (payload: unknown) => mapConnectorWebhook("tiktok_lead_ads", { payload });
  const lead = (over: Record<string, unknown> = {}) => ({
    lead_id: "tt_1", form_id: "f1", advertiser_id: "adv_1", campaign_id: "c1", adgroup_id: "ag1", ad_id: "ad1", create_time: NOW_SEC - 20, ...over,
  });
  const delivery = (data: unknown) => ({ event: "lead.created", data });

  it("maps an instant-form lead, matching the stable field type before its label", () => {
    const e = only(map(delivery(lead({
      questions: [
        { type: "EMAIL", name: "What is your email?", value: EMAIL }, { type: "PHONE_NUMBER", value: PHONE }, { type: "FULL_NAME", value: "Ada Lovelace" },
        { name: "SMS marketing opt in", value: "Yes" }, { name: "Favourite colour", value: "teal" },
      ],
    }))));
    assert.deepEqual(e, {
      provider: "tiktok_lead_ads", eventKey: "lead:tt_1", eventName: "lead_submitted", type: "track", occurredAt: ISO(20), cursorAt: ISO(20),
      traits: { email: EMAIL, phone: PHONE, first_name: "Ada", last_name: "Lovelace" },
      consent: { sms_marketing: "subscribed" }, requiresOptIn: true,
      properties: {
        lead_id: "tt_1", form_id: "f1", advertiser_id: "adv_1", campaign_id: "c1", adgroup_id: "ag1", ad_id: "ad1", created_time: ISO(20), answer_count: 5, sms_marketing_consent: "subscribed",
      },
    });
    assertClean(e);
    assert.ok(!JSON.stringify(e).includes("teal"));
  });

  it("reads answers sent as a map, and as ISO create times", () => {
    const e = only(map(delivery(lead({ create_time: ISO(30), fields: { email: EMAIL, marketing_consent: "true" } }))));
    assert.equal(e.occurredAt, ISO(30));
    assert.deepEqual(e.traits, { email: EMAIL });
    assert.deepEqual(e.consent, { email_marketing: "subscribed" });
  });

  it("grants no marketing without an explicit opt-in field, and records an explicit no", () => {
    assert.deepEqual(only(map(delivery(lead({ questions: [{ type: "EMAIL", value: EMAIL }] })))).consent, {});
    assert.deepEqual(only(map(delivery(lead()))).consent, {});
    assert.deepEqual(only(map(delivery(lead({ questions: [{ name: "email_opt_in", value: "No" }] })))).consent, { email_marketing: "unsubscribed" });
    assert.equal(only(map(delivery(lead()))).requiresOptIn, true);
  });

  it("keys by lead id, and accepts the lead as the body itself", () => {
    assert.equal(only(map(lead())).eventKey, "lead:tt_1");
    assert.equal(only(map(delivery(lead({ create_time: NOW_SEC - 2 })))).eventKey, "lead:tt_1");
  });

  it("ignores other events and unmappable leads, and refuses a body that is not an object", () => {
    assert.match(ignoredOnly(map({ event: "ad.updated", data: lead() })), /unsupported topic ad\.updated/);
    assert.match(ignoredOnly(map(delivery({ form_id: "f" }))), /needs a lead_id/);
    assert.match(ignoredOnly(map(delivery(lead({ create_time: undefined })))), /needs a create_time/);
    assert.equal(map([]).ok, false);
  });
});

describe("canonical events", () => {
  it("every mapped event of every new connector is a valid archway.event.v1 once given an id and a source", () => {
    const mapped: ConnectorMappedEvent[] = [
      only(mapConnectorWebhook("skio", { payload: { id: "e", type: "subscription.created", createdAt: ISO(5), data: { subscription: { id: "s", customer: ADA } } } })),
      only(mapConnectorWebhook("okendo", { payload: { id: "e", type: "review.created", createdAt: ISO(5), data: { review: { id: "r", rating: 5 } } } })),
      only(mapConnectorWebhook("meta_lead_ads", { payload: JSON.parse(metaBody({ fieldData: [field("email", EMAIL)] })) })),
    ];
    for (const e of mapped) {
      const parsed = parseEvent({
        event_id: `${e.provider}-${e.eventKey}`, event_name: e.eventName, type: e.type, source: "server", occurred_at: e.occurredAt,
        identity: { user_id: e.userId ? `${e.provider}:${e.userId}` : null }, traits: e.traits, properties: { ...e.properties, provider: e.provider },
      }, {});
      assert.ok(parsed.ok, JSON.stringify(parsed));
    }
  });
});
