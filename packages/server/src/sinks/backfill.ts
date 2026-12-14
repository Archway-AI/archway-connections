// A replay-safe backfill of Postgres events into ClickHouse. It reads `events` by id order (uuidv7, so time order) within a range, applies the router's consent rule,
// maps with the clickhouse adapter's own map() and inserts through its own send(), so a backfilled row has the shape of a live one.
// Re-running is safe at every level: the batch token makes ClickHouse drop an identical batch, and ReplacingMergeTree keeps one row per (workspace_id, event_id) at merge.
// Row versions come from the stored event (trust and the Postgres received_at), never from the clock, so a re-run is the same row every time.
// A live row's received_at (and so its version) is the worker's clock at send time, because the worker calls map() with its own `now`; at equal trust a live row is newer than its backfilled twin, which is the right way round.
import { applyConsentGate, effectiveScope, satisfies } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentScope } from "@archwayai/connections-spec";
import { clickhouseAdapter, clickhouseConfig, dbOf } from "@archwayai/connections-destinations";
import type { ClickHouseTarget } from "@archwayai/connections-destinations";
import type { MappedItem } from "@archwayai/connections-sdk";
import { and, asc, eq, gt, gte, lt } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { events } from "../db/schema.ts";
import { withdrawalFor } from "../consent-withdrawal.ts";
import { erasureGuardsForKeys, hasAnyErasureTombstone } from "../lifecycle.ts";

const SCOPE_RANK: Record<ConsentScope, number> = { denied: 0, unknown: 1, analytics: 2, marketing: 3 };
const minScope = (a: ConsentScope, b: ConsentScope): ConsentScope => (SCOPE_RANK[a] <= SCOPE_RANK[b] ? a : b);

export type BackfillOptions = {
  /** Events that occurred at or after this time. */
  from?: Date;
  /** Events that occurred before this time. */
  to?: Date;
  workspaceId?: string;
  /** Rows read and sent per request. At most the adapter's maxBatchSize. A re-run with the same size sends identical batches, which ClickHouse drops. */
  batchSize?: number;
  table?: string;
  log?: (line: Record<string, unknown>) => void;
};
export type BackfillResult = { read: number; sent: number; skippedConsent: number; skippedMap: number; batches: number };

export async function backfillEvents(db: Db, ch: ClickHouseTarget, o: BackfillOptions = {}): Promise<BackfillResult> {
  const batchSize = Math.min(o.batchSize ?? clickhouseAdapter.limits.maxBatchSize, clickhouseAdapter.limits.maxBatchSize);
  const config = clickhouseConfig.parse({ url: ch.url, database: dbOf(ch), table: o.table });
  const credentials = { ...(ch.user ? { user: ch.user } : {}), ...(ch.password ? { password: ch.password } : {}) };
  const filters: SQL[] = [];
  if (o.workspaceId) filters.push(eq(events.workspaceId, o.workspaceId));
  if (o.from) filters.push(gte(events.occurredAt, o.from));
  if (o.to) filters.push(lt(events.occurredAt, o.to));
  const result: BackfillResult = { read: 0, sent: 0, skippedConsent: 0, skippedMap: 0, batches: 0 };
  let lastId: string | undefined;
  for (;;) {
    const rows = await db.select().from(events).where(and(...filters, lastId ? gt(events.id, lastId) : undefined)).orderBy(asc(events.id)).limit(batchSize);
    if (rows.length === 0) break;
    lastId = rows.at(-1)!.id;
    result.read += rows.length;
    const items: MappedItem[] = [];
    for (const row of rows) {
      // Honor erasure tombstones and active consent withdrawals before backfilling historical rows into ClickHouse.
      if (row.personKeys.length > 0) {
        const guards = erasureGuardsForKeys(row.workspaceId, row.personKeys);
        if (await hasAnyErasureTombstone(db, row.workspaceId, guards.tombstoneHashes)) {
          result.skippedConsent++;
          continue;
        }
      }
      // The stored payload already went through the gate at ingest; the router applies it again before mapping, and so does this.
      const event = { ...(row.payload as unknown as ArchwayEvent), tenant_id: row.workspaceId };
      const withdrawn = row.personKeys.length > 0
        ? await withdrawalFor({ db } as Parameters<typeof withdrawalFor>[0], row.workspaceId, row.personKeys, row.occurredAt)
        : undefined;
      const scope = withdrawn ? minScope(effectiveScope(event.consent), withdrawn) : effectiveScope(event.consent);
      if (!satisfies(scope, clickhouseAdapter.category)) { result.skippedConsent++; continue; }
      const mapped = clickhouseAdapter.map(applyConsentGate(event, scope), { config, testMode: false, now: row.receivedAt });
      if (mapped.kind === "skip") { result.skippedMap++; continue; }
      items.push({ eventId: row.eventId, item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName });
    }
    if (items.length > 0) {
      const sent = await clickhouseAdapter.send(items, { config, credentials, testMode: false, fetch: ch.fetch ?? fetch, now: new Date() });
      const failed = sent.outcomes.find((x) => !x.ok);
      if (failed && !failed.ok) throw new Error(`backfill stopped after ${result.sent} rows; re-run to continue: ${failed.error.message}`);
      result.sent += items.length;
      result.batches++;
    }
    o.log?.({ msg: "backfill batch", ...result, lastId });
    if (rows.length < batchSize) break;
  }
  return result;
}
