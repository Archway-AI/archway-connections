// Trusted source runners seek to the next unconsumed position. Network reads never hold database locks.
import { isDeepStrictEqual } from "node:util";
import { parseEvent } from "@archwayai/connections-spec";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { triggerRealtimeAfterIngest } from "../cdp/realtime-evaluator.ts";
import { currentRlsScope, runWithWorkspaceScope } from "../db/client.ts";
import { sources } from "../db/schema.ts";
import { inTransaction, type Deps } from "../deps.ts";
import { defaultsFor, ingestRaw, type IngestResult, type SourceRow } from "../ingest.ts";
import { evaluateIngressGuard } from "../ingress-guard.ts";

const token = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const counter = z.int().nonnegative();
const binding = z.strictObject({ workspaceId: z.uuid(), sourceId: z.uuid(), partition: token });
const queue = z.strictObject({ kind: z.literal("queue"), offset: counter });
const object = z.strictObject({ kind: z.literal("object"), generation: counter, version: token.nullable(), row: counter });
const cursor = z.discriminatedUnion("kind", [queue, object]);
const record = z.discriminatedUnion("kind", [
  queue.extend({ json: z.string() }),
  object.extend({ version: token, last: z.boolean(), json: z.string() }),
]);

export type PartitionKey = z.infer<typeof binding>;
export type SourceCursor = z.infer<typeof cursor>;
export type ReadPartition = (next: Readonly<SourceCursor>) => Promise<z.infer<typeof record> | null>;
type Failure = "poison" | "blocked" | "gap";
export type PartitionState = {
  next: SourceCursor;
  unitLimit: number;
  units: number;
  duplicates: number;
  stoppedAt: Failure | null;
};
type Stop = Failure | "budget" | "empty" | "contended" | "batch";
export type PartitionRun = { state: PartitionState; stop: Stop; admitted: number; duplicateRows: number };

function bind(input: PartitionKey) {
  const key = binding.parse(input);
  const scope = currentRlsScope();
  if (scope?.kind === "workspace" && scope.workspaceId !== key.workspaceId.toLowerCase()) {
    throw new Error("Partition source unavailable");
  }
  return key;
}

const columns = sql`cursor AS next, unit_limit::float8 AS "unitLimit", units::float8, duplicates::float8, stopped_at AS "stoppedAt"`;
const where = (key: PartitionKey) => sql`workspace_id = ${key.workspaceId} AND source_id = ${key.sourceId} AND partition_key = ${key.partition}`;

async function enabledSource(deps: Deps, key: PartitionKey) {
  const [source] = await deps.db.select().from(sources).where(and(
    eq(sources.workspaceId, key.workspaceId), eq(sources.id, key.sourceId), eq(sources.kind, "http"), isNull(sources.disabledAt),
  )).for("share");
  if (!source) throw new Error("Partition source unavailable");
  return source;
}

async function lockedState(tx: Deps, key: PartitionKey) {
  const [state] = (await tx.db.execute<PartitionState>(sql`SELECT ${columns} FROM source_partitions WHERE ${where(key)} FOR UPDATE`)).rows;
  if (!state) throw new Error("Partition not configured");
  return state;
}

/** Create once. Reopening a partition never resets its cursor or authorizes extra work. */
export async function openPartition(deps: Deps, input: PartitionKey, kind: SourceCursor["kind"], unitLimit: number, start = 0) {
  const key = bind(input);
  counter.parse(unitLimit);
  const next = cursor.parse(kind === "queue" ? { kind, offset: start } : { kind, generation: start, version: null, row: 0 });
  return runWithWorkspaceScope(key.workspaceId, () => inTransaction(deps, async tx => {
    await enabledSource(tx, key);
    await tx.db.execute(sql`INSERT INTO source_partitions(workspace_id, source_id, partition_key, cursor, unit_limit)
      VALUES (${key.workspaceId}, ${key.sourceId}, ${key.partition}, ${JSON.stringify(next)}::jsonb, ${unitLimit})
      ON CONFLICT DO NOTHING`);
    const state = await lockedState(tx, key);
    if (state.next.kind !== kind) throw new Error("Partition kind changed");
    return state;
  }));
}

export async function setPartitionLimit(deps: Deps, input: PartitionKey, expected: number, unitLimit: number) {
  const key = bind(input);
  counter.parse(expected);
  counter.parse(unitLimit);
  return runWithWorkspaceScope(key.workspaceId, () => inTransaction(deps, async tx => {
    await enabledSource(tx, key);
    const state = await lockedState(tx, key);
    if (state.unitLimit === unitLimit) return state;
    if (expected !== state.unitLimit || unitLimit < state.units) throw new Error("Partition limit conflict");
    await tx.db.execute(sql`UPDATE source_partitions SET unit_limit = ${unitLimit} WHERE ${where(key)}`);
    return { ...state, unitLimit };
  }));
}

