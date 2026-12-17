// Per-destination rate limit shared by every worker process: a token bucket in Postgres (capacity = one second of the vendor's limit).
import { sql } from "drizzle-orm";
import type { Db } from "./db/client.ts";

/** Takes one token in one atomic upsert. Returns 0 when granted, else the milliseconds to wait. */
export async function takeToken(db: Db, destinationId: string, requestsPerSecond: number): Promise<number> {
  const cap = Math.max(1, requestsPerSecond);
  const res = await db.execute<{ granted: boolean; t: number }>(sql`
    with ts as (select clock_timestamp() as now)
    insert into rate_buckets as r (destination_id, tokens, updated_at)
    select ${destinationId}, ${cap - 1}::float8, ts.now from ts
    on conflict (destination_id) do update set
      tokens = case
        when least(${cap}::float8, r.tokens + greatest(0::float8, extract(epoch from ((select now from ts) - r.updated_at))) * ${requestsPerSecond}::float8) >= 1
        then least(${cap}::float8, r.tokens + greatest(0::float8, extract(epoch from ((select now from ts) - r.updated_at))) * ${requestsPerSecond}::float8) - 1
        else least(${cap}::float8, r.tokens + greatest(0::float8, extract(epoch from ((select now from ts) - r.updated_at))) * ${requestsPerSecond}::float8)
      end,
      updated_at = greatest(r.updated_at, (select now from ts))
    returning
      (old.destination_id is null
       or least(${cap}::float8, old.tokens + greatest(0::float8, extract(epoch from ((select now from ts) - old.updated_at))) * ${requestsPerSecond}::float8) >= 1) as granted,
      case
        when old.destination_id is null then ${cap}::float8
        else least(${cap}::float8, old.tokens + greatest(0::float8, extract(epoch from ((select now from ts) - old.updated_at))) * ${requestsPerSecond}::float8)
      end as t`);
  const row = res.rows[0];
  if (!row || row.granted) return 0;
  return Math.ceil(((1 - row.t) / requestsPerSecond) * 1000);
}

/** How many tokens the bucket holds now, without taking any. Used to size a claim so a worker does not claim rows it cannot send. A guess: another worker may take them first. */
export async function peekTokens(db: Db, destinationId: string, requestsPerSecond: number): Promise<number> {
  const cap = Math.max(1, requestsPerSecond);
  const res = await db.execute<{ t: number }>(sql`select least(${cap}::float8, tokens + extract(epoch from (clock_timestamp() - updated_at)) * ${requestsPerSecond}::float8) as t from rate_buckets where destination_id = ${destinationId}`);
  return res.rows[0]?.t ?? cap;
}

/**
 * The public API's limit for one source: a fixed window of one minute, counted in Postgres so that every API process (and every serverless instance) draws on the same count and a restart forgets nothing.
 * One atomic upsert per request. A request over the limit still counts, which does not matter: the window ends on its own clock.
 */
export async function takeSourceSlot(db: Db, sourceId: string, limitPerMinute: number, now: Date): Promise<{ ok: boolean; retryAfterSec: number }> {
  const at = now.toISOString();
  const res = await db.execute<{ count: number; window_start: Date }>(sql`
    insert into source_rate_windows as w (source_id, window_start, count) values (${sourceId}, ${at}::timestamptz, 1)
    on conflict (source_id) do update set
      window_start = case when w.window_start <= ${at}::timestamptz - interval '60 seconds' then ${at}::timestamptz else w.window_start end,
      count = case when w.window_start <= ${at}::timestamptz - interval '60 seconds' then 1 else w.count + 1 end
    returning count, window_start`);
  const row = res.rows[0]!;
  if (row.count <= limitPerMinute) return { ok: true, retryAfterSec: 0 };
  const left = Math.ceil((60_000 - (now.getTime() - new Date(row.window_start).getTime())) / 1000);
  return { ok: false, retryAfterSec: Math.min(60, Math.max(1, left)) };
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
