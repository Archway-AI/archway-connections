import { createEnvelopeConnector } from "./envelope.ts";
import { loyaltyRoute, reviewRoute } from "./routes.ts";

/** ASSUMPTION: Yotpo sends `X-Yotpo-Hmac-Sha256`, the base64 HMAC-SHA256 of the raw body under the app secret. Held in this one constant. */
export const YOTPO_SIGNATURE_HEADER = "x-yotpo-hmac-sha256";

const yotpo = createEnvelopeConnector({
  provider: "yotpo", label: "Yotpo", scheme: "yotpo_hmac_sha256", header: YOTPO_SIGNATURE_HEADER, encoding: "base64",
  routes: [
    reviewRoute(["review.created", "review.create"], "review_created", "A review submitted, with its rating. Keyed once per review. The text is never copied.", "created"),
    reviewRoute(["review.published", "review.approved"], "review_published", "A review published. Keyed once per review.", "published"),
    loyaltyRoute(["points.earned", "customer.points.earned", "point.earned"], "loyalty_points_earned", "Points earned, with the balance when sent. Keyed once per transaction.", "earned"),
    loyaltyRoute(["points.redeemed", "redemption.created", "point.redeemed"], "loyalty_points_redeemed", "Points redeemed for a reward, with the discount in minor units when stated. Keyed once per redemption.", "redeemed"),
    loyaltyRoute(["tier.changed", "customer.tier.changed", "vip.tier.changed"], "loyalty_tier_changed", "A member's VIP tier changed, with the previous tier when sent.", "tier"),
  ],
});

export const YOTPO_SOURCE_CONNECTOR = yotpo.spec;
export const verifyYotpoConnectorSignature = yotpo.verify;
export const mapYotpoConnectorEvent = yotpo.map;