/** Each unread row can admit at most one event. Exact duplicates cost zero. */
export function forecastPartition(state: PartitionState, unreadRows: number) {
  counter.parse(unreadRows);
  const remaining = state.unitLimit - state.units;
  return { remaining, maxUnits: Math.min(remaining, unreadRows), mayPause: unreadRows > remaining };
}

function advance(next: SourceCursor, entry: z.infer<typeof record>) {
  if (next.kind === "queue" && entry.kind === "queue" && next.offset === entry.offset) {
    return { current: next, following: queue.parse({ kind: "queue", offset: next.offset + 1 }) };
  }
  if (next.kind === "object" && entry.kind === "object" && next.generation === entry.generation && next.row === entry.row &&
      (next.version === null || next.version === entry.version)) {
    const current = { ...next, version: entry.version };
    const following = entry.last
      ? { kind: "object", generation: next.generation + 1, version: null, row: 0 }
      : { ...current, row: next.row + 1 };
    return { current, following: object.parse(following) };
  }
}

type Admission = Extract<IngestResult, { status: "accepted" | "duplicate" }> | Failure;

async function admit(tx: Deps, source: SourceRow, json: string): Promise<Admission> {
  if (Buffer.byteLength(json) > 512 * 1024) return "poison";
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { return "poison"; }
  if (tx.ingressGuard) {
    const parsed = parseEvent(raw, defaultsFor(source, {}, tx));
    if (!parsed.ok) return "poison";
    const event = parsed.event;
    if (!evaluateIngressGuard(tx.ingressGuard, {
      sourceKind: source.kind, eventType: event.type, eventId: event.event_id, eventName: event.event_name,
    }).allow) return "blocked";
  }
  // Post-commit notification belongs to the outermost transaction, after we have the receipt.
  const [result] = await ingestRaw({ ...tx, cdpRealtime: undefined }, source, [raw], {});
  if (!result || result.status === "rejected") return "poison";
  if (result.status === "accepted" || result.status === "duplicate") return result;
  return "blocked";
}

/** One admission, unit debit and cursor movement commit together. Poison pauses at the same offset for repair. */
export async function runPartition(deps: Deps, input: PartitionKey, read: ReadPartition, maxRows = 100): Promise<PartitionRun> {
  const key = bind(input);
  z.int().min(1).max(100).parse(maxRows);
  return runWithWorkspaceScope(key.workspaceId, async () => {
    let state = await inTransaction(deps, async tx => {
      await enabledSource(tx, key);
      return lockedState(tx, key);
    });
    let admitted = 0;
    let duplicateRows = 0;
    const finish = (stop: Stop): PartitionRun => ({ state, stop, admitted, duplicateRows });
    for (let i = 0; i < maxRows; i++) {
      if (state.units >= state.unitLimit) return finish("budget");
      const value = await read({ ...state.next });
      if (value === null) return finish(state.stoppedAt ?? "empty");
      const entry = record.safeParse(value);
      const position = entry.success ? advance(state.next, entry.data) : undefined;
      const step = await inTransaction(deps, async tx => {
        const source = await enabledSource(tx, key);
        const locked = await lockedState(tx, key);
        if (!isDeepStrictEqual(locked.next, state.next)) return { state: locked, stop: "contended" } as const;
        if (locked.units >= locked.unitLimit) return { state: locked, stop: "budget" } as const;
        const result: Admission = position && entry.success ? await admit(tx, source, entry.data.json) : "gap";
        const failure = typeof result === "string" ? result : null;
        const next = position ? (failure ? position.current : position.following) : locked.next;
        const accepted = typeof result !== "string" && result.status === "accepted";
        const [saved] = (await tx.db.execute<PartitionState>(sql`
          UPDATE source_partitions SET cursor = ${JSON.stringify(next)}::jsonb, stopped_at = ${failure},
            units = units + ${accepted ? 1 : 0}, duplicates = duplicates + ${!failure && !accepted ? 1 : 0}
          WHERE ${where(key)} RETURNING ${columns}`)).rows;
        if (!saved) throw new Error("Missing partition checkpoint");
        return typeof result === "string"
          ? { state: saved, stop: result }
          : { state: saved, stop: null, source, result };
      });
      state = step.state;
      if (step.stop !== null) return finish(step.stop);
      if (step.result.status === "accepted") {
        admitted++;
        await triggerRealtimeAfterIngest(deps, step.source, [step.result]);
      } else duplicateRows++;
    }
    return finish(state.units >= state.unitLimit ? "budget" : "batch");
  });
}
