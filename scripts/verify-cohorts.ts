// Verifies every cohort destination in packages/server/src/cdp/cohort-adapters.ts. Prints one JSON line per destination and never prints a secret.
//   node scripts/verify-cohorts.ts                       dry run (default): validates each configured destination and a synthetic member. No network.
//   node scripts/verify-cohorts.ts --loopback <origin>   sends the batch to a local http://127.0.0.1:<port>/ server instead of the vendor (contract checks).
//   node scripts/verify-cohorts.ts --live                sends ONE remove of a synthetic member to each configured vendor. A remove cannot add anyone to an
//                                                        audience; removing a member that was never there is a no-op. Opt-in only.
// A destination whose env vars are not all set prints `skipped: no credentials`, the same way scripts/verify-meta.ts does.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { destinationTypes, sendCohortBatch, validateCohortDestination, validCohortMember } from "../packages/server/src/cdp/cohort-adapters.ts";
import type { CohortDestination, CohortMember } from "../packages/server/src/cdp/cohort-adapters.ts";

type EnvSpec = { config: Record<string, string>; credentials: Record<string, string> };

/** The env var behind every config key and credential, per destination. */
export const COHORT_ENV: Record<CohortDestination, EnvSpec> = {
  meta_custom_audience: { config: { audience_id: "CONNECTIONS_COHORT_META_AUDIENCE_ID" }, credentials: { token: "CONNECTIONS_COHORT_META_TOKEN" } },
  google_customer_match: {
    config: { customer_id: "CONNECTIONS_COHORT_GOOGLE_CUSTOMER_ID", user_list_id: "CONNECTIONS_COHORT_GOOGLE_USER_LIST_ID" },
    credentials: { token: "CONNECTIONS_COHORT_GOOGLE_TOKEN", developer_token: "CONNECTIONS_COHORT_GOOGLE_DEVELOPER_TOKEN" },
  },
  tiktok_custom_audience: {
    config: { audience_id: "CONNECTIONS_COHORT_TIKTOK_AUDIENCE_ID", advertiser_id: "CONNECTIONS_COHORT_TIKTOK_ADVERTISER_ID" },
    credentials: { token: "CONNECTIONS_COHORT_TIKTOK_TOKEN" },
  },
  pinterest_audience: {
    config: { ad_account_id: "CONNECTIONS_COHORT_PINTEREST_AD_ACCOUNT_ID", customer_list_id: "CONNECTIONS_COHORT_PINTEREST_CUSTOMER_LIST_ID" },
    credentials: { token: "CONNECTIONS_COHORT_PINTEREST_TOKEN" },
  },
  snapchat_audience: { config: { segment_id: "CONNECTIONS_COHORT_SNAPCHAT_SEGMENT_ID" }, credentials: { token: "CONNECTIONS_COHORT_SNAPCHAT_TOKEN" } },
  linkedin_matched_audience: { config: { segment_id: "CONNECTIONS_COHORT_LINKEDIN_SEGMENT_ID" }, credentials: { token: "CONNECTIONS_COHORT_LINKEDIN_TOKEN" } },
  hubspot_list: { config: { list_id: "CONNECTIONS_COHORT_HUBSPOT_LIST_ID" }, credentials: { token: "CONNECTIONS_COHORT_HUBSPOT_TOKEN" } },
  salesforce_campaign: {
    config: { campaign_id: "CONNECTIONS_COHORT_SALESFORCE_CAMPAIGN_ID", instance_url: "CONNECTIONS_COHORT_SALESFORCE_INSTANCE_URL" },
    credentials: { token: "CONNECTIONS_COHORT_SALESFORCE_TOKEN" },
  },
  klaviyo_list: { config: { list_id: "CONNECTIONS_COHORT_KLAVIYO_LIST_ID" }, credentials: { token: "CONNECTIONS_COHORT_KLAVIYO_TOKEN" } },
  signed_webhook: { config: { url: "CONNECTIONS_COHORT_WEBHOOK_URL" }, credentials: { secret: "CONNECTIONS_COHORT_WEBHOOK_SECRET" } },
};

