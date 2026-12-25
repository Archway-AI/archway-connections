import { createEnvelopeConnector } from "./envelope.ts";
import { chargeRoute, subscriptionRoute } from "./routes.ts";

/** ASSUMPTION: the signature header name. Skio's exact header is not confirmed, so it is this one constant. */
export const SKIO_SIGNATURE_HEADER = "x-skio-hmac-sha256";

const skio = createEnvelopeConnector({
  provider: "skio", label: "Skio", scheme: "skio_hmac_sha256", header: SKIO_SIGNATURE_HEADER, encoding: "hex",
  routes: [
    subscriptionRoute(["subscription.created"], "subscription_created", "A new subscription. Keyed once per subscription.", { once: true, at: ["created_at", "createdAt"] }),
    subscriptionRoute(["subscription.paused"], "subscription_paused", "A paused subscription. Keyed by the delivery id, so a second pause is a new event.", { at: ["paused_at", "pausedAt"] }),
    subscriptionRoute(["subscription.cancelled", "subscription.canceled"], "subscription_cancelled", "A cancelled subscription, with its cancellation reason.", { at: ["cancelled_at", "cancelledAt", "canceled_at", "canceledAt"] }),
    subscriptionRoute(["subscription.reactivated", "subscription.resumed", "subscription.unpaused"], "subscription_reactivated", "A paused or cancelled subscription brought back.", { at: ["reactivated_at", "reactivatedAt", "resumed_at", "resumedAt"] }),
    chargeRoute(["billing.succeeded", "billing.success", "billing.attempt.succeeded", "charge.succeeded", "charge.success"], "subscription_charge_succeeded", "A successful billing attempt, for its total in minor units. Keyed once per attempt.", "succeeded", { once: true, at: ["processed_at", "processedAt", "created_at", "createdAt"] }),
    chargeRoute(["billing.failed", "billing.failure", "billing.attempt.failed", "charge.failed", "charge.failure"], "subscription_charge_failed", "A failed billing attempt, with the vendor's failure code.", "failed", { at: ["failed_at", "failedAt", "created_at", "createdAt"] }),
  ],
});

export const SKIO_SOURCE_CONNECTOR = skio.spec;
export const verifySkioConnectorSignature = skio.verify;
export const mapSkioConnectorEvent = skio.map;
