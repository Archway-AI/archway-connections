// The delivery worker. A cycle works ONE destination: claim due rows, map them, send one HTTP request per batch, write the end of each attempt.
//   * Claims are per destination, inside a transaction holding that destination's advisory lock, so the in-flight cap is exact across every worker process.
//     The claim skips a destination that is paused (429), has an open breaker, has no rate-limit tokens or is at its concurrency cap. Rows stay queued untouched then.
//   * A row has one claimant (FOR UPDATE SKIP LOCKED + lease token). Only the token holder may finish it. A claimant that dies loses its lease when the lease ends;
//     a live claimant renews its lease while a send is slow.
//   * Per-person order (Klaviyo: profile before event): a row is claimable only when no older row of the same (destination, person) is pending or in flight.
//   * Finishing is batched: one UPDATE and one log INSERT per group of rows with the same end state, in one transaction, retried on connection errors.
// A destination's cycle never waits for another destination's: `workerLoop` runs one loop per destination.
import { randomUUID } from "node:crypto";
import { legacyPhonePersonKeys, satisfies } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentScope } from "@archwayai/connections-spec";
import { compileTransformPipeline, MissingCredentials, makeScrubber, scrubDeep, TransformSpecError } from "@archwayai/connections-sdk";
import type { CompiledTransformPipeline, DeliveryError, ErrorClass, HttpRecord, ItemOutcome, MappedItem } from "@archwayai/connections-sdk";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { runWithSystemScope, runWithWorkspaceScope } from "./db/client.ts";
import type { Db } from "./db/client.ts";
import type { AnyAdapter, Deps } from "./deps.ts";
import { nowOf } from "./deps.ts";
import { deliveries, destinationRuntime, destinations, rateBuckets } from "./db/schema.ts";
import type { LOG_OUTCOMES } from "./db/schema.ts";
import { takeTokens } from "./ratelimit.ts";
import { errorFacts, errorLabel, extractEventPiiNeedles, isTransient, scrubDeliveryReason } from "./safe-error.ts";
import { normalizedWithdrawalKey, stricter, WITHDRAWN } from "./consent-withdrawal.ts";
import { acquireErasureLocks, erasureGuardsForKeys } from "./lifecycle.ts";
import { applyDestinationTransform, hasActiveEngineSource, OBSERVATIONAL_DESTINATIONS, PAIRED_COMMERCE_EVENTS, pairedHoldReason, storedEvent } from "./router.ts";
import { DEFAULT_BREAKER, evaluateRuntimeRow, markHalfOpen, recordRequest, verdictOf } from "./runtime.ts";
import type { BreakerOptions, RuntimeRow } from "./runtime.ts";
import { buildDryRunHttpRecord, isDestinationFenced, resolveShadowFence, sendShadowSinkSummary } from "./shadow-fence.ts";

export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_CAP_MS = 60 * 60_000;
export const MAX_ATTEMPTS = 12;
export const REAUTH_PARK_MS = 15 * 60_000;
export const LEASE_MS = 5 * 60_000;
/** How long after a redaction the copies outside Postgres are erased again. A worker lease must be shorter. */
export const ERASURE_SWEEP_DELAY_MS = 30 * 60_000;
export const DEFAULT_CONCURRENCY = 4;

/** Wait after the nth failed attempt: 30 s, 1 min, 2 min ... capped at an hour, with jitter in [50%, 100%] so retries spread out. */
export const backoffMs = (attempts: number, random: () => number = Math.random, base = BACKOFF_BASE_MS, cap = BACKOFF_CAP_MS): number =>
  Math.round(Math.min(base * 2 ** Math.max(0, attempts - 1), cap) * (0.5 + random() * 0.5));

export type WorkerResult = { claimed: number; delivered: number; maybe_delivered: number; retried: number; dead: number; dropped: number; reauth: number; skipped: number; isolated: number; deferred: number };
export type WorkerOptions = {
  wakeup?: {
    readonly generation?: number;
    readonly connected?: boolean;
    waitForWakeup(timeoutMs: number, signal?: AbortSignal): Promise<"notified" | "timeout" | "aborted">;
  };
  maxIdlePollMs?: number;
  /** Most rows one cycle claims for one destination. Default: concurrency times the adapter's batch size. */
  limit?: number;
  maxAttempts?: number;
  /** How long a claim lasts without renewal. Default 5 minutes. A worker renews every third of it while its sends run. */
  leaseMs?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  breaker?: Partial<BreakerOptions>;
  /** Concurrent requests per destination when the destination sets none. Default 4. */
  defaultConcurrency?: number;
  /** Aborts: no new send starts, rows claimed but not yet sent go back to the queue. Sends already running finish. */
  signal?: AbortSignal;
  /** Aborts sends that are running (used after the shutdown grace period). */
  sendSignal?: AbortSignal;
};

type Claimed = { id: string; destinationId: string; workspaceId: string; eventId: string; attempts: number; isolate: boolean; createdAt: Date; leaseToken: string; payload: Record<string, unknown>; trust: number; sendStartedAt: Date | null; personKeys: string[]; withdrawalKeys: string[]; occurredAt: Date; withdrawnScope: ConsentScope | null };
type OutcomeLog = (typeof LOG_OUTCOMES)[number];
type Counter = Exclude<keyof WorkerResult, "claimed">;

const emptyResult = (): WorkerResult => ({ claimed: 0, delivered: 0, maybe_delivered: 0, retried: 0, dead: 0, dropped: 0, reauth: 0, skipped: 0, isolated: 0, deferred: 0 });
const add = (total: WorkerResult, r: WorkerResult) => { for (const k of Object.keys(total) as (keyof WorkerResult)[]) total[k] += r[k]; };

type Finish = {
  status: "pending" | "delivered" | "maybe_delivered" | "dead" | "dropped" | "skipped" | "blocked_consent"; outcome: OutcomeLog; counter: Counter; error?: string | null; errorClass?: string | null; nextAttemptAt?: Date; attemptsDelta?: number; isolate?: boolean;
  /** The send may have reached the vendor (its answer was lost): the row keeps its send-started marker when it goes back to the queue. */
  keepSendMark?: boolean;
  http?: unknown[]; httpKey?: string; responseStatus?: number; responseExcerpt?: string; durationMs?: number;
};
type Fin = { row: Claimed; f: Finish };

// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** Retries a database write that failed on a connection problem. The claim's lease is still held, so finishing late is still safe. */
async function retryTransient<T>(fn: () => Promise<T>, tries = 7): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (i + 1 >= tries || !isTransient(e)) throw e;
      await new Promise((r) => setTimeout(r, Math.min(250 * 2 ** i, 4000)));
    }
  }
}

type FinishGroupSpec = {
  readonly f: Finish;
  readonly rows: Claimed[];
};

/** Writes the end of an attempt for one or more distinct end-state / HTTP groups in ONE atomic PG18 CTE, preserving pre-update `old.attempts` in `delivery_log`. */
async function finishGroups(deps: Deps, token: string, groupList: readonly FinishGroupSpec[], now: Date): Promise<Map<number, number>> {
  const counts = new Map<number, number>();
  if (groupList.length === 0) return counts;
  const nowIso = now.toISOString();
  if (groupList.length === 1) {
    const only = groupList[0]!;
    if (only.rows.length === 0) return counts;
    const f = only.f;
    const ids = only.rows.map((r) => r.id);
    const nextAttemptIso = (f.nextAttemptAt ?? now).toISOString();
    const isolateSql = f.isolate !== undefined ? sql`, isolate = ${f.isolate}` : sql``;
    const deliveredAtSql = f.status === "delivered" ? sql`, delivered_at = ${nowIso}::timestamptz` : sql``;
    const sendMarkSql = f.status === "pending" && !f.keepSendMark ? sql`, send_started_at = null` : sql``;
    const httpJson = f.http !== undefined ? JSON.stringify(f.http) : null;
    const res = await retryTransient(() => deps.db.execute<{ n: number }>(sql`
      with done as (
        update deliveries
        set status = ${f.status}, lease_token = null, locked_until = null, updated_at = ${nowIso}::timestamptz,
            last_error = ${f.error ?? null}, last_error_class = ${f.errorClass ?? null},
            next_attempt_at = ${nextAttemptIso}::timestamptz,
            attempts = greatest(0, attempts + ${f.attemptsDelta ?? 0})
            ${isolateSql}${deliveredAtSql}${sendMarkSql}
        where id = any(${sql.param(ids)}::uuid[]) and lease_token = ${token}::uuid
        returning new.id, new.workspace_id, new.destination_id, new.event_id, old.attempts as attempt
      ),
      logged as (
        insert into delivery_log (workspace_id, destination_id, delivery_id, event_id, attempt, outcome, http, response_status, response_excerpt, error, duration_ms, created_at)
        select workspace_id, destination_id, id, event_id, attempt, ${f.outcome}, ${httpJson}::jsonb, ${f.responseStatus ?? null}, ${f.responseExcerpt ?? null}, ${f.error ?? null}, ${f.durationMs ?? null}, ${nowIso}::timestamptz
        from done
      )
      select count(*)::int as n from done`));
    const n = Number(res.rows[0]?.n ?? 0);
    if (n > 0) counts.set(0, n);
    return counts;
  }
  const rowIds: string[] = [];
  const rowGroups: number[] = [];
  const groupPayloads = groupList.map((entry, gIdx) => {
    for (const r of entry.rows) {
      rowIds.push(r.id);
      rowGroups.push(gIdx);
    }
    const f = entry.f;
    return {
      g: gIdx,
      status: f.status,
      outcome: f.outcome,
      error: f.error ?? null,
      error_class: f.errorClass ?? null,
      next_attempt_at: (f.nextAttemptAt ?? now).toISOString(),
      attempts_delta: f.attemptsDelta ?? 0,
      has_isolate: f.isolate !== undefined,
      isolate: f.isolate ?? false,
      keep_send_mark: f.keepSendMark === true,
      http: f.http ?? null,
      response_status: f.responseStatus ?? null,
      response_excerpt: f.responseExcerpt ?? null,
      duration_ms: f.durationMs ?? null,
    };
  });
  if (rowIds.length === 0) return counts;
  const groupsJson = JSON.stringify(groupPayloads);
  const res = await retryTransient(() => deps.db.execute<{ g: number; n: number }>(sql`
    with grp as (
      select * from jsonb_to_recordset(${groupsJson}::jsonb) as g(
        g int,
        status text,
        outcome text,
        error text,
        error_class text,
        next_attempt_at timestamptz,
        attempts_delta int,
        has_isolate boolean,
        isolate boolean,
        keep_send_mark boolean,
        http jsonb,
        response_status int,
        response_excerpt text,
        duration_ms int
      )
    ),
    items as (
      select r.id, r.g
      from unnest(${sql.param(rowIds)}::uuid[], ${sql.param(rowGroups)}::int[]) as r(id, g)
    ),
    done as (
      update deliveries d
      set status = g.status,
          lease_token = null,
          locked_until = null,
          updated_at = ${nowIso}::timestamptz,
          last_error = g.error,
          last_error_class = g.error_class,
          next_attempt_at = g.next_attempt_at,
          attempts = greatest(0, d.attempts + g.attempts_delta),
          isolate = case when g.has_isolate then g.isolate else d.isolate end,
          delivered_at = case when g.status = 'delivered' then ${nowIso}::timestamptz else d.delivered_at end,
          send_started_at = case when g.status = 'pending' and not g.keep_send_mark then null else d.send_started_at end
      from items i
      join grp g on g.g = i.g
      where d.id = i.id and d.lease_token = ${token}::uuid
      returning new.id, new.workspace_id, new.destination_id, new.event_id, old.attempts as attempt, i.g
    ),
    logged as (
      insert into delivery_log (workspace_id, destination_id, delivery_id, event_id, attempt, outcome, http, response_status, response_excerpt, error, duration_ms, created_at)
      select dn.workspace_id, dn.destination_id, dn.id, dn.event_id, dn.attempt, g.outcome, g.http, g.response_status, g.response_excerpt, g.error, g.duration_ms, ${nowIso}::timestamptz
      from done dn
      join grp g on g.g = dn.g
    )
    select g, count(*)::int as n from done group by g`));
  for (const row of res.rows) counts.set(Number(row.g), Number(row.n));
  return counts;
}

