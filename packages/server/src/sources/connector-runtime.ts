// Connects the declarative source connectors (packages/sdk/src/source-connectors) to this server: the sealed secret, the body cap,
// canonical events, preview and replay planning. Everything here returns ids, hashes, counts and fixed reasons. Never a secret, never a trait value.
import { allowsIdentityLinking, applyConsentGate, EventEnvelope } from "@archwayai/connections-spec";
import type { ConsentScope } from "@archwayai/connections-spec";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import {
  connectorEventIdempotencyKey, createInitialCursor, getSourceConnectorSpec, isSourceConnectorProvider, mapConnectorWebhook, planCursorReplay,
  verifyConnectorWebhook, verifyCursorCheckpoint, verifyMetaLeadAdsHandshake,
} from "@archwayai/connections-sdk";
import type {
  ConnectorMapInput, ConnectorMappedEvent, ConnectorVerifyFailure, CursorCheckpoint, ReplayWindow, SourceConnectorProvider,
} from "@archwayai/connections-sdk";
import { projectEventToCdpAndJourneys } from "../cdp/bridge.ts";
import { withdrawalFor } from "../consent-withdrawal.ts";
import { runWithSystemScope, runWithWorkspaceScope } from "../db/client.ts";
import { events as eventsTable, sources } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { inTransaction } from "../deps.ts";
import { canonicalStoredPersonKeys, ingestRaw } from "../ingest.ts";
import type { IngestResult, SourceRow } from "../ingest.ts";
import { attributeRequest, MAX_BATCH } from "../order-attribution.ts";
import { acquireErasureLocks, erasureGuardsForKeys, hasAnyErasureTombstone } from "../lifecycle.ts";
import { routeEvent, storedEvent } from "../router.ts";
import { unseal } from "../secrets.ts";
import { connectorProviderOfKind } from "./providers.ts";
import { readWebhookBytes } from "./webhook-auth.ts";

export const CONNECTOR_MAX_BODY_BYTES = 512 * 1024;

/** The AAD a connector source's signing secret is sealed under. A secret sealed for another provider or source does not open. */
export const connectorAad = (workspaceId: string, sourceId: string, provider: SourceConnectorProvider) =>
  `connector:${workspaceId}:${sourceId}:${provider}`;

export type ConnectorIngestStatus = "accepted" | "deduplicated" | "rejected" | "blocked";

/** The two places the runtime touches storage. Routes take one, so tests run without PostgreSQL. */
export type ConnectorStore = {
  /** An enabled source by id, any workspace. The caller checks the workspace. */
  findSource(sourceId: string): Promise<SourceRow | undefined>;
  ingest(source: SourceRow, events: CanonicalConnectorEvent[]): Promise<ConnectorIngestStatus[]>;
};

export type CanonicalConnectorEvent = { idempotencyKey: string; scope: ConsentScope; event: Record<string, unknown> };

const statusOf = (r: IngestResult | undefined): ConnectorIngestStatus =>
  !r ? "rejected" : r.status === "accepted" ? "accepted" : r.status === "duplicate" ? "deduplicated" : r.status === "rejected" ? "rejected" : "blocked";

async function findStripeCheckoutEmail(deps: Deps, source: SourceRow, pi: string): Promise<string | undefined> {
  const [checkoutRow] = await deps.db
    .select({ payload: eventsTable.payload, consentScope: eventsTable.consentScope })
    .from(eventsTable)
    .where(and(
      eq(eventsTable.workspaceId, source.workspaceId),
      eq(eventsTable.sourceId, source.id),
      eq(eventsTable.eventName, "stripe_checkout_completed"),
      sql`(${eventsTable.payload} -> 'properties' ->> 'payment_intent_id') = ${pi}`,
    ))
    .orderBy(desc(eventsTable.receivedAt))
    .limit(1);
  if (!checkoutRow || !allowsIdentityLinking(checkoutRow.consentScope as ConsentScope)) return undefined;
  const email = (checkoutRow.payload?.traits as Record<string, unknown> | undefined)?.email;
  return typeof email === "string" && email.trim() ? email.trim() : undefined;
}

const stripePurchaseEventId = (source: SourceRow, pi: string) =>
  connectorEventIdempotencyKey({ workspaceId: source.workspaceId, sourceId: source.id, provider: "stripe", eventKey: `purchase:${pi}` });

