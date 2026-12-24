// Per-destination runtime state shared by every worker process, in Postgres: the circuit breaker and the 429 pause.
//   closed     requests flow.
//   open       the vendor failed `threshold` times in a row (5xx, timeout, network). Nothing is claimed for this destination until `open_until`.
//              Other destinations are not touched. Each re-open without a success in between doubles the open time, up to a cap.
//   half_open  open time is over: exactly one worker claims ONE delivery as a probe. Success closes the breaker, failure re-opens it.
// A 429 does not count as a failure. It pauses the destination until Retry-After, for every worker.
// A 4xx or a 401 means the vendor answered, so it counts as a success for the breaker.
// All writes are single statements that read and write the row together, so concurrent workers cannot lose an update.
import { sql } from "drizzle-orm";
import { currentRlsScope, runWithSystemScope } from "./db/client.ts";
import type { Db } from "./db/client.ts";

const withActiveOrSystemScope = <T>(fn: () => Promise<T>): Promise<T> =>
  currentRlsScope() ? fn() : runWithSystemScope(fn);

export type BreakerOptions = { threshold: number; openMs: number; capMs: number; probeMs: number };
export const DEFAULT_BREAKER: BreakerOptions = { threshold: 5, openMs: 30_000, capMs: 5 * 60_000, probeMs: 30_000 };

/** Raw `db.execute` rows hold timestamps as strings (the Drizzle driver turns the parsers off), so they are parsed here. */
export type RuntimeRow = { breaker_state: "closed" | "open" | "half_open"; consecutive_failures: number; open_until: string | Date | null; probe_until: string | Date | null; paused_until: string | Date | null };
const at = (v: string | Date | null): Date | null => (v === null ? null : new Date(v));

export type Gate = { go: false; reason: "paused" | "breaker_open" | "probing"; until: Date | null } | { go: true; probe: boolean };

/** Pure evaluation of a `destination_runtime` row so callers that already loaded it in a combined claim query avoid a second read. */
export function evaluateRuntimeRow(
  row: RuntimeRow | undefined,
  now: Date,
): { go: false; reason: "paused" | "breaker_open" | "probing"; until: Date | null } | { go: true; probe: boolean; needsHalfOpenWrite: boolean } {
  if (!row) return { go: true, probe: false, needsHalfOpenWrite: false };
  const rt = { ...row, open_until: at(row.open_until), probe_until: at(row.probe_until), paused_until: at(row.paused_until) };
  if (rt.paused_until && rt.paused_until > now) return { go: false, reason: "paused", until: rt.paused_until };
  if (rt.breaker_state === "closed") return { go: true, probe: false, needsHalfOpenWrite: false };
  const due = rt.breaker_state === "open" ? rt.open_until === null || rt.open_until <= now : rt.probe_until === null || rt.probe_until <= now;
  if (!due) return { go: false, reason: rt.breaker_state === "open" ? "breaker_open" : "probing", until: (rt.breaker_state === "open" ? rt.open_until : rt.probe_until) };
  return { go: true, probe: true, needsHalfOpenWrite: true };
}

/** Transitions an open/expired-probe breaker to `half_open` under the destination's advisory claim lock. */
export async function markHalfOpen(db: Db, destinationId: string, now: Date, opts: BreakerOptions = DEFAULT_BREAKER): Promise<void> {
  const nowIso = now.toISOString();
  const probeUntilIso = new Date(now.getTime() + opts.probeMs).toISOString();
  await withActiveOrSystemScope(() => db.execute(sql`update destination_runtime set breaker_state = 'half_open', probe_until = ${probeUntilIso}::timestamptz, updated_at = ${nowIso}::timestamptz where destination_id = ${destinationId}`));
}

/**
 * Decides whether this worker may claim for the destination, and moves open to half open when it may probe. Call it inside the claim transaction,
 * holding the destination's advisory lock, so that two workers never both become the prober.
 */
export async function gateDestination(db: Db, destinationId: string, now: Date, opts: BreakerOptions = DEFAULT_BREAKER): Promise<Gate> {
  return withActiveOrSystemScope(async () => {
    const res = await db.execute<RuntimeRow>(sql`select breaker_state, consecutive_failures, open_until, probe_until, paused_until from destination_runtime where destination_id = ${destinationId}`);
    const evald = evaluateRuntimeRow(res.rows[0], now);
    if (!evald.go) return evald;
    if (evald.needsHalfOpenWrite) await markHalfOpen(db, destinationId, now, opts);
    return { go: true, probe: evald.probe };
  });
}

