// The delivery worker. A cycle works ONE destination: claim due rows, map them, send one HTTP request per batch, write the end of each attempt.
//   * Claims are per destination, inside a transaction holding that destination's advisory lock, so the in-flight cap is exact across every worker process.
//     The claim skips a destination that is paused (429), has an open breaker, has no rate-limit tokens or is at its concurrency cap. Rows stay queued untouched then.
//   * A row has one claimant (FOR UPDATE SKIP LOCKED + lease token). Only the token holder may finish it. A claimant that dies loses its lease when the lease ends;
//     a live claimant renews its lease while a send is slow.
//   * Per-person order (Klaviyo: profile before event): a row is claimable only when no older row of the same (destination, person) is pending or in flight.
//   * Finishing is batched: one UPDATE and one log INSERT per group of rows with the same end state, in one transaction, retried on connection errors.
// A destination's cycle never waits for another destination's: `workerLoop` runs one loop per destination.
import { randomUUID } from "node:crypto";
import { applyConsentGate } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { MissingCredentials, makeScrubber, scrubDeep } from "@archwayai/connections-sdk";
import type { DeliveryError, ErrorClass, HttpRecord, ItemOutcome, MappedItem } from "@archwayai/connections-sdk";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "./db/client.ts";
import type { AnyAdapter, Deps } from "./deps.ts";
import { nowOf } from "./deps.ts";
import { deliveries, destinations } from "./db/schema.ts";
import type { LOG_OUTCOMES } from "./db/schema.ts";
import { takeToken } from "./ratelimit.ts";
import { errorFacts, errorLabel, isTransient } from "./safe-error.ts";
import { storedEvent } from "./router.ts";
import { DEFAULT_BREAKER, evaluateRuntimeRow, markHalfOpen, recordRequest, verdictOf } from "./runtime.ts";
import type { BreakerOptions, RuntimeRow } from "./runtime.ts";

export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_CAP_MS = 60 * 60_000;
export const MAX_ATTEMPTS = 12;
export const REAUTH_PARK_MS = 15 * 60_000;
export const LEASE_MS = 5 * 60_000;
export const DEFAULT_CONCURRENCY = 4;

/** Wait after the nth failed attempt: 30 s, 1 min, 2 min ... capped at an hour, with jitter in [50%, 100%] so retries spread out. */
export const backoffMs = (attempts: number, random: () => number = Math.random, base = BACKOFF_BASE_MS, cap = BACKOFF_CAP_MS): number =>
  Math.round(Math.min(base * 2 ** Math.max(0, attempts - 1), cap) * (0.5 + random() * 0.5));

