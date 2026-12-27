import { optionalColumns, validColumn, type ProfileField } from "./profile-mapping.ts";
import type { RetlSyncDraft } from "./types.ts";
import { parseUniqueJson } from "@archwayai/connections-spec/unique-json";

const schema = "archway.connections.sync-change/v1";
export type Promotion = { schema: typeof schema } & (
  { schedule_minutes: number | null } |
  { mapping_change: { field: ProfileField; operation: "set" | "remove" } }
);
export type PromotionRequest = { promotion: Promotion; column?: string };
export type PromotionPreview = { sync_id: string; preview_version: string } & (
  { before_schedule_minutes: number | null; proposed_schedule_minutes: number | null } |
  { mapping_change: { field: ProfileField; before: string | null; after: string | null } }
);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function interval(value: unknown) {
  return value === null || (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 10080);
}

function version(value: unknown) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function isPromotion(value: unknown): value is Promotion {
  if (!record(value) || value.schema !== schema || Object.keys(value).length !== 2) return false;
  if ("schedule_minutes" in value) return interval(value.schedule_minutes);
  const change = value.mapping_change;
  return record(change) && Object.keys(change).length === 2 &&
    optionalColumns.some(([, field]) => field === change.field) &&
    (change.operation === "set" || change.operation === "remove");
}

export function readPromotion(text: string): Promotion {
  const value = parseUniqueJson(text);
  if (!isPromotion(value)) throw new Error("Invalid sync change");
  return value;
}

export function isPromotionRequest(value: unknown): value is PromotionRequest {
  if (!record(value) || !isPromotion(value.promotion)) return false;
  if ("mapping_change" in value.promotion && value.promotion.mapping_change.operation === "set") {
    return Object.keys(value).length === 2 && typeof value.column === "string" && validColumn(value.column);
  }
  return Object.keys(value).length === 1;
}

export function canExport(draft: RetlSyncDraft) {
  if (draft.status !== "approved" || "query_change" in draft) return false;
  return "mapping_change" in draft
    ? !draft.mapping_change.current_hidden && draft.mapping_change.current === draft.mapping_change.after
    : draft.current_schedule_minutes === draft.proposed_schedule_minutes;
}

export function matchesExport(draft: RetlSyncDraft, intent: Promotion) {
  if (!canExport(draft)) return false;
  if ("schedule_minutes" in intent) {
    return "proposed_schedule_minutes" in draft && draft.proposed_schedule_minutes === intent.schedule_minutes;
  }
  return "mapping_change" in draft && intent.mapping_change.field === draft.mapping_change.field &&
    intent.mapping_change.operation === (draft.mapping_change.after === null ? "remove" : "set");
}

export function matchesPreview(value: unknown, id: string, request: PromotionRequest) {
  if (!record(value) || value.sync_id !== id || !version(value.preview_version)) return false;
  if ("schedule_minutes" in request.promotion) {
    return Object.keys(value).length === 4 && interval(value.before_schedule_minutes) &&
      value.proposed_schedule_minutes === request.promotion.schedule_minutes &&
      value.before_schedule_minutes !== value.proposed_schedule_minutes;
  }
  const change = value.mapping_change;
  return Object.keys(value).length === 3 && record(change) && Object.keys(change).length === 3 &&
    change.field === request.promotion.mapping_change.field &&
    (change.before === null || (typeof change.before === "string" && validColumn(change.before))) &&
    change.after === (request.column ?? null) && change.before !== change.after;
}

export function matchesReceipt(value: unknown, preview: PromotionPreview) {
  if (!record(value) || "query_change" in value || value.sync_id !== preview.sync_id || value.status !== "pending" ||
      value.is_author !== true || value.stale !== false || value.can_approve !== false || value.can_reject !== false ||
      value.decided_at !== null || typeof value.created_at !== "string" || !Number.isFinite(Date.parse(value.created_at)) ||
      typeof value.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.id) ||
      !version(value.draft_version) || !version(value.resource_version)) return false;
  if ("mapping_change" in preview) {
    const change = value.mapping_change;
    return !("before_schedule_minutes" in value || "proposed_schedule_minutes" in value || "current_schedule_minutes" in value) &&
      record(change) &&
      change.field === preview.mapping_change.field && change.before === preview.mapping_change.before &&
      change.after === preview.mapping_change.after && change.current === change.before && !change.current_hidden;
  }
  return !("mapping_change" in value) && value.before_schedule_minutes === preview.before_schedule_minutes &&
    value.current_schedule_minutes === preview.before_schedule_minutes &&
    value.proposed_schedule_minutes === preview.proposed_schedule_minutes;
}