/** Gives rows back to the queue without counting an attempt and without a log line (nothing happened to them). */
async function release(
  deps: Deps,
  rows: Claimed[],
  at: Date,
  now: Date,
  clearSendStartedIds: readonly string[] = [],
): Promise<number> {
  if (rows.length === 0) return 0;
  const ids = rows.map((r) => r.id);
  const token = rows[0]!.leaseToken;
  const atIso = at.toISOString();
  const nowIso = now.toISOString();
  const clearSendMarkSql = clearSendStartedIds.length > 0
    ? sql`, send_started_at = case when id = any(${sql.param([...clearSendStartedIds])}::uuid[]) then null else send_started_at end`
    : sql``;
  const res = await retryTransient(() => deps.db.execute<{ n: number }>(sql`
    with released as (
      update deliveries
      set status = 'pending',
          lease_token = null,
          locked_until = null,
          next_attempt_at = ${atIso}::timestamptz,
          updated_at = ${nowIso}::timestamptz,
          attempts = greatest(0, attempts - 1)${clearSendMarkSql}
      where id = any(${sql.param(ids)}::uuid[])
        and lease_token = ${token}::uuid
      returning id
    )
    select count(*)::int as n from released`));
  return res.rows[0]?.n ?? 0;
}

export const MARK_SENDING_MAX_LOCK_KEYS = 500;

type MarkSendingResult = {
  readonly held: Set<string>;
  readonly staleConsent: Set<string>;
  readonly releasedStale: number;
  readonly consentChanged: boolean;
};

/**
 * Returns every person key that can match a consent withdrawal for this stored event:
 * its stored canonical `person_keys` plus ingest's legacy phone-hash aliases (never stored in `events.person_keys`).
 */
export function withdrawalKeysForEvent(
  personKeys: readonly string[],
  rawPayload: Record<string, unknown>,
): string[] {
  const ev = storedEvent(rawPayload);
  const isGroup = ev.type === "group" || ev.event_name === "group";
  const phone = !isGroup && typeof ev.traits?.phone === "string" ? ev.traits.phone : undefined;
  const legacyPhones = phone ? legacyPhonePersonKeys(phone) : [];
  if (legacyPhones.length === 0) return [...personKeys];
  return [...new Set([...personKeys, ...legacyPhones])];
}

/** Exact ECMA-262 String.prototype.trim() whitespace code points so SQL phone parsing matches JS legacyPhonePersonKeys identically. */
export const JS_TRIM_WHITESPACE =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/** Strips leading/trailing ASCII spaces only, matching PostgreSQL `btrim(text)` and `consent_withdrawals_{iid,uid}_ix`. */
const btrimAsciiSpace = (s: string): string => s.replace(/^ +| +$/g, "");

function normalizedLookupKeys(keys: readonly string[]): string[] {
  const out = new Set<string>();
  for (const k of keys) {
    out.add(k);
    const norm = normalizedWithdrawalKey(k);
    if (norm !== k) out.add(norm);
    if (k.startsWith("iid:") || k.startsWith("uid:")) {
      const asciiTrimmed = btrimAsciiSpace(k.slice(4));
      if (asciiTrimmed) out.add(k.slice(0, 4) + asciiTrimmed);
    }
  }
  return [...out];
}

function sqlLookupKeys(keys: readonly string[]): string[] {
  const out = new Set<string>();
  for (const k of keys) {
    out.add(k);
    if (k.startsWith("iid:") || k.startsWith("uid:")) {
      const trimmed = btrimAsciiSpace(k.slice(4));
      if (trimmed) out.add(k.slice(0, 4) + trimmed);
    }
  }
  return [...out];
}

function trimmedPrefixedKeys(keys: readonly string[], prefix: "iid:" | "uid:"): string[] {
  return [...new Set(keys.filter((k) => k.startsWith(prefix)).map((k) => btrimAsciiSpace(k.slice(prefix.length))).filter(Boolean))];
}

/**
 * Resolves batch withdrawal rows via separate indexed lookups on `consent_withdrawals_pkey`,
 * `consent_withdrawals_iid_ix`, and `consent_withdrawals_uid_ix` rather than scanning the
 * workspace's withdrawal history per delivery.
 */
function matchedWithdrawalsCte(
  workspaceId: string,
  exactKeysExpr: SQL,
  trimmedIidsExpr: SQL,
  trimmedUidsExpr: SQL,
  opts?: { hasExact?: boolean; hasIid?: boolean; hasUid?: boolean },
): SQL {
  const branches: SQL[] = [];
  if (opts?.hasExact ?? true) {
    branches.push(sql`
      select w.person_key as match_key, w.scope, w.effective_at
      from consent_withdrawal_times w
      where w.workspace_id = ${workspaceId}::uuid
        and w.person_key = any(${exactKeysExpr})
    `);
  }
  if (opts?.hasIid ?? true) {
    branches.push(sql`
      select ('iid:' || btrim(substring(w.person_key from 5))) as match_key, w.scope, w.effective_at
      from consent_withdrawal_times w
      where w.workspace_id = ${workspaceId}::uuid
        and w.person_key like 'iid:%'
        and btrim(substring(w.person_key from 5)) = any(${trimmedIidsExpr})
    `);
  }
  if (opts?.hasUid ?? true) {
    branches.push(sql`
      select ('uid:' || btrim(substring(w.person_key from 5))) as match_key, w.scope, w.effective_at
      from consent_withdrawal_times w
      where w.workspace_id = ${workspaceId}::uuid
        and w.person_key like 'uid:%'
        and btrim(substring(w.person_key from 5)) = any(${trimmedUidsExpr})
    `);
  }
  if (branches.length === 0) {
    return sql`select null::text as match_key, null::text as scope, null::timestamptz as effective_at where false`;
  }
  return sql.join(branches, sql` union all `);
}

function lockKeysForPersonKeys(workspaceId: string, personKeys: readonly string[]): string[] {
  if (personKeys.length === 0) return [];
  return erasureGuardsForKeys(workspaceId, normalizedLookupKeys(personKeys)).lockKeys;
}

type LockablePrepared = { readonly row: Pick<Claimed, "personKeys"> & { readonly withdrawalKeys?: readonly string[] } };

/**
 * Splits a group of prepared items into HTTP chunks respecting both `maxBatch` and `maxLockKeys`
 * distinct PostgreSQL shared advisory locks per chunk (a single event exceeding `maxLockKeys` gets its own 1-item chunk).
 */
export function chunkPreparedByLockCap<T extends LockablePrepared>(
  workspaceId: string,
  list: readonly T[],
  maxBatch: number,
  maxLockKeys = MARK_SENDING_MAX_LOCK_KEYS,
): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let curLocks = new Set<string>();
  const flushChunk = () => {
    if (cur.length === 0) return;
    out.push(cur);
    cur = [];
    curLocks = new Set();
  };
  for (const item of list) {
    const itemLocks = lockKeysForPersonKeys(workspaceId, item.row.withdrawalKeys ?? item.row.personKeys);
    let added = 0;
    for (const lk of itemLocks) {
      if (!curLocks.has(lk)) added++;
    }
    if (cur.length > 0 && (cur.length >= maxBatch || curLocks.size + added > maxLockKeys)) {
      flushChunk();
    }
    cur.push(item);
    for (const lk of itemLocks) curLocks.add(lk);
  }
  flushChunk();
  return out;
}

export type ChunkLockGroup<T extends LockablePrepared> = {
  readonly chunks: T[][];
  readonly lockKeys: string[];
};