async function findStoredPurchaseOrderId(deps: Deps, source: SourceRow, pi: string): Promise<string | undefined> {
  const [storedPurchase] = await deps.db
    .select({ payload: eventsTable.payload })
    .from(eventsTable)
    .where(and(eq(eventsTable.workspaceId, source.workspaceId), eq(eventsTable.sourceId, source.id), eq(eventsTable.eventId, stripePurchaseEventId(source, pi))))
    .limit(1);
  const storedProps = storedPurchase?.payload?.properties as Record<string, unknown> | undefined;
  return typeof storedProps?.order_id === "string" && storedProps.order_id ? storedProps.order_id : undefined;
}

/** A refund stored before its purchase fell back to the payment intent as its order_id. Idempotent: only rows still on that fallback change. */
async function alignStoredRefundOrderIds(deps: Deps, source: SourceRow, pi: string, orderId: string): Promise<void> {
  await deps.db.execute(sql`
    UPDATE events
    SET payload = jsonb_set(payload, '{properties,order_id}', to_jsonb(${orderId}::text), true)
    WHERE workspace_id = ${source.workspaceId}::uuid
      AND source_id = ${source.id}::uuid
      AND event_name = 'refund'
      AND (payload -> 'properties' ->> 'payment_intent_id') = ${pi}
      AND (payload -> 'properties' ->> 'order_id') = ${pi}
  `);
}

async function reconcileStripeBeforeIngest(
  deps: Deps,
  source: SourceRow,
  item: CanonicalConnectorEvent,
  batchOrderByPi: ReadonlyMap<string, string>,
  batchEmailByPi: ReadonlyMap<string, string>,
): Promise<void> {
  const ev = item.event;
  const props = ev.properties && typeof ev.properties === "object" ? (ev.properties as Record<string, unknown>) : undefined;
  if (!props || props.provider !== "stripe") return;
  const pi = typeof props.payment_intent_id === "string" && props.payment_intent_id ? props.payment_intent_id : undefined;
  if (!pi) return;

  if (ev.event_name === "refund") {
    // Prefer a purchase in the same batch (e.g. live replay), else copy order_id from the stored purchase for this payment intent.
    const orderId = batchOrderByPi.get(pi) ?? await findStoredPurchaseOrderId(deps, source, pi);
    if (orderId) props.order_id = orderId;
    return;
  }

  if (ev.event_name === "purchase" && allowsIdentityLinking(item.scope)) {
    const traitsObj = ev.traits && typeof ev.traits === "object" ? (ev.traits as Record<string, unknown>) : {};
    if (typeof traitsObj.email === "string" && traitsObj.email.trim()) return;
    const email = batchEmailByPi.get(pi) ?? await findStripeCheckoutEmail(deps, source, pi);
    if (email) {
      ev.traits = { ...traitsObj, email };
    }
  }
}

type EmailEnrichment = {
  merged: ReturnType<typeof storedEvent>;
  gated: ReturnType<typeof applyConsentGate>;
  addedKeys: string[];
  /** Every person key the update can touch: the row's own plus the ones the email adds. */
  lockKeys: string[];
};

/** What adding the email would change on a stored purchase, or undefined when there is nothing to add. */
function planEmailEnrichment(source: SourceRow, row: typeof eventsTable.$inferSelect, checkoutEmail: string): EmailEnrichment | undefined {
  if (!allowsIdentityLinking(row.consentScope as ConsentScope)) return undefined;
  const p = storedEvent(row.payload);
  if (typeof p.traits?.email === "string" && p.traits.email.trim()) return undefined;
  const merged = { ...p, traits: { ...p.traits, email: checkoutEmail } };
  const gated = applyConsentGate(merged, row.consentScope as ConsentScope);
  const addedKeys = canonicalStoredPersonKeys(gated);
  return { merged, gated, addedKeys, lockKeys: erasureGuardsForKeys(source.workspaceId, [...row.personKeys, ...addedKeys]).lockKeys };
}

const ENRICH_ATTEMPTS = 3;

/**
 * Adds the checkout email to a stored guest purchase. Takes locks in erasePerson's order, erasure locks first and the row lock second,
 * so the two cannot deadlock. An unlocked read names the keys to lock. When the row changed between the reads and now names a key
 * not yet locked, the transaction ends and the next attempt starts over: no lock is ever taken after the row lock.
 */
