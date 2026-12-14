// Governance contracts shared across Archway Connections, Pixel, Composable CDP, and Semantic Layer:
//   * Poison-ID sentinel blocklist (prevents cross-user identity graph collapse on placeholder ids like "null", "0", or nil UUIDs).
//   * 4-clock skew reconciliation (occurred_at, sent_at, received_at -> effective_at with a 60s deadband).
//   * Rename-safe taxonomy definitions and 5-level column privacy classifications for the CDP Privacy Firewall.
import { z } from "zod";
import type { Family } from "./names.ts";

/** Placeholder identity values emitted by buggy SDKs, templates, or placeholders that must never link users. */
export const POISON_ID_SENTINELS: ReadonlySet<string> = new Set([
  "null",
  "undefined",
  "none",
  "nil",
  "nan",
  "anonymous",
  "anon",
  "guest",
  "unknown",
  "n/a",
  "na",
  "-1",
  "0",
  "false",
  "true",
  "00000000-0000-0000-0000-000000000000",
]);

/** Returns true when a raw identity string is a known poison sentinel (including all-zero / hyphen-only values). */
export function isPoisonIdentityId(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  const lowered = trimmed.toLowerCase();
  if (POISON_ID_SENTINELS.has(lowered)) return true;
  return /^[0-]+$/.test(trimmed);
}

/** Strips whitespace and coerces empty or poison-sentinel identity values to null. */
export function sanitizeIdentityId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || isPoisonIdentityId(trimmed)) return null;
  return trimmed;
}

/** Deadband for client/server clock skew adjustment: shifts within +/- 60 seconds leave occurred_at untouched. */
export const CLOCK_SKEW_DEADBAND_MS = 60_000;

export type ClockSkewInput = {
  occurredAt: string;
  sentAt?: string | null;
  receivedAt: string;
  deadbandMs?: number;
};

export type ReconciledTimestamp = {
  effectiveAt: string;
  skewMs: number;
  adjusted: boolean;
};

/**
 * 4-clock skew reconciliation (`occurred_at`, `sent_at`, `received_at` -> `effective_at`).
 * When `sentAt` is present and `|receivedAt - sentAt|` exceeds `deadbandMs` (default 60,000 ms),
 * `occurredAt` is shifted by `receivedAt - sentAt` so offline/mis-clocked devices do not corrupt funnels or attribution windows.
 */
export function reconcileEffectiveAt(input: ClockSkewInput): ReconciledTimestamp {
  const deadband = input.deadbandMs ?? CLOCK_SKEW_DEADBAND_MS;
  const occurredMs = Date.parse(input.occurredAt);
  const receivedMs = Date.parse(input.receivedAt);
  if (!Number.isFinite(occurredMs)) {
    const fallback = Number.isFinite(receivedMs) ? new Date(receivedMs).toISOString() : input.receivedAt;
    return { effectiveAt: fallback, skewMs: 0, adjusted: false };
  }
  const sentMs = input.sentAt ? Date.parse(input.sentAt) : Number.NaN;
  if (!Number.isFinite(sentMs) || !Number.isFinite(receivedMs)) {
    return { effectiveAt: new Date(occurredMs).toISOString(), skewMs: 0, adjusted: false };
  }
  const skewMs = receivedMs - sentMs;
  if (Math.abs(skewMs) <= deadband) {
    return { effectiveAt: new Date(occurredMs).toISOString(), skewMs, adjusted: false };
  }
  return {
    effectiveAt: new Date(occurredMs + skewMs).toISOString(),
    skewMs,
    adjusted: true,
  };
}

/**
 * 5-level column privacy classification enforced by the Composable CDP Privacy Firewall:
 *   * `approved`     - safe for both internal analytics/segmentation and external ad/rETL syncs.
 *   * `redacted`     - masked/hashed before exposure; never synced raw.
 *   * `sync_only`    - permitted in explicit hashed/governed destination syncs, hidden from general analytics queries.
 *   * `sync_blocked` - permitted in internal segmentation/analytics, refused on any external ad/rETL sync.
 *   * `blocked`      - prohibited in both analytics queries and external syncs.
 */
export const ColumnPrivacy = z.enum(["approved", "redacted", "sync_only", "sync_blocked", "blocked"]);
export type ColumnPrivacy = z.infer<typeof ColumnPrivacy>;

export const canSyncColumn = (privacy: ColumnPrivacy): boolean => privacy === "approved" || privacy === "sync_only";
export const canExposeColumnInAnalytics = (privacy: ColumnPrivacy): boolean => privacy === "approved" || privacy === "sync_blocked";

/** Lifecycle state of a canonical event or property definition in rename-safe taxonomy registries. */
export const TaxonomyStatus = z.enum(["active", "deprecated", "hidden", "blocked"]);
export type TaxonomyStatus = z.infer<typeof TaxonomyStatus>;

/** Rename-safe canonical event definition: immutable `event_type_id` decouples storage/metrics from UI display renames. */
export const CanonicalEventDef = z.object({
  event_type_id: z.string().min(1).max(128),
  canonical_name: z.string().min(1).max(128).regex(/^[a-z][a-z0-9_]*$/),
  display_name: z.string().min(1).max(256),
  family: z.enum(["page", "commerce", "lifecycle", "content", "system", "messaging", "experiment", "reviews", "support", "custom"]),
  status: TaxonomyStatus.default("active"),
  aliases: z.array(z.string().min(1).max(128)).default([]),
  description: z.string().max(1024).optional(),
});
export type CanonicalEventDef = z.infer<typeof CanonicalEventDef> & { family: Family | "custom" };

/** Canonical event or profile property definition with explicit unit and 5-level privacy firewall classification. */
export const CanonicalPropertyDef = z.object({
  property_id: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  value_type: z.enum(["string", "number", "integer", "boolean", "object", "array"]),
  privacy: ColumnPrivacy.default("approved"),
  unit: z.enum(["minor_currency", "iso4217", "ms", "seconds", "count"]).optional(),
  description: z.string().max(1024).optional(),
});
export type CanonicalPropertyDef = z.infer<typeof CanonicalPropertyDef>;
