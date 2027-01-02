// Consent withdrawal. An event that STATES a consent scope below what a destination needs is a withdrawal for that person from that moment (its occurred_at): it covers the person's earlier events.
//   * Queued, retrying and claimed-but-unsent deliveries of the person's earlier events, for the destinations the new scope no longer satisfies, are stopped (status blocked_consent).
//   * The withdrawal is remembered in consent_withdrawals (per person key, the strictest scope and the latest time), so an event of the person that occurred before it and arrives later, and a replay,
//     are blocked at routing too.
//   * Events after the withdrawal are judged by their own consent. A grant never lifts a withdrawal for the events before it.
// An event that states nothing (the source default applies) is not a statement and never withdraws. A stated denial can suppress a user by uid even when consent gating removes that id from the stored event.
import { satisfies } from "@archwayai/connections-spec";
import type { ConsentCategory, ConsentScope } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { invalidateProfileDecisionCache } from "./cdp/decision-api.ts";
import { currentRlsScope, runWithWorkspaceScope } from "./db/client.ts";
import type { Deps } from "./deps.ts";
import { nowOf } from "./deps.ts";
import type { DestinationRow } from "./router.ts";

/** The stricter of two categories. `marketing` is stricter than `analytics`. */
export const stricter = (a: ConsentCategory, b: ConsentCategory | null | undefined): ConsentCategory => (a === "marketing" || b === "marketing" ? "marketing" : b === "analytics" || a === "analytics" ? "analytics" : a);

export const WITHDRAWN = "consent withdrawn";
// Person and profile advisory locks last until commit. Limit a bulk suppression
// transaction to a fraction of PostgreSQL's shared lock table.
export const SUPPRESSION_TX_ENTRIES = 1_000;
const RANK: Record<ConsentScope, number> = { denied: 0, unknown: 1, analytics: 2, marketing: 3 };
const categoryOf = (deps: Deps, d: DestinationRow): ConsentCategory | undefined => {
  const adapter = deps.adapters[d.type];
  return adapter ? stricter(adapter.category, d.consentCategory) : undefined;
};
const trimmedPrefixed = (keys: readonly string[], prefix: "iid:" | "uid:"): string[] =>
  [...new Set(keys.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length).trim()).filter(Boolean))];

export type WithdrawalEntry = {
  readonly keys: readonly string[];
  readonly scope: ConsentScope;
  readonly at: Date;
};

