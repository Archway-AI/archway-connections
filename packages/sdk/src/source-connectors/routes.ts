// Route builders for the envelope connectors, by domain: subscriptions (Skio, Loop), reviews (Okendo, Yotpo) and loyalty (Yotpo, Smile).
// Field names are read in snake_case and camelCase. Properties hold ids, statuses, counts and minor-unit money. Free text a person typed
// (review titles and bodies, attribute values, names) is never copied: counts only. Identity goes to `traits`.
import { count, currency, flag, id, identityOf, looseTime, minor, moneyFrom, object, pick, props, text } from "./internal.ts";
import type { Obj } from "./internal.ts";
import type { Built, Delivery, EnvelopeRoute } from "./envelope.ts";

/** The first of `keys` that holds an object, else the record itself. */
const subjectOf = (d: Delivery, ...keys: string[]): Obj => {
  for (const key of keys) {
    const found = object(d.data[key]);
    if (found) return found;
  }
  return d.data;
};
const when = (o: Obj, keys: readonly string[]): string | undefined => looseTime(pick(o, ...keys));
const smallInt = (v: unknown, max: number): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,9}$/.test(v.trim()) ? Number(v) : undefined;
  return n !== undefined && Number.isSafeInteger(n) && n >= 1 && n <= max ? n : undefined;
};

type Opts = { once?: boolean; at?: readonly string[] };

// Subscriptions

export function subscriptionRoute(topics: readonly string[], eventName: string, description: string, opts: Opts = {}): EnvelopeRoute {
  return {
    topics, eventName, description, once: opts.once,
    build: (d): Built | string => {
      const sub = subjectOf(d, "subscription");
      const subscriptionId = id(pick(sub, "id", "subscription_id", "subscriptionId"));
      if (!subscriptionId) return "invalid: subscription event needs a subscription id";
      const who = identityOf(object(sub.customer) ?? object(d.data.customer), sub);
      const code = currency(pick(sub, "currency", "currency_code", "currencyCode") ?? pick(d.data, "currency", "currency_code", "currencyCode"));
      const value = moneyFrom(sub, code, ["total", "total_price", "totalPrice", "price", "amount"], ["total_minor", "amount_cents", "amountCents", "price_cents", "priceCents"]);
      const cancelled = eventName === "subscription_cancelled";
      return {
        objectId: subscriptionId, occurredAt: opts.at && when(sub, opts.at), userId: who.userId, traits: who.traits,
        properties: props({
          subscription_id: subscriptionId, customer_id: who.userId, status: text(pick(sub, "status"), 64),
          interval: text(pick(sub, "interval", "interval_unit", "intervalUnit", "billing_interval", "billingInterval"), 32),
          interval_count: smallInt(pick(sub, "interval_count", "intervalCount", "billing_interval_count", "billingIntervalCount"), 1000),
          currency: value !== undefined ? code : undefined, value_minor: value,
          reason: cancelled ? text(pick(sub, "cancellation_reason", "cancellationReason", "cancel_reason", "cancelReason", "reason"), 256) : undefined,
        }),
      };
    },
  };
}

