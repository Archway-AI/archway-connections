// Keep the expected ledger independent of the production runner. A replay
// must preserve each historical filename, including the dual-run migrations.
const catalog = [
  ["0011", "cdp_v1_1a_composable_core.sql"],
  ["0012", "cdp_v1_1b_traits_and_cohort_outbox.sql"],
  ["0013", "cdp_cohort_consent.sql"],
  ["0014", "cdp_lists.sql"],
  ["0027", "cdp_campaigns_parity.sql"],
  ["0028", "cdp_identities_lower_uuid_idx.sql"],
  ["0029", "frequency_caps_and_stripe_idx.sql"],
  ["0031", "cdp_object_feeds.sql"],
  ["0038", "cdp_klaviyo_test_jobs.sql"],
  ["0051", "cdp_sync_recheck.sql"],
  ["0052", "cdp_sync_endpoints.sql"],
  ["0053", "cdp_verified_consent_inputs.sql"],
] as const;

export const cdpPrefixes = catalog.map(([prefix]) => prefix);
export const cdpMigrationNames = catalog.map(([prefix, file]) => `${prefix}_${file}`);
