// Request and response shapes for the N2 Studio write surface (`/api/studio/{audience-syncs,objects,profiles,suppressions,metrics,csrf}`).
// Field names follow the Connections Admin API (`/admin/v1/workspaces/:ws/cdp/...`) so the BFF forwards bodies unchanged.
// Domain models shared with the standalone Studio live in packages/studio/src/model and are re-exported here.

import type { MetricsCatalog } from "../../../../packages/studio/src/model/metrics-catalog.ts";

export {
  COHORT_ADAPTERS,
  COHORT_ADAPTER_TYPES,
  serviceName,
  cohortAdapter,
  cohortConfigBody,
  cohortCredentialsBody,
  IDENTIFIER_NOTES,
  isCohortAdapterType,
  validateCohortSyncDraft,
  type CohortAdapterSpec,
  type CohortAdapterType,
  type CohortField,
  type CohortSyncDraft,
  type CohortSyncIssue,
} from "../../../../packages/studio/src/model/cohort-adapters.ts";
export {
  previewProfileCsv,
  type CsvPreview,
} from "../../../../packages/studio/src/model/csv-preview.ts";
export {
  buildMetricsCatalog,
  formatMetricCount,
  METRIC_WINDOWS,
  metricSegmentIr,
  type MetricCount,
  type MetricWindow,
  type MetricEntry,
  type MetricsCatalog,
  type MetricSampleEvent,
} from "../../../../packages/studio/src/model/metrics-catalog.ts";

// ---- Session --------------------------------------------------------------------------------------------------------

/** `GET /api/studio/csrf`. Any signed-in principal gets a token; only `canWrite` principals can use it. */
export interface StudioCsrfResponse {
  readonly csrfToken: string;
  readonly canWrite: boolean;
  readonly role: {
    readonly org_role: string;
    readonly local_role: string;
    readonly actor_kind: string;
  };
}

/** Header names the write client sends and the BFF checks. */
export const STUDIO_CSRF_HEADER = "x-studio-csrf";
export const STUDIO_AUDIT_REASON_HEADER = "x-studio-audit-reason";
export const STUDIO_IDEMPOTENCY_HEADER = "idempotency-key";
export const MAX_AUDIT_REASON_CHARS = 200;

// ---- Cohort syncs ---------------------------------------------------------------------------------------------------

export interface CohortSyncRecord {
  readonly sync_id: string;
  readonly audience_id: string;
  readonly name: string;
  readonly destination_type: string;
  readonly enabled: boolean;
  readonly schedule_minutes: number;
  readonly last_synced_at: string | null;
  readonly last_generation: number;
}

export interface KlaviyoMembership {
  readonly sync_id: string;
  readonly checked_at: string;
  readonly expected: number;
  readonly observed: number;
  readonly matched: number;
  readonly missing: number;
  readonly other: number;
  readonly pages: number;
  readonly pending: number;
  readonly dead_letter: number;
}

export interface CohortOutboxSnapshot {
  readonly counts: {
    readonly pending: number;
    readonly leased: number;
    readonly delivered: number;
    readonly dead_letter: number;
  };
  readonly rows: readonly Readonly<Record<string, unknown>>[];
}

/** `GET /api/studio/audience-syncs`. */
export interface CohortSyncsResponse {
  readonly cdpDisabled: boolean;
  readonly syncs: readonly CohortSyncRecord[];
  readonly outbox: CohortOutboxSnapshot | null;
  readonly audiences: readonly { readonly audience_id: string; readonly name: string }[];
}

/** `POST /api/studio/audience-syncs`. Strict on the server: no other keys. */
export interface CohortSyncCreateBody {
  readonly audience_id: string;
  readonly name: string;
  readonly destination_type: string;
  readonly config: Readonly<Record<string, string>>;
  readonly credentials: Readonly<Record<string, string>>;
  readonly enabled?: boolean;
  readonly schedule_minutes?: number;
}

/** `PATCH /api/studio/audience-syncs/:syncId`. `enabled: false` pauses and removes current members downstream. */
export interface CohortSyncUpdateBody {
  readonly name?: string;
  readonly enabled?: boolean;
  readonly schedule_minutes?: number;
  readonly credentials?: Readonly<Record<string, string>>;
}

// ---- Custom objects -------------------------------------------------------------------------------------------------