/** A billing attempt or order of a subscription. A failure carries the vendor's code, never its message. */
export function chargeRoute(topics: readonly string[], eventName: string, description: string, outcome: "succeeded" | "failed" | "created", opts: Opts = {}): EnvelopeRoute {
  return {
    topics, eventName, description, once: opts.once,
    build: (d): Built | string => {
      const charge = subjectOf(d, "billing_attempt", "billingAttempt", "charge", "order", "billing");
      const sub = object(d.data.subscription) ?? object(charge.subscription);
      const chargeId = id(pick(charge, "id", "charge_id", "chargeId", "billing_attempt_id", "billingAttemptId"));
      const subscriptionId = id(pick(charge, "subscription_id", "subscriptionId")) ?? id(pick(sub, "id", "subscription_id", "subscriptionId"));
      if (!chargeId && !subscriptionId) return "invalid: charge event needs a charge id or a subscription id";
      const who = identityOf(object(d.data.customer) ?? object(sub?.customer) ?? object(charge.customer), charge);
      const code = currency(pick(charge, "currency", "currency_code", "currencyCode") ?? pick(sub, "currency", "currency_code", "currencyCode"));
      const value = moneyFrom(charge, code, ["total", "total_price", "totalPrice", "amount"], ["total_minor", "amount_cents", "amountCents"]);
      if (outcome === "succeeded" && value === undefined) return "invalid: successful charge needs a total in a known currency";
      const attempt = smallInt(pick(charge, "attempt", "attempt_number", "attemptNumber"), 1000);
      return {
        // A once-per-charge route never falls back to the subscription id: that would key every charge of a subscription as one.
        objectId: chargeId ?? (opts.once ? undefined : subscriptionId), occurredAt: opts.at && when(charge, opts.at), userId: who.userId, traits: who.traits,
        properties: props({
          charge_id: chargeId, subscription_id: subscriptionId, customer_id: who.userId,
          order_id: id(pick(charge, "order_id", "orderId", "shopify_order_id", "shopifyOrderId")),
          currency: value !== undefined ? code : undefined, value_minor: value,
          attempt, failure_code: outcome === "failed" ? text(pick(charge, "error_code", "errorCode", "failure_code", "failureCode", "decline_code", "declineCode"), 128) : undefined,
        }),
      };
    },
  };
}

// Reviews

const mediaCount = (review: Obj): number | undefined => count(pick(review, "media", "photos", "images", "videos", "media_count", "mediaCount"));
const stars = (v: unknown): number | undefined => (typeof v === "number" && v >= 0 && v <= 5 ? v : undefined);

export function reviewRoute(topics: readonly string[], eventName: string, description: string, kind: "created" | "published" | "rating" | "attributes"): EnvelopeRoute {
  return {
    topics, eventName, description, once: kind === "created" || kind === "published",
    build: (d): Built | string => {
      const review = subjectOf(d, "review");
      const reviewId = id(pick(review, "id", "review_id", "reviewId"));
      if (!reviewId) return "invalid: review event needs a review id";
      const rating = pick(review, "rating", "score", "star_rating", "starRating", "stars");
      if (kind === "rating" && stars(rating) === undefined) return "invalid: rating event needs a rating from 0 to 5";
      const who = identityOf(object(review.reviewer) ?? object(review.customer) ?? object(review.author), review);
      const product = object(review.product);
      const attributes = count(pick(review, "attributes", "custom_attributes", "customAttributes", "product_attributes", "productAttributes"));
      const media = mediaCount(review);
      return {
        objectId: reviewId, userId: who.userId, traits: who.traits,
        occurredAt: when(review, kind === "published" ? ["published_at", "publishedAt", "date_published", "created_at", "createdAt"] : kind === "created" ? ["created_at", "createdAt", "date_created", "dateCreated"] : ["updated_at", "updatedAt"]),
        properties: props({
          review_id: reviewId, product_id: id(pick(review, "product_id", "productId", "external_product_id", "externalProductId")) ?? id(product?.id),
          rating: stars(rating),
          previous_rating: kind === "rating" ? stars(pick(review, "previous_rating", "previousRating", "old_rating", "oldRating")) : undefined,
          status: text(pick(review, "status", "state"), 32), verified_buyer: flag(pick(review, "verified_buyer", "verifiedBuyer", "is_verified_buyer", "isVerifiedBuyer")),
          media_count: media, has_media: media === undefined ? undefined : media > 0, attribute_count: attributes,
        }),
      };
    },
  };
}

// Loyalty

