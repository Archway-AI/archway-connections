// Sends ONE purchase to Google Ads through the Data Manager API with validateOnly: true (nothing is ingested), through the real adapter and the real fetch.
// Credentials (secrets): CONNECTIONS_GOOGLE_ADS_DATA_MANAGER_CLIENT_ID, _CLIENT_SECRET, _REFRESH_TOKEN. The refresh token must carry the
//                        https://www.googleapis.com/auth/datamanager scope, and the Data Manager API must be enabled in the Google Cloud project.
// Config (not secret):   CONNECTIONS_GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID, CONNECTIONS_GOOGLE_ADS_DATA_MANAGER_CONVERSION_ACTION (id or resource name, type UPLOAD_CLICKS),
//                        optional CONNECTIONS_GOOGLE_ADS_DATA_MANAGER_LOGIN_CUSTOMER_ID and CONNECTIONS_GOOGLE_ADS_DATA_MANAGER_GCLID (a real recent click makes the check meaningful).
// Usage: doppler run -p <project> -c <config> -- node scripts/verify-google-ads-data-manager.ts
// A pass proves the request shape, the scope and the account access. It does not prove the click matches: that shows only in request-status diagnostics after a real ingest.
import { EnvCredentialSource, MissingCredentials } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import { googleAdsDataManagerAdapter } from "../packages/destinations/src/google-ads-data-manager/index.ts";

const env = process.env;
const PREFIX = "CONNECTIONS_GOOGLE_ADS_DATA_MANAGER";
let credentials: Record<string, string>;
try {
  credentials = await new EnvCredentialSource(process.env, { singleWorkspaceId: "verify" }).get({ workspaceId: "verify", destinationId: "verify", type: googleAdsDataManagerAdapter.type, keys: googleAdsDataManagerAdapter.credentialKeys });
} catch (e) {
  if (!(e instanceof MissingCredentials)) throw e;
  console.log("skipped: no credentials");
  process.exit(0);
}
if (!env[`${PREFIX}_CUSTOMER_ID`] || !env[`${PREFIX}_CONVERSION_ACTION`]) {
  console.log(`skipped: no credentials (${PREFIX}_CUSTOMER_ID and ${PREFIX}_CONVERSION_ACTION are also needed)`);
  process.exit(0);
}

const config = googleAdsDataManagerAdapter.configSchema.parse({
  customerId: env[`${PREFIX}_CUSTOMER_ID`],
  loginCustomerId: env[`${PREFIX}_LOGIN_CUSTOMER_ID`] || undefined,
  conversionActions: { purchase: env[`${PREFIX}_CONVERSION_ACTION`] },
});
const now = new Date();
const gclid = env[`${PREFIX}_GCLID`];
const parsed = parseEvent({
  event_id: `verify_${now.getTime()}`, event_name: "purchase", occurred_at: now.toISOString(), source: "server",
  traits: { email: "verify@example.com" },
  context: { click_ids: gclid ? { gclid } : {} },
  consent: { scope: "marketing", ad_storage: "granted", ad_user_data: "granted" },
  properties: { order_id: `verify-${now.getTime()}`, currency: "USD", value_minor: 100 },
}, { now });
if (!parsed.ok) throw new Error(`verify event does not parse: ${JSON.stringify(parsed.issues)}`);

const mapped = googleAdsDataManagerAdapter.map(parsed.event, { config, testMode: true, now });
if (mapped.kind === "skip") throw new Error(`verify event skipped: ${mapped.reason}`);
const result = await googleAdsDataManagerAdapter.send([{ eventId: parsed.event.event_id, ...mapped }], { config, credentials, testMode: true, fetch, now });

for (const h of result.http) console.log(`${h.method} ${h.url} -> ${h.status ?? "no answer"} (${h.durationMs} ms) ${h.responseExcerpt ?? ""}`);
const outcome = result.outcomes[0]!;
console.log(outcome.ok
  ? "result: ok (validateOnly: Google accepted the request; nothing was ingested)"
  : `result: ${googleAdsDataManagerAdapter.classify(outcome.error)} ${outcome.error.code ?? ""} ${outcome.error.message}`);
process.exitCode = outcome.ok ? 0 : 1;
