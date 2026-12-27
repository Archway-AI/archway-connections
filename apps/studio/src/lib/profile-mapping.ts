import type { RetlSyncRecord } from "./types.ts";

export const optionalColumns = [
  ["First name", "first_name"],
  ["Last name", "last_name"],
  ["City", "city"],
  ["Region", "region"],
  ["Postal code", "postal_code"],
  ["Country", "country"],
] as const;

export type ProfileField = typeof optionalColumns[number][1];
export type MappingChange = { field: ProfileField; column: string | null };
export type DraftProposal = { mapping_change: MappingChange } | { schedule_minutes: number | null };
export type MappingReview = {
  readonly field: ProfileField;
  readonly before: string | null;
  readonly after: string | null;
  readonly current: string | null;
  readonly current_hidden?: true;
};

export function validColumn(column: string) {
  return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(column) && !/^(prototype|constructor|__proto__)$/i.test(column);
}

export function mappingIssue(
  sync: Pick<RetlSyncRecord, "primary_key_column" | "column_mapping">,
  field: ProfileField,
  column: string | null,
) {
  const mapping = sync.column_mapping;
  const before = mapping?.[field] ?? null;
  if (before !== null && !validColumn(before)) return "This column name cannot be changed in a draft.";
  if (column === before) return "Choose a different column or field.";
  if (column !== null && !validColumn(column)) return "Start with a letter or underscore and use only letters, numbers and underscores.";
  const reserved = [
    sync.primary_key_column, mapping?.user_id, mapping?.email, mapping?.consent_scope,
    ...optionalColumns.filter(([, key]) => key !== field).map(([, key]) => mapping?.[key]),
    ...Object.values(mapping?.traits ?? {}),
  ];
  if (before !== null && reserved.some(name => name?.toLowerCase() === before.toLowerCase())) {
    return "This field shares a source column. A draft could not restore it after a change.";
  }
  if (column !== null && reserved.some(name => name?.toLowerCase() === column.toLowerCase())) {
    return "Choose an unused column. Keys and mapped columns are reserved.";
  }
  return null;
}

export function matchesDraftChange(
  saved: { mapping_change: MappingReview } | { proposed_schedule_minutes: number | null },
  proposal: DraftProposal,
) {
  if ("query_change" in saved) return false;
  if ("mapping_change" in proposal) {
    return "mapping_change" in saved && !("proposed_schedule_minutes" in saved) &&
      saved.mapping_change.field === proposal.mapping_change.field &&
      saved.mapping_change.after === proposal.mapping_change.column;
  }
  return !("mapping_change" in saved) && saved.proposed_schedule_minutes === proposal.schedule_minutes;
}
