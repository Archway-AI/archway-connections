// Checks the GA4 adapter against Google's Measurement Protocol validation server. Reads CONNECTIONS_GA4_API_SECRET (or
// CONNECTIONS_<REF>_GA4_API_SECRET, with CONNECTIONS_GA4_REF) and the non-secret CONNECTIONS_GA4_MEASUREMENT_ID from the environment, e.g.
// `doppler run -p <project> -c <config> -- node scripts/verify-ga4.ts`. Prints the status and Google's validation messages, never the secret.
//
// It sends ONE purchase through the adapter in test mode (POST /debug/mp/collect). The adapter's test mode validates RELAXED, as production does;
// this script adds validation_behavior ENFORCE_RECOMMENDATIONS to the body, as Google recommends for development, to get every message.
// Google does not record validation-server events and the validation server does not check api_secret
// (https://developers.google.com/analytics/devguides/collection/protocol/ga4/validating-events, read 2026-12-06), so a pass proves the payload's
// shape, not the secret. Only a production event seen in the GA4 Realtime report proves the secret and the measurement id.
import { EnvCredentialSource, MissingCredentials } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import { ga4Adapter, ga4ConfigSchema } from "../packages/destinations/src/ga4/index.ts";

const measurementId = process.env.CONNECTIONS_GA4_MEASUREMENT_ID;
let credentials: Record<string, string>;
try {
  credentials = await new EnvCredentialSource(process.env, { singleWorkspaceId: "verify" }).get({ workspaceId: "verify", destinationId: "verify", type: "ga4", ref: process.env.CONNECTIONS_GA4_REF, keys: ga4Adapter.credentialKeys });
} catch (e) {
  if (e instanceof MissingCredentials) {
    console.log("skipped: no credentials");
    process.exit(0);
  }
  throw e;
}
if (!measurementId) {
  console.log("skipped: no credentials (CONNECTIONS_GA4_MEASUREMENT_ID is not set)");
  process.exit(0);
}

const config = ga4ConfigSchema.parse({ measurementId });
const now = new Date();
const seconds = Math.floor(now.getTime() / 1000);
const parsed = parseEvent(
  {
    event_id: `verify_${now.getTime()}`, event_name: "purchase", occurred_at: now.toISOString(), source: "server",
    identity: { session_id: String(seconds) },
    context: { click_ids: { ga: `GA1.1.${Math.floor(Math.random() * 1e9)}.${seconds}` } },
    properties: { order_id: `verify_${now.getTime()}`, currency: "USD", value_minor: 1234, items: [{ item_id: "VERIFY_SKU", name: "Archway verify", price_minor: 1234, quantity: 1 }] },
  },
  { consent: { scope: "marketing" }, now },
);
if (!parsed.ok) throw new Error(`verify event does not parse: ${JSON.stringify(parsed.issues)}`);
const m = ga4Adapter.map(parsed.event, { config, testMode: true, now });
if (m.kind !== "item") throw new Error(`verify event skipped: ${m.reason}`);

const strictFetch: typeof fetch = (input, init) =>
  fetch(input, { ...init, body: JSON.stringify({ ...(JSON.parse(String(init?.body)) as object), validation_behavior: "ENFORCE_RECOMMENDATIONS" }) });
const result = await ga4Adapter.send([{ eventId: parsed.event.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName }], { config, credentials, testMode: true, fetch: strictFetch, now });
const http = result.http[0];
const outcome = result.outcomes[0]!;
console.log(`validation server: url=${http?.url} status=${http?.status ?? "no answer"}`);
console.log(outcome.ok ? "result: ok (validationMessages is empty under ENFORCE_RECOMMENDATIONS)" : `result: ${ga4Adapter.classify(outcome.error)}: ${outcome.error.message}`);
console.log(`response: ${http?.responseExcerpt ?? ""}`);
