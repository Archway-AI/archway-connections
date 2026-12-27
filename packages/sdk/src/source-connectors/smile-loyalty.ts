import { createEnvelopeConnector } from "./envelope.ts";
import { loyaltyRoute } from "./routes.ts";

/** ASSUMPTION: the signature header name and its hex encoding. Smile's exact scheme is not confirmed, so the header is this one constant. */
export const SMILE_SIGNATURE_HEADER = "x-smile-hmac-sha256";

const smile = createEnvelopeConnector({
  provider: "smile_loyalty", label: "Smile Loyalty", scheme: "smile_hmac_sha256", header: SMILE_SIGNATURE_HEADER, encoding: "hex",
  routes: [
    loyaltyRoute(["points.earned", "points.transaction.earned"], "loyalty_points_earned", "Points earned, with the balance when sent. Keyed once per transaction.", "earned"),
    loyaltyRoute(["points.redeemed", "reward.fulfillment.created", "points.transaction.redeemed"], "loyalty_points_redeemed", "Points redeemed for a reward, with the discount in minor units when stated. Keyed once per redemption.", "redeemed"),
    loyaltyRoute(["vip.tier.changed", "tier.changed", "customer.vip.tier.changed"], "loyalty_tier_changed", "A member's VIP tier changed, with the previous tier when sent.", "tier"),
    loyaltyRoute(["referral.created"], "referral_created", "A referral started. Keyed once per referral.", "referral_created"),
    loyaltyRoute(["referral.completed", "referral.rewarded"], "referral_completed", "A referral completed. Keyed once per referral.", "referral_completed"),
  ],
});

export const SMILE_SOURCE_CONNECTOR = smile.spec;
export const verifySmileConnectorSignature = smile.verify;
export const mapSmileConnectorEvent = smile.map;
