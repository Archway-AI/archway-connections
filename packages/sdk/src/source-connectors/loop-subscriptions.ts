import { createEnvelopeConnector } from "./envelope.ts";
import { chargeRoute, subscriptionRoute } from "./routes.ts";

/** Loop signs the raw body with HMAC-SHA256, base64, in `X-Loop-Signature`. */
export const LOOP_SIGNATURE_HEADER = "x-loop-signature";

const loop = createEnvelopeConnector({
  provider: "loop_subscriptions", label: "Loop Subscriptions", scheme: "loop_hmac_sha256", header: LOOP_SIGNATURE_HEADER, encoding: "base64",
  routes: [
    subscriptionRoute(["subscription.created"], "subscription_created", "A new subscription. Keyed once per subscription.", { once: true, at: ["created_at", "createdAt"] }),
    subscriptionRoute(["subscription.updated"], "subscription_updated", "A subscription change. Keyed by the delivery id, so each revision is a new event.", { at: ["updated_at", "updatedAt"] }),
    subscriptionRoute(["subscription.paused"], "subscription_paused", "A paused subscription. Keyed by the delivery id, so a second pause is a new event.", { at: ["paused_at", "pausedAt"] }),
    subscriptionRoute(["subscription.cancelled", "subscription.canceled"], "subscription_cancelled", "A cancelled subscription, with its cancellation reason.", { at: ["cancelled_at", "cancelledAt", "canceled_at", "canceledAt"] }),
    subscriptionRoute(["subscription.reactivated", "subscription.resumed", "subscription.activated"], "subscription_reactivated", "A paused or cancelled subscription brought back.", { at: ["reactivated_at", "reactivatedAt", "resumed_at", "resumedAt"] }),
    chargeRoute(["order.created", "order.placed"], "subscription_order_created", "A subscription order placed, for its total in minor units when stated. Keyed once per order.", "created", { once: true, at: ["created_at", "createdAt"] }),
    chargeRoute(["charge.succeeded", "charge.success", "order.success", "order.succeeded"], "subscription_charge_succeeded", "A successful charge, for its total in minor units. Keyed once per charge.", "succeeded", { once: true, at: ["processed_at", "processedAt", "created_at", "createdAt"] }),
    chargeRoute(["charge.failed", "charge.failure", "order.failed"], "subscription_charge_failed", "A failed charge, with the vendor's failure code.", "failed", { at: ["failed_at", "failedAt", "created_at", "createdAt"] }),
  ],
});

export const LOOP_SOURCE_CONNECTOR = loop.spec;
export const verifyLoopConnectorSignature = loop.verify;
export const mapLoopConnectorEvent = loop.map;