export const OBJECT_FIELD_TYPES = ["string", "number", "integer", "boolean", "date", "datetime"] as const;
export type ObjectFieldType = (typeof OBJECT_FIELD_TYPES)[number];
export interface ObjectFieldSpec {
  readonly type: ObjectFieldType;
  readonly required: boolean;
}
export const OBJECT_TYPE_SLUG_RE = /^[a-z][a-z0-9_]{0,62}$/;
export const OBJECT_FIELD_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export interface ObjectTypeRecord {
  readonly object_type_id: string;
  readonly slug: string;
  readonly name: string;
  readonly fields: Readonly<Record<string, ObjectFieldSpec>>;
  readonly created_at: string;
  readonly updated_at: string;
}

/** `GET /api/studio/objects`. */
export interface ObjectTypesResponse {
  readonly cdpDisabled: boolean;
  readonly types: readonly ObjectTypeRecord[];
}

/** `POST /api/studio/objects`. Creates (201) or updates (200). 409 `fields_incompatible` carries `changes` once records exist. */
export interface ObjectTypeUpsertBody {
  readonly slug: string;
  readonly name: string;
  readonly fields: Readonly<Record<string, ObjectFieldSpec>>;
}

export interface ObjectRecord {
  readonly object_type: string;
  readonly record_id: string;
  readonly profile_id: string | null;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly created_at: string;
  readonly updated_at: string;
}

/** `GET /api/studio/objects/:slug/records?limit&cursor&profile_id`. */
export interface ObjectRecordsResponse {
  readonly records: readonly ObjectRecord[];
  readonly next_cursor: string | null;
}

