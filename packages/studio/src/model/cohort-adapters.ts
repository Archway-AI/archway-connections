// The ten live cohort-sync adapters as one table: what each needs in `config` and `credentials`.
// Mirrors validateCohortDestination in packages/server/src/cdp/cohort-adapters.ts, so a form the Studio accepts is one the server accepts.

export const COHORT_ADAPTER_TYPES = [
  "meta_custom_audience",
  "google_customer_match",
  "tiktok_custom_audience",
  "pinterest_audience",
  "snapchat_audience",
  "linkedin_matched_audience",
  "hubspot_list",
  "salesforce_campaign",
  "klaviyo_list",
  "signed_webhook",
] as const;
export type CohortAdapterType = (typeof COHORT_ADAPTER_TYPES)[number];

export interface CohortField {
  readonly key: string;
  readonly label: string;
  readonly required: boolean;
  /** A regular expression source the value must match in full. */
  readonly pattern?: string;
  readonly hint?: string;
}

export interface CohortAdapterSpec {
  readonly type: CohortAdapterType;
  readonly label: string;
  readonly group: "Ads" | "CRM" | "Email" | "Webhook";
  /** Identifiers the destination receives. CRM destinations match on a profile column, not on hashes. */
  readonly identifiers: "email_and_phone" | "email_only" | "external_id";
  readonly config: readonly CohortField[];
  readonly credentials: readonly CohortField[];
}

const ID = "[a-zA-Z0-9_-]+";
const id = (key: string, label: string, hint?: string): CohortField => ({ key, label, required: true, pattern: ID, ...(hint ? { hint } : {}) });
const token = (label: string): CohortField => ({ key: "token", label, required: true });
/** CRM syncs send this parent-model column (string or uuid, allowed for external sync) as the record key. */
const externalIdField: CohortField = {
  key: "external_id_field", label: "External ID column", required: true, pattern: "[a-z_][a-z0-9_]*",
  hint: "Use an allowed parent text or UUID column.",
};

export const IDENTIFIER_NOTES: Readonly<Record<CohortAdapterSpec["identifiers"], string>> = {
  email_and_phone: "Sends hashed email addresses and phone numbers.",
  email_only: "Sends hashed email addresses only.",
  external_id: "Sends the value of the external ID column, not hashes.",
};

export const COHORT_ADAPTERS: Readonly<Record<CohortAdapterType, CohortAdapterSpec>> = {
  meta_custom_audience: {
    type: "meta_custom_audience", label: "Meta Custom Audience", group: "Ads", identifiers: "email_and_phone",
    config: [id("audience_id", "Custom audience ID")],
    credentials: [token("System user access token")],
  },
  google_customer_match: {
    type: "google_customer_match", label: "Google Customer Match", group: "Ads", identifiers: "email_and_phone",
    config: [id("customer_id", "Customer ID", "Digits only, no dashes."), id("user_list_id", "User list ID")],
    credentials: [token("OAuth access token"), { key: "developer_token", label: "Developer token", required: true }],
  },
  tiktok_custom_audience: {
    type: "tiktok_custom_audience", label: "TikTok Custom Audience", group: "Ads", identifiers: "email_and_phone",
    config: [id("advertiser_id", "Advertiser ID"), id("audience_id", "Audience ID")],
    credentials: [token("Access token")],
  },
  pinterest_audience: {
    type: "pinterest_audience", label: "Pinterest Audience", group: "Ads", identifiers: "email_only",
    config: [id("ad_account_id", "Ad account ID"), id("customer_list_id", "Customer list ID")],
    credentials: [token("Access token")],
  },
  snapchat_audience: {
    type: "snapchat_audience", label: "Snapchat Audience", group: "Ads", identifiers: "email_and_phone",
    config: [id("segment_id", "Segment ID")],
    credentials: [token("Access token")],
  },
  linkedin_matched_audience: {
    type: "linkedin_matched_audience", label: "LinkedIn Matched Audience", group: "Ads", identifiers: "email_only",
    config: [
      id("segment_id", "DMP segment ID"),
      { key: "linkedin_version", label: "Version", required: false, pattern: "20\\d{2}(?:0[1-9]|1[0-2])", hint: "Defaults to 202601." },
    ],
    credentials: [token("Access token")],
  },
  hubspot_list: {
    type: "hubspot_list", label: "HubSpot List", group: "CRM", identifiers: "external_id",
    config: [id("list_id", "List ID"), externalIdField],
    credentials: [token("Private app token")],
  },
  salesforce_campaign: {
    type: "salesforce_campaign", label: "Salesforce Campaign", group: "CRM", identifiers: "external_id",
    config: [
      { key: "campaign_id", label: "Campaign ID", required: true, pattern: "[a-zA-Z0-9]{15}|[a-zA-Z0-9]{18}", hint: "15 or 18 characters." },
      { key: "instance_url", label: "HTTPS instance", required: true, pattern: "https://[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)*\\.my\\.salesforce\\.com/?", hint: "Use your my.salesforce.com address." },
      externalIdField,
    ],
    credentials: [token("Access token")],
  },
  klaviyo_list: {
    type: "klaviyo_list", label: "Klaviyo List", group: "Email", identifiers: "external_id",
    config: [id("list_id", "List ID"), externalIdField],
    credentials: [token("Private API key")],
  },
  signed_webhook: {
    type: "signed_webhook", label: "Signed webhook", group: "Webhook", identifiers: "email_and_phone",
    config: [{ key: "url", label: "Endpoint URL", required: true, pattern: "https://[^\\s?#]+", hint: "HTTPS without a query or fragment. Each request is signed." }],
    credentials: [{ key: "secret", label: "Verification key", required: true }],
  },
};

