// Sends ONE purchase to Google Ads with validateOnly: true (nothing is created) through the real adapter and the real fetch.
// Credentials (secrets): CONNECTIONS_GOOGLE_ADS_CLIENT_ID, CONNECTIONS_GOOGLE_ADS_CLIENT_SECRET, CONNECTIONS_GOOGLE_ADS_REFRESH_TOKEN.
// Config (not secret):   CONNECTIONS_GOOGLE_ADS_CUSTOMER_ID, CONNECTIONS_GOOGLE_ADS_CONVERSION_ACTION (id or resource name),
//                        optional CONNECTIONS_GOOGLE_ADS_LOGIN_CUSTOMER_ID and CONNECTIONS_GOOGLE_ADS_GCLID (a real recent click makes the check meaningful).
// Usage: doppler run -p <project> -c <config> -- node scripts/verify-google-ads.ts
import { EnvCredentialSource, MissingCredentials } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import { googleAdsAdapter } from "../packages/destinations/src/google-ads/index.ts";

const env = process.env;
let credentials: Record<string, string>;
try {
  credentials = await new EnvCredentialSource(process.env, { singleWorkspaceId: "verify" }).get({ workspaceId: "verify", destinationId: "verify", type: googleAdsAdapter.type, keys: googleAdsAdapter.credentialKeys });
} catch (e) {
  if (!(e instanceof MissingCredentials)) throw e;
  console.log("skipped: no credentials");
  process.exit(0);
}
if (!env.CONNECTIONS_GOOGLE_ADS_CUSTOMER_ID || !env.CONNECTIONS_GOOGLE_ADS_CONVERSION_ACTION) {
  console.log("skipped: no credentials (CONNECTIONS_GOOGLE_ADS_CUSTOMER_ID and CONNECTIONS_GOOGLE_ADS_CONVERSION_ACTION are also needed)");
  process.exit(0);
}

const config = googleAdsAdapter.configSchema.parse({
  customerId: env.CONNECTIONS_GOOGLE_ADS_CUSTOMER_ID,
  loginCustomerId: env.CONNECTIONS_GOOGLE_ADS_LOGIN_CUSTOMER_ID || undefined,
  conversionActions: { purchase: env.CONNECTIONS_GOOGLE_ADS_CONVERSION_ACTION },
});
const now = new Date();
const parsed = parseEvent({
  event_id: `verify_${now.getTime()}`, event_name: "purchase", occurred_at: now.toISOString(), source: "server",
  traits: { email: "verify@example.com" },
  context: { click_ids: env.CONNECTIONS_GOOGLE_ADS_GCLID ? { gclid: env.CONNECTIONS_GOOGLE_ADS_GCLID } : {} },
  consent: { scope: "marketing", ad_storage: "granted", ad_user_data: "granted" },
  properties: { order_id: `verify-${now.getTime()}`, currency: "USD", value_minor: 100 },
}, { now });
if (!parsed.ok) throw new Error(`verify event does not parse: ${JSON.stringify(parsed.issues)}`);

const mapped = googleAdsAdapter.map(parsed.event, { config, testMode: true, now });
if (mapped.kind === "skip") throw new Error(`verify event skipped: ${mapped.reason}`);
const result = await googleAdsAdapter.send([{ eventId: parsed.event.event_id, ...mapped }], { config, credentials, testMode: true, fetch, now });

for (const h of result.http) console.log(`${h.method} ${h.url} -> ${h.status ?? "no answer"} (${h.durationMs} ms) ${h.responseExcerpt ?? ""}`);
const outcome = result.outcomes[0]!;
console.log(outcome.ok
  ? "result: ok (validateOnly: Google accepted the conversion; nothing was created)"
  : `result: ${googleAdsAdapter.classify(outcome.error)} ${outcome.error.code ?? ""} ${outcome.error.message}`);
process.exitCode = outcome.ok ? 0 : 1;
