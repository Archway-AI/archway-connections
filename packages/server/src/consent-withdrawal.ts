// Consent withdrawal. An event that STATES a consent scope below what a destination needs is a withdrawal for that person from that moment (its occurred_at): it covers the person's earlier events.
//   * Queued, retrying and claimed-but-unsent deliveries of the person's earlier events, for the destinations the new scope no longer satisfies, are stopped (status blocked_consent).
//   * The withdrawal is remembered in consent_withdrawals (per person key, the strictest scope and the latest time), so an event of the person that occurred before it and arrives later, and a replay,
//     are blocked at routing too.
//   * Events after the withdrawal are judged by their own consent. A grant never lifts a withdrawal for the events before it.
// An event that states nothing (the source default applies) is not a statement and never withdraws. The person is matched by the keys of the gated event: a denied visitor still has the instance key.
import { satisfies } from "@archwayai/connections-spec";
import type { ConsentCategory, ConsentScope } from "@archwayai/connections-spec";
import { and, inArray, sql } from "drizzle-orm";
import type { Deps } from "./deps.ts";
import { nowOf } from "./deps.ts";
import { consentWithdrawals, deliveries, deliveryLog } from "./db/schema.ts";
import type { DestinationRow } from "./router.ts";

/** The stricter of two categories. `marketing` is stricter than `analytics`. */
export const stricter = (a: ConsentCategory, b: ConsentCategory | null | undefined): ConsentCategory => (a === "marketing" || b === "marketing" ? "marketing" : b === "analytics" || a === "analytics" ? "analytics" : a);

export const WITHDRAWN = "consent withdrawn";
const RANK: Record<ConsentScope, number> = { denied: 0, unknown: 1, analytics: 2, marketing: 3 };
const categoryOf = (deps: Deps, d: DestinationRow): ConsentCategory | undefined => {
  const adapter = deps.adapters[d.type];
  return adapter ? stricter(adapter.category, d.consentCategory) : undefined;
};
const pgTextArray = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}`), sql`, `)}]::text[]`;
const trimmedPrefixed = (keys: readonly string[], prefix: "iid:" | "uid:"): string[] =>
  [...new Set(keys.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length).trim()).filter(Boolean))];

/** Records the withdrawal and stops what it forbids. Returns how many deliveries it stopped. Runs in the ingest transaction. */
export async function recordWithdrawal(deps: Deps, workspaceId: string, keys: string[], scope: ConsentScope, at: Date, dests: DestinationRow[]): Promise<number> {
  if (keys.length === 0 || scope === "marketing") return 0;
  const now = nowOf(deps);
  await deps.db.insert(consentWithdrawals).values(keys.map((personKey) => ({ workspaceId, personKey, scope, effectiveAt: at, updatedAt: now })))
    .onConflictDoUpdate({
      target: [consentWithdrawals.workspaceId, consentWithdrawals.personKey],
      set: {
        // The stricter scope wins, and the later time: events up to that time stay blocked at the stricter level.
        scope: sql`case when ${sql.raw(rankSql("excluded.scope"))} <= ${sql.raw(rankSql("consent_withdrawals.scope"))} then excluded.scope else consent_withdrawals.scope end`,
        effectiveAt: sql`greatest(excluded.effective_at, consent_withdrawals.effective_at)`, updatedAt: now,
      },
    });
  const forbidden = dests.filter((d) => { const c = categoryOf(deps, d); return c !== undefined && !satisfies(scope, c); }).map((d) => d.id);
  if (forbidden.length === 0) return 0;
  const trimmedIids = trimmedPrefixed(keys, "iid:");
  const trimmedUids = trimmedPrefixed(keys, "uid:");
  const paddedIidEv = trimmedIids.length > 0 ? sql` OR EXISTS (SELECT 1 FROM unnest(e.person_keys) pk WHERE pk LIKE 'iid:%' AND btrim(substring(pk from 5)) = ANY(${pgTextArray(trimmedIids)}))` : sql``;
  const paddedUidEv = trimmedUids.length > 0 ? sql` OR EXISTS (SELECT 1 FROM unnest(e.person_keys) pk WHERE pk LIKE 'uid:%' AND btrim(substring(pk from 5)) = ANY(${pgTextArray(trimmedUids)}))` : sql``;
  const stopped = await deps.db.update(deliveries)
    .set({ status: "blocked_consent", leaseToken: null, lockedUntil: null, lastError: WITHDRAWN, lastErrorClass: null, updatedAt: now })
    .where(and(
      inArray(deliveries.destinationId, forbidden), inArray(deliveries.status, ["pending", "in_flight"]),
      sql`${deliveries.eventRowId} IN (SELECT e.id FROM events e WHERE e.workspace_id = ${workspaceId}::uuid AND e.occurred_at < ${at.toISOString()}::timestamptz AND (e.person_keys && ${pgTextArray(keys)}${paddedIidEv}${paddedUidEv}))`,
    )).returning({ id: deliveries.id, workspaceId: deliveries.workspaceId, destinationId: deliveries.destinationId, eventId: deliveries.eventId, attempts: deliveries.attempts });
  if (stopped.length > 0) {
    await deps.db.insert(deliveryLog).values(stopped.map((s) => ({ workspaceId: s.workspaceId, destinationId: s.destinationId, deliveryId: s.id, eventId: s.eventId, attempt: s.attempts, outcome: "blocked_consent" as const, error: WITHDRAWN, createdAt: now })));
  }
  return stopped.length;
}

const rankSql = (col: string) => `case ${col} when 'denied' then 0 when 'unknown' then 1 when 'analytics' then 2 else 3 end`;

/** The strictest withdrawal that covers this event (it occurred before the withdrawal), or undefined. Matches legacy whitespace-padded iid:/uid: withdrawal keys too. */
export async function withdrawalFor(deps: Deps, workspaceId: string, keys: string[], occurredAt: Date): Promise<ConsentScope | undefined> {
  if (keys.length === 0) return undefined;
  const trimmedIids = trimmedPrefixed(keys, "iid:");
  const trimmedUids = trimmedPrefixed(keys, "uid:");
  const paddedIid = trimmedIids.length > 0 ? sql` OR (person_key LIKE 'iid:%' AND btrim(substring(person_key from 5)) = ANY(${pgTextArray(trimmedIids)}))` : sql``;
  const paddedUid = trimmedUids.length > 0 ? sql` OR (person_key LIKE 'uid:%' AND btrim(substring(person_key from 5)) = ANY(${pgTextArray(trimmedUids)}))` : sql``;
  const res = await deps.db.execute<{ scope: ConsentScope; effective_at: Date | string }>(
    sql`SELECT scope, effective_at FROM consent_withdrawals
        WHERE workspace_id = ${workspaceId}::uuid
          AND (person_key = ANY(${pgTextArray(keys)})${paddedIid}${paddedUid})`,
  );
  const covering = res.rows.filter((r) => {
    const ms = r.effective_at instanceof Date ? r.effective_at.getTime() : Date.parse(String(r.effective_at));
    return ms > occurredAt.getTime();
  });
  if (covering.length === 0) return undefined;
  return covering.reduce((a, b) => (RANK[b.scope] < RANK[a.scope] ? b : a)).scope;
}
