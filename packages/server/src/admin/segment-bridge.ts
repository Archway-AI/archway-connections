import { deliveryOutcome } from "./delivery-outcome.ts";
import { isDeepStrictEqual } from "node:util";
import { SEGMENT_TARGETS, segmentConfig } from "@archwayai/connections-destinations";
import { and, count, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { loadWithdrawalSnapshot } from "../consent-withdrawal.ts";
import { runWithWorkspaceScope } from "../db/client.ts";
import { deliveries, deliveryLog, destinations, events, sources, workspaces } from "../db/schema.ts";
import { inTransaction, nowOf, type Deps } from "../deps.ts";
import { hasActiveEngineSource, planDelivery, storedEvent, type DestinationRow } from "../router.ts";
import { sha256Hex } from "../secrets.ts";
import { isIsolatedTestWorkspace } from "../test-workspace.ts";

type Target = keyof typeof SEGMENT_TARGETS;
export const Handoff = z.strictObject({
  target: z.enum(Object.keys(SEGMENT_TARGETS) as Target[]),
  direct_id: z.uuid().toLowerCase(),
  to: z.enum(["direct", "segment"]),
  revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** Emergency rollback escape hatch: allows moving future traffic back to `segment` even while `direct` still has pending/retrying deliveries. Never allowed for `to: "direct"`. */
  allow_unsettled_rollback: z.boolean().optional(),
}).refine((v) => !v.allow_unsettled_rollback || v.to === "segment", {
  message: "allow_unsettled_rollback is only allowed when rolling back to segment",
  path: ["allow_unsettled_rollback"],
});

export const SettleAmbiguousRequest = z.strictObject({
  resolution: z.enum(["delivered", "dropped"]),
  delivery_ids: z.array(z.uuid().toLowerCase()).min(1).max(500).optional(),
  reason: z.string().trim().min(1).max(200).optional(),
});

function conflict(error: string): never {
  throw new HTTPException(409, { res: Response.json({ error }, { status: 409 }) });
}

export type Route = Pick<DestinationRow, "id" | "type" | "enabled" | "testMode" | "config" | "credentialRef" | "eventFilter">;
type Filter = DestinationRow["eventFilter"];
type FilterInput = Pick<Filter, "include" | "exclude" | "when"> & { source_ids?: string[] | null };

// Predicates are replaceable. Only handoff may change ownership or move a replay boundary.
export function destinationFilter(type: string, enabled: boolean, now: Date, input: FilterInput, current: Filter = {}): Filter {
  const { source_ids, ...predicates } = input;
  const ids = source_ids === undefined ? current.source_ids : source_ids;
  const since = current.segment_since ?? (type === "segment" && enabled ? now.toISOString() : undefined);
  return {
    ...predicates,
    ...(current.rehearsal && { rehearsal: current.rehearsal }),
    ...(ids && { source_ids: ids }),
    ...(current.handoff && { handoff: current.handoff }),
    ...(since && { segment_since: since }),
  };
}

function singleSource(d: Route): string {
  const ids = d.eventFilter.source_ids;
  if (ids?.length !== 1) conflict("one_collection_source_required");
  return ids[0]!;
}

async function validateRoutes(tx: Deps, workspaceId: string, previous: readonly DestinationRow[]) {
  const rows = await tx.db.select().from(destinations).where(eq(destinations.workspaceId, workspaceId));
  if (!rows.some(d => d.type === "segment" || d.eventFilter.rehearsal)) return;
  const eligible = await tx.db.select({ id: sources.id }).from(sources).where(and(
    eq(sources.workspaceId, workspaceId), inArray(sources.kind, ["http", "pixel"]),
  ));
  const recovery = new Set<string>();
  if (previous.some(d => d.eventFilter.rehearsal)) {
    for (const route of rows) {
      if (route.testMode || route.eventFilter.rehearsal) continue;
      const before = previous.find(d => d.id === route.id);
      if (!before) continue;
      const pause = before.enabled && !route.enabled;
      const expected = pause ? { ...before, enabled: false, updatedAt: route.updatedAt } : before;
      if (isDeepStrictEqual(expected, route)) recovery.add(route.id);
    }
  }
  validateRouteOwnership(rows, new Set(eligible.map(s => s.id)), recovery);
}

export function validateRouteOwnership(rows: readonly Route[], eligible: ReadonlySet<string>, recovery?: ReadonlySet<string>) {
  if (rows.some(d => d.eventFilter.rehearsal)) {
    for (const route of rows) {
      if (route.eventFilter.rehearsal) singleSource(route);
      if (!route.testMode && !recovery?.has(route.id)) conflict("test_route_required");
    }
  }
  const relays = rows.filter(d => d.type === "segment");
  if (!relays.length) return;
  // Pausing a route never relinquishes ownership. Only a handoff transfers it.
  for (const direct of rows.filter(d => d.eventFilter.handoff?.owner === "direct" && d.type !== "segment")) {
    if (direct.enabled && !direct.credentialRef) conflict("credential_ref_required");
    const source = singleSource(direct);
    if (rows.some(d => d.id !== direct.id && d.enabled && d.type === direct.type &&
      (!d.eventFilter.source_ids || d.eventFilter.source_ids.includes(source)))) conflict("overlapping_direct_route");
  }
  for (const relay of relays) {
    const source = singleSource(relay);
    if (!eligible.has(source)) conflict("invalid_collection_source");
    if (!relay.eventFilter.segment_since) continue;
    if (relay.enabled && !relay.credentialRef) conflict("credential_ref_required");
    if (relays.some(other => other.id !== relay.id && other.eventFilter.segment_since && singleSource(other) === source)) conflict("duplicate_relay");
    if (relay.eventFilter.handoff?.empty) {
      if (relay.enabled) conflict("handoff_required");
      continue;
    }
    const types = new Set<string>(segmentConfig.parse(relay.config).targets.map(target => SEGMENT_TARGETS[target]));
    if (rows.some(d => d.id !== relay.id && d.enabled && types.has(d.type)
      && (!d.eventFilter.source_ids || d.eventFilter.source_ids.includes(source)))) conflict("overlapping_segment_route");
  }
}

// Serialize admin changes per workspace. NO KEY UPDATE permits ordinary outbox FK checks.
// Replay takes SHARE so no old-config replay can slip between the drain check and the switch.
export async function lockDestinations(tx: Deps, workspaceId: string) {
  await tx.db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for("no key update");
  return tx.db.select().from(destinations).where(eq(destinations.workspaceId, workspaceId))
    .orderBy(destinations.id).for("no key update");
}

export function changeDestinations<T>(deps: Deps, workspaceId: string, change: (tx: Deps, current: DestinationRow[]) => Promise<T>) {
  return runWithWorkspaceScope(workspaceId, () => inTransaction(deps, async tx => {
    const current = await lockDestinations(tx, workspaceId);
    const result = await change(tx, current);
    await validateRoutes(tx, workspaceId, current);
    return result;
  }));
}

export async function requireWebsiteTestWorkspace(tx: Deps, workspaceId: string, routes: readonly Route[]) {
  if (!await isIsolatedTestWorkspace(tx, workspaceId, routes)) conflict("website_test_workspace_required");
}

async function lockSource(tx: Deps, d: DestinationRow) {
  const [source] = await tx.db.select({ id: sources.id }).from(sources).where(and(
    eq(sources.id, singleSource(d)), eq(sources.workspaceId, d.workspaceId), isNull(sources.disabledAt),
  )).for("update");
  if (!source) conflict("inactive_collection_source");
}

const open = ["pending", "in_flight", "maybe_delivered"] as const;
export function checkRouteChange(before: Route, after: Route) {
  if (before.eventFilter.rehearsal && (!after.testMode || before.credentialRef !== after.credentialRef ||
      before.eventFilter.rehearsal !== after.eventFilter.rehearsal || singleSource(before) !== singleSource(after))) {
    conflict("test_route_required");
  }
  if (!before.eventFilter.segment_since && !before.eventFilter.handoff) return { requiresDrain: false };
  if (singleSource(before) !== singleSource(after)) conflict("fixed_collection_source");
  if (before.type === "segment" && JSON.stringify(before.config.targets) !== JSON.stringify(after.config.targets)) {
    conflict("handoff_required");
  }
  const requiresDrain = before.testMode !== after.testMode || before.credentialRef !== after.credentialRef ||
    JSON.stringify(before.config) !== JSON.stringify(after.config);
  return { requiresDrain };
}

export async function checkPatch(tx: Deps, before: DestinationRow, after: DestinationRow) {
  if (before.eventFilter.rehearsal && (before.enabled !== after.enabled || before.consentCategory !== after.consentCategory ||
      before.name !== after.name || !isDeepStrictEqual(before.config, after.config) ||
      !isDeepStrictEqual(before.eventFilter, after.eventFilter))) conflict("use_rehearsal_controls");
  if (!checkRouteChange(before, after).requiresDrain) return;
  await lockSource(tx, before);
  const [busy] = await tx.db.select({ id: deliveries.id }).from(deliveries)
    .where(and(eq(deliveries.destinationId, before.id), inArray(deliveries.status, [...open]))).limit(1);
  if (busy) conflict("unsettled_deliveries");
}

async function compare(tx: Deps, relay: DestinationRow, direct: DestinationRow, target: Target) {
  const source = singleSource(relay);
  const recent = await tx.db.select().from(events).where(and(eq(events.workspaceId, relay.workspaceId), eq(events.sourceId, source)))
    .orderBy(desc(events.receivedAt), desc(events.id)).limit(100);
  const withdrawals = await loadWithdrawalSnapshot(tx, relay.workspaceId, recent.flatMap(r => r.personKeys));
  const paired = await hasActiveEngineSource(tx, relay.workspaceId);
  const segment = { ...relay, config: { ...relay.config, targets: [target] } };
  const comparison = { both: 0, segment_only: 0, direct_only: 0, neither: 0 };
  const now = nowOf(tx);
  for (const row of recent) {
    const hold = paired && row.trust < 2 && ["purchase", "purchase_observed"].includes(row.eventName);
    const withdrawn = withdrawals.forEvent(row.personKeys, row.occurredAt);
    const accepts = (d: DestinationRow) => planDelivery(tx.adapters[d.type]!, d, row, storedEvent(row.payload), now, withdrawn, hold).decision.kind === "pending";
    const viaRelay = accepts(segment);
    const viaDirect = accepts(direct);
    if (viaRelay && viaDirect) comparison.both++;
    else if (viaRelay) comparison.segment_only++;
    else if (viaDirect) comparison.direct_only++;
    else comparison.neither++;
  }
  return comparison;
}

export function segmentHandoff(deps: Deps, workspaceId: string, id: string, input: z.infer<typeof Handoff>) {
  return changeDestinations(deps, workspaceId, (tx, rows) =>
    handoffWithinChange(tx, workspaceId, rows, id, input));
}

// Call only inside changeDestinations. The website import must recheck the test source and
// the effective pair under the same locks used for the ownership change.
export async function handoffWithinChange(
  tx: Deps, workspaceId: string, rows: DestinationRow[], id: string, input: z.infer<typeof Handoff>,
) {
  const relay = rows.find(d => d.id === id && d.type === "segment");
  const direct = rows.find(d => d.id === input.direct_id && d.type === SEGMENT_TARGETS[input.target]);
  if (!relay || !direct || !tx.adapters.segment || !tx.adapters[direct.type] ||
      singleSource(relay) !== singleSource(direct) || relay.testMode !== direct.testMode) conflict("invalid_handoff_pair");
  const config = segmentConfig.parse(relay.config);
  const toDirect = input.to === "direct";
  if (toDirect && relay.eventFilter.rehearsal === "website") await requireWebsiteTestWorkspace(tx, workspaceId, rows);
  const prior = direct.eventFilter.handoff;
  if (toDirect ? !relay.enabled || !config.targets.includes(input.target) || direct.enabled
    : !direct.enabled || prior?.relay !== relay.id || prior.target !== input.target) conflict("invalid_handoff_state");
  // A disabled relay can mean a pause, or the final successful handoff. Only the latter is empty.
  if (!toDirect && !relay.enabled && !relay.eventFilter.handoff?.empty) conflict("relay_paused");
  const revision = sha256Hex(JSON.stringify([relay, direct, input.target, input.to]));
  const applied = input.revision !== undefined;
  if (applied) {
    if (input.revision !== revision) conflict("stale_preview");
    await lockSource(tx, relay);
  }
  const history = tx.db.select({ id: deliveries.destinationId, status: deliveryOutcome("deliveries").as("outcome") })
    .from(deliveries).where(and(eq(deliveries.workspaceId, workspaceId), inArray(deliveries.destinationId, [relay.id, direct.id])))
    .as("history");
  const counts = await tx.db.select({ id: history.id, status: history.status, n: count() })
    .from(history).groupBy(history.id, history.status);
  const totals = (id: string) => Object.fromEntries(counts.filter(r => r.id === id).map(r => [r.status, r.n]));
  const unsettled = counts.filter(r => open.some(status => status === r.status)).reduce((n, r) => n + r.n, 0);
  if (applied && unsettled && !(input.to === "segment" && input.allow_unsettled_rollback === true)) conflict("unsettled_deliveries");
  const comparison = await compare(tx, relay, direct, input.target);
  let droppedOnRollback = 0;
  let maybeDeliveredPreserved = 0;
  if (applied) {
    const next = toDirect ? direct : relay;
    if (next.needsReauthAt || next.pausedReason) conflict("destination_paused");
    if (!next.testMode) {
      const adapter = tx.adapters[next.type]!;
      try {
        const credentials = await tx.credentials.get({ workspaceId, destinationId: next.id, type: next.type, ref: next.credentialRef, keys: adapter.credentialKeys });
        if (adapter.credentialKeys.some(key => !credentials[key])) conflict("missing_credentials");
      } catch { conflict("missing_credentials"); }
    }
    const targets = toDirect ? config.targets.filter(t => t !== input.target) : [...(relay.enabled ? config.targets : []), input.target];
    const updatedAt = nowOf(tx);
    const handoff = { at: updatedAt.toISOString(), relay: relay.id, target: input.target, owner: input.to };
    if (!toDirect && input.allow_unsettled_rollback === true && unsettled > 0) {
      // Emergency rollback disables `direct` so the worker would return `gone` and strand pending direct deliveries
      // forever. Drop only direct's unsent queue (pending or claimed before markSending). Rows already mid-HTTP
      // (`send_started_at IS NOT NULL`) keep their lease so the worker records their outcome, and `maybe_delivered`
      // rows stay until an operator settles them via POST /destinations/:id/settle-ambiguous.
      const dropped = await tx.db.update(deliveries)
        .set({ status: "dropped", leaseToken: null, lockedUntil: null, lastError: "handoff_rollback", lastErrorClass: "drop", updatedAt })
        .where(and(
          eq(deliveries.workspaceId, workspaceId),
          eq(deliveries.destinationId, direct.id),
          or(eq(deliveries.status, "pending"), and(eq(deliveries.status, "in_flight"), isNull(deliveries.sendStartedAt))),
        ))
        .returning({ id: deliveries.id });
      droppedOnRollback = dropped.length;
      const [preserved] = await tx.db.select({ n: count() }).from(deliveries).where(and(
        eq(deliveries.workspaceId, workspaceId),
        eq(deliveries.destinationId, direct.id),
        eq(deliveries.status, "maybe_delivered"),
      ));
      maybeDeliveredPreserved = preserved?.n ?? 0;
    }
    await tx.db.update(destinations).set({
      enabled: targets.length > 0, config: targets.length ? { ...config, targets } : config, updatedAt,
      eventFilter: { ...relay.eventFilter, handoff: { ...handoff, empty: targets.length === 0 } },
    }).where(eq(destinations.id, relay.id));
    await tx.db.update(destinations).set({
      enabled: toDirect, eventFilter: { ...direct.eventFilter, handoff }, updatedAt,
    }).where(eq(destinations.id, direct.id));
  }
  return {
    revision,
    applied,
    unsettled,
    ...(droppedOnRollback > 0 ? { dropped_on_rollback: droppedOnRollback } : {}),
    ...(maybeDeliveredPreserved > 0 ? { maybe_delivered_preserved: maybeDeliveredPreserved } : {}),
    segment: totals(relay.id),
    direct: totals(direct.id),
    comparison,
  };
}

/**
 * Operator settlement for ambiguous (`maybe_delivered`) deliveries after confirming vendor receipt or deciding to drop.
 * Serialized inside `changeDestinations` so settlement cannot race with a handoff switch.
 */
export function settleAmbiguousDeliveries(
  deps: Deps,
  workspaceId: string,
  destinationId: string,
  input: z.infer<typeof SettleAmbiguousRequest>,
) {
  return changeDestinations(deps, workspaceId, async (tx, rows) => {
    const dest = rows.find((d) => d.id === destinationId);
    if (!dest) {
      throw new HTTPException(404, { res: Response.json({ error: "not_found" }, { status: 404 }) });
    }
    const updatedAt = nowOf(tx);
    const ids = input.delivery_ids ? [...new Set(input.delivery_ids)] : undefined;
    const whereClause = and(
      eq(deliveries.workspaceId, workspaceId),
      eq(deliveries.destinationId, dest.id),
      eq(deliveries.status, "maybe_delivered"),
      ids ? inArray(deliveries.id, ids) : undefined,
    );
    const defaultNote = input.resolution === "delivered" ? "operator_settled_delivered" : "operator_settled_dropped";
    const auditNote = input.reason ?? defaultNote;
    const settledRows = await tx.db.update(deliveries)
      .set(input.resolution === "delivered"
        ? {
            status: "delivered",
            deliveredAt: updatedAt,
            leaseToken: null,
            lockedUntil: null,
            sendStartedAt: null,
            lastError: null,
            lastErrorClass: null,
            updatedAt,
          }
        : {
            status: "dropped",
            leaseToken: null,
            lockedUntil: null,
            sendStartedAt: null,
            lastError: auditNote,
            lastErrorClass: "drop",
            updatedAt,
          })
      .where(whereClause)
      .returning({ id: deliveries.id, eventId: deliveries.eventId, attempts: deliveries.attempts });
    if (settledRows.length > 0) {
      await tx.db.insert(deliveryLog).values(settledRows.map((row) => ({
        workspaceId,
        destinationId: dest.id,
        deliveryId: row.id,
        eventId: row.eventId,
        attempt: row.attempts,
        outcome: input.resolution,
        error: auditNote,
        createdAt: updatedAt,
      })));
    }
    const [remaining] = await tx.db.select({ n: count() }).from(deliveries).where(and(
      eq(deliveries.workspaceId, workspaceId),
      eq(deliveries.destinationId, dest.id),
      eq(deliveries.status, "maybe_delivered"),
    ));
    return {
      destination_id: dest.id,
      resolution: input.resolution,
      settled: settledRows.length,
      remaining_maybe_delivered: remaining?.n ?? 0,
    };
  });
}
