// A replay-safe backfill of Postgres events into ClickHouse. It reads `events` by id order (uuidv7, so time order) within a range, applies the router's consent rule,
// maps with the clickhouse adapter's own map() and inserts through its own send(), so a backfilled row has the shape of a live one.
// Re-running is safe at every level: the batch token makes ClickHouse drop an identical batch, and ReplacingMergeTree keeps one row per (workspace_id, event_id) at merge.
// Row versions come from the stored event (trust and the Postgres received_at), never from the clock, so a re-run is the same row every time.
// A live row's received_at (and so its version) is the worker's clock at send time, because the worker calls map() with its own `now`; at equal trust a live row is newer than its backfilled twin, which is the right way round.
import { allowsIntegration, applyConsentGate, effectiveScope, satisfies } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentScope } from "@archwayai/connections-spec";
import { clickhouseAdapter, clickhouseConfig, dbOf } from "@archwayai/connections-destinations";
import type { ClickHouseTarget } from "@archwayai/connections-destinations";
import type { MappedItem } from "@archwayai/connections-sdk";
import { and, asc, eq, gt, gte, lt } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { runWithSystemScope, runWithWorkspaceScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { events } from "../db/schema.ts";
import { loadWithdrawalSnapshot } from "../consent-withdrawal.ts";
import type { WithdrawalSnapshot } from "../consent-withdrawal.ts";
import { erasureGuardsForKeys, findErasureTombstones } from "../lifecycle.ts";
import { eraseFromClickHouse } from "./clickhouse-log.ts";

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
export type BackfillResult = { read: number; sent: number; skippedConsent: number; skippedIntegration: number; skippedMap: number; batches: number };

export async function backfillEvents(db: Db, ch: ClickHouseTarget, o: BackfillOptions = {}): Promise<BackfillResult> {
  const run = async (): Promise<BackfillResult> => {
  const batchSize = Math.min(o.batchSize ?? clickhouseAdapter.limits.maxBatchSize, clickhouseAdapter.limits.maxBatchSize);
  const config = clickhouseConfig.parse({ url: ch.url, database: dbOf(ch), table: o.table });
  const credentials = { ...(ch.user ? { user: ch.user } : {}), ...(ch.password ? { password: ch.password } : {}) };
  const filters: SQL[] = [];
  if (o.workspaceId) filters.push(eq(events.workspaceId, o.workspaceId));
  if (o.from) filters.push(gte(events.occurredAt, o.from));
  if (o.to) filters.push(lt(events.occurredAt, o.to));
  const result: BackfillResult = { read: 0, sent: 0, skippedConsent: 0, skippedIntegration: 0, skippedMap: 0, batches: 0 };
  let lastId: string | undefined;
  for (;;) {
    const rows = await db.select().from(events).where(and(...filters, lastId ? gt(events.id, lastId) : undefined)).orderBy(asc(events.id)).limit(batchSize);
    if (rows.length === 0) break;
    lastId = rows.at(-1)!.id;
    result.read += rows.length;
    const items: MappedItem[] = [];
    const sentRecords: Array<{ workspaceId: string; eventId: string; personKeys: string[]; tombstoneHashes: string[] }> = [];

    // Pre-fetch erasure tombstones and active consent withdrawals once per workspace in this batch instead of 2 queries per row.
    const rowGuards = new Map<string, string[]>();
    const preBatchByWs = new Map<string, { hashes: Set<string>; keys: Set<string> }>();
    for (const row of rows) {
      if (row.personKeys.length === 0) continue;
      const guards = erasureGuardsForKeys(row.workspaceId, row.personKeys);
      rowGuards.set(row.id, guards.tombstoneHashes);
      let wsEntry = preBatchByWs.get(row.workspaceId);
      if (!wsEntry) {
        wsEntry = { hashes: new Set<string>(), keys: new Set<string>() };
        preBatchByWs.set(row.workspaceId, wsEntry);
      }
      for (const h of guards.tombstoneHashes) wsEntry.hashes.add(h);
      for (const k of row.personKeys) wsEntry.keys.add(k);
    }
    const preTombstonesByWs = new Map<string, Set<string>>();
    const withdrawalsByWs = new Map<string, WithdrawalSnapshot>();
    for (const [wsId, { hashes, keys }] of preBatchByWs) {
      const [tombstones, snapshot] = await Promise.all([
        findErasureTombstones(db, wsId, [...hashes]),
        loadWithdrawalSnapshot({ db } as Parameters<typeof loadWithdrawalSnapshot>[0], wsId, [...keys]),
      ]);
      preTombstonesByWs.set(wsId, tombstones);
      withdrawalsByWs.set(wsId, snapshot);
    }

    for (const row of rows) {
      // Honor erasure tombstones and active consent withdrawals before backfilling historical rows into ClickHouse.
      const hashes = rowGuards.get(row.id) ?? [];
      if (hashes.length > 0) {
        const wsTombstones = preTombstonesByWs.get(row.workspaceId);
        if (wsTombstones && hashes.some((h) => wsTombstones.has(h))) {
          result.skippedConsent++;
          continue;
        }
      }
      // The stored payload already went through the gate at ingest; the router applies it again before mapping, and so does this.
      const event = { ...(row.payload as unknown as ArchwayEvent), tenant_id: row.workspaceId };
      const withdrawn = row.personKeys.length > 0
        ? withdrawalsByWs.get(row.workspaceId)?.forEvent(row.personKeys, row.occurredAt)
        : undefined;
      const scope = withdrawn ? minScope(effectiveScope(event.consent), withdrawn) : effectiveScope(event.consent);
      if (!satisfies(scope, clickhouseAdapter.category)) { result.skippedConsent++; continue; }
      if (!allowsIntegration(event.integrations, clickhouseAdapter.type)) { result.skippedIntegration++; continue; }
      const mapped = clickhouseAdapter.map(applyConsentGate(event, scope), { config, testMode: false, now: row.receivedAt });
      if (mapped.kind === "skip") { result.skippedMap++; continue; }
      items.push({ eventId: row.eventId, item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName });
      sentRecords.push({ workspaceId: row.workspaceId, eventId: row.eventId, personKeys: row.personKeys, tombstoneHashes: hashes });
    }
    if (items.length > 0) {
      const sent = await clickhouseAdapter.send(items, { config, credentials, testMode: false, fetch: ch.fetch ?? fetch, now: new Date() });
      const failed = sent.outcomes.find((x) => !x.ok);
      if (failed && !failed.ok) throw new Error(`backfill stopped after ${result.sent} rows; re-run to continue: ${failed.error.message}`);
      // Post-send erasure reconciliation: if any person in this batch was erased concurrently while the HTTP insert was in flight,
      // immediately purge their resurrected rows from ClickHouse so backfill can never leave an erased person behind.
      const postHashesByWs = new Map<string, Set<string>>();
      for (const rec of sentRecords) {
        if (rec.tombstoneHashes.length === 0) continue;
        let set = postHashesByWs.get(rec.workspaceId);
        if (!set) { set = new Set<string>(); postHashesByWs.set(rec.workspaceId, set); }
        for (const h of rec.tombstoneHashes) set.add(h);
      }
      const postTombstonesByWs = new Map<string, Set<string>>();
      for (const [wsId, hashes] of postHashesByWs) {
        postTombstonesByWs.set(wsId, await findErasureTombstones(db, wsId, [...hashes]));
      }
      const byWs = new Map<string, { personKeys: Set<string>; eventIds: Set<string> }>();
      for (const rec of sentRecords) {
        if (rec.tombstoneHashes.length === 0) continue;
        const wsTombstones = postTombstonesByWs.get(rec.workspaceId);
        if (wsTombstones && rec.tombstoneHashes.some((h) => wsTombstones.has(h))) {
          let entry = byWs.get(rec.workspaceId);
          if (!entry) {
            entry = { personKeys: new Set<string>(), eventIds: new Set<string>() };
            byWs.set(rec.workspaceId, entry);
          }
          for (const k of rec.personKeys) entry.personKeys.add(k);
          entry.eventIds.add(rec.eventId);
        }
      }
      for (const [wsId, data] of byWs.entries()) {
        await eraseFromClickHouse(ch, {
          workspaceId: wsId,
          personKeys: [...data.personKeys],
          eventIds: [...data.eventIds],
        });
      }
      result.sent += items.length;
      result.batches++;
    }
    o.log?.({ msg: "backfill batch", ...result, lastId });
    if (rows.length < batchSize) break;
  }
  return result;
  };
  return o.workspaceId ? runWithWorkspaceScope(o.workspaceId, run) : runWithSystemScope(run);
}