export interface ObjectRecordInput {
  readonly record_id: string;
  readonly profile_id?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

/** `POST /api/studio/objects/:slug/records`: one record, or `{ records }` with 1 to 500 (all or nothing). */
export type ObjectRecordsUpsertBody = ObjectRecordInput | { readonly records: readonly ObjectRecordInput[] };
export interface ObjectRecordsUpsertResponse {
  readonly created: number;
  readonly updated: number;
  readonly unchanged: number;
}

// ---- Profiles -------------------------------------------------------------------------------------------------------

export type ProfilePatchOp =
  | { readonly op: "set" | "setOnce" | "append" | "prepend" | "prependOnce" | "remove"; readonly key: string; readonly value: unknown }
  | { readonly op: "add"; readonly key: string; readonly delta: number }
  | { readonly op: "max" | "min"; readonly key: string; readonly value: number }
  | { readonly op: "unset"; readonly key: string }
  | { readonly op: "clearAll" };

/** `PATCH /api/studio/profiles/:profileId/attributes`. Needs the audit reason header. */
export interface ProfilePatchBody {
  readonly ops?: readonly ProfilePatchOp[];
  readonly suppressed?: boolean;
}
export interface ProfilePatchResponse {
  readonly profile_id: string;
  readonly suppressed: boolean;
  readonly attributes: Readonly<Record<string, unknown>>;
}

/** `POST /api/studio/profiles/merge`. The source profile is deleted; its data moves to the target. Needs the audit reason header. */
export interface ProfileMergeBody {
  readonly from_profile_id: string;
  readonly to_profile_id: string;
  readonly reason?: "governed_manual_merge" | "anon_to_known" | "priority_demotion";
}
export interface ProfileMergeResponse {
  readonly merge_id: string;
  readonly from_profile_id: string;
  readonly to_profile_id: string;
  readonly merged_at: string;
}

export const SPLIT_ID_TYPES = ["customer_id", "instance_id", "external_id", "email_hash", "phone_hash"] as const;
export type SplitIdType = (typeof SPLIT_ID_TYPES)[number];
/** `POST /api/studio/profiles/:profileId/split`. The BFF copies the audit reason into `reason`. */
export interface ProfileSplitBody {
  readonly id_type: SplitIdType;
  readonly id_value_norm: string;
}

export const CONSENT_DEFAULTS = ["subscribed", "unsubscribed", "not_subscribed"] as const;
/** `POST /api/studio/profiles/import-csv?source&default_email_consent&default_sms_consent&report=skips`, body `text/csv`. */
export interface ProfileImportResponse {
  readonly imported: number;
  readonly updated: number;
  readonly skipped: number;
  readonly skip_counts?: Readonly<Record<"duplicate" | "unchanged" | "refused", number>>;
  readonly errors: readonly { readonly row: number; readonly message: string }[];
  readonly warnings: readonly { readonly row: number; readonly message: string }[];
}

// ---- Suppressions ---------------------------------------------------------------------------------------------------

export const SUPPRESSION_CHANNELS = ["email", "sms", "push", "all"] as const;
export type SuppressionChannel = (typeof SUPPRESSION_CHANNELS)[number];

export interface SuppressionRecord {
  readonly profile_id: string;
  readonly channel: SuppressionChannel;
  readonly reason: string | null;
  readonly source: string;
  readonly since: string;
  readonly email: string | null;
  readonly phone: string | null;
}

/** `GET /api/studio/suppressions?channel&reason&source&since&until&limit&cursor`. */
export interface SuppressionsResponse {
  readonly cdpDisabled?: boolean;
  readonly suppressions: readonly SuppressionRecord[];
  readonly next_cursor: string | null;
}

/** `POST /api/studio/suppressions` as JSON. CSV bodies (`email,phone,channel,reason`) take `channel` and `source` from the query. The BFF fills `reason` from the audit reason header. */
export interface SuppressionsBulkBody {
  readonly entries: readonly { readonly email?: string; readonly phone?: string }[];
  readonly channel: SuppressionChannel;
  readonly source?: string;
}
export interface SuppressionsBulkResponse {
  readonly suppressed: number;
  readonly skipped: number;
  readonly errors: readonly { readonly row: number; readonly message: string }[];
  readonly erased: number;
  readonly created_profiles: number;
}

/** `DELETE /api/studio/suppressions`: exactly one of email, phone or profile_id. The BFF fills `reason`. */
export type UnsuppressBody = { readonly channel: SuppressionChannel } & (
  | { readonly email: string }
  | { readonly phone: string }
  | { readonly profile_id: string }
);
export interface UnsuppressResponse {
  readonly profile_id: string;
  readonly channel: SuppressionChannel;
  readonly unsuppressed: boolean;
  readonly channels: readonly string[];
  readonly profile_suppressed: boolean;
}

// ---- Metrics --------------------------------------------------------------------------------------------------------

/** `GET /api/studio/metrics`: see MetricsCatalog. Events are core, so the CDP switch never hides it. */
export type MetricsResponse = MetricsCatalog;

/** `POST /api/studio/metrics/segment`: saves an audience built by metricSegmentIr. */
export interface MetricSegmentBody {
  readonly name: string;
  readonly ir: unknown;
}
export interface MetricSegmentResponse {
  readonly audience_id: string;
  readonly name: string;
  readonly portability_tier: string;
}

export function bodyRowIssues(
  body: Readonly<Record<string, unknown>> | null,
): readonly { readonly row: number; readonly message: string }[] {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const out: { row: number; message: string }[] = [];
  const rawErrors = body?.["errors"];
  if (Array.isArray(rawErrors)) {
    for (const item of rawErrors as unknown[]) {
      if (isObj(item) && typeof item["message"] === "string") {
        out.push({ row: typeof item["row"] === "number" ? item["row"] : 0, message: item["message"] });
      }
    }
  }
  const rawRecords = body?.["records"];
  if (Array.isArray(rawRecords)) {
    for (const item of rawRecords as unknown[]) {
      if (!isObj(item)) continue;
      const idx = typeof item["index"] === "number" ? item["index"] + 1 : 0;
      const recId = typeof item["record_id"] === "string" && item["record_id"] ? `${item["record_id"]}: ` : "";
      const issues = Array.isArray(item["issues"])
        ? (item["issues"] as unknown[]).filter((x): x is string => typeof x === "string").join("; ")
        : typeof item["message"] === "string"
          ? item["message"]
          : "";
      if (issues) out.push({ row: idx, message: `${recId}${issues}` });
    }
  }
  return out;
}

export interface LiftSummary {
  as_of: string;
  journey_id: string;
  currency: string;
  window_days: number;
  split_node_id?: string | null;
  excluded_profiles: { suppressed: number; erased: number };
  arms: Record<"treatment" | "holdout", {
    profiles: number;
    converters: number;
    conversion_rate: number | null;
    gross_revenue_minor: number;
    refunds_minor: number;
    net_revenue_minor: number;
    net_revenue_per_user_minor: number | null;
  }>;
  experiment: {
    status: string;
    recommendation: "withhold" | "review_only";
    journey_version_id: string | null;
    incomplete_profiles: number;
    assigned_profiles: Record<"treatment" | "holdout", number>;
  };
  net_revenue_per_user: { absolute_lift_minor: number | null; ci95_minor: [number, number] | null };
  conversion: { absolute_lift: number | null; ci95: [number, number] | null };
}
