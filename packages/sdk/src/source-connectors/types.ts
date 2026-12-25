// The declarative source connector contract. A connector is a spec (what it accepts and how it is signed) plus two pure functions:
//   verify(input) -> ok with the signed time, or a fixed failure reason (never the secret, never the body)
//   map(input)    -> canonical events (raw identity data only in `traits`), plus the deliveries it ignored and why
// Cursor replay (cursor-replay.ts) orders and deduplicates the mapped events by `cursor` and `eventKey`.
import { z } from "zod";

export const SOURCE_CONNECTOR_PROVIDERS = [
  "stripe", "hubspot", "recharge", "klaviyo", "attentive", "gorgias",
  "skio", "loop_subscriptions", "okendo", "yotpo", "smile_loyalty", "meta_lead_ads", "tiktok_lead_ads",
] as const;
export const SourceConnectorProviderSchema = z.enum(SOURCE_CONNECTOR_PROVIDERS);
export type SourceConnectorProvider = z.infer<typeof SourceConnectorProviderSchema>;

export const isSourceConnectorProvider = (value: string): value is SourceConnectorProvider =>
  (SOURCE_CONNECTOR_PROVIDERS as readonly string[]).includes(value);

/** Every provider in this SDK rejects a signed time more than five minutes from now. */
export const CONNECTOR_TOLERANCE_SEC = 300;

const canonicalName = z.string().min(1).max(128).regex(/^[a-z][a-z0-9_]*$/);

export const SourceConnectorSpecSchema = z.strictObject({
  provider: SourceConnectorProviderSchema,
  label: z.string().min(1).max(64),
  version: z.literal(1),
  signature: z.strictObject({
    /**
     * `stripe_v1`: hex HMAC of `t.body`. `hubspot_v3`: base64 HMAC of method+uri+body+timestamp. `recharge_sha256`: hex SHA-256 of secret+body.
     * `klaviyo_hmac_sha256`: hex HMAC of body+timestamp header. `attentive_hmac_sha256` and `gorgias_hmac_sha256`: hex HMAC of the body.
     * `skio_hmac_sha256`, `okendo_hmac_sha256`, `smile_hmac_sha256`: hex HMAC of the body. `loop_hmac_sha256`, `yotpo_hmac_sha256`: base64 HMAC of the body.
     * `meta_hub_sha256`: `sha256=` + hex HMAC of the body (no signed time; replays are absorbed by idempotent event ids).
     * `tiktok_hmac_sha256`: `t=<unix>,s=<hex>` where s is the HMAC of `t.body`.
     */
    scheme: z.enum([
      "stripe_v1", "hubspot_v3", "recharge_sha256", "klaviyo_hmac_sha256", "attentive_hmac_sha256", "gorgias_hmac_sha256",
      "skio_hmac_sha256", "loop_hmac_sha256", "okendo_hmac_sha256", "yotpo_hmac_sha256", "smile_hmac_sha256", "meta_hub_sha256", "tiktok_hmac_sha256",
    ]),
    /** Lowercase header names the provider sends the signature (and its signed time) in. */
    headers: z.array(z.string().regex(/^[a-z0-9-]+$/)).min(1).max(4),
    encoding: z.enum(["hex", "base64"]),
    /** Where the signed time comes from: a signed header, or a timestamp inside the signed body. */
    timestamp: z.enum(["header", "payload"]),
    toleranceSec: z.number().int().min(1).max(CONNECTOR_TOLERANCE_SEC),
  }),
  /** The header that names the topic when the body does not (Recharge). */
  topicHeader: z.string().regex(/^[a-z0-9-]+$/).optional(),
  events: z.array(z.strictObject({
    topic: z.string().min(1).max(128),
    eventName: canonicalName,
    type: z.enum(["track", "identify"]),
    description: z.string().min(1).max(256),
  })).min(1),
  /** Channel consent the connector reads, if any. */
  consent: z.array(z.enum(["email_marketing", "sms_marketing"])),
});
export type SourceConnectorSpec = z.infer<typeof SourceConnectorSpecSchema>;

const isoTime = z.iso.datetime({ offset: true });
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);

/** A position in a provider's stream. Ordered by `timestamp`, then `id`. `id` is the idempotency key, so a checkpoint holds no provider id. */
export const CursorPositionSchema = z.strictObject({ timestamp: isoTime, id: hex64 });
export type CursorPosition = z.infer<typeof CursorPositionSchema>;

