// Consent withdrawal. An event that STATES a consent scope below what a destination needs is a withdrawal for that person from that moment (its occurred_at): it covers the person's earlier events.
//   * Queued, retrying and claimed-but-unsent deliveries of the person's earlier events, for the destinations the new scope no longer satisfies, are stopped (status blocked_consent).
//   * The withdrawal is remembered in consent_withdrawals (per person key, the strictest scope and the latest time), so an event of the person that occurred before it and arrives later, and a replay,
//     are blocked at routing too.
//   * Events after the withdrawal are judged by their own consent. A grant never lifts a withdrawal for the events before it.
// An event that states nothing (the source default applies) is not a statement and never withdraws. A stated denial can suppress a user by uid even when consent gating removes that id from the stored event.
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
export async function recordWithdrawal(deps: Deps, workspaceId: string, keys: string[], scope: ConsentScope, at: Date, dests: DestinationRow[], snapshot?: WithdrawalSnapshot): Promise<number> {
  if (keys.length === 0 || scope === "marketing") return 0;
  const now = nowOf(deps);
  const upsert = deps.db.insert(consentWithdrawals).values(keys.map((personKey) => ({ workspaceId, personKey, scope, effectiveAt: at, updatedAt: now })))
    .onConflictDoUpdate({
      target: [consentWithdrawals.workspaceId, consentWithdrawals.personKey],
      set: {
        // The stricter scope wins, and the later time: events up to that time stay blocked at the stricter level.
        scope: sql`case when ${sql.raw(rankSql("excluded.scope"))} <= ${sql.raw(rankSql("consent_withdrawals.scope"))} then excluded.scope else consent_withdrawals.scope end`,
        effectiveAt: sql`greatest(excluded.effective_at, consent_withdrawals.effective_at)`,
        // Only a single live scope with no overlapping schedule can use the
        // replay cutoff directly. Otherwise retain the actual timestamps per
        // scope, compacting decisions that have already taken effect.
        liveWithdrawals: sql`CASE
          WHEN consent_withdrawals.live_withdrawals = '[]'::jsonb
            AND consent_withdrawals.scope = excluded.scope
            AND greatest(excluded.effective_at, consent_withdrawals.effective_at) <= excluded.updated_at
          THEN '[]'::jsonb
          ELSE (
            SELECT jsonb_agg(history)
            FROM (
              SELECT scope, max(effective_at) AS effective_at
              FROM (
                SELECT * FROM jsonb_to_recordset(consent_withdrawals.live_withdrawals) AS prior(scope text, effective_at timestamptz)
                UNION ALL SELECT consent_withdrawals.scope, consent_withdrawals.effective_at
                  WHERE consent_withdrawals.live_withdrawals = '[]'::jsonb
                UNION ALL SELECT excluded.scope, excluded.effective_at
              ) decisions
              GROUP BY scope, greatest(effective_at, excluded.updated_at)
            ) history
          )
        END`,
        updatedAt: now,
      },
    });
  if (snapshot) {
    const updated = await upsert.returning({
      person_key: consentWithdrawals.personKey, scope: consentWithdrawals.scope, effective_at: consentWithdrawals.effectiveAt,
      trimmed_value: sql<string>`btrim(substring(${consentWithdrawals.personKey} from 5))`,
    });
    for (const row of updated) snapshot.set(row);
  } else {
    await upsert;
  }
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

export type WithdrawalRow = { person_key: string; scope: ConsentScope; effective_at: Date | string; trimmed_value: string };
type Coverage = { scope: ConsentScope; effectiveAtMs: number };

const normalizedLookupKey = (key: string): string | undefined => {
  if (!key.startsWith("iid:") && !key.startsWith("uid:")) return undefined;
  const value = key.slice(4).trim();
  return value ? key.slice(0, 4) + value : undefined;
};

/** Holds the exact and legacy-key matches for the batch's person keys. */
export class WithdrawalSnapshot {
  private readonly exact = new Map<string, Coverage>();
  private readonly padded = new Map<string, Map<string, Coverage>>();

  set(row: WithdrawalRow): void {
    const effectiveAtMs = row.effective_at instanceof Date ? row.effective_at.getTime() : Date.parse(row.effective_at);
    const coverage = { scope: row.scope, effectiveAtMs };
    this.exact.set(row.person_key, coverage);
    const prefix = row.person_key.slice(0, 4);
    if ((prefix === "iid:" || prefix === "uid:") && row.trimmed_value) {
      const key = prefix + row.trimmed_value;
      const aliases = this.padded.get(key) ?? new Map<string, Coverage>();
      aliases.set(row.person_key, coverage);
      this.padded.set(key, aliases);
    }
  }

  forEvent(keys: readonly string[], occurredAt: Date): ConsentScope | undefined {
    let scope: ConsentScope | undefined;
    const atMs = occurredAt.getTime();
    const cover = (entry: Coverage | undefined) => {
      if (entry && entry.effectiveAtMs > atMs && (scope === undefined || RANK[entry.scope] < RANK[scope])) scope = entry.scope;
    };
    for (const key of keys) {
      cover(this.exact.get(key));
      const normalized = normalizedLookupKey(key);
      if (normalized) {
        for (const entry of this.padded.get(normalized)?.values() ?? []) cover(entry);
      }
    }
    return scope;
  }
}

/** Fetch the union of withdrawals once, retaining each row's effective timestamp. */
export async function loadWithdrawalSnapshot(deps: Deps, workspaceId: string, keys: readonly string[]): Promise<WithdrawalSnapshot> {
  const snapshot = new WithdrawalSnapshot();
  if (keys.length === 0) return snapshot;
  const trimmedIids = trimmedPrefixed(keys, "iid:");
  const trimmedUids = trimmedPrefixed(keys, "uid:");
  const paddedIid = trimmedIids.length > 0 ? sql` OR (person_key LIKE 'iid:%' AND btrim(substring(person_key from 5)) = ANY(${sql.param(trimmedIids)}::text[]))` : sql``;
  const paddedUid = trimmedUids.length > 0 ? sql` OR (person_key LIKE 'uid:%' AND btrim(substring(person_key from 5)) = ANY(${sql.param(trimmedUids)}::text[]))` : sql``;
  const res = await deps.db.execute<WithdrawalRow>(
    sql`SELECT person_key, scope, effective_at, btrim(substring(person_key from 5)) AS trimmed_value FROM consent_withdrawals
        WHERE workspace_id = ${workspaceId}::uuid
          AND (person_key = ANY(${sql.param(keys)}::text[])${paddedIid}${paddedUid})`,
  );
  for (const row of res.rows) snapshot.set(row);
  return snapshot;
}

/** Matches the strictest withdrawal covering the event, including legacy whitespace-padded keys. */
export async function withdrawalFor(deps: Deps, workspaceId: string, keys: string[], occurredAt: Date): Promise<ConsentScope | undefined> {
  const snapshot = await loadWithdrawalSnapshot(deps, workspaceId, keys);
  return snapshot.forEvent(keys, occurredAt);
}