export type RequestVerdict = "ok" | "failure" | "throttled";

/** What a finished request says about the vendor, from its item outcomes. One item that got through means the vendor is up. */
export function verdictOf(outcomes: ({ ok: true } | { ok: false; error: { status?: number; network?: boolean } })[]): RequestVerdict {
  if (outcomes.some((o) => o.ok)) return "ok";
  const first = outcomes[0];
  if (!first || first.ok) return "ok";
  if (first.error.status === 429) return "throttled";
  if (first.error.network || first.error.status === undefined || first.error.status >= 500) return "failure";
  return "ok";
}

/** Records one request's verdict in a single SQL statement. Returns the breaker state afterwards, so the caller can stop sending the rest of its chunks when it opened. */
export async function recordRequest(db: Db, destinationId: string, verdict: RequestVerdict, now: Date, o: { retryAfterMs?: number; breaker?: BreakerOptions } = {}): Promise<{ state: "closed" | "open" | "half_open"; opened: boolean }> {
  return withActiveOrSystemScope(async () => {
    const b = o.breaker ?? DEFAULT_BREAKER;
    const nowIso = now.toISOString();
    if (verdict === "ok") {
      await db.execute(sql`
        update destination_runtime set breaker_state = 'closed', consecutive_failures = 0, open_count = 0, open_until = null, probe_until = null, updated_at = ${nowIso}::timestamptz
        where destination_id = ${destinationId} and (breaker_state <> 'closed' or consecutive_failures > 0)`);
      return { state: "closed", opened: false };
    }
    if (verdict === "throttled") {
      const untilIso = new Date(now.getTime() + Math.min(Math.max(o.retryAfterMs ?? 1000, 250), 6 * 3_600_000)).toISOString();
      const res = await db.execute<{ breaker_state: "closed" | "open" | "half_open" }>(sql`
        insert into destination_runtime (destination_id, paused_until, updated_at) values (${destinationId}, ${untilIso}::timestamptz, ${nowIso}::timestamptz)
        on conflict (destination_id) do update set paused_until = greatest(coalesce(destination_runtime.paused_until, ${untilIso}::timestamptz), ${untilIso}::timestamptz), updated_at = ${nowIso}::timestamptz
        returning breaker_state`);
      return { state: res.rows[0]?.breaker_state ?? "closed", opened: false };
    }
    // A failure. Closed: count it and open at the threshold. Half open: the probe failed, open again for longer. Open: just count.
    const openUntilIso = new Date(now.getTime() + b.openMs).toISOString();
    const res = await db.execute<{ breaker_state: "closed" | "open" | "half_open"; opened: boolean }>(sql`
      insert into destination_runtime as r (destination_id, consecutive_failures, last_failure_at, breaker_state, open_count, open_until, updated_at)
      values (${destinationId}, 1, ${nowIso}::timestamptz, case when ${b.threshold} <= 1 then 'open' else 'closed' end, case when ${b.threshold} <= 1 then 1 else 0 end,
        case when ${b.threshold} <= 1 then ${openUntilIso}::timestamptz end, ${nowIso}::timestamptz)
      on conflict (destination_id) do update set
        consecutive_failures = r.consecutive_failures + 1, last_failure_at = ${nowIso}::timestamptz, updated_at = ${nowIso}::timestamptz,
        breaker_state = case when r.breaker_state = 'half_open' or (r.breaker_state = 'closed' and r.consecutive_failures + 1 >= ${b.threshold}) then 'open' else r.breaker_state end,
        open_until = case when r.breaker_state = 'half_open' or (r.breaker_state = 'closed' and r.consecutive_failures + 1 >= ${b.threshold})
          then ${nowIso}::timestamptz + (least(${b.capMs}::float8, ${b.openMs}::float8 * power(2, r.open_count)) * interval '1 millisecond') else r.open_until end,
        open_count = case when r.breaker_state = 'half_open' or (r.breaker_state = 'closed' and r.consecutive_failures + 1 >= ${b.threshold}) then r.open_count + 1 else r.open_count end,
        probe_until = case when r.breaker_state = 'half_open' then null else r.probe_until end
      returning new.breaker_state as breaker_state, (new.breaker_state = 'open' and coalesce(old.breaker_state, 'closed') <> 'open') as opened`);
    const row = res.rows[0]!;
    return { state: row.breaker_state, opened: row.opened };
  });
}