export type WorkerResult = { claimed: number; delivered: number; maybe_delivered: number; retried: number; dead: number; dropped: number; reauth: number; skipped: number; isolated: number; deferred: number };
export type WorkerOptions = {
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

type Claimed = { id: string; destinationId: string; workspaceId: string; eventId: string; attempts: number; isolate: boolean; createdAt: Date; leaseToken: string; payload: Record<string, unknown>; sendStartedAt: Date | null };
type OutcomeLog = (typeof LOG_OUTCOMES)[number];
type Counter = Exclude<keyof WorkerResult, "claimed">;

const emptyResult = (): WorkerResult => ({ claimed: 0, delivered: 0, maybe_delivered: 0, retried: 0, dead: 0, dropped: 0, reauth: 0, skipped: 0, isolated: 0, deferred: 0 });
const add = (total: WorkerResult, r: WorkerResult) => { for (const k of Object.keys(total) as (keyof WorkerResult)[]) total[k] += r[k]; };

type Finish = {
  status: "pending" | "delivered" | "maybe_delivered" | "dead" | "dropped" | "skipped"; outcome: OutcomeLog; counter: Counter; error?: string | null; errorClass?: string | null; nextAttemptAt?: Date; attemptsDelta?: number; isolate?: boolean;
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

/** Writes the end of an attempt for rows with the same end state, only for rows whose lease this worker still holds. One atomic Postgres 18 CTE (UPDATE + log INSERT). */
async function finishMany(deps: Deps, rows: Claimed[], f: Finish, now: Date): Promise<number> {
  if (rows.length === 0) return 0;
  const token = rows[0]!.leaseToken;
  const ids = rows.map((r) => r.id);
  const nowIso = now.toISOString();
  const nextAttemptIso = (f.nextAttemptAt ?? now).toISOString();
  const isolateSql = f.isolate !== undefined ? sql`, isolate = ${f.isolate}` : sql``;
  const deliveredAtSql = f.status === "delivered" ? sql`, delivered_at = ${nowIso}::timestamptz` : sql``;
  // Back in the queue after a definite failure: no send is in doubt. After a lost answer the marker stays, so a later claim knows a send may have happened.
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
  return res.rows[0]?.n ?? 0;
}

/** Gives rows back to the queue without counting an attempt and without a log line (nothing happened to them). */
async function release(deps: Deps, rows: Claimed[], at: Date, now: Date): Promise<number> {
  if (rows.length === 0) return 0;
  return retryTransient(async () => (await deps.db.update(deliveries).set({ status: "pending", leaseToken: null, lockedUntil: null, nextAttemptAt: at, updatedAt: now, attempts: sql`greatest(0, ${deliveries.attempts} - 1)` })
    .where(and(inArray(deliveries.id, rows.map((r) => r.id)), eq(deliveries.leaseToken, rows[0]!.leaseToken))).returning({ id: deliveries.id })).length);
}

/**
 * The last check before a request leaves: one statement that re-reads each row and, for those this worker still holds (its lease token, still in flight), writes the send-started marker.
 * Erasure, a consent withdrawal, a cancel and a re-claim after lease expiry all change the row, so a row they touched is not returned and is not sent. Because the check and the marker are one
 * statement, an erasure either lands first (the row is not returned) or finds the marker (and reports the send as one it could not stop). Returns the ids that may be sent.
 */
async function markSending(deps: Deps, rows: Claimed[], now: Date): Promise<Set<string>> {
  // A source may have been disconnected after the claim. Check the current list in the same statement as the send marker.
  const connected = sql`exists (
    select 1 from destinations d where d.id = ${deliveries.destinationId}
      and (d.event_filter->'source_ids' is null or d.event_filter->'source_ids' ? (
        select e.source_id::text from events e where e.id = ${deliveries.eventRowId}
      ))
  )`;
  const done = await retryTransient(() => deps.db.update(deliveries).set({ sendStartedAt: now })
    .where(and(inArray(deliveries.id, rows.map((r) => r.id)), eq(deliveries.leaseToken, rows[0]!.leaseToken), eq(deliveries.status, "in_flight"), connected)).returning({ id: deliveries.id }));
  return new Set(done.map((d) => d.id));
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
    const rows = await db.execute<{ id: string; workspace_id: string; event_id: string; attempts: number; isolate: boolean; created_at: Date; send_started_at: Date | null; payload: Record<string, unknown> | null }>(sql`
      with claimed as (
        update deliveries set status = 'in_flight', attempts = attempts + 1, lease_token = ${token}, locked_until = ${untilIso}::timestamptz, next_attempt_at = ${untilIso}::timestamptz, updated_at = ${nowIso}::timestamptz
        where id in (
          select id from deliveries where destination_id = ${dest.id} and status in ('pending', 'in_flight') and next_attempt_at <= ${nowIso}::timestamptz ${ordered}
          order by next_attempt_at, id limit ${limit} for update skip locked)
        returning id, workspace_id, event_id, attempts, isolate, created_at, event_row_id, send_started_at
      )
      select c.id, c.workspace_id, c.event_id, c.attempts, c.isolate, c.created_at, c.send_started_at, e.payload
      from claimed c
      left join events e on e.id = c.event_row_id`);
    if (rows.rows.length === 0) return { rows: [], token, waitMs: undefined };
    return { token, rows: rows.rows.map((r) => ({ id: r.id, destinationId: dest.id, workspaceId: r.workspace_id, eventId: r.event_id, attempts: r.attempts, isolate: r.isolate, createdAt: new Date(r.created_at), leaseToken: token, payload: r.payload ?? {}, sendStartedAt: r.send_started_at ? new Date(r.send_started_at) : null })) };
  });
}

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function runPool(tasks: (() => Promise<void>)[], concurrency: number): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, async () => { while (next < tasks.length) await tasks[next++]!(); }));
}

export type CycleOutcome = { result: WorkerResult; waitMs?: number; gone?: boolean };