export const CursorCheckpointSchema = z.strictObject({
  version: z.literal(1),
  workspaceId: z.string().min(1).max(128),
  sourceId: z.string().min(1).max(128),
  provider: SourceConnectorProviderSchema,
  /** The highest position emitted so far. Null before the first emission. Never moves backwards. */
  cursorTimestamp: isoTime.nullable(),
  cursorId: hex64.nullable(),
  /** How far behind the cursor a late record is still accepted. */
  lateWindowSec: z.number().int().min(0).max(30 * 86_400),
  /** Records before this time are suppressed as behind the checkpoint. `recent` holds every key emitted at or after it. Never moves backwards. */
  floorTimestamp: isoTime.nullable(),
  /** Idempotency keys emitted at or after the floor, in cursor order. Hashes only. */
  recent: z.array(z.strictObject({ at: isoTime, key: hex64 })).max(10_000),
  /** SHA-256 over every other field. A changed field without a recomputed digest fails `verifyCursorCheckpoint`. */
  digest: hex64,
});
export type CursorCheckpoint = z.infer<typeof CursorCheckpointSchema>;

/** Headers as a fetch `Headers` or a plain record. Names are matched case-insensitively. */
export type ConnectorHeaders = Headers | Readonly<Record<string, string | undefined>>;

export type ConnectorVerifyInput = {
  /** The plaintext signing secret. Never logged, never returned. */
  secret: string;
  headers: ConnectorHeaders;
  /** The exact bytes received. Signatures are over these bytes, not a re-serialized body. */
  rawBody: Uint8Array | string;
  now: Date;
  /** HubSpot v3 signs the method and the full request URL. */
  method?: string;
  uri?: string;
};

export const CONNECTOR_VERIFY_FAILURES = [
  "missing_secret", "missing_signature", "malformed_signature", "missing_timestamp", "stale_timestamp", "signature_mismatch", "invalid_payload",
] as const;
export type ConnectorVerifyFailure = typeof CONNECTOR_VERIFY_FAILURES[number];

export type ConnectorVerifyResult = { ok: true; signedAt: string } | { ok: false; reason: ConnectorVerifyFailure };

/** `suppressed` is a spam complaint: the channel is closed, as with `unsubscribed`, for a stronger reason. */
export type ConsentState = "subscribed" | "unsubscribed" | "suppressed" | "unknown";

/** Properties hold ids, statuses and integer minor-unit money. Never an email, phone or name: those go in `traits`. */
export type ConnectorPropertyValue = string | number | boolean | null;

export type ConnectorMappedEvent = {
  provider: SourceConnectorProvider;
  /** Stable across retries of the same delivery and across deliveries that describe the same fact (a refund's create and update). */
  eventKey: string;
  eventName: string;
  type: "track" | "identify";
  occurredAt: string;
  /** The provider's own record id and time, before hashing. Cursor replay hashes the key into the position. */
  cursorAt: string;
  /** The provider's customer or contact id, when the event belongs to one. */
  userId?: string;
  traits: { email?: string; phone?: string; first_name?: string; last_name?: string };
  properties: Record<string, ConnectorPropertyValue>;
  consent?: { email_marketing?: ConsentState; sms_marketing?: ConsentState };
  /** Lead capture: the source's marketing default applies to this event only when a channel in `consent` is `subscribed`. */
  requiresOptIn?: boolean;
};

export type ConnectorIgnored = { index: number; reason: string };

export type ConnectorMapInput = {
  /** The parsed body. HubSpot sends an array of events, the others one object. */
  payload: unknown;
  /** The topic header, for providers whose body does not name it (Recharge). */
  topic?: string;
};

export type ConnectorMapResult =
  | { ok: true; events: ConnectorMappedEvent[]; ignored: ConnectorIgnored[] }
  | { ok: false; reason: string };

/** One record offered to a replay: the idempotency key and position come from it. */
export type ReplayRecord = Pick<ConnectorMappedEvent, "eventKey" | "cursorAt">;

export const ReplayWindowSchema = z.strictObject({
  since: isoTime.optional(),
  until: isoTime.optional(),
  limit: z.number().int().min(1).max(10_000).default(1_000),
}).refine((w) => !w.since || !w.until || Date.parse(w.since) < Date.parse(w.until), { message: "since must be before until" });
export type ReplayWindow = z.input<typeof ReplayWindowSchema>;

export type ReplayPlanRequest = {
  checkpoint: CursorCheckpoint;
  records: readonly ReplayRecord[];
  window?: ReplayWindow;
};

export type ReplaySuppression = "duplicate" | "behind_checkpoint" | "out_of_window" | "invalid_cursor";

export type ReplayPlanEntry = { index: number; idempotencyKey: string; position: CursorPosition };

export type ReplayPlanResult =
  | {
    ok: true;
    /** In cursor order. Emitting exactly these, then storing `nextCheckpoint`, makes a re-run of the same window emit nothing. */
    emit: ReplayPlanEntry[];
    suppressed: { index: number; idempotencyKey: string | null; reason: ReplaySuppression }[];
    /** Indexes of eligible records past `limit`, left for the next run. */
    deferred: number[];
    nextCheckpoint: CursorCheckpoint;
  }
  | { ok: false; reason: "checkpoint_invalid" | "checkpoint_tampered" | "invalid_window" };