/**
 * Partitions complete HTTP chunks into lock-bounded sub-waves so each sub-wave executes ONE marking
 * transaction holding at most `maxLockKeys` distinct shared advisory locks and immediately starts sending
 * its HTTP requests as soon as its send markers commit.
 */
export function partitionChunkGroups<T extends LockablePrepared>(
  workspaceId: string,
  waveChunks: readonly T[][],
  maxLockKeys = MARK_SENDING_MAX_LOCK_KEYS,
): ChunkLockGroup<T>[] {
  const groups: ChunkLockGroup<T>[] = [];
  let curChunks: T[][] = [];
  let curLocks = new Set<string>();
  const flushGroup = () => {
    if (curChunks.length === 0) return;
    groups.push({ chunks: curChunks, lockKeys: [...curLocks].sort() });
    curChunks = [];
    curLocks = new Set();
  };
  for (const chunk of waveChunks) {
    const chunkLocks = new Set<string>();
    for (const item of chunk) {
      for (const lk of lockKeysForPersonKeys(workspaceId, item.row.withdrawalKeys ?? item.row.personKeys)) chunkLocks.add(lk);
    }
    let added = 0;
    for (const lk of chunkLocks) {
      if (!curLocks.has(lk)) added++;
    }
    if (curChunks.length > 0 && curLocks.size + added > maxLockKeys) {
      flushGroup();
    }
    curChunks.push(chunk);
    for (const lk of chunkLocks) curLocks.add(lk);
  }
  flushGroup();
  return groups;
}

/**
 * The last check before a sub-wave's HTTP requests leave: inside one transaction holding shared person advisory locks (matching ingest's
 * withdrawal lock order, including legacy phone aliases), re-checks `consent_withdrawal_times` via indexed batch lookups, atomically releases
 * any rows whose covering withdrawal changed since claim, verifies `destinations.consent_category` and `event_filter.source_ids`, and (on live
 * waves) writes `send_started_at` on held eligible rows. Before any retry or on failure with an unknown commit outcome, clears `send_started_at`
 * under the current lease ONLY for rows unmarked at claim time so unsent non-idempotent rows are never stranded as `maybe_delivered`.
 */
