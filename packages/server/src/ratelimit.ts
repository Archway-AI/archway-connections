// Per-destination rate limit shared by every worker process: a token bucket in Postgres (capacity = one second of the vendor's limit).
import { sql } from "drizzle-orm";
import type { Db } from "./db/client.ts";

/** Takes one token. Returns 0 when granted, else the milliseconds to wait. */
export async function takeToken(db: Db, destinationId: string, requestsPerSecond: number): Promise<number> {
  const cap = Math.max(1, requestsPerSecond);
  await db.execute(sql`insert into rate_buckets (destination_id, tokens, updated_at) values (${destinationId}, ${cap}, clock_timestamp()) on conflict do nothing`);
  const res = await db.execute<{ granted: boolean; t: number }>(sql`
    with b as (
      select destination_id, least(${cap}::float8, tokens + extract(epoch from (clock_timestamp() - updated_at)) * ${requestsPerSecond}::float8) as t
      from rate_buckets where destination_id = ${destinationId} for update)
    update rate_buckets r set tokens = case when b.t >= 1 then b.t - 1 else b.t end, updated_at = clock_timestamp()
    from b where r.destination_id = b.destination_id returning (b.t >= 1) as granted, b.t as t`);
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