const SENTINEL_HASH = createHash("sha256").update("archway-cohort-verify@invalid.example").digest("hex");

/** A member no real audience holds: a hash of an address on the reserved .invalid domain, or an id no CRM issues. */
export function sentinelMember(destination: CohortDestination): CohortMember {
  const base = { idempotency_key: `archway-cohort-verify:${destination}` };
  switch (destination) {
    case "hubspot_list":
      return { ...base, external_id: "0" };
    case "salesforce_campaign":
      return { ...base, external_id: "003000000000000AAA" };
    case "klaviyo_list":
      return { ...base, external_id: "ARCHWAY_VERIFY_SENTINEL" };
    default:
      return { ...base, email_hash: SENTINEL_HASH };
  }
}

/** The destination's config and credentials from env, or undefined when any of them is missing. */
export function readCohortEnv(destination: CohortDestination, env: Record<string, string | undefined>): { config: Record<string, string>; credentials: Record<string, string> } | undefined {
  const spec = COHORT_ENV[destination];
  const pick = (map: Record<string, string>): Record<string, string> | undefined => {
    const out: Record<string, string> = {};
    for (const [key, name] of Object.entries(map)) {
      const value = env[name]?.trim();
      if (!value) return undefined;
      out[key] = value;
    }
    return out;
  };
  const config = pick(spec.config);
  const credentials = pick(spec.credentials);
  return config && credentials ? { config, credentials } : undefined;
}

export type Mode = { kind: "dry-run" } | { kind: "loopback"; origin: string } | { kind: "live" };
export type CohortResult = { destination: CohortDestination; mode: Mode["kind"]; status: "skipped: no credentials" | "ok" | "invalid configuration" | "failed"; detail?: string };

export async function verifyCohort(destination: CohortDestination, env: Record<string, string | undefined>, mode: Mode): Promise<CohortResult> {
  const found = readCohortEnv(destination, env);
  if (!found) return { destination, mode: mode.kind, status: "skipped: no credentials" };
  const member = sentinelMember(destination);
  const loopbackOrigin = mode.kind === "loopback" ? mode.origin : undefined;
  try {
    validateCohortDestination(destination, found.config, found.credentials, loopbackOrigin);
  } catch {
    return { destination, mode: mode.kind, status: "invalid configuration" };
  }
  if (!validCohortMember(destination, member)) return { destination, mode: mode.kind, status: "failed", detail: "sentinel member rejected" };
  if (mode.kind === "dry-run") return { destination, mode: mode.kind, status: "ok", detail: "configuration and sentinel member are valid; no request sent" };
  try {
    await sendCohortBatch({ destination, config: found.config, credentials: found.credentials, action: "remove", members: [member], ...(loopbackOrigin ? { loopbackOrigin } : {}) });
    return { destination, mode: mode.kind, status: "ok", detail: "remove of the sentinel member accepted" };
  } catch {
    // sendCohortBatch throws one generic message by design, so nothing secret can reach this line.
    return { destination, mode: mode.kind, status: "failed", detail: "Cohort batch delivery failed" };
  }
}

export function parseMode(argv: readonly string[]): Mode {
  if (argv.includes("--live")) return { kind: "live" };
  const at = argv.indexOf("--loopback");
  if (at >= 0) {
    const origin = argv[at + 1];
    if (!origin) throw new Error("--loopback needs an origin such as http://127.0.0.1:8787/");
    return { kind: "loopback", origin };
  }
  return { kind: "dry-run" };
}

export async function main(argv: readonly string[], env: Record<string, string | undefined>, print: (line: string) => void): Promise<number> {
  const mode = parseMode(argv);
  let failed = 0;
  for (const destination of destinationTypes) {
    const result = await verifyCohort(destination, env, mode);
    if (result.status === "failed" || result.status === "invalid configuration") failed++;
    print(JSON.stringify(result));
  }
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2), process.env, (line) => console.log(line));
}