async function markSendingSubWave(
  deps: Deps,
  rows: readonly Claimed[],
  lockKeys: readonly string[],
  now: Date,
  opts: { setSendStarted?: boolean; expectedConsentCategory: DestinationRow["consentCategory"] },
): Promise<MarkSendingResult> {
  if (rows.length === 0) return { held: new Set(), staleConsent: new Set(), releasedStale: 0, consentChanged: false };
  const first = rows[0]!;
  const workspaceId = first.workspaceId;
  const token = first.leaseToken;
  const destId = first.destinationId;
  const nowIso = now.toISOString();
  const setSendStarted = opts.setSendStarted ?? true;
  const expectedConsent = opts.expectedConsentCategory;
  const initiallyUnmarkedIds = rows.filter((r) => r.sendStartedAt === null).map((r) => r.id);
  const reqPayload = JSON.stringify(
    rows.map((r) => ({
      id: r.id,
      expected_withdrawn: r.withdrawnScope ?? "",
      match_keys: sqlLookupKeys(r.withdrawalKeys),
    })),
  );
  const exactKeys = [...new Set(rows.flatMap((r) => r.withdrawalKeys))];
  const trimmedIids = trimmedPrefixedKeys(exactKeys, "iid:");
  const trimmedUids = trimmedPrefixedKeys(exactKeys, "uid:");
  const withdrawalsCte = matchedWithdrawalsCte(
    workspaceId,
    sql`${sql.param(exactKeys)}::text[]`,
    sql`${sql.param(trimmedIids)}::text[]`,
    sql`${sql.param(trimmedUids)}::text[]`,
    { hasExact: exactKeys.length > 0, hasIid: trimmedIids.length > 0, hasUid: trimmedUids.length > 0 },
  );
  const markedCte = setSendStarted
    ? sql`
      marked as (
        update deliveries d
        set send_started_at = ${nowIso}::timestamptz
        from evaluated ev
        where d.id = ev.id
          and not ev.is_stale
          and d.lease_token = ${token}::uuid
          and d.status = 'in_flight'
          and exists (
            select 1 from dest_state ds
            where ds.consent_ok
              and (ds.allowed is null
                or ds.allowed ? (select e.source_id::text from events e where e.id = ev.event_row_id))
          )
        returning d.id
      )`
    : sql`
      marked as (
        select ev.id
        from evaluated ev
        where not ev.is_stale
          and exists (
            select 1 from dest_state ds
            where ds.consent_ok
              and (ds.allowed is null
                or ds.allowed ? (select e.source_id::text from events e where e.id = ev.event_row_id))
          )
      )`;

  const runMarkQuery = (execDb: Db) =>
    execDb.execute<{ consent_ok: boolean; held_ids: string[]; released_stale_ids: string[] }>(sql`
      with dest_state as materialized (
        select
          event_filter -> 'source_ids' as allowed,
          (consent_category is not distinct from ${expectedConsent}::text) as consent_ok
        from destinations
        where id = ${destId}::uuid
        for share
      ),
      req as (
        select r.id, nullif(r.expected_withdrawn, '') as expected_withdrawn, r.match_keys
        from jsonb_to_recordset(${reqPayload}::jsonb) as r(id uuid, expected_withdrawn text, match_keys text[])
      ),
      matched_withdrawals as materialized (
        ${withdrawalsCte}
      ),
      in_flight as materialized (
        select r.id, r.expected_withdrawn, r.match_keys, d.event_row_id, coalesce(e.occurred_at, d.created_at) as cutoff_at
        from req r
        join deliveries d on d.id = r.id
        left join events e on e.id = d.event_row_id
        where d.lease_token = ${token}::uuid
          and d.status = 'in_flight'
      ),
      resolved_withdrawals as (
        select distinct on (inf.id)
          inf.id,
          mw.scope
        from in_flight inf
        cross join lateral unnest(inf.match_keys) as ek(match_key)
        join matched_withdrawals mw
          on mw.match_key = ek.match_key
         and mw.effective_at > inf.cutoff_at
        order by inf.id, case mw.scope when 'denied' then 0 when 'unknown' then 1 when 'analytics' then 2 else 3 end
      ),
      evaluated as materialized (
        select
          inf.id,
          inf.event_row_id,
          (rw.scope is distinct from inf.expected_withdrawn) as is_stale
        from in_flight inf
        left join resolved_withdrawals rw on rw.id = inf.id
      ),
      released_stale as (
        update deliveries d
        set status = 'pending',
            lease_token = null,
            locked_until = null,
            next_attempt_at = ${nowIso}::timestamptz,
            updated_at = ${nowIso}::timestamptz,
            attempts = greatest(0, d.attempts - 1)
        from evaluated ev
        where d.id = ev.id
          and ev.is_stale
          and d.lease_token = ${token}::uuid
          and d.status = 'in_flight'
          and exists (select 1 from dest_state ds where ds.consent_ok)
        returning d.id
      ),
      ${markedCte}
      select
        coalesce((select bool_and(consent_ok) from dest_state), false) as consent_ok,
        coalesce((select array_agg(id::text) from marked), '{}'::text[]) as held_ids,
        coalesce((select array_agg(id::text) from released_stale), '{}'::text[]) as released_stale_ids`);

  const clearSubWaveSendMarkers = (execDb: Db) =>
    execDb.execute(sql`
      update deliveries
      set send_started_at = null
      where id = any(${sql.param(initiallyUnmarkedIds)}::uuid[])
        and lease_token = ${token}::uuid
        and status = 'in_flight'`);

  let attempt = 0;
  try {
    const res = await retryTransient(async () => {
      const isRetry = attempt++ > 0;
      if (isRetry && setSendStarted && initiallyUnmarkedIds.length > 0) {
        await clearSubWaveSendMarkers(deps.db);
      }
      if (lockKeys.length === 0) return runMarkQuery(deps.db);
      return deps.db.transaction(async (tx) => {
        const txDb = tx as unknown as Db;
        await acquireErasureLocks(txDb, lockKeys, { shared: true });
        return runMarkQuery(txDb);
      });
    });
    const row = res.rows[0];
    const releasedIds = row?.released_stale_ids ?? [];
    return {
      held: new Set(row?.held_ids ?? []),
      staleConsent: new Set(releasedIds),
      releasedStale: releasedIds.length,
      consentChanged: row ? !row.consent_ok : true,
    };
  } catch (err) {
    if (setSendStarted && initiallyUnmarkedIds.length > 0) {
      await retryTransient(() => clearSubWaveSendMarkers(deps.db)).catch(() => {});
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------

type Settings = { maxAttempts: number; leaseMs: number; backoffBase: number; backoffCap: number; breaker: BreakerOptions; concurrency: number; limit?: number };
const settingsOf = (o: WorkerOptions): Settings => ({
  maxAttempts: o.maxAttempts ?? MAX_ATTEMPTS, leaseMs: o.leaseMs ?? LEASE_MS, backoffBase: o.backoffBaseMs ?? BACKOFF_BASE_MS, backoffCap: o.backoffCapMs ?? BACKOFF_CAP_MS,
  breaker: { ...DEFAULT_BREAKER, ...o.breaker }, concurrency: o.defaultConcurrency ?? DEFAULT_CONCURRENCY, limit: o.limit,
});

type DestinationRow = typeof destinations.$inferSelect;
type ClaimResult = { rows: Claimed[]; token: string; waitMs?: number; gate?: string };

async function claim(deps: Deps, dest: DestinationRow, adapter: AnyAdapter, s: Settings, now: Date): Promise<ClaimResult> {
  const token = randomUUID();
  return deps.db.transaction(async (tx) => {
    const db = tx as unknown as Db;
    // A worker that resolved credentials before a handoff must never claim the new route's events.
    const [current] = await db.select({ lock: sql`pg_advisory_xact_lock(hashtextextended(${dest.id}, 0))` })
      .from(destinations).where(and(
        eq(destinations.id, dest.id), eq(destinations.enabled, true), eq(destinations.config, dest.config),
        eq(destinations.testMode, dest.testMode), sql`${destinations.credentialRef} is not distinct from ${dest.credentialRef}`,
        sql`${destinations.consentCategory} is not distinct from ${dest.consentCategory}`,
      )).for("share");
    if (!current) return { rows: [], token };
    const batch = Math.max(1, adapter.limits.maxBatchSize);
    const conc = Math.max(1, dest.maxConcurrency ?? s.concurrency);
    const rps = dest.requestsPerSecond ?? adapter.limits.requestsPerSecond;
    const cap = Math.max(1, rps);
    const nowIso = now.toISOString();
    const stateRow = (await db.execute<{
      inflight: number;
      tokens: number | null;
      breaker_state: RuntimeRow["breaker_state"] | null;
      consecutive_failures: number | null;
      open_until: string | Date | null;
      probe_until: string | Date | null;
      paused_until: string | Date | null;
    }>(sql`
      select
        (select count(*)::int from deliveries where destination_id = ${dest.id} and status = 'in_flight' and next_attempt_at > ${nowIso}::timestamptz) as inflight,
        (select least(${cap}::float8, tokens + greatest(0::float8, extract(epoch from (clock_timestamp() - updated_at))) * ${rps}::float8) from rate_buckets where destination_id = ${dest.id}) as tokens,
        rt.breaker_state, rt.consecutive_failures, rt.open_until, rt.probe_until, rt.paused_until
      from (select 1) _
      left join destination_runtime rt on rt.destination_id = ${dest.id}`)).rows[0]!;
    const headroom = conc * batch - Number(stateRow.inflight ?? 0);
    const tokens = stateRow.tokens === null ? cap : Number(stateRow.tokens);
    let limit = Math.min(s.limit ?? conc * batch, headroom, Math.floor(tokens) * batch);
    if (limit <= 0) return { rows: [], token, waitMs: headroom <= 0 ? 50 : Math.ceil(((1 - (tokens % 1)) / Math.max(rps, 0.001)) * 1000) + 2, gate: headroom <= 0 ? "concurrency" : "rate" };
    const runtimeRow: RuntimeRow | undefined = stateRow.breaker_state !== null
      ? {
          breaker_state: stateRow.breaker_state,
          consecutive_failures: Number(stateRow.consecutive_failures ?? 0),
          open_until: stateRow.open_until,
          probe_until: stateRow.probe_until,
          paused_until: stateRow.paused_until,
        }
      : undefined;
    const gate = evaluateRuntimeRow(runtimeRow, now);
    if (!gate.go) return { rows: [], token, waitMs: gate.until ? Math.max(25, gate.until.getTime() - now.getTime()) : 500, gate: gate.reason };
    if (gate.needsHalfOpenWrite) await markHalfOpen(db, dest.id, now, s.breaker);
    if (gate.probe) limit = 1;
    const untilIso = new Date(now.getTime() + s.leaseMs).toISOString();
    const ordered = adapter.ordering === "person"
      ? sql`and (${deliveries.orderingKey} is null or not exists (select 1 from deliveries p where p.destination_id = ${deliveries.destinationId} and p.ordering_key = ${deliveries.orderingKey} and p.seq < ${deliveries.seq} and p.status in ('pending', 'in_flight')))`
      : sql``;
    const claimWithdrawalsCte = matchedWithdrawalsCte(
      dest.workspaceId,
      sql`(select exact_keys from batch_keys)::text[]`,
      sql`(select trimmed_iids from batch_keys)::text[]`,
      sql`(select trimmed_uids from batch_keys)::text[]`,
    );
    // Materialize the SKIP LOCKED selection once so PostgreSQL never plans `WHERE id IN (...)` as a
    // Nested Loop Semi Join that re-runs LockRows per outer tuple after ANALYZE and claims past `limit`.
    const rows = await db.execute<{ id: string; workspace_id: string; event_id: string; attempts: number; isolate: boolean; created_at: Date; send_started_at: Date | null; payload: Record<string, unknown> | null; trust: number | null; person_keys: string[] | null; occurred_at: Date | null; withdrawn_scope: ConsentScope | null }>(sql`
      with picked as materialized (
        select id from deliveries
        where destination_id = ${dest.id} and status in ('pending', 'in_flight') and next_attempt_at <= ${nowIso}::timestamptz ${ordered}
        order by next_attempt_at, id limit ${limit} for update skip locked
      ),
      claimed as materialized (
        update deliveries d
        set status = 'in_flight', attempts = d.attempts + 1, lease_token = ${token}, locked_until = ${untilIso}::timestamptz, next_attempt_at = ${untilIso}::timestamptz, updated_at = ${nowIso}::timestamptz
        from picked
        where d.id = picked.id
        returning d.id, d.workspace_id, d.event_id, d.attempts, d.isolate, d.created_at, d.event_row_id, d.send_started_at
      ),
      claimed_events as materialized (
        select
          c.id, c.workspace_id, c.event_id, c.attempts, c.isolate, c.created_at, c.send_started_at,
          e.payload, e.trust, e.person_keys, e.occurred_at,
          coalesce(e.person_keys, '{}'::text[]) || coalesce(lp.legacy_keys, '{}'::text[]) as lookup_keys,
          (
            select coalesce(array_agg(distinct norm.mk), '{}'::text[])
            from unnest(coalesce(e.person_keys, '{}'::text[]) || coalesce(lp.legacy_keys, '{}'::text[])) as u(k)
            cross join lateral (
              select u.k as mk
              union all
              select ('iid:' || btrim(substring(u.k from 5))) where u.k like 'iid:%' and btrim(substring(u.k from 5)) <> ''
              union all
              select ('uid:' || btrim(substring(u.k from 5))) where u.k like 'uid:%' and btrim(substring(u.k from 5)) <> ''
            ) norm
          ) as match_keys
        from claimed c
        left join events e on e.id = c.event_row_id
        left join lateral (
          select
            case
              when e.id is null or e.type = 'group' or e.event_name = 'group'
                or jsonb_typeof(e.payload -> 'traits' -> 'phone') is distinct from 'string'
                then '{}'::text[]
              else coalesce((
                select array_agg('ph:' || encode(sha256(convert_to(rc.cand, 'utf8')), 'hex'))
                from (
                  select
                    left(ltrim(e.payload -> 'traits' ->> 'phone', ${JS_TRIM_WHITESPACE}::text), 1) = '+' as has_plus,
                    regexp_replace(e.payload -> 'traits' ->> 'phone', '[^0-9]', '', 'g') as written
                ) p
                cross join lateral (
                  select
                    case
                      when p.has_plus then p.written
                      when left(p.written, 2) = '00' then substring(p.written from 3)
                      when p.written ~ '^[2-9][0-9]{9}$' then '1' || p.written
                      else p.written
                    end as digits
                ) d0
                cross join lateral (
                  select
                    case
                      when length(d0.digits) < 7 then
                        case when length(p.written) >= 7 then array[p.written] else '{}'::text[] end
                      else
                        array['00' || d0.digits]
                        || case when d0.digits ~ '^1[2-9][0-9]{9}$' then array[substring(d0.digits from 2)] else '{}'::text[] end
                        || case when d0.digits ~ '^1[2-9][0-9]{9}$' and p.written = substring(d0.digits from 2) then array['00' || substring(d0.digits from 2)] else '{}'::text[] end
                    end as raw_cands
                ) c0
                cross join lateral unnest(c0.raw_cands) as rc(cand)
              ), '{}'::text[])
            end as legacy_keys
        ) lp on true
      ),
      batch_keys as materialized (
        select
          coalesce(array_agg(distinct u.k), '{}'::text[]) as exact_keys,
          coalesce(array_agg(distinct btrim(substring(u.k from 5))) filter (where u.k like 'iid:%' and btrim(substring(u.k from 5)) <> ''), '{}'::text[]) as trimmed_iids,
          coalesce(array_agg(distinct btrim(substring(u.k from 5))) filter (where u.k like 'uid:%' and btrim(substring(u.k from 5)) <> ''), '{}'::text[]) as trimmed_uids
        from claimed_events ce
        cross join lateral unnest(ce.lookup_keys) as u(k)
      ),
      matched_withdrawals as materialized (
        ${claimWithdrawalsCte}
      ),
      resolved_withdrawals as (
        select distinct on (ce.id)
          ce.id,
          mw.scope
        from claimed_events ce
        cross join lateral unnest(ce.match_keys) as ek(match_key)
        join matched_withdrawals mw
          on mw.match_key = ek.match_key
         and mw.effective_at > coalesce(ce.occurred_at, ce.created_at)
        order by ce.id, case mw.scope when 'denied' then 0 when 'unknown' then 1 when 'analytics' then 2 else 3 end
      )
      select ce.id, ce.workspace_id, ce.event_id, ce.attempts, ce.isolate, ce.created_at, ce.send_started_at, ce.payload, ce.trust, ce.person_keys, ce.occurred_at,
        rw.scope as withdrawn_scope
      from claimed_events ce
      left join resolved_withdrawals rw on rw.id = ce.id`);
    if (rows.rows.length === 0) return { rows: [], token, waitMs: undefined };
    return {
      token,
      rows: rows.rows.map((r) => {
        const personKeys = r.person_keys ?? [];
        const payload = r.payload ?? {};
        return {
          id: r.id,
          destinationId: dest.id,
          workspaceId: r.workspace_id,
          eventId: r.event_id,
          attempts: r.attempts,
          isolate: r.isolate,
          createdAt: new Date(r.created_at),
          leaseToken: token,
          payload,
          trust: Number(r.trust ?? 0),
          sendStartedAt: r.send_started_at ? new Date(r.send_started_at) : null,
          personKeys,
          withdrawalKeys: withdrawalKeysForEvent(personKeys, payload),
          occurredAt: r.occurred_at ? new Date(r.occurred_at) : new Date(r.created_at),
          withdrawnScope: r.withdrawn_scope ?? null,
        };
      }),
    };
  });
}

export type CycleOutcome = { result: WorkerResult; waitMs?: number; gone?: boolean };

type DestinationCycleSnapshot = {
  dest: DestinationRow;
  dueInMs: number | null;
  bucketTokens: number | null;
  bucketElapsedSec: number | null;
  breakerState: RuntimeRow["breaker_state"] | null;
  consecutiveFailures: number | null;
  openUntil: Date | null;
  probeUntil: Date | null;
  pausedUntil: Date | null;
};

function destinationSnapshotSelect(lookedAtIso: string, includeFuture = false) {
  return {
    dest: destinations,
    dueInMs: sql<number | null>`(
      select (extract(epoch from (q.next_attempt_at - ${lookedAtIso}::timestamptz)) * 1000)::float8
      from deliveries q
      where q.destination_id = ${destinations.id} and q.status in ('pending', 'in_flight')
        ${includeFuture ? sql`` : sql`and q.next_attempt_at <= ${lookedAtIso}::timestamptz`}
      order by q.next_attempt_at limit 1
    )`,
    bucketTokens: rateBuckets.tokens,
    bucketElapsedSec: sql<number | null>`extract(epoch from (clock_timestamp() - ${rateBuckets.updatedAt}))::float8`,
    breakerState: destinationRuntime.breakerState,
    consecutiveFailures: destinationRuntime.consecutiveFailures,
    openUntil: destinationRuntime.openUntil,
    probeUntil: destinationRuntime.probeUntil,
    pausedUntil: destinationRuntime.pausedUntil,
  };
}

async function runDestinationCycleWithSnapshot(
  deps: Deps,
  destRow: DestinationCycleSnapshot | undefined,
  lookedAt: Date,
  opts: WorkerOptions,
): Promise<CycleOutcome> {
  const result = emptyResult();
  const s = settingsOf(opts);
  const random = deps.random ?? Math.random;
  const m = deps.metrics;
  const nowFn = () => nowOf(deps);
  const dest = destRow?.dest;
  if (!dest || !dest.enabled) return { result, gone: true };
  const adapter = deps.adapters[dest.type];
  const labels = { destination_id: dest.id, destination: dest.name, type: dest.type };
  if (dest.pausedReason) {
    if (!(await tryResume(deps, dest, adapter, nowFn()))) return { result, waitMs: PAUSE_LOOK_MS };
  } else if (destRow.dueInMs === null) {
    return { result };
  } else if (destRow.dueInMs > 0) {
    return { result, waitMs: Math.ceil(destRow.dueInMs) };
  }
  if (adapter) {
    const rps = dest.requestsPerSecond ?? adapter.limits.requestsPerSecond;
    const cap = Math.max(1, rps);
    if (destRow.bucketTokens !== null && destRow.bucketElapsedSec !== null) {
      const avail = Math.min(cap, Number(destRow.bucketTokens) + Math.max(0, Number(destRow.bucketElapsedSec)) * rps);
      if (Math.floor(avail) <= 0) {
        return { result, waitMs: Math.ceil(((1 - (avail % 1)) / Math.max(rps, 0.001)) * 1000) + 2 };
      }
    }
    const runtimeRow: RuntimeRow | undefined = destRow.breakerState !== null
      ? {
          breaker_state: destRow.breakerState,
          consecutive_failures: Number(destRow.consecutiveFailures ?? 0),
          open_until: destRow.openUntil,
          probe_until: destRow.probeUntil,
          paused_until: destRow.pausedUntil,
        }
      : undefined;
    const checkAt = dest.pausedReason ? nowFn() : lookedAt;
    const gate = evaluateRuntimeRow(runtimeRow, checkAt);
    if (!gate.go) {
      return { result, waitMs: gate.until ? Math.max(25, gate.until.getTime() - checkAt.getTime()) : 500 };
    }
  }
  const claimedAt = nowFn();
  const claimed = adapter ? await claim(deps, dest, adapter, s, claimedAt) : await claimWithoutAdapter(deps, dest, s, claimedAt);
  const rows = claimed.rows;
  result.claimed = rows.length;
  if (rows.length === 0) return { result, waitMs: claimed.waitMs };

  // Keep the lease alive while sends are slow. A finished row has no token any more, so only rows still held are renewed.
  const renew = setInterval(() => {
    const t = nowFn();
    const until = new Date(t.getTime() + s.leaseMs);
    runWithWorkspaceScope(dest.workspaceId, () =>
      deps.db.update(deliveries).set({ lockedUntil: until, nextAttemptAt: until, updatedAt: t }).where(and(eq(deliveries.leaseToken, claimed.token), eq(deliveries.status, "in_flight"))),
    ).then(
      (r) => { m?.inc("connections_lease_renewals_total", "Lease renewals for rows whose send was still running.", labels, r.rowCount ?? 0); },
      (e: unknown) => deps.log?.({ level: "warn", msg: "lease renewal failed", ...errorFacts(e) }));
  }, Math.max(10, Math.floor(s.leaseMs / 3)));
  renew.unref();
  try {
    await work(deps, dest, adapter, rows, s, opts, result, random, labels, nowFn);
  } finally { clearInterval(renew); }
  return { result };
}

/** One cycle for one destination. Returns what it did and, when it did nothing, how long to wait before looking again. */
export async function runDestinationCycle(deps: Deps, destinationId: string, opts: WorkerOptions = {}): Promise<CycleOutcome> {
  const lookedAt = nowOf(deps);
  const [destRow] = await runWithSystemScope(() =>
    deps.db
      .select(destinationSnapshotSelect(lookedAt.toISOString(), !!opts.wakeup))
      .from(destinations)
      .leftJoin(rateBuckets, eq(rateBuckets.destinationId, destinations.id))
      .leftJoin(destinationRuntime, eq(destinationRuntime.destinationId, destinations.id))
      .where(eq(destinations.id, destinationId)),
  );
  if (!destRow) return runDestinationCycleWithSnapshot(deps, undefined, lookedAt, opts);
  return runWithWorkspaceScope(destRow.dest.workspaceId, () =>
    runDestinationCycleWithSnapshot(deps, destRow, lookedAt, opts),
  );
}

/** How often a paused destination looks again for its credentials. */
const PAUSE_LOOK_MS = 5000;
const lastLook = new Map<string, number>();

/**
 * A paused destination claims nothing. It looks for its credentials every PAUSE_LOOK_MS and resumes by itself when they exist; its queued rows wait untouched (no attempt used).
 * Returns true when the destination may claim now.
 */
async function tryResume(deps: Deps, dest: DestinationRow, adapter: AnyAdapter | undefined, now: Date): Promise<boolean> {
  if (!adapter) return true;
  if (isDestinationFenced(dest.type, resolveShadowFence(deps.shadowFence))) {
    await deps.db.update(destinations).set({ pausedReason: null, pausedAt: null }).where(eq(destinations.id, dest.id));
    lastLook.delete(dest.id);
    return true;
  }
  const last = lastLook.get(dest.id);
  if (last !== undefined && now.getTime() - last < PAUSE_LOOK_MS) return false;
  lastLook.set(dest.id, now.getTime());
  try {
    await deps.credentials.get({ workspaceId: dest.workspaceId, destinationId: dest.id, type: dest.type, ref: dest.credentialRef, keys: adapter.credentialKeys });
  } catch (e) {
    if (!(e instanceof MissingCredentials)) return true; // some other failure: let a normal cycle meet it
    if (e.message.slice(0, 300) !== dest.pausedReason) await deps.db.update(destinations).set({ pausedReason: e.message.slice(0, 300) }).where(eq(destinations.id, dest.id));
    return false;
  }
  await deps.db.update(destinations).set({ pausedReason: null, pausedAt: null }).where(eq(destinations.id, dest.id));
  deps.log?.({ level: "info", msg: "destination resumed: credentials found", destination: dest.name, type: dest.type });
  lastLook.delete(dest.id);
  return true;
}

/** A destination type with no adapter (a removed integration): claim its due rows so they end as dropped with a reason instead of sitting forever. */
async function claimWithoutAdapter(deps: Deps, dest: DestinationRow, s: Settings, now: Date): Promise<ClaimResult> {
  const token = randomUUID();
  const until = new Date(now.getTime() + s.leaseMs);
  const res = await deps.db.execute<{ id: string; workspace_id: string; event_id: string; attempts: number; isolate: boolean; created_at: Date }>(sql`
    with picked as materialized (
      select id from deliveries
      where destination_id = ${dest.id} and status in ('pending', 'in_flight') and next_attempt_at <= ${now}
      order by next_attempt_at, id limit 100 for update skip locked
    )
    update deliveries d
    set status = 'in_flight', attempts = d.attempts + 1, lease_token = ${token}, locked_until = ${until}, next_attempt_at = ${until}, updated_at = ${now}
    from picked
    where d.id = picked.id
    returning d.id, d.workspace_id, d.event_id, d.attempts, d.isolate, d.created_at`);
  return { token, rows: res.rows.map((r) => ({ id: r.id, destinationId: dest.id, workspaceId: r.workspace_id, eventId: r.event_id, attempts: r.attempts, isolate: r.isolate, createdAt: new Date(r.created_at), leaseToken: token, payload: {}, trust: 0, sendStartedAt: null, personKeys: [], withdrawalKeys: [], occurredAt: new Date(r.created_at), withdrawnScope: null })) };
}

async function work(deps: Deps, dest: DestinationRow, adapter: AnyAdapter | undefined, rows: Claimed[], s: Settings, opts: WorkerOptions, result: WorkerResult, random: () => number, labels: Record<string, string>, nowFn: () => Date): Promise<void> {
  const m = deps.metrics;
  const state = { halted: false, sawReauth: false };
  const count = (c: Counter, n: number) => {
    if (n <= 0) return;
    result[c] += n;
    m?.inc("connections_delivery_attempts_total", "Delivery attempts by end state.", { ...labels, outcome: c }, n);
  };

  /** Groups finishes by end state and writes all groups for a wave in ONE atomic PG18 CTE. */
  const flush = async (fins: Fin[]): Promise<void> => {
    if (fins.length === 0) return;
    const byToken = new Map<string, Map<string, FinishGroupSpec>>();
    for (const fin of fins) {
      const f = fin.f;
      const token = fin.row.leaseToken;
      let tokenGroups = byToken.get(token);
      if (!tokenGroups) { tokenGroups = new Map(); byToken.set(token, tokenGroups); }
      const key = [f.status, f.outcome, f.counter, f.error ?? "", f.errorClass ?? "", f.nextAttemptAt?.getTime() ?? "", f.attemptsDelta ?? 0, f.isolate ?? "", f.keepSendMark ?? "", f.httpKey ?? ""].join("|");
      let spec = tokenGroups.get(key);
      if (!spec) { spec = { f, rows: [] }; tokenGroups.set(key, spec); }
      spec.rows.push(fin.row);
    }
    let anyReauth = false;
    let anyDelivered = false;
    for (const [token, tokenGroups] of byToken) {
      const groupList = [...tokenGroups.values()];
      const counts = await finishGroups(deps, token, groupList, nowFn());
      for (const [gIdx, n] of counts) {
        const f = groupList[gIdx]!.f;
        count(f.counter, n);
        if (n > 0 && f.outcome === "reauth") anyReauth = true;
        if (n > 0 && f.counter === "delivered") anyDelivered = true;
      }
    }
    if (anyReauth) {
      state.sawReauth = true;
      await deps.db.update(destinations).set({ needsReauthAt: nowFn() }).where(and(eq(destinations.id, dest.id), isNull(destinations.needsReauthAt)));
    } else if (!state.sawReauth && anyDelivered && dest.needsReauthAt) {
      await deps.db.update(destinations).set({ needsReauthAt: null }).where(and(eq(destinations.id, dest.id), sql`${destinations.needsReauthAt} is not null`));
    }
  };
  const handBack = async (list: Claimed[], waitMs = 0, clearSendStartedIds: readonly string[] = []) => {
    const t = nowFn();
    count("deferred", await release(deps, list, new Date(t.getTime() + waitMs), t, clearSendStartedIds));
  };

  /** Sends a failure to the right end state for one row. */
  const failFin = (row: Claimed, error: DeliveryError, cls: ErrorClass, scrub: (x: string) => string, extra: Partial<Finish> = {}): Fin => {
    const t = nowFn();
    const message = scrub(error.message).slice(0, 500);
    const ageMs = t.getTime() - row.createdAt.getTime();
    const windowMs = (dest.retryWindowHours ?? 24) * 3_600_000;
    const base = { error: message, errorClass: cls, keepSendMark: error.network === true && error.ambiguous !== false, ...extra };
    if (cls === "drop") return { row, f: { status: "dropped", outcome: "dropped", counter: "dropped", ...base } };
    if (cls === "reauth") {
      if (ageMs > windowMs) return { row, f: { status: "dead", outcome: "dead", counter: "dead", ...base } };
      return { row, f: { status: "pending", outcome: "reauth", counter: "reauth", nextAttemptAt: new Date(t.getTime() + REAUTH_PARK_MS), attemptsDelta: -1, ...base } };
    }
    if (ageMs > windowMs) return { row, f: { status: "dead", outcome: "dead", counter: "dead", ...base } };
    if (error.status === 429) {
      // Being throttled is not a failed delivery: it does not use up attempts, and the destination is paused for every worker. The retry window still bounds it.
      const wait = Math.min(Math.max(error.retryAfterMs ?? 0, 1000), 6 * 3_600_000) + Math.round(random() * 500);
      return { row, f: { status: "pending", outcome: "retry", counter: "retried", nextAttemptAt: new Date(t.getTime() + wait), attemptsDelta: -1, ...base } };
    }
    if (row.attempts >= s.maxAttempts) return { row, f: { status: "dead", outcome: "dead", counter: "dead", ...base } };
    const wait = Math.max(backoffMs(row.attempts, random, s.backoffBase, s.backoffCap), Math.min(error.retryAfterMs ?? 0, 6 * 3_600_000));
    return { row, f: { status: "pending", outcome: "retry", counter: "retried", nextAttemptAt: new Date(t.getTime() + wait), ...base } };
  };

  const plain = (x: string) => x;
  if (!adapter) { await flush(rows.map((r) => failFin(r, { message: `no adapter for destination type ${dest.type}` }, "drop", plain))); return; }
  const rawDestConfig = (dest.config && typeof dest.config === "object" && !Array.isArray(dest.config) ? dest.config : {}) as Record<string, unknown>;
  const { transform: rawTransform, ...adapterConfigRaw } = rawDestConfig;
  const config = adapter.configSchema.safeParse(adapterConfigRaw);
  if (!config.success) { await flush(rows.map((r) => failFin(r, { message: "invalid destination config" }, "drop", plain))); return; }
  let transformPipeline: CompiledTransformPipeline | undefined;
  if (rawTransform !== undefined) {
    try {
      transformPipeline = compileTransformPipeline(rawTransform, { wasmModules: deps.transformWasmModules });
    } catch (e) {
      const msg = e instanceof TransformSpecError ? "invalid destination transform config" : `transform compile failed: ${errorLabel(e)}`;
      await flush(rows.map((r) => failFin(r, { message: msg }, "drop", plain)));
      return;
    }
  }

  const fence = resolveShadowFence(deps.shadowFence);
  const fenced = isDestinationFenced(dest.type, fence);

  // These built-in adapters have no network step in test mode. Rehearsals
  // must never resolve a provider key or be converted into a live send.
  const rehearsal = dest.eventFilter.rehearsal;
  if (rehearsal && (!dest.testMode || (dest.type !== "segment" && dest.type !== "klaviyo"))) {
    await flush(rows.map(r => failFin(r, { message: "invalid rehearsal route" }, "drop", plain)));
    return;
  }
  let credentials: Record<string, string>;
  try {
    credentials = rehearsal ? {} : await deps.credentials.get({ workspaceId: dest.workspaceId, destinationId: dest.id, type: dest.type, ref: dest.credentialRef, keys: adapter.credentialKeys });
  } catch (e) {
    if (fenced && e instanceof MissingCredentials) {
      credentials = {};
    } else if (e instanceof MissingCredentials) {
      // Not a failed delivery and not a reason to spend the retry window: pause the destination (nothing is claimed until the credentials exist) and give the rows back untouched.
      const t = nowFn();
      await deps.db.update(destinations).set({ pausedReason: e.message.slice(0, 300), pausedAt: t }).where(eq(destinations.id, dest.id));
      lastLook.set(dest.id, t.getTime());
      deps.log?.({ level: "warn", msg: "destination paused: credentials missing", destination: dest.name, type: dest.type, missing: e.missing });
      await handBack(rows, 0);
      return;
    } else {
      await flush(rows.map((r) => failFin(r, { message: `credential source failed: ${errorLabel(e)}` }, "retry", plain)));
      return;
    }
  }

  // Map every claimed row and retain each row's raw personal values so each outbound HTTP chunk builds a tightly scoped scrubber (credentials + that chunk's rows only).
  const credValues = Object.values(credentials);
  type Prepared = { row: Claimed; mapped: MappedItem; pii: (string | undefined)[] };
  const prepared: Prepared[] = [];
  const early: Fin[] = [];
  const now0 = nowFn();
  const notIdempotent = (item: MappedItem): boolean => adapter.idempotent?.(item) === false;
  const category = stricter(adapter.category, dest.consentCategory);
  const maybeDeliveredFin = (row: Claimed, error: string): Fin => ({
    row,
    f: { status: "maybe_delivered", outcome: "maybe_delivered", counter: "maybe_delivered", error, errorClass: "ambiguous" },
  });
  let hasActiveEngine: boolean | undefined;
  try {
    for (const row of rows) {
      const rawEvent = storedEvent(row.payload);
      const originalName = rawEvent.event_name;
      const withdrawn = row.withdrawnScope;
      if (withdrawn && !satisfies(withdrawn, category)) {
        if (row.sendStartedAt) {
          early.push(maybeDeliveredFin(row, "an earlier send of this event may have reached the vendor before consent block; not sent again"));
        } else {
          early.push({
            row,
            f: {
              status: "blocked_consent",
              outcome: "blocked_consent",
              counter: "skipped",
              error: `${WITHDRAWN}: needs ${category}, the person is now at ${withdrawn}`,
            },
          });
        }
        continue;
      }
      const preparedEvent = await applyDestinationTransform(rawEvent, transformPipeline, category, withdrawn);
      if (preparedEvent.kind === "blocked_consent") {
        if (row.sendStartedAt) {
          early.push(maybeDeliveredFin(row, "an earlier send of this event may have reached the vendor before consent block; not sent again"));
        } else {
          early.push({
            row,
            f: {
              status: "blocked_consent",
              outcome: "blocked_consent",
              counter: "skipped",
              error: `needs ${preparedEvent.category} consent, event scope is ${preparedEvent.scope}`,
            },
          });
        }
        continue;
      }
      if (preparedEvent.kind === "drop") {
        if (row.sendStartedAt) {
          early.push(maybeDeliveredFin(row, "an earlier send of this event may have reached the vendor before transform drop; not sent again"));
          continue;
        }
        const rawPii = extractEventPiiNeedles(rawEvent);
        early.push({
          row,
          f: {
            status: "skipped",
            outcome: "skipped",
            counter: "skipped",
            error: scrubDeliveryReason(`transform dropped: ${preparedEvent.reason}`, rawEvent, [...credValues, ...rawPii]),
          },
        });
        continue;
      }
      if (preparedEvent.kind === "error") {
        if (row.sendStartedAt) {
          early.push(maybeDeliveredFin(row, "an earlier send of this event may have reached the vendor before transform failure; not sent again"));
          continue;
        }
        early.push(failFin(row, { message: `transform failed: ${preparedEvent.code}` }, "drop", plain));
        continue;
      }
      const event: ArchwayEvent = preparedEvent.event;
      const pii: (string | undefined)[] = extractEventPiiNeedles(event);
      // Enforce paired-shop purchase and refund deduplication for every claimed row (both pre-upgrade queued rows and post-transform renames).
      // Preserve maybe_delivered if an earlier worker already started sending this row so a later verified event cannot overwrite it and duplicate the conversion.
      const commerceName = PAIRED_COMMERCE_EVENTS.has(originalName) ? originalName : event.event_name;
      if (row.trust < 2 && PAIRED_COMMERCE_EVENTS.has(commerceName) && !OBSERVATIONAL_DESTINATIONS.has(dest.type)) {
        hasActiveEngine ??= await hasActiveEngineSource(deps, dest.workspaceId);
        if (hasActiveEngine) {
          if (row.sendStartedAt) {
            early.push({ row, f: { status: "maybe_delivered", outcome: "maybe_delivered", counter: "maybe_delivered", error: "an earlier send of this event may have reached the vendor before paired-shop hold; not sent again", errorClass: "ambiguous" } });
          } else {
            early.push({ row, f: { status: "skipped", outcome: "skipped", counter: "skipped", error: pairedHoldReason(commerceName) } });
          }
          continue;
        }
      }
      let mapped;
      try { mapped = adapter.map(event, { config: config.data, testMode: dest.testMode, now: now0 }); } catch (e) { early.push(failFin(row, { message: `map failed: ${errorLabel(e)}` }, "drop", plain)); continue; }
      if (mapped.kind === "skip") {
        early.push({
          row,
          f: {
            status: "skipped",
            outcome: "skipped",
            counter: "skipped",
            error: scrubDeliveryReason(mapped.reason, event, [...credValues, ...pii]),
          },
        });
        continue;
      }
      const item: MappedItem = { eventId: row.eventId, item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName };
      // A row whose earlier claimant started a send and then lost its lease: if the vendor cannot take this event twice, do not guess. Record the doubt.
      if (row.sendStartedAt && notIdempotent(item)) { early.push({ row, f: { status: "maybe_delivered", outcome: "maybe_delivered", counter: "maybe_delivered", error: "an earlier send of this event may have reached the vendor and the destination cannot deduplicate it; not sent again", errorClass: "ambiguous" } }); continue; }
      prepared.push({ row, mapped: item, pii });
    }
  } finally {
    await transformPipeline?.dispose();
  }
  await flush(early);

  // Groups: isolated rows go alone; others by the adapter's group key; then chunked to the vendor's batch size.
  const groups = new Map<string, Prepared[]>();
  for (const p of prepared) {
    const key = p.row.isolate ? `solo:${p.row.id}` : `k:${adapter.groupKey?.(p.mapped) ?? ""}`;
    let list = groups.get(key);
    if (!list) { list = []; groups.set(key, list); }
    list.push(p);
  }
  const rps = dest.requestsPerSecond ?? adapter.limits.requestsPerSecond;
  let httpSeq = 0;

  const chunkList: Prepared[][] = [];
  const maxBatch = Math.max(1, adapter.limits.maxBatchSize);
  for (const list of groups.values()) {
    for (const chunk of chunkPreparedByLockCap(dest.workspaceId, list, maxBatch)) chunkList.push(chunk);
  }
  if (chunkList.length === 0) return;

  if (state.halted || opts.signal?.aborted) {
    await handBack(chunkList.flatMap((c) => c.map((p) => p.row)), 1000);
    return;
  }

  // Reserve tokens for up to all chunks in ONE atomic upsert and hand back any ungranted tail in ONE update.
  const { granted, waitMs } = await takeTokens(deps.db, dest.id, rps, chunkList.length);
  if (granted < chunkList.length) {
    await handBack(chunkList.slice(granted).flatMap((c) => c.map((p) => p.row)), waitMs);
  }
  const activeChunks = chunkList.slice(0, granted);
  if (activeChunks.length === 0) return;

  const conc = Math.max(1, dest.maxConcurrency ?? s.concurrency);
  let stopAllWaves = false;
  for (let waveStart = 0; waveStart < activeChunks.length && !stopAllWaves; waveStart += conc) {
    if (state.halted || opts.signal?.aborted) {
      await handBack(activeChunks.slice(waveStart).flatMap((c) => c.map((p) => p.row)), 1000);
      break;
    }
    const waveChunks = activeChunks.slice(waveStart, waveStart + conc);
    const subWaves = partitionChunkGroups(dest.workspaceId, waveChunks);
    for (let subIdx = 0; subIdx < subWaves.length; subIdx++) {
      if (state.halted || opts.signal?.aborted) {
        const remainingRows = [
          ...subWaves.slice(subIdx).flatMap((g) => g.chunks.flatMap((c) => c.map((p) => p.row))),
          ...activeChunks.slice(waveStart + conc).flatMap((c) => c.map((p) => p.row)),
        ];
        await handBack(remainingRows, 1000);
        stopAllWaves = true;
        break;
      }
      const subWave = subWaves[subIdx]!;
      const subRows = subWave.chunks.flatMap((c) => c.map((p) => p.row));
      // One lock-bounded markSendingSubWave transaction atomically verifies withdrawals, releases stale rows, checks lease/consent_category/source filter,
      // and marks send_started_at on live waves; HTTP requests for this sub-wave start immediately once its markers commit.
      const { held, staleConsent, releasedStale, consentChanged } = await markSendingSubWave(deps, subRows, subWave.lockKeys, nowFn(), {
        setSendStarted: !fenced,
        expectedConsentCategory: dest.consentCategory,
      });
      if (releasedStale > 0) count("deferred", releasedStale);
      if (consentChanged) {
        const remainingRows = [
          ...subWaves.slice(subIdx).flatMap((g) => g.chunks.flatMap((c) => c.map((p) => p.row))),
          ...activeChunks.slice(waveStart + conc).flatMap((c) => c.map((p) => p.row)),
        ];
        await handBack(remainingRows, 0);
        stopAllWaves = true;
        break;
      }
      if (state.halted || opts.signal?.aborted) {
        const unsentSubRows = subRows.filter((r) => !staleConsent.has(r.id));
        const newlyMarkedIds = !fenced ? subRows.filter((r) => r.sendStartedAt === null && held.has(r.id)).map((r) => r.id) : [];
        const remainingRows = [
          ...unsentSubRows,
          ...subWaves.slice(subIdx + 1).flatMap((g) => g.chunks.flatMap((c) => c.map((p) => p.row))),
          ...activeChunks.slice(waveStart + conc).flatMap((c) => c.map((p) => p.row)),
        ];
        await handBack(remainingRows, 1000, newlyMarkedIds);
        stopAllWaves = true;
        break;
      }
      const waveDisconnected: Fin[] = [];
      const readyChunks: Prepared[][] = [];
      for (const planned of subWave.chunks) {
        const chunk = planned.filter((c) => held.has(c.row.id));
        if (chunk.length !== planned.length) {
          for (const { row } of planned) {
            if (!held.has(row.id) && !staleConsent.has(row.id)) {
              waveDisconnected.push({ row, f: { status: "skipped", outcome: "skipped", counter: "skipped", error: "source disconnected", attemptsDelta: -1 } });
            }
          }
        }
        if (chunk.length > 0) readyChunks.push(chunk);
      }

      const waveResults = await Promise.all(readyChunks.map(async (chunk) => {
        const list = chunk.map((c) => c.row);
        const started = performance.now();
        let http: HttpRecord[] = [];
        let outcomes: ItemOutcome[];
        let dryRun = false;
        try {
          if (fenced) {
            const summary: Record<string, unknown> = {
              shadow_mode: true,
              source: "worker",
              workspace_id: dest.workspaceId,
              destination_id: dest.id,
              destination_name: dest.name,
              destination_type: dest.type,
              test_mode: dest.testMode,
              batch_size: chunk.length,
              events: chunk.map((c) => ({
                event_id: c.mapped.eventId,
                vendor_event_name: c.mapped.vendorEventName,
                match_inputs: c.mapped.matchInputs,
              })),
              recorded_at: nowFn().toISOString(),
            };
            if (fence.shadowSinkUrl) {
              const sunk = await sendShadowSinkSummary({
                baseUrl: fence.shadowSinkUrl,
                destinationKind: dest.type,
                payload: summary,
                fetchImpl: deps.fetch,
                signal: opts.sendSignal,
              });
              if (sunk.error) {
                deps.log?.({ level: "warn", msg: "shadow sink delivery failed", destination: dest.name, type: dest.type, error: sunk.error });
              }
              http = [sunk.record];
            } else {
              http = [buildDryRunHttpRecord(dest.type, summary)];
            }
            outcomes = chunk.map(() => ({ ok: true as const }));
            dryRun = true;
          } else {
            const sent = await adapter.send(chunk.map((c) => c.mapped), { config: config.data, credentials, testMode: dest.testMode, fetch: deps.fetch, now: nowFn(), signal: opts.sendSignal });
            http = sent.http; outcomes = sent.outcomes; dryRun = !!sent.dryRun;
            if (outcomes.length !== chunk.length) throw new Error("adapter returned the wrong number of outcomes");
          }
        } catch (e) {
          outcomes = chunk.map(() => ({ ok: false as const, error: { message: `adapter threw ${errorLabel(e)}`, network: true, ambiguous: true } }));
        }
        const tookMs = Math.round(performance.now() - started);
        m?.observeSeconds("connections_send_duration_seconds", "Time to send one request to the vendor, including the answer.", labels, tookMs / 1000);
        const last = http.at(-1);
        m?.inc("connections_requests_total", "Requests sent to the vendor, by status class.", { ...labels, status: last?.status === undefined ? "error" : `${Math.floor(last.status / 100)}xx` });
        const verdict = verdictOf(outcomes);
        const firstError = outcomes.find((o) => !o.ok) as { error: DeliveryError } | undefined;
        if (last?.status === 429 || firstError?.error.status === 429) m?.inc("connections_http_429_total", "Requests the vendor answered with 429.", labels);

        const chunkNeedles: (string | undefined)[] = [...credValues];
        for (const c of chunk) {
          for (const v of c.pii) chunkNeedles.push(v);
        }
        const scrub = makeScrubber(chunkNeedles);
        const safeHttp: unknown[] = scrubDeep(http, scrub);
        const base: Partial<Finish> = { http: safeHttp, httpKey: String(++httpSeq), responseStatus: last?.status, responseExcerpt: last?.responseExcerpt ? scrub(last.responseExcerpt) : undefined, durationMs: tookMs };

        // A batch the vendor rejected as a whole with a permanent error: resend its items alone, so one bad event cannot take down its neighbours.
        const classes = outcomes.map((o) => (o.ok ? null : adapter.classify(o.error)));
        if (chunk.length > 1 && classes.every((c) => c === "drop")) {
          const msg = scrub((outcomes[0] as { error: DeliveryError }).error.message).slice(0, 300);
          return {
            verdict,
            retryAfterMs: firstError?.error.retryAfterMs,
            fins: list.map((row): Fin => ({ row, f: { status: "pending", outcome: "isolated", counter: "isolated", error: msg, isolate: true, attemptsDelta: -1, ...base } })),
          };
        }
        const fins: Fin[] = [];
        for (const [i, p] of chunk.entries()) {
          const o = outcomes[i]!;
          if (o.ok) { fins.push({ row: p.row, f: { status: "delivered", outcome: dryRun ? "dry_run" : "delivered", counter: "delivered", ...(dryRun ? { errorClass: "dry_run" } : {}), ...base } }); continue; }
          // No answer, and the vendor cannot take the event twice: it may have been counted. Do not retry on our own.
          if (o.error.network && o.error.ambiguous !== false && notIdempotent(p.mapped)) { fins.push({ row: p.row, f: { status: "maybe_delivered", outcome: "maybe_delivered", counter: "maybe_delivered", error: scrub(o.error.message).slice(0, 300), errorClass: "ambiguous", ...base } }); continue; }
          fins.push(failFin(p.row, o.error, classes[i]!, scrub, base));
        }
        return { verdict, retryAfterMs: firstError?.error.retryAfterMs, fins };
      }));

      const recordWave = async () => {
        if (waveResults.length === 0) return;
        if (waveResults.every((r) => r.verdict === "ok")) {
          try {
            const after = await recordRequest(deps.db, dest.id, "ok", nowFn(), { breaker: s.breaker });
            if (after.state !== "closed") state.halted = true;
          } catch (e) {
            deps.log?.({ level: "warn", msg: "could not record request result", ...errorFacts(e) });
          }
          return;
        }
        for (const r of waveResults) {
          try {
            const after = await recordRequest(deps.db, dest.id, r.verdict, nowFn(), { retryAfterMs: r.retryAfterMs, breaker: s.breaker });
            if (after.opened) {
              m?.inc("connections_breaker_opened_total", "Times the circuit breaker opened.", labels);
              deps.log?.({ level: "warn", msg: "circuit breaker opened", destination: dest.name, type: dest.type });
            }
            if (after.state !== "closed" || r.verdict === "throttled") state.halted = true;
          } catch (e) {
            deps.log?.({ level: "warn", msg: "could not record request result", ...errorFacts(e) });
          }
        }
      };

      const allWaveFins: Fin[] = [...waveDisconnected];
      for (const r of waveResults) {
        for (const fin of r.fins) allWaveFins.push(fin);
      }
      await Promise.all([recordWave(), flush(allWaveFins)]);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** One pass over every enabled destination, in parallel. Used by tests, the cron route and `drain`. */
export async function runWorkerOnce(deps: Deps, opts: WorkerOptions = {}): Promise<WorkerResult> {
  const total = emptyResult();
  const lookedAt = nowOf(deps);
  const destRows = await runWithSystemScope(() =>
    deps.db
      .select(destinationSnapshotSelect(lookedAt.toISOString()))
      .from(destinations)
      .leftJoin(rateBuckets, eq(rateBuckets.destinationId, destinations.id))
      .leftJoin(destinationRuntime, eq(destinationRuntime.destinationId, destinations.id))
      .where(eq(destinations.enabled, true)),
  );
  const outcomes = await Promise.all(
    destRows.map((row) =>
      runWithWorkspaceScope(row.dest.workspaceId, () => runDestinationCycleWithSnapshot(deps, row, lookedAt, opts)),
    ),
  );
  for (const o of outcomes) add(total, o.result);
  return total;
}

/** Runs passes until nothing is due or the time budget ends. Used by the cron route. */
export async function drain(deps: Deps, opts: WorkerOptions & { maxMillis?: number } = {}): Promise<WorkerResult> {
  const total = emptyResult();
  const stopAt = Date.now() + (opts.maxMillis ?? 25_000);
  for (;;) {
    const r = await runWorkerOnce(deps, opts);
    add(total, r);
    if (r.claimed === 0 || Date.now() >= stopAt) return total;
  }
}

export type WorkerState = { startedAt: Date; lastCycleAt: Date | null; lastWorkAt: Date | null; lastError: string | null; lastErrorAt: Date | null; cycles: number; activeDestinations: number; stopping: boolean };
export const newWorkerState = (): WorkerState => ({ startedAt: new Date(), lastCycleAt: null, lastWorkAt: null, lastError: null, lastErrorAt: null, cycles: 0, activeDestinations: 0, stopping: false });

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise<void>((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});

export function idlePollLimit(pollMs = 500, maxIdlePollMs = 10_000): number {
  return Math.max(pollMs, Math.min(60_000, maxIdlePollMs));
}

/**
 * The long-running loop. One loop per enabled destination, so a destination whose vendor is slow or down never holds back another.
 * When the signal aborts: no new send starts, rows claimed but not yet sent go back to the queue, sends already running finish, then this returns.
 */
export async function workerLoop(deps: Deps, opts: WorkerOptions & { pollMs?: number; state?: WorkerState; onCycle?: (destinationId: string, r: WorkerResult) => void } = {}): Promise<void> {
  const poll = opts.pollMs ?? 500;
  const { wakeup, signal } = opts;
  const maxIdle = idlePollLimit(poll, opts.maxIdlePollMs);
  const state = opts.state ?? newWorkerState();
  const loops = new Map<string, Promise<void>>();
  const note = (e: unknown) => { state.lastError = errorLabel(e); state.lastErrorAt = new Date(); deps.log?.({ level: "error", msg: "worker cycle failed", ...errorFacts(e) }); };

  const wait = async (idleMs: number, generation: number | undefined, lastCycleStartedAt: number, waitMs?: number) => {
    if (!wakeup) {
      await sleep(Math.min(Math.max(waitMs ?? poll, 5), poll), signal);
      return poll;
    }
    const throttleNotified = async () => {
      // Bound woken idle loops to at most one cycle per `poll` ms so a busy tenant's
      // NOTIFY stream cannot multiply idle destination or discovery query rate.
      // Truly idle loops (> poll ms since last cycle) still wake immediately.
      const rem = poll - (performance.now() - lastCycleStartedAt);
      if (rem > 0) await sleep(rem, signal);
      return signal?.aborted ? undefined : poll;
    };
    // An insert can commit between starting the snapshot and registering the waiter.
    if (generation !== wakeup.generation) return throttleNotified();
    const next = wakeup.connected === false ? poll : Math.min(idleMs * 2, maxIdle);
    const result = await wakeup.waitForWakeup(Math.min(Math.max(waitMs ?? next, 5), next), signal);
    if (result === "aborted") return undefined;
    if (result === "notified") return throttleNotified();
    return next;
  };

  const destinationLoop = async (id: string): Promise<void> => {
    let currentIdleMs = poll;
    while (!opts.signal?.aborted) {
      const cycleStartedAt = performance.now();
      const generation = wakeup?.generation;
      let outcome: CycleOutcome | undefined;
      try { outcome = await runDestinationCycle(deps, id, opts); } catch (e) { note(e); await sleep(1000, opts.signal); continue; }
      state.cycles++;
      state.lastCycleAt = new Date();
      if (outcome.gone) return;
      if (outcome.result.claimed > 0) {
        currentIdleMs = poll;
        state.lastWorkAt = state.lastCycleAt;
        opts.onCycle?.(id, outcome.result);
        continue;
      }
      const next = await wait(currentIdleMs, generation, cycleStartedAt, outcome.waitMs);
      if (next === undefined) return;
      currentIdleMs = next;
    }
  };

  let discoveryIdleMs = poll;
  while (!opts.signal?.aborted) {
    const cycleStartedAt = performance.now();
    const generation = wakeup?.generation;
    try {
      const enabled = await runWithSystemScope(() =>
        deps.db.select({ id: destinations.id }).from(destinations).where(eq(destinations.enabled, true)),
      );
      for (const d of enabled) if (!loops.has(d.id)) loops.set(d.id, destinationLoop(d.id).finally(() => { loops.delete(d.id); state.activeDestinations = loops.size; }));
      state.activeDestinations = loops.size;
      state.lastCycleAt = new Date();
    } catch (e) { note(e); await sleep(poll, signal); continue; }
    const next = await wait(discoveryIdleMs, generation, cycleStartedAt);
    if (next === undefined) break;
    discoveryIdleMs = next;
  }
  state.stopping = true;
  await Promise.all(loops.values());
}