/** Records a batch of withdrawals and stops every delivery they forbid. Runs in the ingest transaction. */
export async function recordWithdrawalsBatch(
  deps: Deps,
  workspaceId: string,
  entries: readonly WithdrawalEntry[],
  dests: readonly DestinationRow[],
  snapshot?: WithdrawalSnapshot,
): Promise<number> {
  const run = async (): Promise<number> => {
  const active = entries.filter((e) => e.keys.length > 0 && e.scope !== "marketing");
  if (active.length === 0) return 0;
  const now = nowOf(deps);
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  // Partition into conflict-free waves so each person_key appears at most once per INSERT ... ON CONFLICT DO UPDATE.
  // Within one wave, same-(key, scope) withdrawals at <= now collapse to max(at), matching sequential compaction exactly.
  const waves: Map<string, { scope: ConsentScope; at: Date }>[] = [];
  let wave = new Map<string, { scope: ConsentScope; at: Date }>();
  for (const entry of active) {
    const entryAtMs = entry.at.getTime();
    for (const personKey of entry.keys) {
      const existing = wave.get(personKey);
      if (existing) {
        if (existing.scope === entry.scope && existing.at.getTime() <= nowMs && entryAtMs <= nowMs) {
          if (entryAtMs > existing.at.getTime()) existing.at = entry.at;
          continue;
        }
        waves.push(wave);
        wave = new Map();
      }
      wave.set(personKey, { scope: entry.scope, at: entry.at });
    }
  }
  if (wave.size > 0) waves.push(wave);

  for (const current of waves) {
    const sorted = [...current.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const keys = sorted.map(([k]) => k);
    const scopes = sorted.map(([, v]) => v.scope);
    const ats = sorted.map(([, v]) => v.at.toISOString());
    const returning = snapshot ? sql`RETURNING person_key, scope, effective_at, btrim(substring(person_key from 5)) AS trimmed_value` : sql``;
    const res = await deps.db.execute<WithdrawalRow>(sql`
      INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at, updated_at)
      SELECT ${workspaceId}::uuid, v.person_key, v.scope, v.effective_at, ${nowIso}::timestamptz
      FROM unnest(${sql.param(keys)}::text[], ${sql.param(scopes)}::text[], ${sql.param(ats)}::timestamptz[]) AS v(person_key, scope, effective_at)
      ON CONFLICT (workspace_id, person_key) DO UPDATE SET
        scope = case when ${sql.raw(rankSql("excluded.scope"))} <= ${sql.raw(rankSql("consent_withdrawals.scope"))} then excluded.scope else consent_withdrawals.scope end,
        effective_at = greatest(excluded.effective_at, consent_withdrawals.effective_at),
        live_withdrawals = CASE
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
        END,
        updated_at = ${nowIso}::timestamptz
      ${returning}
    `);
    if (snapshot) {
      for (const row of res.rows) snapshot.set(row);
    }
  }
  // The ingest transaction commits later. The cache's settle window keeps a read in that gap from being cached.
  invalidateProfileDecisionCache(workspaceId);

  const destScopes: string[] = [];
  const destIds: string[] = [];
  const forbiddenScopes = new Set<ConsentScope>();
  const allForbiddenSet = new Set<string>();
  const scopesPresent = new Set<ConsentScope>(active.map((e) => e.scope));
  for (const scope of scopesPresent) {
    for (const d of dests) {
      const c = categoryOf(deps, d);
      if (c !== undefined && !satisfies(scope, c)) {
        destScopes.push(scope);
        destIds.push(d.id);
        forbiddenScopes.add(scope);
        allForbiddenSet.add(d.id);
      }
    }
  }
  if (allForbiddenSet.size === 0) return 0;

  const exactMax = new Map<string, { personKey: string; scope: ConsentScope; atMs: number }>();
  const iidMax = new Map<string, { trimmedVal: string; scope: ConsentScope; atMs: number }>();
  const uidMax = new Map<string, { trimmedVal: string; scope: ConsentScope; atMs: number }>();
  const allKeysSet = new Set<string>();
  let maxAtMs = -Infinity;

  for (const entry of active) {
    if (!forbiddenScopes.has(entry.scope)) continue;
    const atMs = entry.at.getTime();
    if (atMs > maxAtMs) maxAtMs = atMs;
    const recordExact = (key: string) => {
      allKeysSet.add(key);
      const exactKey = `${entry.scope}\0${key}`;
      const prev = exactMax.get(exactKey);
      if (!prev || atMs > prev.atMs) exactMax.set(exactKey, { personKey: key, scope: entry.scope, atMs });
    };
    for (const key of entry.keys) {
      recordExact(key);
      if (key.startsWith("iid:")) {
        const trimmed = key.slice(4).trim();
        if (trimmed) {
          // Include normalized key in exact lookup so unpadded events.person_keys hit the GIN index directly.
          recordExact(`iid:${trimmed}`);
          const tk = `${entry.scope}\0${trimmed}`;
          const prevIid = iidMax.get(tk);
          if (!prevIid || atMs > prevIid.atMs) iidMax.set(tk, { trimmedVal: trimmed, scope: entry.scope, atMs });
        }
      } else if (key.startsWith("uid:")) {
        const trimmed = key.slice(4).trim();
        if (trimmed) {
          recordExact(`uid:${trimmed}`);
          const tk = `${entry.scope}\0${trimmed}`;
          const prevUid = uidMax.get(tk);
          if (!prevUid || atMs > prevUid.atMs) uidMax.set(tk, { trimmedVal: trimmed, scope: entry.scope, atMs });
        }
      }
    }
  }
  if (exactMax.size === 0) return 0;

  const allForbidden = [...allForbiddenSet];
  const allKeys = [...allKeysSet];
  const exactRows = [...exactMax.values()];
  const wkKeys = exactRows.map((r) => r.personKey);
  const wkScopes = exactRows.map((r) => r.scope);
  const wkAts = exactRows.map((r) => new Date(r.atMs).toISOString());

  const iidRows = [...iidMax.values()];
  const uidRows = [...uidMax.values()];
  const hasPaddedLookup = iidRows.length > 0 || uidRows.length > 0;

  // Legacy whitespace-padded keys in events.person_keys are checked only on events that actually have
  // a pending/in_flight delivery for a forbidden destination, and short-circuit on O(1) btrim comparison.
  const paddedEventsCte = hasPaddedLookup
    ? sql`,
    padded_candidate_events AS (
      SELECT e.id, e.occurred_at, e.person_keys
      FROM (
        SELECT DISTINCT d.event_row_id
        FROM deliveries d
        WHERE d.destination_id = ANY(${sql.param(allForbidden)}::uuid[])
          AND d.status IN ('pending', 'in_flight')
      ) pd
      JOIN events e ON e.id = pd.event_row_id
      WHERE e.workspace_id = ${workspaceId}::uuid
        AND e.occurred_at < ${new Date(maxAtMs).toISOString()}::timestamptz
        AND EXISTS (
          SELECT 1
          FROM unnest(e.person_keys) pk
          WHERE (pk LIKE 'iid:%' OR pk LIKE 'uid:%')
            AND substring(pk from 5) <> btrim(substring(pk from 5))
        )
    )`
    : sql``;
  const paddedIidUnion = iidRows.length > 0
    ? sql`
      UNION
      SELECT e.id AS event_row_id, wi.scope
      FROM padded_candidate_events e
      CROSS JOIN LATERAL unnest(e.person_keys) AS pk
      JOIN unnest(
        ${sql.param(iidRows.map((r) => r.trimmedVal))}::text[],
        ${sql.param(iidRows.map((r) => r.scope))}::text[],
        ${sql.param(iidRows.map((r) => new Date(r.atMs).toISOString()))}::timestamptz[]
      ) AS wi(trimmed_val, scope, effective_at)
        ON pk LIKE 'iid:%' AND substring(pk from 5) <> btrim(substring(pk from 5)) AND btrim(substring(pk from 5)) = wi.trimmed_val AND e.occurred_at < wi.effective_at`
    : sql``;
  const paddedUidUnion = uidRows.length > 0
    ? sql`
      UNION
      SELECT e.id AS event_row_id, wu.scope
      FROM padded_candidate_events e
      CROSS JOIN LATERAL unnest(e.person_keys) AS pk
      JOIN unnest(
        ${sql.param(uidRows.map((r) => r.trimmedVal))}::text[],
        ${sql.param(uidRows.map((r) => r.scope))}::text[],
        ${sql.param(uidRows.map((r) => new Date(r.atMs).toISOString()))}::timestamptz[]
      ) AS wu(trimmed_val, scope, effective_at)
        ON pk LIKE 'uid:%' AND substring(pk from 5) <> btrim(substring(pk from 5)) AND btrim(substring(pk from 5)) = wu.trimmed_val AND e.occurred_at < wu.effective_at`
    : sql``;

  const res = await deps.db.execute<{ stopped_count: number }>(sql`
    WITH has_pending AS (
      SELECT 1
      FROM deliveries d
      WHERE d.destination_id = ANY(${sql.param(allForbidden)}::uuid[])
        AND d.status IN ('pending', 'in_flight')
      LIMIT 1
    ),
    w_dests(scope, dest_id) AS (
      SELECT scope, dest_id
      FROM unnest(${sql.param(destScopes)}::text[], ${sql.param(destIds)}::uuid[]) AS t(scope, dest_id)
    ),
    w_keys(person_key, scope, effective_at) AS (
      SELECT person_key, scope, effective_at
      FROM unnest(${sql.param(wkKeys)}::text[], ${sql.param(wkScopes)}::text[], ${sql.param(wkAts)}::timestamptz[]) AS t(person_key, scope, effective_at)
    ),
    candidate_events AS (
      SELECT e.id, e.occurred_at, e.person_keys
      FROM events e
      WHERE EXISTS (SELECT 1 FROM has_pending)
        AND e.workspace_id = ${workspaceId}::uuid
        AND e.occurred_at < ${new Date(maxAtMs).toISOString()}::timestamptz
        AND e.person_keys && ${sql.param(allKeys)}::text[]
    )${paddedEventsCte},
    matched_event_scopes AS (
      SELECT DISTINCT e.id AS event_row_id, w.scope
      FROM candidate_events e
      JOIN w_keys w ON w.person_key = ANY(e.person_keys) AND e.occurred_at < w.effective_at
      ${paddedIidUnion}
      ${paddedUidUnion}
    ),
    stopped AS (
      UPDATE deliveries d
      SET status = 'blocked_consent',
          lease_token = NULL,
          locked_until = NULL,
          last_error = ${WITHDRAWN},
          last_error_class = NULL,
          updated_at = ${nowIso}::timestamptz
      WHERE d.destination_id = ANY(${sql.param(allForbidden)}::uuid[])
        AND d.status IN ('pending', 'in_flight')
        AND EXISTS (
          SELECT 1
          FROM matched_event_scopes m
          JOIN w_dests wd ON wd.scope = m.scope AND wd.dest_id = d.destination_id
          WHERE m.event_row_id = d.event_row_id
        )
      RETURNING d.id, d.workspace_id, d.destination_id, d.event_id, d.attempts
    ),
    logged AS (
      INSERT INTO delivery_log (workspace_id, destination_id, delivery_id, event_id, attempt, outcome, error, created_at)
      SELECT s.workspace_id, s.destination_id, s.id, s.event_id, s.attempts, 'blocked_consent', ${WITHDRAWN}, ${nowIso}::timestamptz
      FROM stopped s
      RETURNING 1
    )
    SELECT count(*)::int AS stopped_count FROM logged
  `);
  return Number(res.rows[0]?.stopped_count ?? 0);
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

/** Records the withdrawal and stops what it forbids. Returns how many deliveries it stopped. Runs in the ingest transaction. */
export async function recordWithdrawal(deps: Deps, workspaceId: string, keys: string[], scope: ConsentScope, at: Date, dests: DestinationRow[], snapshot?: WithdrawalSnapshot): Promise<number> {
  return recordWithdrawalsBatch(deps, workspaceId, [{ keys, scope, at }], dests, snapshot);
}

const rankSql = (col: string) => `case ${col} when 'denied' then 0 when 'unknown' then 1 when 'analytics' then 2 else 3 end`;

export type WithdrawalRow = { person_key: string; scope: ConsentScope; effective_at: Date | string; trimmed_value: string };
type Coverage = { scope: ConsentScope; effectiveAtMs: number };

const normalizedLookupKey = (key: string): string | undefined => {
  if (!key.startsWith("iid:") && !key.startsWith("uid:")) return undefined;
  const value = key.slice(4).trim();
  return value ? key.slice(0, 4) + value : undefined;
};

/** Normalizes a person key so legacy whitespace-padded iid:/uid: aliases collide on the same barrier bucket. */
export const normalizedWithdrawalKey = (key: string): string => normalizedLookupKey(key) ?? key;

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
  const run = async () => {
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
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

/** Holds per-scope withdrawal timestamps from `consent_withdrawal_times` so an earlier stricter denial does not borrow a later softer withdrawal's timestamp. */
export class WithdrawalTimesSnapshot {
  private readonly exact = new Map<string, Coverage[]>();
  private readonly padded = new Map<string, Coverage[]>();

  add(row: WithdrawalRow): void {
    const effectiveAtMs = row.effective_at instanceof Date ? row.effective_at.getTime() : Date.parse(row.effective_at);
    const coverage: Coverage = { scope: row.scope, effectiveAtMs };
    let list = this.exact.get(row.person_key);
    if (!list) {
      list = [];
      this.exact.set(row.person_key, list);
    }
    list.push(coverage);
    const prefix = row.person_key.slice(0, 4);
    if ((prefix === "iid:" || prefix === "uid:") && row.trimmed_value) {
      const key = prefix + row.trimmed_value;
      let aliases = this.padded.get(key);
      if (!aliases) {
        aliases = [];
        this.padded.set(key, aliases);
      }
      aliases.push(coverage);
    }
  }

  forEvent(keys: readonly string[], occurredAt: Date): ConsentScope | undefined {
    let scope: ConsentScope | undefined;
    const atMs = occurredAt.getTime();
    const cover = (entries: readonly Coverage[] | undefined) => {
      if (!entries) return;
      for (const entry of entries) {
        if (entry.effectiveAtMs > atMs && (scope === undefined || RANK[entry.scope] < RANK[scope])) scope = entry.scope;
      }
    };
    for (const key of keys) {
      cover(this.exact.get(key));
      const normalized = normalizedLookupKey(key);
      if (normalized) cover(this.padded.get(normalized));
    }
    return scope;
  }
}

/** Fetches per-scope withdrawal timestamps from `consent_withdrawal_times` for the given person keys. */
export async function loadWithdrawalTimesSnapshot(db: Deps["db"], workspaceId: string, keys: readonly string[]): Promise<WithdrawalTimesSnapshot> {
  const snapshot = new WithdrawalTimesSnapshot();
  if (keys.length === 0) return snapshot;
  const run = async () => {
    const trimmedIids = trimmedPrefixed(keys, "iid:");
    const trimmedUids = trimmedPrefixed(keys, "uid:");
    const paddedIid = trimmedIids.length > 0 ? sql` OR (person_key LIKE 'iid:%' AND btrim(substring(person_key from 5)) = ANY(${sql.param(trimmedIids)}::text[]))` : sql``;
    const paddedUid = trimmedUids.length > 0 ? sql` OR (person_key LIKE 'uid:%' AND btrim(substring(person_key from 5)) = ANY(${sql.param(trimmedUids)}::text[]))` : sql``;
    const res = await db.execute<WithdrawalRow>(
      sql`SELECT person_key, scope, effective_at, btrim(substring(person_key from 5)) AS trimmed_value FROM consent_withdrawal_times
          WHERE workspace_id = ${workspaceId}::uuid
            AND (person_key = ANY(${sql.param(keys)}::text[])${paddedIid}${paddedUid})`,
    );
    for (const row of res.rows) snapshot.add(row);
    return snapshot;
  };
  return currentRlsScope() ? run() : runWithWorkspaceScope(workspaceId, run);
}

/** Matches the strictest withdrawal covering the event, including legacy whitespace-padded keys. */
export async function withdrawalFor(deps: Deps, workspaceId: string, keys: string[], occurredAt: Date): Promise<ConsentScope | undefined> {
  const snapshot = await loadWithdrawalSnapshot(deps, workspaceId, keys);
  return snapshot.forEvent(keys, occurredAt);
}
