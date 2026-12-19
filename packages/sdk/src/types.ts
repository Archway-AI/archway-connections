// The destination adapter contract. An adapter is three pure-ish functions and a few declarations:
//   map(event)      -> one vendor item, or a skip with a reason (no I/O; runs at routing and again at send time)
//   send(items)     -> exactly ONE HTTP request for this batch (plus the token request an OAuth vendor needs); returns one outcome per item
//   classify(error) -> retry | drop | reauth
// The worker owns everything else: the queue, retries, backoff, rate limits, the delivery log, secret scrubbing and splitting a rejected batch.
import type { z } from "zod";
import type { ArchwayEvent, ConsentCategory } from "@archwayai/connections-spec";

export type { ConsentCategory };

/** What the worker does with a failed item. `reauth` parks the delivery and flags the destination (credentials missing, expired or revoked). */
export type ErrorClass = "retry" | "drop" | "reauth";

export type DeliveryError = {
  message: string;
  /** HTTP status, when the vendor answered. */
  status?: number;
  /** The vendor's own error code, for the log. */
  code?: string;
  /** From a Retry-After header or the vendor's body. */
  retryAfterMs?: number;
  /** The request never got an answer (DNS, reset, timeout). */
  network?: boolean;
  /**
   * With `network`: the vendor may have received and processed the request (a timeout or a reset after the request left). `false` when the request cannot have arrived (the name did not
   * resolve, the connection was refused). Unset is read as ambiguous. A destination that cannot take the same event twice must not resend an ambiguous failure on its own.
   */
  ambiguous?: boolean;
};

export type ItemOutcome = { ok: true } | { ok: false; error: DeliveryError };

/** One HTTP request as the delivery log records it. No secrets: the URL is redacted and the body is a summary. */
export type HttpRecord = {
  method: string;
  url: string;
  status?: number;
  durationMs: number;
  request: Record<string, unknown>;
  responseExcerpt?: string;
};

export type SendResult = {
  /** The requests this send made, in order (an OAuth token request first, when there is one). */
  http: HttpRecord[];
  /** One per item, same order. */
  outcomes: ItemOutcome[];
  /** Nothing left the process (a destination in test mode with no vendor sandbox). */
  dryRun?: boolean;
};

export type MappedItem = {
  eventId: string;
  /** The vendor's JSON for this one event. May hold raw or hashed identity data: never log it. */
  item: unknown;
  /** Names of the identity inputs present (`em`, `ph`, `fbp`, ...): feeds destination health. Names only, never values. */
  matchInputs: string[];
  vendorEventName: string;
};

export type MapResult = ({ kind: "item" } & Omit<MappedItem, "eventId">) | { kind: "skip"; reason: string };

/** Routing-only outcome (match inputs + vendor event name or skip reason) without building or hashing outbound vendor payloads. */
export type RouteCheckResult = { kind: "item"; matchInputs: string[]; vendorEventName: string } | { kind: "skip"; reason: string };

export type MapContext<C> = { config: C; testMode: boolean; now: Date };

export type SendContext<C> = {
  config: C;
  credentials: Record<string, string>;
  testMode: boolean;
  /** Injected. Tests and the end-to-end run replace it; production uses global fetch. */
  fetch: typeof fetch;
  now: Date;
  signal?: AbortSignal;
};

export type AdapterLimits = {
  /** Most items in one request. */
  maxBatchSize: number;
  /** Requests per second across all workers for one destination. */
  requestsPerSecond: number;
};

export interface DestinationAdapter<C = Record<string, unknown>> {
  readonly type: string;
  readonly label: string;
  /** The consent category the destination needs. A config may only make it stricter. */
  readonly category: ConsentCategory;
  readonly limits: AdapterLimits;
  /** Names the credential source is asked for. Values arrive in `SendContext.credentials`. */
  readonly credentialKeys: readonly string[];
  /** The non-secret settings (pixel id, measurement id, customer id, mapping overrides), validated when a destination is saved. */
  readonly configSchema: z.ZodType<C>;
  /**
   * A problem with a config that parses but must not be used (a url the operator did not allow). Checked when an admin saves a destination; the adapter's send() checks again,
   * because a stored config can outlive a changed allow-list. Absent: nothing to check.
   */
  configProblem?(config: C): string | undefined;
  /**
   * `person`: the vendor needs a person's events in the order they arrived (Klaviyo: the profile before the events that name it). The router stamps each delivery
   * with the person's primary key, and the worker sends at most one delivery per (destination, person) at a time, oldest first. Never a global order.
   */
  readonly ordering?: "person";
  /**
   * Can this item be sent again without the vendor counting it twice? Default: yes (every item). A vendor that deduplicates on an id the item carries (Meta event_id, a GA4
   * transaction_id, Klaviyo unique_id) answers true. A destination that has no key to deduplicate on answers false for such an item (GA4 events with no transaction id).
   * The worker never resends a false item after a send whose answer was lost, or after a lease expired mid-send: it records `maybe_delivered` and leaves the decision to an operator's replay.
   */
  idempotent?(item: MappedItem): boolean;
  /** Items with different keys never share a request (GA4: one client id per request). Default: one group. */
  groupKey?(item: MappedItem): string;
  /** Optional lightweight routing check returning identical `{ kind, matchInputs, vendorEventName, reason }` to `map()` without hashing or constructing vendor bodies. */
  route?(event: ArchwayEvent, ctx: MapContext<C>): RouteCheckResult;
  map(event: ArchwayEvent, ctx: MapContext<C>): MapResult;
  send(items: MappedItem[], ctx: SendContext<C>): Promise<SendResult>;
  classify(error: DeliveryError): ErrorClass;
}

/** The mapping overrides every destination's config carries. A null value skips that event; a string renames it. */
export type EventMap = Record<string, string | null>;