async function enrichStoredStripePurchaseEmail(deps: Deps, source: SourceRow, pi: string, checkoutEmail: string): Promise<void> {
  const purchase = and(eq(eventsTable.workspaceId, source.workspaceId), eq(eventsTable.sourceId, source.id), eq(eventsTable.eventId, stripePurchaseEventId(source, pi)));
  for (let attempt = 0; attempt < ENRICH_ATTEMPTS; attempt++) {
    const outcome = await inTransaction(deps, async (tx): Promise<"done" | "retry"> => {
      const [seen] = await tx.db.select().from(eventsTable).where(purchase).limit(1);
      const planned = seen && planEmailEnrichment(source, seen, checkoutEmail);
      if (!planned) return "done";
      await acquireErasureLocks(tx.db, planned.lockKeys);
      const [purchaseRow] = await tx.db.select().from(eventsTable).where(purchase).limit(1).for("update");
      const plan = purchaseRow && planEmailEnrichment(source, purchaseRow, checkoutEmail);
      if (!plan) return "done";
      const locked = new Set(planned.lockKeys);
      if (plan.lockKeys.some((key) => !locked.has(key))) return "retry";
      // The erasure locks are held, so a concurrent DSAR erasure cannot commit between this check and the update.
      if (await hasAnyErasureTombstone(tx.db, source.workspaceId, erasureGuardsForKeys(source.workspaceId, plan.addedKeys).tombstoneHashes)) return "done";
      const withdrawn = await withdrawalFor(tx, source.workspaceId, plan.addedKeys, purchaseRow.occurredAt);
      if (withdrawn === "denied" || withdrawn === "unknown") return "done";
      const nextScope: ConsentScope = withdrawn ?? (purchaseRow.consentScope as ConsentScope);
      const finalGated = nextScope === purchaseRow.consentScope ? plan.gated : applyConsentGate(plan.merged, nextScope);
      const mergedKeys = [...new Set([...purchaseRow.personKeys, ...canonicalStoredPersonKeys(finalGated)])];
      const [updated] = await tx.db
        .update(eventsTable)
        .set({ consentScope: nextScope, payload: finalGated as unknown as Record<string, unknown>, personKeys: mergedKeys })
        .where(eq(eventsTable.id, purchaseRow.id))
        .returning();
      if (!updated) return "done";
      await routeEvent(tx, updated, undefined, { allowSkippedUpgrade: true });
      if (tx.cdpEnabled) await projectEventToCdpAndJourneys(tx, updated);
      return "done";
    });
    if (outcome === "done") return;
  }
}

/**
 * Reciprocal post-commit Stripe reconciliation.
 * Running after ingest on BOTH `stripe_checkout_completed` and `purchase` ensures that even when the two webhooks
 * overlap concurrently, whichever transaction commits second sees the other's committed row and enriches the guest purchase.
 * A deduplicated purchase is reconciled too: its first delivery may have committed without the email before failing.
 * Out-of-order refunds are aligned from both sides: the purchase fixes refunds stored before it, and a refund fixes itself
 * when its purchase committed while the refund was being ingested.
 */
export async function reconcileStripeAfterIngest(deps: Deps, source: SourceRow, item: CanonicalConnectorEvent, status: ConnectorIngestStatus): Promise<void> {
  const ev = item.event;
  const props = ev.properties && typeof ev.properties === "object" ? (ev.properties as Record<string, unknown>) : undefined;
  const traitsObj = ev.traits && typeof ev.traits === "object" ? (ev.traits as Record<string, unknown>) : undefined;
  if (!props || props.provider !== "stripe") return;
  const pi = typeof props.payment_intent_id === "string" && props.payment_intent_id ? props.payment_intent_id : undefined;
  if (!pi) return;
  const email = typeof traitsObj?.email === "string" && traitsObj.email.trim() ? traitsObj.email.trim() : undefined;

  if (ev.event_name === "stripe_checkout_completed" && allowsIdentityLinking(item.scope)) {
    if (email) await enrichStoredStripePurchaseEmail(deps, source, pi, email);
    return;
  }

  if (ev.event_name === "purchase") {
    if (allowsIdentityLinking(item.scope) && (status === "deduplicated" || !email)) {
      const checkoutEmail = email ?? await findStripeCheckoutEmail(deps, source, pi);
      if (checkoutEmail) await enrichStoredStripePurchaseEmail(deps, source, pi, checkoutEmail);
    }
    const orderId = typeof props.order_id === "string" && props.order_id ? props.order_id : undefined;
    if (orderId && orderId !== pi) await alignStoredRefundOrderIds(deps, source, pi, orderId);
    return;
  }

  if (ev.event_name === "refund" && (status === "deduplicated" || props.order_id === pi)) {
    const orderId = await findStoredPurchaseOrderId(deps, source, pi);
    if (orderId && orderId !== pi) await alignStoredRefundOrderIds(deps, source, pi, orderId);
  }
}

