// Per-destination rate limit shared by every worker process: a token bucket in Postgres (capacity = one second of the vendor's limit).
import { sql } from "drizzle-orm";
import { currentRlsScope, runWithSystemScope } from "./db/client.ts";
import type { Db } from "./db/client.ts";

const withActiveOrSystemScope = <T>(fn: () => Promise<T>): Promise<T> =>
  currentRlsScope() ? fn() : runWithSystemScope(fn);

const MAX_PG_INT4 = 2_147_483_647;

/** Atomically takes up to `maxCount` tokens from a destination bucket in one PG18 upsert. Returns granted count and waitMs for the next token when fewer than requested were granted. */
export async function takeTokens(db: Db, destinationId: string, requestsPerSecond: number, maxCount: number): Promise<{ granted: number; waitMs: number }> {
  if (!Number.isFinite(maxCount) || Math.floor(maxCount) <= 0) return { granted: 0, waitMs: 0 };
  const want = Math.min(MAX_PG_INT4, Math.floor(maxCount));
  const rps = Number.isFinite(requestsPerSecond) && requestsPerSecond > 0 ? requestsPerSecond : 1;
  const cap = Math.max(1, rps);
  const res = await withActiveOrSystemScope(() => db.execute<{ granted: number; rem: number }>(sql`
    with ts as (select clock_timestamp() as now)
    insert into rate_buckets as r (destination_id, tokens, updated_at)
    select ${destinationId}, ${cap}::float8 - greatest(0::float8, least(${want}::float8, floor(${cap}::float8))), ts.now from ts
    on conflict (destination_id) do update set
      tokens = least(${cap}::float8, r.tokens + greatest(0::float8, extract(epoch from ((select now from ts) - r.updated_at))) * ${rps}::float8)
               - greatest(0::float8, least(${want}::float8, floor(least(${cap}::float8, r.tokens + greatest(0::float8, extract(epoch from ((select now from ts) - r.updated_at))) * ${rps}::float8)))),
      updated_at = greatest(r.updated_at, (select now from ts))
    returning
      case
        when old.destination_id is null then greatest(0::float8, least(${want}::float8, floor(${cap}::float8)))::int
        else greatest(0::float8, least(${want}::float8, floor(least(${cap}::float8, old.tokens + greatest(0::float8, extract(epoch from ((select now from ts) - old.updated_at))) * ${rps}::float8))))::int
      end as granted,
      new.tokens as rem`));
  const row = res.rows[0];
  if (!row) return { granted: want, waitMs: 0 };
  const granted = Number(row.granted);
  if (granted >= want) return { granted, waitMs: 0 };
  const rem = Math.max(0, Math.min(1, Number(row.rem)));
  return { granted, waitMs: Math.max(1, Math.ceil(((1 - rem) / rps) * 1000)) };
}

/** Takes one token in one atomic upsert. Returns 0 when granted, else the milliseconds to wait. */
export async function takeToken(db: Db, destinationId: string, requestsPerSecond: number): Promise<number> {
  const { granted, waitMs } = await takeTokens(db, destinationId, requestsPerSecond, 1);
  return granted > 0 ? 0 : waitMs;
}

/** How many tokens the bucket holds now, without taking any. Used to size a claim so a worker does not claim rows it cannot send. A guess: another worker may take them first. */
export async function peekTokens(db: Db, destinationId: string, requestsPerSecond: number): Promise<number> {
  const cap = Math.max(1, requestsPerSecond);
  const res = await withActiveOrSystemScope(() => db.execute<{ t: number }>(sql`select least(${cap}::float8, tokens + extract(epoch from (clock_timestamp() - updated_at)) * ${requestsPerSecond}::float8) as t from rate_buckets where destination_id = ${destinationId}`));
  return res.rows[0]?.t ?? cap;
}

type SlotResult = { ok: boolean; retryAfterSec: number; disabled?: true };

const WINDOW_MS = 60_000;
const GRANTED: SlotResult = { ok: true, retryAfterSec: 0 };
const DISABLED: SlotResult = { ok: false, retryAfterSec: 0, disabled: true };
const denied = (windowStartMs: number, nowMs: number): SlotResult => ({ ok: false, retryAfterSec: Math.min(60, Math.max(1, Math.ceil((windowStartMs + WINDOW_MS - nowMs) / 1000))) });

