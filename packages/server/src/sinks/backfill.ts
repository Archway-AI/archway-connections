// A replay-safe backfill of Postgres events into ClickHouse. It reads `events` by id order (uuidv7, so time order) within a range, applies the router's consent rule,
// maps with the clickhouse adapter's own map() and inserts through its own send(), so a backfilled row has the shape of a live one.
// Bounded runs check the existing sink version. Insert tokens and ReplacingMergeTree still protect the race between a read and a live insert.
// Row versions come from the stored event (trust and the Postgres received_at), never from the clock, so a re-run is the same row every time.
// A live row's received_at (and so its version) is the worker's clock at send time, because the worker calls map() with its own `now`; at equal trust a live row is newer than its backfilled twin, which is the right way round.
import { createHash } from "node:crypto";
import { allowsIntegration, applyConsentGate, effectiveScope, satisfies } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentScope } from "@archwayai/connections-spec";
import { chQuery, chString, clickhouseAdapter, clickhouseConfig, dbOf } from "@archwayai/connections-destinations";
import type { ClickHouseConfig, ClickHouseTarget, EventsRow } from "@archwayai/connections-destinations";
import type { MappedItem } from "@archwayai/connections-sdk";
import { and, asc, desc, eq, gt, gte, lt, lte } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { z } from "zod";
import { runWithSystemScope, runWithWorkspaceScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { events } from "../db/schema.ts";
import { normalizeUuidLower } from "../console-http.ts";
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
  /** Source page size, capped at the adapter’s maxBatchSize. */
  batchSize?: number;
  table?: string;
  /** Apply the same eligibility checks and measure JSONEachRow payloads without contacting the sink. */
  estimate?: boolean;
  /** Per invocation limit on eligible insert rows, including retry attempts. */
  maxRows?: number;
  resume?: string;
  /** Explicitly repeat already confirmed versions in a bounded run. */
  resendConfirmed?: boolean;
  prepareSink?: () => Promise<void>;
  log?: (line: Record<string, unknown>) => void;
};
export type BackfillResult = {
  read: number; sent: number; skippedConsent: number; skippedIntegration: number; skippedMap: number; skippedConfirmed: number; batches: number;
  status: "estimated" | "paused" | "complete";
  eligible: number;
  estimatedPayloadBytes: number | null;
  attemptedRows: number;
  providerCost: null;
  resume: string | null;
};

type EventRow = typeof events.$inferSelect;
type Candidate = { row: EventRow; tombstoneHashes: string[]; mapped: MappedItem };
type Decision = Candidate | "skippedConsent" | "skippedIntegration" | "skippedMap";

async function planPage(db: Db, rows: EventRow[], config: ClickHouseConfig): Promise<Decision[]> {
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

  return rows.map((row): Decision => {
    const hashes = rowGuards.get(row.id) ?? [];
    const tombstones = preTombstonesByWs.get(row.workspaceId);
    if (tombstones && hashes.some(h => tombstones.has(h))) return "skippedConsent";
    const event = { ...(row.payload as unknown as ArchwayEvent), tenant_id: row.workspaceId };
    const withdrawn = row.personKeys.length > 0
      ? withdrawalsByWs.get(row.workspaceId)?.forEvent(row.personKeys, row.occurredAt)
      : undefined;
    const scope = withdrawn ? minScope(effectiveScope(event.consent), withdrawn) : effectiveScope(event.consent);
    if (!satisfies(scope, clickhouseAdapter.category)) return "skippedConsent";
    if (!allowsIntegration(event.integrations, clickhouseAdapter.type)) return "skippedIntegration";
    const mapped = clickhouseAdapter.map(applyConsentGate(event, scope), { config, testMode: false, now: row.receivedAt });
    if (mapped.kind === "skip") return "skippedMap";
    return {
      row, tombstoneHashes: hashes,
      mapped: { eventId: row.eventId, item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName },
    };
  });
}

const receipts = z.object({
  exception: z.never().optional(),
  rows: z.number().int(),
  data: z.array(z.object({ seq: z.number().int(), version: z.string().regex(/^\d{1,20}$/) })),
});