export function dbConnectorStore(deps: Deps): ConnectorStore {
  return {
    async findSource(sourceId) {
      const [row] = await runWithSystemScope(() =>
        deps.db.select().from(sources).where(and(eq(sources.id, sourceId), isNull(sources.disabledAt))).limit(1),
      );
      return row;
    },
    async ingest(source, events) {
      return runWithWorkspaceScope(source.workspaceId, async () => {
        const batchOrderByPi = new Map<string, string>();
        const batchEmailByPi = new Map<string, string>();
        for (const item of events) {
          const props = item.event.properties && typeof item.event.properties === "object" ? (item.event.properties as Record<string, unknown>) : undefined;
          if (!props || props.provider !== "stripe") continue;
          const pi = typeof props.payment_intent_id === "string" && props.payment_intent_id ? props.payment_intent_id : undefined;
          if (!pi) continue;
          if (item.event.event_name === "purchase" && typeof props.order_id === "string" && props.order_id) {
            batchOrderByPi.set(pi, props.order_id);
          } else if (item.event.event_name === "stripe_checkout_completed" && allowsIdentityLinking(item.scope)) {
            const email = (item.event.traits as Record<string, unknown> | undefined)?.email;
            if (typeof email === "string" && email.trim()) batchEmailByPi.set(pi, email.trim());
          }
        }
        for (const item of events) await reconcileStripeBeforeIngest(deps, source, item, batchOrderByPi, batchEmailByPi);
        // As on the collection routes: what the events name is recorded before one of them is stored, with the order and the email that the lines above gave them. A failure answers 503, and the sender sends them again.
        for (let i = 0; i < events.length; i += MAX_BATCH) await attributeRequest(deps, source, events.slice(i, i + MAX_BATCH).map((e) => e.event), {});
        // Chunk contiguous runs by consent scope so batch order is preserved (e.g. email identify before opt-out)
        // while a channel opt-out narrows the scope of its own event only.
        const out = new Array<ConnectorIngestStatus>(events.length);
        let start = 0;
        while (start < events.length) {
          const scope = events[start]!.scope;
          let end = start + 1;
          while (end < events.length && events[end]!.scope === scope) end++;
          const slice = events.slice(start, end);
          const results = await ingestRaw(deps, { ...source, defaultConsentScope: scope }, slice.map((e) => e.event), {});
          for (let i = 0; i < slice.length; i++) out[start + i] = statusOf(results[i]);
          start = end;
        }
        for (let i = 0; i < events.length; i++) {
          const status = out[i];
          if (status === "accepted" || status === "deduplicated") {
            await reconcileStripeAfterIngest(deps, source, events[i]!, status);
          }
        }
        return out;
      });
    },
  };
}

/** The signing secret, or undefined when the source has none, it was sealed for something else, or the key cannot open it. */
export function connectorSecret(deps: Pick<Deps, "secretKey" | "previousSecretKeys">, source: SourceRow, provider: SourceConnectorProvider): string | undefined {
  if (!source.hmacSecretSealed?.startsWith("v2.")) return undefined;
  try {
    return unseal(source.hmacSecretSealed, deps.secretKey, { previousSecretKeys: deps.previousSecretKeys, aad: connectorAad(source.workspaceId, source.id, provider) });
  } catch {
    return undefined;
  }
}

/**
 * The canonical `archway.event.v1` payload of one mapped event. Its event id is the idempotency key, so a redelivery deduplicates at ingest.
 * A user id is scoped to the source, so two Stripe accounts' `cus_1` are two people.
 */
