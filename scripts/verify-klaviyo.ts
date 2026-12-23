// Checks the Klaviyo adapter against the real API. Reads CONNECTIONS_KLAVIYO_PRIVATE_API_KEY (or CONNECTIONS_<REF>_KLAVIYO_PRIVATE_API_KEY) from the
// environment, e.g. `doppler run -p <project> -c <config> -- node scripts/verify-klaviyo.ts`. Prints statuses and codes, never a key or a profile.
//
// Klaviyo has no test mode (https://developers.klaviyo.com/en/docs/create_a_test_account: a test account is a separate production account), so:
//   1. GET /api/accounts, read-only, proves the key and the revision header (needs the accounts:read scope).
//   2. One purchase runs through the adapter in test mode: a dry run, nothing sent.
//   3. Only with KLAVIYO_VERIFY_LIVE=1 and CONNECTIONS_KLAVIYO_VERIFY_EMAIL set: ONE real event, metric "Archway Connections Verify", on that profile.
//      Use a key for a Klaviyo test account; the event is real and can trigger flows on that metric.
import { EnvCredentialSource, MissingCredentials, request } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import { klaviyoAdapter, klaviyoConfig } from "../packages/destinations/src/klaviyo/index.ts";

const ref = process.env.CONNECTIONS_KLAVIYO_REF;
let credentials: Record<string, string>;
try {
  credentials = await new EnvCredentialSource(process.env, { singleWorkspaceId: "verify" }).get({ workspaceId: "verify", destinationId: "verify", type: "klaviyo", ref, keys: klaviyoAdapter.credentialKeys });
} catch (e) {
  if (e instanceof MissingCredentials) {
    console.log("skipped: no credentials");
    process.exit(0);
  }
  throw e;
}

const config = klaviyoConfig.parse({ eventMap: { connections_verify: "Archway Connections Verify" } });
const now = new Date();

const account = await request({
  fetch,
  method: "GET",
  url: "https://a.klaviyo.com/api/accounts",
  headers: { authorization: `Klaviyo-API-Key ${credentials.private_api_key}`, revision: config.revision, accept: "application/vnd.api+json" },
  summary: { check: "accounts" },
  excerptChars: 0,
});
const meaning: Record<number, string> = { 200: "key accepted", 401: "key rejected", 403: "key valid but lacks accounts:read (events:write may still work)", 429: "rate limited" };
console.log(`accounts check: ${account.status ?? account.error?.message} ${meaning[account.status ?? 0] ?? ""} (revision ${config.revision})`);

function verifyEvent(email: string) {
  const r = parseEvent(
    { event_id: `verify_${now.getTime()}`, event_name: "connections_verify", occurred_at: now.toISOString(), source: "server", traits: { email }, properties: { tool: "verify-klaviyo" } },
    { consent: { scope: "marketing" }, now },
  );
  if (!r.ok) throw new Error(`verify event does not parse: ${JSON.stringify(r.issues)}`);
  const m = klaviyoAdapter.map(r.event, { config, testMode: false, now });
  if (m.kind !== "item") throw new Error(`verify event skipped: ${m.reason}`);
  return { eventId: r.event.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
}

const dry = await klaviyoAdapter.send([verifyEvent("verify@example.com")], { config, credentials, testMode: true, fetch, now });
console.log(`dry run: dryRun=${dry.dryRun} ok=${dry.outcomes.every((o) => o.ok)} request=${JSON.stringify(dry.http[0]?.request)}`);

const email = process.env.CONNECTIONS_KLAVIYO_VERIFY_EMAIL;
if (process.env.KLAVIYO_VERIFY_LIVE !== "1" || !email) {
  console.log("live send: not requested (set KLAVIYO_VERIFY_LIVE=1 and CONNECTIONS_KLAVIYO_VERIFY_EMAIL, with a test-account key)");
} else {
  const live = await klaviyoAdapter.send([verifyEvent(email)], { config, credentials, testMode: false, fetch, now });
  const http = live.http[0];
  const outcome = live.outcomes[0]!;
  console.log(`live send: status=${http?.status} ${outcome.ok ? "ok" : `${klaviyoAdapter.classify(outcome.error)}: ${outcome.error.message}`} excerpt=${http?.responseExcerpt ?? ""}`);
}
