// Sends ONE PageView to the Meta Conversions API in test mode (top-level test_event_code) and prints Meta's answer. No secret is printed.
// Meta counts test events for targeting and measurement ("Events sent with test_event_code are not dropped"), so this sends no value and no identity.
//   CONNECTIONS_META_ACCESS_TOKEN      (secret, via EnvCredentialSource; Doppler fills it: doppler run -p <project> -c <config> -- node scripts/verify-meta.ts)
//   CONNECTIONS_META_PIXEL_ID          the dataset (pixel) id
//   CONNECTIONS_META_TEST_EVENT_CODE   from Events Manager > Data Sources > your dataset > Test Events
//   CONNECTIONS_META_EVENT_SOURCE_URL  optional; a page on the dataset's verified domain (default https://example.com/)
import { EnvCredentialSource, MissingCredentials } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import { metaAdapter, MetaConfig } from "../packages/destinations/src/meta/index.ts";

const env = process.env;
let credentials: Record<string, string>;
try {
  credentials = await new EnvCredentialSource(process.env, { singleWorkspaceId: "verify" }).get({ workspaceId: "verify", destinationId: "verify-meta", type: "meta", keys: metaAdapter.credentialKeys });
} catch (e) {
  if (!(e instanceof MissingCredentials)) throw e;
  console.log("skipped: no credentials");
  process.exit(0);
}
if (!env.CONNECTIONS_META_PIXEL_ID || !env.CONNECTIONS_META_TEST_EVENT_CODE) {
  console.log("skipped: no credentials (CONNECTIONS_META_PIXEL_ID and CONNECTIONS_META_TEST_EVENT_CODE are both needed)");
  process.exit(0);
}

const now = new Date();
const config = MetaConfig.parse({ pixelId: env.CONNECTIONS_META_PIXEL_ID, testEventCode: env.CONNECTIONS_META_TEST_EVENT_CODE });
const parsed = parseEvent({
  event_id: `verify_${now.getTime()}`,
  event_name: "page_view",
  occurred_at: now.toISOString(),
  source: "server",
  // An external_id keeps user_data above Meta's baseline for matching (user agent alone is rejected).
  identity: { instance_id: "archway-connections-verify" },
  context: { page_url: env.CONNECTIONS_META_EVENT_SOURCE_URL ?? "https://example.com/", user_agent: "archway-connections-verify/1.0" },
}, { consent: { scope: "marketing" }, now });
if (!parsed.ok) throw new Error(`verify event does not parse: ${JSON.stringify(parsed.issues)}`);

const mapped = metaAdapter.map(parsed.event, { config, testMode: true, now });
if (mapped.kind === "skip") throw new Error(`verify event skipped: ${mapped.reason}`);
const result = await metaAdapter.send(
  [{ eventId: parsed.event.event_id, item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName }],
  { config, credentials, testMode: true, fetch: globalThis.fetch, now },
);
const record = result.http[0];
const outcome = result.outcomes[0]!;
console.log(JSON.stringify({
  apiVersion: config.apiVersion,
  event: mapped.vendorEventName,
  eventId: parsed.event.event_id,
  status: record?.status,
  response: record?.responseExcerpt,
  outcome: outcome.ok ? "ok" : { error: outcome.error.message, code: outcome.error.code, class: metaAdapter.classify(outcome.error) },
}, null, 2));
process.exit(outcome.ok ? 0 : 1);