export function canonicalConnectorEvent(source: Pick<SourceRow, "id" | "workspaceId" | "defaultConsentScope">, e: ConnectorMappedEvent): CanonicalConnectorEvent {
  const idempotencyKey = connectorEventIdempotencyKey({ workspaceId: source.workspaceId, sourceId: source.id, provider: e.provider, eventKey: e.eventKey });
  const optedOut =
    e.consent?.email_marketing === "unsubscribed" ||
    e.consent?.email_marketing === "suppressed" ||
    e.consent?.sms_marketing === "unsubscribed" ||
    e.consent?.sms_marketing === "suppressed";
  // A lead form grants marketing only through an explicit opt-in on the form itself.
  const unconsented = e.requiresOptIn === true && e.consent?.email_marketing !== "subscribed" && e.consent?.sms_marketing !== "subscribed";
  return {
    idempotencyKey,
    // A channel opt-out or a missing lead opt-in can narrow this event's scope. Neither grants consent the source does not have.
    scope: (optedOut || unconsented) && source.defaultConsentScope === "marketing" ? "analytics" : source.defaultConsentScope,
    event: {
      event_id: idempotencyKey, event_name: e.eventName, type: e.type, source: "server", build: `connector-${e.provider}`,
      occurred_at: e.occurredAt,
      identity: { user_id: e.userId ? `${e.provider}:${source.id}:${e.userId}` : null },
      traits: e.traits, properties: { ...e.properties, provider: e.provider },
    },
  };
}

/** Paths of the canonical schema's complaints, without the values. */
export function canonicalIssues(event: Record<string, unknown>): string[] {
  const parsed = EventEnvelope.safeParse(event);
  return parsed.success ? [] : parsed.error.issues.map((i) => i.path.join(".") || "(root)");
}

export type WebhookRequest = {
  provider: string;
  sourceId: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  method: string;
  /** The URL the provider signed (HubSpot). */
  uri: string;
  now: Date;
  /** Runs after the signature is verified and before anything is stored. A refusal answers 429. */
  admit?: (source: SourceRow) => { ok: boolean; retryAfterSec: number };
};

export type WebhookOutcome =
  | { status: 401 | 404 | 413 | 400; error: string; reason?: ConnectorVerifyFailure }
  | { status: 429; error: "rate_limited"; retryAfterSec: number }
  | { status: 202; source: SourceRow; receipt: ConnectorReceipt };

export type ConnectorReceipt = {
  status: "accepted" | "ignored";
  provider: SourceConnectorProvider;
  received: number;
  ignored: number;
  events: { idempotency_key: string; event_name: string; status: ConnectorIngestStatus }[];
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseBody(raw: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return undefined;
  }
}

/**
 * The webhook path, in the order that fails closed: an unknown provider is 404; a bad source id, a missing or unopenable secret and a bad
 * signature are all the same 401, so the answer does not tell a caller which sources exist. Only a verified body is parsed.
 */
export async function receiveConnectorWebhook(deps: Deps, store: ConnectorStore, req: WebhookRequest): Promise<WebhookOutcome> {
  if (!isSourceConnectorProvider(req.provider)) return { status: 404, error: "unknown_provider" };
  const provider = req.provider;
  if (!UUID_RE.test(req.sourceId)) return { status: 401, error: "unauthorized" };
  const raw = await readWebhookBytes(req.body, CONNECTOR_MAX_BODY_BYTES);
  if (!raw) return { status: 413, error: "payload_too_large" };
  const source = await store.findSource(req.sourceId);
  const secret = source && connectorProviderOfKind(source.kind) === provider ? connectorSecret(deps, source, provider) : undefined;
  if (!source || !secret) return { status: 401, error: "unauthorized" };
  const verified = verifyConnectorWebhook(provider, { secret, headers: req.headers, rawBody: raw, now: req.now, method: req.method, uri: req.uri });
  if (!verified.ok) {
    deps.log?.({ msg: "connector_webhook_rejected", provider, source_id: source.id, reason: verified.reason });
    return { status: 401, error: "unauthorized", reason: verified.reason };
  }
  const slot = req.admit?.(source);
  if (slot && !slot.ok) return { status: 429, error: "rate_limited", retryAfterSec: slot.retryAfterSec };
  const payload = parseBody(raw);
  if (payload === undefined) return { status: 400, error: "invalid_json" };
  const topicHeader = getSourceConnectorSpec(provider)?.topicHeader;
  const mapped = mapConnectorWebhook(provider, { payload, topic: topicHeader ? req.headers.get(topicHeader) ?? undefined : undefined });
  if (!mapped.ok) {
    deps.log?.({ msg: "connector_webhook_unmapped", provider, source_id: source.id });
    return { status: 400, error: "invalid_webhook" };
  }
  const canonical = mapped.events.map((e) => canonicalConnectorEvent(source, e));
  const statuses = canonical.length ? await store.ingest(source, canonical) : [];
  return {
    status: 202, source,
    receipt: {
      status: canonical.length ? "accepted" : "ignored", provider, received: mapped.events.length + mapped.ignored.length, ignored: mapped.ignored.length,
      events: canonical.map((c, i) => ({ idempotency_key: c.idempotencyKey, event_name: String(c.event.event_name), status: statuses[i] ?? "rejected" })),
    },
  };
}