const tierName = (v: unknown): string | undefined => text(v, 64) ?? text(object(v)?.name, 64) ?? text(object(v)?.id, 64);
/** Points arrive signed or unsigned. The event name says the direction, so the property is a count. */
const pointsOf = (txn: Obj): number | undefined => {
  const raw = pick(txn, "points", "points_amount", "pointsAmount", "points_change", "pointsChange", "points_spent", "pointsSpent", "amount");
  const n = typeof raw === "string" && /^-?\d{1,12}$/.test(raw.trim()) ? Number(raw) : raw;
  return typeof n === "number" && Number.isSafeInteger(n) && n !== 0 ? Math.abs(n) : undefined;
};
const balanceOf = (m: Obj | undefined, txn: Obj): number | undefined => {
  const v = pick(txn, "points_balance", "pointsBalance", "balance") ?? pick(m, "points_balance", "pointsBalance", "balance");
  return minor(v) ? v : undefined;
};

export function loyaltyRoute(
  topics: readonly string[], eventName: string, description: string, kind: "earned" | "redeemed" | "tier" | "referral_created" | "referral_completed",
): EnvelopeRoute {
  return {
    topics, eventName, description, once: kind !== "tier",
    build: (d): Built | string => {
      if (kind === "referral_created" || kind === "referral_completed") {
        const referral = subjectOf(d, "referral");
        const referralId = id(pick(referral, "id", "referral_id", "referralId"));
        if (!referralId) return "invalid: referral event needs a referral id";
        const referrer = object(referral.referrer) ?? object(referral.advocate) ?? object(referral.customer);
        const referred = object(referral.referred) ?? object(referral.friend) ?? object(referral.referee);
        const who = identityOf(referrer, referral);
        return {
          objectId: referralId, userId: who.userId, traits: who.traits,
          occurredAt: when(referral, kind === "referral_completed" ? ["completed_at", "completedAt", "updated_at", "updatedAt"] : ["created_at", "createdAt"]),
          properties: props({
            referral_id: referralId, status: text(pick(referral, "status", "state"), 32),
            referrer_id: who.userId, referred_customer_id: id(pick(referred, "id", "external_id", "externalId")),
          }),
        };
      }
      // Without a member object `id` names the transaction or the tier change, not the person.
      const member = object(d.data.customer) ?? object(d.data.member) ?? object(d.data.user);
      const who = identityOf(member, d.data);
      if (kind === "tier") {
        const tier = tierName(pick(d.data, "tier", "vip_tier", "vipTier", "new_tier", "newTier") ?? pick(member, "tier", "vip_tier", "vipTier", "new_tier", "newTier"));
        if (!tier || !who.userId) return "invalid: tier change needs a member id and a tier";
        return {
          objectId: who.userId, userId: who.userId, traits: who.traits, occurredAt: when(d.data, ["changed_at", "changedAt", "updated_at", "updatedAt"]),
          properties: props({
            member_id: who.userId, tier,
            previous_tier: tierName(pick(d.data, "previous_tier", "previousTier", "old_tier", "oldTier", "from_tier", "fromTier") ?? pick(member, "previous_tier", "previousTier", "old_tier", "oldTier")),
          }),
        };
      }
      const txn = subjectOf(d, "points_transaction", "pointsTransaction", "transaction", "redemption", "point_redemption");
      const points = pointsOf(txn);
      if (points === undefined) return "invalid: points event needs a non-zero points amount";
      const txnId = id(pick(txn, "id", "transaction_id", "transactionId", "redemption_id", "redemptionId"));
      const code = currency(pick(txn, "currency", "currency_code", "currencyCode"));
      const discount = kind === "redeemed" ? moneyFrom(txn, code, ["discount_amount", "discountAmount", "reward_value", "rewardValue", "value"], ["discount_amount_cents", "discountAmountCents", "value_minor"]) : undefined;
      return {
        objectId: txnId, userId: who.userId, traits: who.traits, occurredAt: when(txn, ["created_at", "createdAt", "updated_at", "updatedAt"]),
        properties: props({
          transaction_id: txnId, member_id: who.userId, points, points_balance: balanceOf(member, txn),
          action: text(pick(txn, "action", "action_type", "actionType", "rule", "reason"), 64),
          reward_id: kind === "redeemed" ? id(pick(txn, "reward_id", "rewardId", "reward_definition_id")) : undefined,
          currency: discount !== undefined ? code : undefined, value_minor: discount,
        }),
      };
    },
  };
}