// A left join must return one position per requested row, including misses. A partial response cannot authorize replay.
async function confirmedRows(ch: ClickHouseTarget, config: ClickHouseConfig, candidates: Candidate[]): Promise<Set<string>> {
  const ids = candidates.map(({ row }) => chString(row.eventId)).join(",");
  const workspace = chString(candidates[0]!.row.workspaceId);
  const sql = `WITH [${ids}] AS ids
    SELECT seq, toString(coalesce(max_version, 0)) AS version
    FROM (SELECT arrayJoin(arrayEnumerate(ids)) AS seq, ids[seq] AS wanted) AS candidates
    LEFT JOIN (
      SELECT event_id, max(version) AS max_version FROM ${config.database}.${config.table}
      WHERE workspace_id = ${workspace} AND event_id IN ids GROUP BY event_id
    ) AS receipts ON candidates.wanted = receipts.event_id
    ORDER BY seq SETTINGS read_overflow_mode='throw', result_overflow_mode='throw', group_by_overflow_mode='throw',
      join_overflow_mode='throw', set_overflow_mode='throw', timeout_overflow_mode='throw' FORMAT JSON`;
  try {
    const { data, rows } = receipts.parse(JSON.parse(await chQuery(ch, sql)));
    if (rows !== candidates.length || data.length !== rows) throw new Error();
    const confirmed = new Set<string>();
    for (const [i, { seq, version }] of data.entries()) {
      if (seq !== i + 1 || !Number.isSafeInteger(Number(version))) throw new Error();
      const { row, mapped } = candidates[i]!;
      if (Number(version) >= (mapped.item as EventsRow).version) confirmed.add(row.id);
    }
    return confirmed;
  } catch {
    throw new Error("ClickHouse backfill confirmation unavailable or incomplete. No insert attempted for this page.");
  }
}

export async function backfillEvents(db: Db, ch: ClickHouseTarget, options: BackfillOptions = {}): Promise<BackfillResult> {
  const run = () => runBackfill(db, ch, { ...options });
  return options.workspaceId ? runWithWorkspaceScope(options.workspaceId, run) : runWithSystemScope(run);
}