export type HandshakeRequest = { provider: string; sourceId: string; mode?: string; verifyToken?: string; challenge?: string };
export type HandshakeOutcome = { status: 200; challenge: string } | { status: 401 | 404; error: string };

/**
 * The subscription handshake some providers run with a GET before they deliver (Meta Lead Ads). Only a provider that has one answers.
 * A bad source id, a missing secret, a wrong token and a wrong mode are all the same 401, so the answer does not tell a caller which sources exist.
 */
export async function answerConnectorHandshake(deps: Deps, store: ConnectorStore, req: HandshakeRequest): Promise<HandshakeOutcome> {
  if (req.provider !== "meta_lead_ads") return { status: 404, error: "unknown_provider" };
  const provider: SourceConnectorProvider = req.provider;
  if (!UUID_RE.test(req.sourceId)) return { status: 401, error: "unauthorized" };
  const source = await store.findSource(req.sourceId);
  const secret = source && connectorProviderOfKind(source.kind) === provider ? connectorSecret(deps, source, provider) : undefined;
  if (!source || !secret) return { status: 401, error: "unauthorized" };
  const result = verifyMetaLeadAdsHandshake({ secret, mode: req.mode, verifyToken: req.verifyToken, challenge: req.challenge });
  if (!result.ok) {
    deps.log?.({ msg: "connector_handshake_rejected", provider, source_id: source.id, reason: result.reason });
    return { status: 401, error: "unauthorized" };
  }
  return { status: 200, challenge: result.challenge };
}

/** What a reviewer may see of a mapped event: names, ids, money, consent and which traits exist. Never a trait value. */
export function describeMappedEvent(source: Pick<SourceRow, "id" | "workspaceId" | "defaultConsentScope"> | undefined, e: ConnectorMappedEvent) {
  // Without a source there is no idempotency key, but the canonical shape can still be checked.
  const probe = canonicalConnectorEvent(source ?? PREVIEW_SOURCE, e);
  return {
    event_name: e.eventName, type: e.type, occurred_at: e.occurredAt,
    idempotency_key: source ? probe.idempotencyKey : null,
    properties: e.properties, trait_keys: Object.keys(e.traits).sort(), consent: e.consent ?? null,
    canonical_issues: canonicalIssues(probe.event),
  };
}
const PREVIEW_SOURCE = { id: "preview", workspaceId: "preview", defaultConsentScope: "unknown" } as const;

export type PreviewInput = {
  provider: SourceConnectorProvider;
  map: ConnectorMapInput;
  /** Optional: check a signature against a source's sealed secret. */
  signature?: { source: SourceRow; headers: Record<string, string>; rawBody: string; method?: string; uri?: string; now: Date };
};

/** Maps a sample delivery and optionally checks its signature. Writes nothing. */
export function previewConnector(deps: Pick<Deps, "secretKey" | "previousSecretKeys">, input: PreviewInput) {
  const mapped = mapConnectorWebhook(input.provider, input.map);
  const source = input.signature?.source;
  let signature: { checked: false } | { checked: true; ok: boolean; reason?: ConnectorVerifyFailure };
  if (!input.signature) {
    signature = { checked: false };
  } else {
    const secret = connectorSecret(deps, input.signature.source, input.provider);
    const result = secret
      ? verifyConnectorWebhook(input.provider, { secret, headers: input.signature.headers, rawBody: input.signature.rawBody, now: input.signature.now, method: input.signature.method, uri: input.signature.uri })
      : { ok: false as const, reason: "missing_secret" as const };
    signature = result.ok ? { checked: true, ok: true } : { checked: true, ok: false, reason: result.reason };
  }
  return {
    provider: input.provider,
    mapped: mapped.ok
      ? { ok: true as const, events: mapped.events.map((e) => describeMappedEvent(source, e)), ignored: mapped.ignored }
      : { ok: false as const, reason: mapped.reason },
    signature,
    writes: 0,
  };
}