/** One cycle for one destination. Returns what it did and, when it did nothing, how long to wait before looking again. */
export async function runDestinationCycle(deps: Deps, destinationId: string, opts: WorkerOptions = {}): Promise<CycleOutcome> {
  const result = emptyResult();
  const s = settingsOf(opts);
  const random = deps.random ?? Math.random;
  const m = deps.metrics;
  const nowFn = () => nowOf(deps);
  const lookedAtIso = nowFn().toISOString();
  const [destRow] = await deps.db
    .select({
      dest: destinations,
      hasDue: sql<boolean>`exists (select 1 from deliveries q where q.destination_id = ${destinationId}::uuid and q.status in ('pending', 'in_flight') and q.next_attempt_at <= ${lookedAtIso}::timestamptz)`,
    })
    .from(destinations)
    .where(eq(destinations.id, destinationId));
  const dest = destRow?.dest;
  if (!dest || !dest.enabled) return { result, gone: true };
  const adapter = deps.adapters[dest.type];
  const labels = { destination_id: dest.id, destination: dest.name, type: dest.type };
  if (dest.pausedReason) {
    if (!(await tryResume(deps, dest, adapter, nowFn()))) return { result, waitMs: PAUSE_LOOK_MS };
  } else if (!destRow.hasDue) {
    return { result };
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
    deps.db.update(deliveries).set({ lockedUntil: until, nextAttemptAt: until, updatedAt: t }).where(and(eq(deliveries.leaseToken, claimed.token), eq(deliveries.status, "in_flight"))).then(
      (r) => { m?.inc("connections_lease_renewals_total", "Lease renewals for rows whose send was still running.", labels, r.rowCount ?? 0); },
      (e: unknown) => deps.log?.({ level: "warn", msg: "lease renewal failed", ...errorFacts(e) }));
  }, Math.max(10, Math.floor(s.leaseMs / 3)));
  renew.unref();
  try {
    await work(deps, dest, adapter, rows, s, opts, result, random, labels, nowFn);
  } finally { clearInterval(renew); }
  return { result };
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
    update deliveries set status = 'in_flight', attempts = attempts + 1, lease_token = ${token}, locked_until = ${until}, next_attempt_at = ${until}, updated_at = ${now}
    where id in (select id from deliveries where destination_id = ${dest.id} and status in ('pending', 'in_flight') and next_attempt_at <= ${now} order by next_attempt_at, id limit 100 for update skip locked)
    returning id, workspace_id, event_id, attempts, isolate, created_at`);
  return { token, rows: res.rows.map((r) => ({ id: r.id, destinationId: dest.id, workspaceId: r.workspace_id, eventId: r.event_id, attempts: r.attempts, isolate: r.isolate, createdAt: new Date(r.created_at), leaseToken: token, payload: {}, sendStartedAt: null })) };
}

async function work(deps: Deps, dest: DestinationRow, adapter: AnyAdapter | undefined, rows: Claimed[], s: Settings, opts: WorkerOptions, result: WorkerResult, random: () => number, labels: Record<string, string>, nowFn: () => Date): Promise<void> {
  const m = deps.metrics;
  const state = { halted: false };
  const count = (c: Counter, n: number) => {
    if (n <= 0) return;
    result[c] += n;
    m?.inc("connections_delivery_attempts_total", "Delivery attempts by end state.", { ...labels, outcome: c }, n);
  };

  /** Groups finishes by end state and writes each group in one transaction. */
  const flush = async (fins: Fin[]): Promise<void> => {
    const groups = new Map<string, Fin[]>();
    for (const fin of fins) {
      const f = fin.f;
      const key = [fin.row.leaseToken, f.status, f.outcome, f.counter, f.error ?? "", f.errorClass ?? "", f.nextAttemptAt?.getTime() ?? "", f.attemptsDelta ?? 0, f.isolate ?? "", f.httpKey ?? ""].join("|");
      let list = groups.get(key);
      if (!list) { list = []; groups.set(key, list); }
      list.push(fin);
    }
    for (const list of groups.values()) {
      const f = list[0]!.f;
      const n = await finishMany(deps, list.map((x) => x.row), f, nowFn());
      count(f.counter, n);
      if (n > 0 && f.outcome === "reauth") await deps.db.update(destinations).set({ needsReauthAt: nowFn() }).where(and(eq(destinations.id, dest.id), isNull(destinations.needsReauthAt)));
      if (n > 0 && f.counter === "delivered" && dest.needsReauthAt) await deps.db.update(destinations).set({ needsReauthAt: null }).where(and(eq(destinations.id, dest.id), sql`${destinations.needsReauthAt} is not null`));
    }
  };
  const handBack = async (list: Claimed[], waitMs = 0) => {
    const t = nowFn();
    count("deferred", await release(deps, list, new Date(t.getTime() + waitMs), t));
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
  const config = adapter.configSchema.safeParse(dest.config);
  if (!config.success) { await flush(rows.map((r) => failFin(r, { message: "invalid destination config" }, "drop", plain))); return; }

  let credentials: Record<string, string>;
  try {
    credentials = await deps.credentials.get({ workspaceId: dest.workspaceId, destinationId: dest.id, type: dest.type, ref: dest.credentialRef, keys: adapter.credentialKeys });
  } catch (e) {
    if (e instanceof MissingCredentials) {
      // Not a failed delivery and not a reason to spend the retry window: pause the destination (nothing is claimed until the credentials exist) and give the rows back untouched.
      const t = nowFn();
      await deps.db.update(destinations).set({ pausedReason: e.message.slice(0, 300), pausedAt: t }).where(eq(destinations.id, dest.id));
      lastLook.set(dest.id, t.getTime());
      deps.log?.({ level: "warn", msg: "destination paused: credentials missing", destination: dest.name, type: dest.type, missing: e.missing });
      await handBack(rows, 0);
      return;
    }
    await flush(rows.map((r) => failFin(r, { message: `credential source failed: ${errorLabel(e)}` }, "retry", plain)));
    return;
  }

  // Map every claimed row and retain each row's raw personal values so each outbound HTTP chunk builds a tightly scoped scrubber (credentials + that chunk's rows only).
  const credValues = Object.values(credentials);
  type Prepared = { row: Claimed; mapped: MappedItem; pii: (string | undefined)[] };
  const prepared: Prepared[] = [];
  const early: Fin[] = [];
  const now0 = nowFn();
  const notIdempotent = (item: MappedItem): boolean => adapter.idempotent?.(item) === false;
  for (const row of rows) {
    const event: ArchwayEvent = applyConsentGate(storedEvent(row.payload));
    const pii: (string | undefined)[] = [
      event.traits.email,
      event.traits.phone,
      event.traits.first_name,
      event.traits.last_name,
      event.traits.city,
      event.traits.postal_code,
      event.traits.birthdate,
      event.identity.user_id ?? undefined,
      event.context.ip ?? undefined,
    ];
    if (event.traits.extra && typeof event.traits.extra === "object") {
      for (const v of Object.values(event.traits.extra)) {
        if (typeof v === "string" && v.length >= 4) pii.push(v);
      }
    }
    let mapped;
    try { mapped = adapter.map(event, { config: config.data, testMode: dest.testMode, now: now0 }); } catch (e) { early.push(failFin(row, { message: `map failed: ${errorLabel(e)}` }, "drop", plain)); continue; }
    if (mapped.kind === "skip") { early.push({ row, f: { status: "skipped", outcome: "skipped", counter: "skipped", error: mapped.reason.slice(0, 300) } }); continue; }
    const item: MappedItem = { eventId: row.eventId, item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName };
    // A row whose earlier claimant started a send and then lost its lease: if the vendor cannot take this event twice, do not guess. Record the doubt.
    if (row.sendStartedAt && notIdempotent(item)) { early.push({ row, f: { status: "maybe_delivered", outcome: "maybe_delivered", counter: "maybe_delivered", error: "an earlier send of this event may have reached the vendor and the destination cannot deduplicate it; not sent again", errorClass: "ambiguous" } }); continue; }
    prepared.push({ row, mapped: item, pii });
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

  const disconnected: Fin[] = [];
  const sendChunk = async (planned: Prepared[]): Promise<void> => {
    // Stop here when shutting down, or when the breaker opened or the destination was throttled during this cycle: the rows go back, uncounted.
    if (state.halted || opts.signal?.aborted) { await handBack(planned.map((c) => c.row), 1000); return; }
    const wait = await takeToken(deps.db, dest.id, rps);
    if (wait > 0) { await handBack(planned.map((c) => c.row), wait); return; }
    // The last look before the request leaves. A row erased, cancelled or re-claimed since it was claimed is dropped from this send.
    const held = await markSending(deps, planned.map((c) => c.row), nowFn());
    const chunk = planned.filter((c) => held.has(c.row.id));
    if (chunk.length !== planned.length) {
      for (const { row } of planned) {
        if (!held.has(row.id)) disconnected.push({ row, f: { status: "skipped", outcome: "skipped", counter: "skipped", error: "source disconnected", attemptsDelta: -1 } });
      }
    }
    if (chunk.length === 0) return;
    const list = chunk.map((c) => c.row);
    const started = performance.now();
    let http: HttpRecord[] = [];
    let outcomes: ItemOutcome[];
    let dryRun = false;
    try {
      const sent = await adapter.send(chunk.map((c) => c.mapped), { config: config.data, credentials, testMode: dest.testMode, fetch: deps.fetch, now: nowFn(), signal: opts.sendSignal });
      http = sent.http; outcomes = sent.outcomes; dryRun = !!sent.dryRun;
      if (outcomes.length !== chunk.length) throw new Error("adapter returned the wrong number of outcomes");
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
    const recordPromise = recordRequest(deps.db, dest.id, verdict, nowFn(), { retryAfterMs: firstError?.error.retryAfterMs, breaker: s.breaker }).then(
      (after) => {
        if (after.opened) {
          m?.inc("connections_breaker_opened_total", "Times the circuit breaker opened.", labels);
          deps.log?.({ level: "warn", msg: "circuit breaker opened", destination: dest.name, type: dest.type });
        }
        if (after.state !== "closed" || verdict === "throttled") state.halted = true;
      },
      (e: unknown) => { deps.log?.({ level: "warn", msg: "could not record request result", ...errorFacts(e) }); },
    );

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
      await Promise.all([
        recordPromise,
        flush(list.map((row) => ({ row, f: { status: "pending", outcome: "isolated", counter: "isolated", error: msg, isolate: true, attemptsDelta: -1, ...base } as Finish }))),
      ]);
      return;
    }
    const fins: Fin[] = [];
    for (const [i, p] of chunk.entries()) {
      const o = outcomes[i]!;
      if (o.ok) { fins.push({ row: p.row, f: { status: "delivered", outcome: dryRun ? "dry_run" : "delivered", counter: "delivered", ...base } }); continue; }
      // No answer, and the vendor cannot take the event twice: it may have been counted. Do not retry on our own.
      if (o.error.network && o.error.ambiguous !== false && notIdempotent(p.mapped)) { fins.push({ row: p.row, f: { status: "maybe_delivered", outcome: "maybe_delivered", counter: "maybe_delivered", error: scrub(o.error.message).slice(0, 300), errorClass: "ambiguous", ...base } }); continue; }
      fins.push(failFin(p.row, o.error, classes[i]!, scrub, base));
    }
    await Promise.all([recordPromise, flush(fins)]);
  };

  const tasks: (() => Promise<void>)[] = [];
  for (const list of groups.values()) for (const chunk of chunks(list, Math.max(1, adapter.limits.maxBatchSize))) tasks.push(() => sendChunk(chunk));
  await runPool(tasks, Math.max(1, dest.maxConcurrency ?? s.concurrency));
  // finishMany only updates rows still carrying this claim's lease. A withdrawal or erasure has already revoked it.
  await flush(disconnected);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** One pass over every enabled destination, in parallel. Used by tests, the cron route and `drain`. */
export async function runWorkerOnce(deps: Deps, opts: WorkerOptions = {}): Promise<WorkerResult> {
  const total = emptyResult();
  const dests = await deps.db.select({ id: destinations.id }).from(destinations).where(eq(destinations.enabled, true));
  const outcomes = await Promise.all(dests.map((d) => runDestinationCycle(deps, d.id, opts)));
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

/**
 * The long-running loop. One loop per enabled destination, so a destination whose vendor is slow or down never holds back another.
 * When the signal aborts: no new send starts, rows claimed but not yet sent go back to the queue, sends already running finish, then this returns.
 */
export async function workerLoop(deps: Deps, opts: WorkerOptions & { pollMs?: number; state?: WorkerState; onCycle?: (destinationId: string, r: WorkerResult) => void } = {}): Promise<void> {
  const poll = opts.pollMs ?? 500;
  const state = opts.state ?? newWorkerState();
  const loops = new Map<string, Promise<void>>();
  const note = (e: unknown) => { state.lastError = errorLabel(e); state.lastErrorAt = new Date(); deps.log?.({ level: "error", msg: "worker cycle failed", ...errorFacts(e) }); };

  const destinationLoop = async (id: string): Promise<void> => {
    while (!opts.signal?.aborted) {
      let outcome: CycleOutcome | undefined;
      try { outcome = await runDestinationCycle(deps, id, opts); } catch (e) { note(e); await sleep(1000, opts.signal); continue; }
      state.cycles++;
      state.lastCycleAt = new Date();
      if (outcome.gone) return;
      if (outcome.result.claimed > 0) { state.lastWorkAt = state.lastCycleAt; opts.onCycle?.(id, outcome.result); continue; }
      await sleep(Math.min(Math.max(outcome.waitMs ?? poll, 5), poll), opts.signal);
    }
  };

  while (!opts.signal?.aborted) {
    try {
      const enabled = await deps.db.select({ id: destinations.id }).from(destinations).where(eq(destinations.enabled, true));
      for (const d of enabled) if (!loops.has(d.id)) loops.set(d.id, destinationLoop(d.id).finally(() => { loops.delete(d.id); state.activeDestinations = loops.size; }));
      state.activeDestinations = loops.size;
      state.lastCycleAt = new Date();
    } catch (e) { note(e); }
    await sleep(poll, opts.signal);
  }
  state.stopping = true;
  await Promise.all(loops.values());
}