/**
 * The public API's limit for one source: a fixed window of one minute, counted in Postgres so that every API process (and every serverless instance) draws on the same count and a restart forgets nothing.
 * Takes up to `batchSize` slots in one atomic upsert. The count never passes the limit, so the slots granted across all processes in a window never sum past it.
 */
export async function leaseSourceSlots(db: Db, sourceId: string, limitPerMinute: number, batchSize: number, now: Date): Promise<{ granted: number; windowStart: Date }> {
  const limit = Math.max(1, Math.floor(limitPerMinute));
  const want = Math.max(1, Math.min(limit, Math.floor(batchSize)));
  const at = now.toISOString();
  const res = await withActiveOrSystemScope(() => db.execute<{ granted: number; window_start: Date | string }>(sql`
    insert into source_rate_windows as w (source_id, window_start, count) values (${sourceId}, ${at}::timestamptz, ${want}::int)
    on conflict (source_id) do update set
      window_start = case when w.window_start <= ${at}::timestamptz - interval '60 seconds' then ${at}::timestamptz else w.window_start end,
      count = case
        when w.window_start <= ${at}::timestamptz - interval '60 seconds' then ${want}::int
        when w.count < ${limit}::int then w.count + least(${want}::int, ${limit}::int - w.count)
        else w.count
      end
    returning
      case when old.source_id is null or old.window_start <= ${at}::timestamptz - interval '60 seconds' then new.count else new.count - old.count end as granted,
      new.window_start as window_start`));
  const row = res.rows[0]!;
  return { granted: row.granted, windowStart: new Date(row.window_start) };
}

/**
 * Leases a batch against the source's committed limit (1/200 of it, at most 1,024 slots), read in the same statement.
 * `for share` waits for an in-flight PATCH to commit, so a refill never grants against a limit or an enabled state that has since changed.
 * Returns `disabled` when the source is disabled or gone.
 */
export async function leaseLiveSourceSlots(db: Db, sourceId: string, now: Date): Promise<{ disabled: boolean; granted: number; effectiveLimit: number; windowStart: Date }> {
  const at = now.toISOString();
  const res = await withActiveOrSystemScope(() => db.execute<{ granted: number; window_start: Date | string; effective_limit: number }>(sql`
    with src as (
      select greatest(1, rate_limit_per_minute) as lim,
        case when rate_limit_per_minute < 200 then 1 else least(1024, rate_limit_per_minute / 200) end as want
      from sources where id = ${sourceId} and disabled_at is null
      for share
    )
    insert into source_rate_windows as w (source_id, window_start, count)
    select ${sourceId}, ${at}::timestamptz, least(src.want, src.lim) from src
    on conflict (source_id) do update set
      window_start = case when w.window_start <= ${at}::timestamptz - interval '60 seconds' then ${at}::timestamptz else w.window_start end,
      count = case
        when w.window_start <= ${at}::timestamptz - interval '60 seconds' then excluded.count
        when w.count < (select lim from src) then w.count + least(excluded.count, (select lim from src) - w.count)
        else w.count
      end
    returning
      case when old.source_id is null or old.window_start <= ${at}::timestamptz - interval '60 seconds' then new.count else new.count - old.count end as granted,
      new.window_start as window_start,
      (select lim from src) as effective_limit`));
  const row = res.rows[0];
  if (!row) return { disabled: true, granted: 0, effectiveLimit: 0, windowStart: now };
  return { disabled: false, granted: row.granted, effectiveLimit: row.effective_limit, windowStart: new Date(row.window_start) };
}

export async function takeSourceSlot(db: Db, sourceId: string, limitPerMinute: number, now: Date): Promise<SlotResult> {
  const { granted, windowStart } = await leaseSourceSlots(db, sourceId, limitPerMinute, 1, now);
  return granted > 0 ? GRANTED : denied(windowStart.getTime(), now.getTime());
}

type SourceLease = { limitPerMinute: number; remaining: number; exhausted: boolean; windowStartMs: number; expiresAtMs: number };

const MAX_LEASED_SOURCES = 10_000;

/**
 * One API process's view of the Postgres source windows. A refill leases a small share of the source's committed limit and serves it from memory,
 * so a busy source writes its window row a few hundred times less often. Limits under 200 lease one slot at a time and stay exact across processes.
 * A lease holds for every timestamp Postgres counts in its window, in any order. It is dropped when the limit changes or the window ends.
 * Concurrent misses for one source share a single refill, and a refill into the same window and limit adds to the slots this process still holds.
 */