async function runBackfill(db: Db, ch: ClickHouseTarget, o: BackfillOptions): Promise<BackfillResult> {
  if (o.batchSize !== undefined && (!Number.isSafeInteger(o.batchSize) || o.batchSize <= 0)) throw new Error("batchSize must be a positive integer");
  if (o.maxRows !== undefined && (!Number.isSafeInteger(o.maxRows) || o.maxRows < 0)) throw new Error("maxRows must be a nonnegative integer");
  if (o.resume !== undefined && o.maxRows === undefined) throw new Error("resuming requires an explicit maxRows");
  if (o.estimate && o.maxRows !== undefined) throw new Error("use estimate separately from maxRows");
  if (o.resendConfirmed && o.maxRows === undefined) throw new Error("resendConfirmed requires an explicit maxRows");
  const bounded = o.estimate || o.maxRows !== undefined;
  if (bounded && !o.workspaceId) throw new Error("a bounded backfill requires a workspace");
  const batchSize = Math.min(o.batchSize ?? clickhouseAdapter.limits.maxBatchSize, clickhouseAdapter.limits.maxBatchSize);
  const config = clickhouseConfig.parse({ url: ch.url, database: dbOf(ch), table: o.table });
  const credentials = { ...(ch.user ? { user: ch.user } : {}), ...(ch.password ? { password: ch.password } : {}) };
  const filters: SQL[] = [];
  if (o.workspaceId) filters.push(eq(events.workspaceId, o.workspaceId));
  if (o.from) filters.push(gte(events.occurredAt, o.from));
  if (o.to) filters.push(lt(events.occurredAt, o.to));
  const result: BackfillResult = {
    read: 0, sent: 0, skippedConsent: 0, skippedIntegration: 0, skippedMap: 0, skippedConfirmed: 0, batches: 0,
    status: o.estimate ? "estimated" : "complete", eligible: 0, estimatedPayloadBytes: o.estimate ? 0 : null,
    attemptedRows: 0, providerCost: null, resume: null,
  };
  // The checksum catches a cursor pasted into the wrong operation. Workspace access remains governed by RLS.
  const checkpoint = (through: string, after?: string) => {
    const scope = [o.workspaceId, o.from, o.to, config.url, config.database, config.table, through, after];
    return ["v1", through, after ?? "", createHash("sha256").update(JSON.stringify(scope)).digest("hex")].join(".");
  };
  let through: string | undefined;
  let lastId: string | undefined;
  if (o.resume !== undefined) {
    const [, end, after] = o.resume.split(".");
    if (!end || !normalizeUuidLower(end) || (after && (!normalizeUuidLower(after) || after >= end)) ||
      o.resume !== checkpoint(end, after || undefined)) throw new Error("invalid or mismatched backfill checkpoint");
    through = end;
    lastId = after || undefined;
  } else if (bounded) {
    const [end] = await db.select({ id: events.id }).from(events).where(and(...filters)).orderBy(desc(events.id)).limit(1);
    if (!end) return result;
    through = end.id;
    if (o.estimate) result.resume = checkpoint(through);
  }
  if (through) filters.push(lte(events.id, through));
  const reconcile = o.maxRows !== undefined && !o.resendConfirmed;
  if (!o.estimate && o.maxRows !== 0) {
    if (reconcile) {
      const problem = clickhouseAdapter.configProblem?.(config);
      if (problem) throw new Error(problem);
    }
    await o.prepareSink?.();
  }
  for (;;) {
    if (through && lastId === through) break;
    if (through && result.attemptedRows === o.maxRows) {
      result.status = "paused";
      result.resume = checkpoint(through, lastId);
      break;
    }
    const rows = await db.select().from(events).where(and(...filters, lastId ? gt(events.id, lastId) : undefined)).orderBy(asc(events.id)).limit(batchSize);
    if (rows.length === 0) break;
    const page = await planPage(db, rows, config);
    const eligible = reconcile ? page.filter(decision => typeof decision !== "string") : [];
    const confirmed = eligible.length ? await confirmedRows(ch, config, eligible) : undefined;
    const pending: Candidate[] = [];
    let processed = 0;
    for (const decision of page) {
      if (o.maxRows !== undefined && result.attemptedRows + pending.length >= o.maxRows) break;
      processed++;
      if (typeof decision === "string") result[decision]++;
      else if (confirmed?.has(decision.row.id)) { result.skippedConfirmed++; result.eligible++; }
      else pending.push(decision);
    }
    // Consent can change while the readback is in flight.
    let sentRecords = pending;
    if (confirmed && pending.length) {
      const rechecked = await planPage(db, pending.map(entry => entry.row), config);
      sentRecords = [];
      for (const decision of rechecked) {
        if (typeof decision === "string") result[decision]++;
        else sentRecords.push(decision);
      }
    }
    const items = sentRecords.map(entry => entry.mapped);
    result.read += processed;
    result.eligible += items.length;
    if (o.estimate) {
      result.estimatedPayloadBytes = (result.estimatedPayloadBytes ?? 0) + Buffer.byteLength(items.map(item => JSON.stringify(item.item)).join("\n"));
    } else if (items.length > 0) {
      result.attemptedRows += items.length;
      if (through) o.log?.({ msg: "backfill attempt", rows: items.length, attemptedRows: result.attemptedRows, resume: checkpoint(through, lastId) });
      const sent = await clickhouseAdapter.send(items, {
        config, credentials, testMode: false, fetch: ch.fetch ?? fetch, now: new Date(), versionedBackfill: bounded,
      });
      const failed = sent.outcomes.find((x) => !x.ok);
      if (failed && !failed.ok) throw new Error(`backfill stopped after ${result.sent} rows; re-run to continue: ${failed.error.message}`);
      // Post-send erasure reconciliation: if any person in this batch was erased concurrently while the HTTP insert was in flight,
      // immediately purge their resurrected rows from ClickHouse so backfill can never leave an erased person behind.
      const postHashesByWs = new Map<string, Set<string>>();
      for (const rec of sentRecords) {
        if (rec.tombstoneHashes.length === 0) continue;
        let set = postHashesByWs.get(rec.row.workspaceId);
        if (!set) { set = new Set<string>(); postHashesByWs.set(rec.row.workspaceId, set); }
        for (const h of rec.tombstoneHashes) set.add(h);
      }
      const postTombstonesByWs = new Map<string, Set<string>>();
      for (const [wsId, hashes] of postHashesByWs) {
        postTombstonesByWs.set(wsId, await findErasureTombstones(db, wsId, [...hashes]));
      }
      const byWs = new Map<string, { personKeys: Set<string>; eventIds: Set<string> }>();
      for (const rec of sentRecords) {
        if (rec.tombstoneHashes.length === 0) continue;
        const wsTombstones = postTombstonesByWs.get(rec.row.workspaceId);
        if (wsTombstones && rec.tombstoneHashes.some((h) => wsTombstones.has(h))) {
          let entry = byWs.get(rec.row.workspaceId);
          if (!entry) {
            entry = { personKeys: new Set<string>(), eventIds: new Set<string>() };
            byWs.set(rec.row.workspaceId, entry);
          }
          for (const k of rec.row.personKeys) entry.personKeys.add(k);
          entry.eventIds.add(rec.row.eventId);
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
    lastId = rows[processed - 1]!.id;
    if (!o.estimate) o.log?.({ msg: "backfill batch", ...result, status: "progress", lastId,
      resume: through && through !== lastId ? checkpoint(through, lastId) : null });
    if (processed === rows.length && rows.length < batchSize) break;
  }
  return result;
}
