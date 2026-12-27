// Metrics in the Prometheus text format, with no dependency. Two kinds:
//   * counters and histograms the worker process increments as it works (attempts, requests, 429s, send latency, breaker opens);
//   * gauges read from Postgres at scrape time (queue depth, oldest pending age, dead letters, breaker state), so every process reports the same queue.
import { sql } from "drizzle-orm";
import { runWithSystemScope } from "./db/client.ts";
import type { Db } from "./db/client.ts";

const esc = (v: string): string => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const labelText = (labels: Record<string, string>): string => {
  const parts = Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}="${esc(v)}"`);
  return parts.length ? `{${parts.join(",")}}` : "";
};

export const SEND_BUCKETS_S = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15] as const;

type Series = { labels: Record<string, string>; value: number };
type Hist = { labels: Record<string, string>; counts: number[]; sum: number; count: number };

export class Metrics {
  readonly #counters = new Map<string, { help: string; series: Map<string, Series> }>();
  readonly #hists = new Map<string, { help: string; series: Map<string, Hist> }>();

  inc(name: string, help: string, labels: Record<string, string> = {}, by = 1): void {
    const family = this.#counters.get(name) ?? { help, series: new Map<string, Series>() };
    this.#counters.set(name, family);
    const key = labelText(labels);
    const s = family.series.get(key) ?? { labels, value: 0 };
    s.value += by;
    family.series.set(key, s);
  }

  observeSeconds(name: string, help: string, labels: Record<string, string>, seconds: number): void {
    const family = this.#hists.get(name) ?? { help, series: new Map<string, Hist>() };
    this.#hists.set(name, family);
    const key = labelText(labels);
    const h = family.series.get(key) ?? { labels, counts: SEND_BUCKETS_S.map(() => 0), sum: 0, count: 0 };
    SEND_BUCKETS_S.forEach((b, i) => { if (seconds <= b) h.counts[i]!++; });
    h.sum += seconds;
    h.count++;
    family.series.set(key, h);
  }

  /** Current value of one counter series (tests and the health endpoint). */
  value(name: string, labels: Record<string, string> = {}): number {
    return this.#counters.get(name)?.series.get(labelText(labels))?.value ?? 0;
  }

  /** Text for the counters and histograms of this process. */
  renderLocal(): string {
    const out: string[] = [];
    for (const [name, f] of this.#counters) {
      out.push(`# HELP ${name} ${f.help}`, `# TYPE ${name} counter`);
      for (const s of f.series.values()) out.push(`${name}${labelText(s.labels)} ${s.value}`);
    }
    for (const [name, f] of this.#hists) {
      out.push(`# HELP ${name} ${f.help}`, `# TYPE ${name} histogram`);
      for (const h of f.series.values()) {
        SEND_BUCKETS_S.forEach((b, i) => out.push(`${name}_bucket${labelText({ ...h.labels, le: String(b) })} ${h.counts[i]}`));
        out.push(`${name}_bucket${labelText({ ...h.labels, le: "+Inf" })} ${h.count}`, `${name}_sum${labelText(h.labels)} ${h.sum}`, `${name}_count${labelText(h.labels)} ${h.count}`);
      }
    }
    return out.join("\n") + (out.length ? "\n" : "");
  }
}

type GaugeRow = { workspace_id: string; destination_id: string; destination: string; type: string; enabled: boolean; pending: number; in_flight: number; due: number; oldest_pending_s: number | null; lag_s: number | null; dead: number; breaker: string | null; paused: boolean };