export class SourceRateLimiter {
  readonly #leases = new Map<string, SourceLease>();
  readonly #inflight = new Map<string, Promise<SlotResult>>();

  async take(db: Db, sourceId: string, limitPerMinute: number, now: Date): Promise<SlotResult> {
    const limit = Math.max(1, Math.floor(limitPerMinute));
    const nowMs = now.getTime();
    for (;;) {
      const lease = this.#leases.get(sourceId);
      if (lease && lease.limitPerMinute === limit && nowMs < lease.expiresAtMs) {
        if (lease.remaining > 0) {
          lease.remaining -= 1;
          return GRANTED;
        }
        if (lease.exhausted) return denied(lease.windowStartMs, nowMs);
      }
      const pending = this.#inflight.get(sourceId);
      if (!pending) return this.#refill(db, sourceId, now);
      await pending;
    }
  }

  #refill(db: Db, sourceId: string, now: Date): Promise<SlotResult> {
    const nowMs = now.getTime();
    const run = (async () => {
      try {
        const { disabled, granted, effectiveLimit, windowStart } = await leaseLiveSourceSlots(db, sourceId, now);
        if (disabled) {
          this.#leases.delete(sourceId);
          return DISABLED;
        }
        const windowStartMs = windowStart.getTime();
        this.#store(sourceId, { limitPerMinute: effectiveLimit, remaining: Math.max(0, granted - 1), exhausted: granted === 0, windowStartMs, expiresAtMs: windowStartMs + WINDOW_MS }, nowMs);
        return granted > 0 ? GRANTED : denied(windowStartMs, nowMs);
      } finally {
        this.#inflight.delete(sourceId);
      }
    })();
    this.#inflight.set(sourceId, run);
    return run;
  }

  #store(sourceId: string, lease: SourceLease, nowMs: number): void {
    const held = this.#leases.get(sourceId);
    if (held && held.remaining > 0 && held.limitPerMinute === lease.limitPerMinute && held.windowStartMs === lease.windowStartMs) {
      lease.remaining += held.remaining;
      lease.exhausted = false;
    }
    this.#leases.delete(sourceId);
    if (this.#leases.size >= MAX_LEASED_SOURCES) {
      for (const [id, l] of this.#leases) {
        if (nowMs >= l.expiresAtMs) this.#leases.delete(id);
      }
      if (this.#leases.size >= MAX_LEASED_SOURCES) this.#leases.delete(this.#leases.keys().next().value!);
    }
    this.#leases.set(sourceId, lease);
  }
}

/**
 * Bounded per-process fixed-window rate limiter for unauthenticated / shopper / webhook entrypoints
 * that do not belong to a source write-key row in Postgres. Evicts expired windows when capacity is reached.
 */
export class MemoryRateLimiter {
  readonly #buckets = new Map<string, { windowStartMs: number; count: number }>();
  readonly #maxBuckets: number;
  readonly #windowMs: number;

  constructor(options: { maxBuckets?: number; windowMs?: number } = {}) {
    this.#maxBuckets = options.maxBuckets ?? 10_000;
    this.#windowMs = options.windowMs ?? 60_000;
  }

  take(key: string, limit: number, nowMs: number): { ok: boolean; retryAfterSec: number } {
    const existing = this.#buckets.get(key);
    if (!existing || nowMs - existing.windowStartMs >= this.#windowMs) {
      if (this.#buckets.size >= this.#maxBuckets) {
        for (const [k, v] of this.#buckets) {
          if (nowMs - v.windowStartMs >= this.#windowMs) this.#buckets.delete(k);
        }
        if (this.#buckets.size >= this.#maxBuckets) {
          const oldest = this.#buckets.keys().next().value;
          if (oldest !== undefined) this.#buckets.delete(oldest);
        }
      }
      this.#buckets.set(key, { windowStartMs: nowMs, count: 1 });
      return { ok: true, retryAfterSec: 0 };
    }
    existing.count += 1;
    if (existing.count <= limit) return { ok: true, retryAfterSec: 0 };
    const leftMs = this.#windowMs - (nowMs - existing.windowStartMs);
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil(leftMs / 1000)) };
  }
}