export type ReplayInput = {
  provider: SourceConnectorProvider;
  source: SourceRow;
  checkpoint?: unknown;
  deliveries: ConnectorMapInput[];
  window?: ReplayWindow;
  mode: "dry_run" | "live";
};

export type ReplayOutcome =
  | { ok: false; status: 400 | 409; error: string }
  | {
    ok: true;
    body: {
      mode: "dry_run" | "live"; provider: SourceConnectorProvider; source_id: string;
      plan: {
        emit: { idempotency_key: string; event_name: string; position: { timestamp: string; id: string } }[];
        suppressed: { idempotency_key: string | null; reason: string }[];
        deferred: number;
        unmapped: { delivery: number; reason: string }[];
      };
      checkpoint: CursorCheckpoint;
      checkpoint_digest: string;
      ingest: { idempotency_key: string; status: ConnectorIngestStatus }[] | null;
    };
  };

/**
 * Maps a set of deliveries, plans an idempotent slice against the checkpoint, and in live mode ingests what the plan emits. The caller stores
 * the returned checkpoint. Re-sending the same deliveries with it emits nothing.
 */
export async function planConnectorReplay(store: ConnectorStore, input: ReplayInput): Promise<ReplayOutcome> {
  const { source, provider } = input;
  if (connectorProviderOfKind(source.kind) !== provider) {
    return { ok: false, status: 400, error: "source_kind_mismatch" };
  }
  let checkpoint: CursorCheckpoint;
  if (input.checkpoint === undefined) {
    checkpoint = createInitialCursor({ workspaceId: source.workspaceId, sourceId: source.id, provider });
  } else {
    const verified = verifyCursorCheckpoint(input.checkpoint);
    if (!verified.ok) return { ok: false, status: 400, error: verified.reason };
    checkpoint = verified.checkpoint;
    if (checkpoint.workspaceId !== source.workspaceId || checkpoint.sourceId !== source.id || checkpoint.provider !== provider) {
      return { ok: false, status: 409, error: "checkpoint_scope_mismatch" };
    }
  }
  const events: ConnectorMappedEvent[] = [];
  const unmapped: { delivery: number; reason: string }[] = [];
  input.deliveries.forEach((delivery, i) => {
    const mapped = mapConnectorWebhook(provider, delivery);
    if (mapped.ok) events.push(...mapped.events);
    else unmapped.push({ delivery: i, reason: mapped.reason });
  });
  const plan = planCursorReplay({ checkpoint, records: events, window: input.window });
  if (!plan.ok) return { ok: false, status: 400, error: plan.reason };
  const emitted = plan.emit.map((entry) => ({ entry, canonical: canonicalConnectorEvent(source, events[entry.index]!) }));
  let ingest: { idempotency_key: string; status: ConnectorIngestStatus }[] | null = null;
  if (input.mode === "live" && emitted.length) {
    const statuses = await store.ingest(source, emitted.map((e) => e.canonical));
    ingest = emitted.map((e, i) => ({ idempotency_key: e.canonical.idempotencyKey, status: statuses[i] ?? "rejected" }));
  } else if (input.mode === "live") {
    ingest = [];
  }
  return {
    ok: true,
    body: {
      mode: input.mode, provider, source_id: source.id,
      plan: {
        emit: emitted.map(({ entry, canonical }) => ({ idempotency_key: entry.idempotencyKey, event_name: String(canonical.event.event_name), position: entry.position })),
        suppressed: plan.suppressed.map((s) => ({ idempotency_key: s.idempotencyKey, reason: s.reason })),
        deferred: plan.deferred.length,
        unmapped,
      },
      checkpoint: plan.nextCheckpoint,
      checkpoint_digest: plan.nextCheckpoint.digest,
      ingest,
    },
  };
}