/** One query for the queue gauges of every destination. Only unfinished rows and the partial dead-letter index are read, so the cost does not grow with delivered history. */
export async function queueGauges(db: Db, now: Date): Promise<GaugeRow[]> {
  const res = await runWithSystemScope(() =>
    db.execute<GaugeRow>(sql`
      select d.workspace_id, d.id as destination_id, d.name as destination, d.type, d.enabled,
        coalesce(q.pending, 0)::int as pending, coalesce(q.in_flight, 0)::int as in_flight, coalesce(q.due, 0)::int as due,
        extract(epoch from (${now}::timestamptz - q.oldest_created))::float8 as oldest_pending_s,
        greatest(0, extract(epoch from (${now}::timestamptz - q.oldest_due)))::float8 as lag_s,
        coalesce(x.dead, 0)::int as dead, r.breaker_state as breaker, coalesce(r.paused_until > ${now}::timestamptz, false) as paused
      from destinations d
      left join (
        select destination_id, count(*) filter (where status = 'pending') as pending, count(*) filter (where status = 'in_flight') as in_flight,
          count(*) filter (where next_attempt_at <= ${now}::timestamptz) as due, min(created_at) filter (where status = 'pending') as oldest_created,
          min(next_attempt_at) filter (where next_attempt_at <= ${now}::timestamptz) as oldest_due
        from deliveries where status in ('pending', 'in_flight') group by destination_id) q on q.destination_id = d.id
      left join (select destination_id, count(*) as dead from deliveries where status = 'dead' group by destination_id) x on x.destination_id = d.id
      left join destination_runtime r on r.destination_id = d.id
      order by d.name`),
  );
  return res.rows;
}

/** Accepted Shopify redactions that are not finished. A row stays until its erasure succeeds. */
async function erasureGauges(db: Db, now: Date): Promise<string[]> {
  const res = await db.execute<{ pending: number; oldest_s: number }>(sql`
    select count(*)::int as pending,
      coalesce(greatest(0, extract(epoch from (${now}::timestamptz - min(created_at)))), 0)::float8 as oldest_s
    from shopify_erasures
    where first_pass_at is null or attempts > 0`);
  const { pending, oldest_s } = res.rows[0]!;
  return [
    "# HELP connections_shopify_erasures_pending Accepted Shopify redactions that are not finished.", "# TYPE connections_shopify_erasures_pending gauge",
    `connections_shopify_erasures_pending ${pending}`,
    "# HELP connections_shopify_erasure_oldest_age_seconds Age of the oldest unfinished Shopify redaction (0 when none). A growing value means one is stuck.", "# TYPE connections_shopify_erasure_oldest_age_seconds gauge",
    `connections_shopify_erasure_oldest_age_seconds ${oldest_s}`,
  ];
}

const BREAKER_VALUE: Record<string, number> = { closed: 0, half_open: 1, open: 2 };

/** The full scrape: this process's counters plus the queue gauges. */
export async function renderMetrics(db: Db, metrics: Metrics, now: Date = new Date()): Promise<string> {
  return runWithSystemScope(async () => {
    const rows = await queueGauges(db, now);
    const lines: string[] = [];
    const gauge = (name: string, help: string, value: (r: GaugeRow) => number | null) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
      for (const r of rows) {
        const v = value(r);
        if (v !== null && Number.isFinite(v)) lines.push(`${name}${labelText({ destination_id: r.destination_id, destination: r.destination, type: r.type })} ${v}`);
      }
    };
    lines.push("# HELP connections_queue_depth Deliveries waiting or being sent, by status.", "# TYPE connections_queue_depth gauge");
    for (const r of rows) for (const status of ["pending", "in_flight"] as const) lines.push(`connections_queue_depth${labelText({ destination_id: r.destination_id, destination: r.destination, type: r.type, status })} ${r[status]}`);
    gauge("connections_queue_oldest_pending_age_seconds", "Age of the oldest pending delivery (0 when none).", (r) => r.oldest_pending_s ?? 0);
    gauge("connections_queue_lag_seconds", "How long the oldest due delivery has been due (0 when none). The number to alert on.", (r) => r.lag_s ?? 0);
    gauge("connections_dead_letters", "Deliveries in the dead letter state.", (r) => r.dead);
    gauge("connections_breaker_state", "Circuit breaker: 0 closed, 1 half open, 2 open.", (r) => BREAKER_VALUE[r.breaker ?? "closed"] ?? 0);
    gauge("connections_destination_paused", "1 while a 429 Retry-After pauses the destination.", (r) => (r.paused ? 1 : 0));
    lines.push(...await erasureGauges(db, now));
    return lines.join("\n") + "\n" + metrics.renderLocal();
  });
}
