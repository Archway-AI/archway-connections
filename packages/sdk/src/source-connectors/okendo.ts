import { createEnvelopeConnector } from "./envelope.ts";
import { reviewRoute } from "./routes.ts";

/** ASSUMPTION: the signature header name and its hex encoding. Okendo's exact scheme is not confirmed, so the header is this one constant. */
export const OKENDO_SIGNATURE_HEADER = "x-okendo-hmac-sha256";

const okendo = createEnvelopeConnector({
  provider: "okendo", label: "Okendo", scheme: "okendo_hmac_sha256", header: OKENDO_SIGNATURE_HEADER, encoding: "hex",
  routes: [
    reviewRoute(["review.created"], "review_created", "A review submitted, with its rating. Keyed once per review. The text is never copied.", "created"),
    reviewRoute(["review.published", "review.approved"], "review_published", "A review published. Keyed once per review.", "published"),
    reviewRoute(["review.rating.updated", "review.rating.changed", "review.rating"], "review_rating_updated", "A review's rating changed, with the previous rating when sent.", "rating"),
    reviewRoute(["review.attributes.updated", "review.ugc.updated", "review.custom.attributes.updated"], "review_attributes_updated", "A review's UGC media or custom attributes changed. Counts only.", "attributes"),
  ],
});

export const OKENDO_SOURCE_CONNECTOR = okendo.spec;
export const verifyOkendoConnectorSignature = okendo.verify;
export const mapOkendoConnectorEvent = okendo.map;