export const isCohortAdapterType = (value: unknown): value is CohortAdapterType =>
  typeof value === "string" && Object.hasOwn(COHORT_ADAPTERS, value);

export function cohortAdapter(type: string): CohortAdapterSpec | undefined {
  return isCohortAdapterType(type) ? COHORT_ADAPTERS[type] : undefined;
}

export interface CohortSyncDraft {
  readonly audience_id: string;
  readonly name: string;
  readonly destination_type: string;
  readonly config: Readonly<Record<string, string>>;
  readonly credentials: Readonly<Record<string, string>>;
  readonly schedule_minutes: number;
}

export interface CohortSyncIssue {
  /** `name`, `audience_id`, `destination_type`, `schedule_minutes`, `config.<key>` or `credentials.<key>`. */
  readonly field: string;
  readonly message: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CREDENTIAL_CHARS = 2_048;

/**
 * Checks a create or edit form. In `mode: "edit"` all-empty credentials mean "keep the stored ones", because the server never returns them.
 */
export function validateCohortSyncDraft(draft: CohortSyncDraft, mode: "create" | "edit" = "create"): readonly CohortSyncIssue[] {
  const issues: CohortSyncIssue[] = [];
  const name = draft.name.trim();
  if (name.length < 1 || name.length > 128) issues.push({ field: "name", message: "Name is 1 to 128 characters." });
  if (!Number.isInteger(draft.schedule_minutes) || draft.schedule_minutes < 1 || draft.schedule_minutes > 10_080) {
    issues.push({ field: "schedule_minutes", message: "Schedule is a whole number of minutes from 1 to 10080." });
  }
  if (mode === "create" && !UUID.test(draft.audience_id)) issues.push({ field: "audience_id", message: "Choose an audience." });
  const spec = cohortAdapter(draft.destination_type);
  if (!spec) {
    issues.push({ field: "destination_type", message: "Choose a destination." });
    return issues;
  }
  if (mode === "create") {
    for (const f of spec.config) {
      const value = (draft.config[f.key] ?? "").trim();
      if (!value) {
        if (f.required) issues.push({ field: `config.${f.key}`, message: `${f.label} is required.` });
        continue;
      }
      if (f.pattern && !new RegExp(`^(?:${f.pattern})$`).test(value)) issues.push({ field: `config.${f.key}`, message: `${f.label} is not valid.${f.hint ? ` ${f.hint}` : ""}` });
    }
  }
  // PATCH replaces the whole credentials record, so an edit that sets one credential must set them all.
  const replacing = mode === "create" || spec.credentials.some((f) => (draft.credentials[f.key] ?? "") !== "");
  for (const f of spec.credentials) {
    const value = draft.credentials[f.key] ?? "";
    if (!value) {
      if (f.required && replacing) {
        issues.push({ field: `credentials.${f.key}`, message: mode === "create" ? `${f.label} is required.` : `${f.label} is required when replacing credentials.` });
      }
      continue;
    }
    if (value.length > MAX_CREDENTIAL_CHARS) issues.push({ field: `credentials.${f.key}`, message: `${f.label} is at most ${MAX_CREDENTIAL_CHARS} characters.` });
    if (/[\r\n]/.test(value)) issues.push({ field: `credentials.${f.key}`, message: `${f.label} must not contain line breaks.` });
  }
  return issues;
}

/** Only the fields the adapter defines, trimmed, without empties. The server body is strict, so stray keys must not reach it. */
export function cohortConfigBody(type: CohortAdapterType, values: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of COHORT_ADAPTERS[type].config) {
    const v = (values[f.key] ?? "").trim();
    if (v) out[f.key] = v;
  }
  return out;
}

/** Only the adapter's credential keys with a value. Credentials are never trimmed: whitespace can be part of a secret. */
export function cohortCredentialsBody(type: CohortAdapterType, values: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of COHORT_ADAPTERS[type].credentials) {
    const v = values[f.key] ?? "";
    if (v) out[f.key] = v;
  }
  return out;
}

const SERVICE_NAMES: Readonly<Record<CohortAdapterType, string>> = {
  meta_custom_audience: "Meta", google_customer_match: "Google Ads",
  tiktok_custom_audience: "TikTok", pinterest_audience: "Pinterest",
  snapchat_audience: "Snapchat", linkedin_matched_audience: "LinkedIn",
  hubspot_list: "HubSpot", salesforce_campaign: "Salesforce",
  klaviyo_list: "Klaviyo", signed_webhook: "Signed webhook",
};

export function serviceName(type: string): string {
  if (type === "meta_custom_audiences") return SERVICE_NAMES.meta_custom_audience;
  return isCohortAdapterType(type) ? SERVICE_NAMES[type] : "Unknown service";
}
