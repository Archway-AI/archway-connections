// Deterministic, idempotent cursor replay. A record's position is (its time, its idempotency key). The checkpoint keeps the highest position
// emitted, a floor, and the keys emitted since the floor, so a re-run of any window emits nothing twice and a late record inside the
// window is still emitted once. Everything in a checkpoint is an id the caller chose, a time, or a SHA-256 hash: no provider id, no PII.
import { createHash } from "node:crypto";
import type {
  CursorCheckpoint, CursorPosition, ReplayPlanEntry, ReplayPlanRequest, ReplayPlanResult, SourceConnectorProvider,
} from "./types.ts";
import { CursorCheckpointSchema, ReplayWindowSchema } from "./types.ts";

const MAX_RECENT = 10_000;
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** sha256(workspaceId:sourceId:provider:eventKey). The same fact from the same source always gets the same key, and it is the event id. */
export function connectorEventIdempotencyKey(input: { workspaceId: string; sourceId: string; provider: SourceConnectorProvider; eventKey: string }): string {
  return sha256(`${input.workspaceId}:${input.sourceId}:${input.provider}:${input.eventKey}`);
}

function digestOf(c: Omit<CursorCheckpoint, "digest">): string {
  // A fixed field order, so the digest does not depend on how the object was built.
  return sha256(JSON.stringify([c.version, c.workspaceId, c.sourceId, c.provider, c.cursorTimestamp, c.cursorId, c.lateWindowSec, c.floorTimestamp, c.recent.map((r) => [r.at, r.key])]));
}

const seal = (c: Omit<CursorCheckpoint, "digest">): CursorCheckpoint => ({ ...c, digest: digestOf(c) });

export function createInitialCursor(input: { workspaceId: string; sourceId: string; provider: SourceConnectorProvider; lateWindowSec?: number }): CursorCheckpoint {
  return CursorCheckpointSchema.parse(seal({
    version: 1, workspaceId: input.workspaceId, sourceId: input.sourceId, provider: input.provider,
    cursorTimestamp: null, cursorId: null, lateWindowSec: input.lateWindowSec ?? 86_400, floorTimestamp: null, recent: [],
  }));
}

/** Parses an untrusted checkpoint and checks its digest. */
export function verifyCursorCheckpoint(value: unknown): { ok: true; checkpoint: CursorCheckpoint } | { ok: false; reason: "checkpoint_invalid" | "checkpoint_tampered" } {
  const parsed = CursorCheckpointSchema.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "checkpoint_invalid" };
  const { digest, ...rest } = parsed.data;
  return digestOf(rest) === digest ? { ok: true, checkpoint: parsed.data } : { ok: false, reason: "checkpoint_tampered" };
}

const ms = (iso: string) => Date.parse(iso);
const compare = (a: CursorPosition, b: CursorPosition) => ms(a.timestamp) - ms(b.timestamp) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const normalize = (iso: string): string | undefined => {
  const t = Date.parse(iso);
  return /^\d{4}-\d{2}-\d{2}T/.test(iso) && Number.isFinite(t) ? new Date(t).toISOString() : undefined;
};

/** Moves the cursor to the highest of its own and the emitted positions, records their keys, and raises the floor. Throws on a tampered checkpoint. */
export function advanceCursorCheckpoint(checkpoint: CursorCheckpoint, emitted: readonly CursorPosition[]): CursorCheckpoint {
  const verified = verifyCursorCheckpoint(checkpoint);
  if (!verified.ok) throw new TypeError(`cannot advance: ${verified.reason}`);
  const c = verified.checkpoint;
  let cursor: CursorPosition | undefined = c.cursorTimestamp && c.cursorId ? { timestamp: c.cursorTimestamp, id: c.cursorId } : undefined;
  const keys = new Map(c.recent.map((r) => [r.key, r.at]));
  for (const p of emitted) {
    const position = { timestamp: new Date(ms(p.timestamp)).toISOString(), id: p.id };
    if (!cursor || compare(position, cursor) > 0) cursor = position;
    keys.set(position.id, position.timestamp);
  }
  let recent = [...keys].map(([key, at]) => ({ at, key })).sort((a, b) => compare({ timestamp: a.at, id: a.key }, { timestamp: b.at, id: b.key }));
  let floor = c.floorTimestamp ? ms(c.floorTimestamp) : -Infinity;
  if (cursor) floor = Math.max(floor, ms(cursor.timestamp) - c.lateWindowSec * 1000);
  if (recent.length > MAX_RECENT) {
    // Over the cap the floor rises past the dropped keys: a record that old is suppressed rather than risk emitting it twice.
    floor = Math.max(floor, ms(recent[recent.length - MAX_RECENT - 1]!.at) + 1);
  }
  recent = recent.filter((r) => ms(r.at) >= floor);
  return seal({
    ...c, cursorTimestamp: cursor?.timestamp ?? null, cursorId: cursor?.id ?? null,
    floorTimestamp: Number.isFinite(floor) ? new Date(floor).toISOString() : null, recent,
  });
}

/**
 * Plans one replay slice. Records outside [since, until) are out of window. Records already emitted, or repeated in this slice, are
 * duplicates. Records before the floor are behind the checkpoint. The rest are emitted in cursor order up to `limit`; any beyond it are
 * deferred, and the next slice picks them up.
 */
export function planCursorReplay(request: ReplayPlanRequest): ReplayPlanResult {
  const verified = verifyCursorCheckpoint(request.checkpoint);
  if (!verified.ok) return verified;
  const window = ReplayWindowSchema.safeParse(request.window ?? {});
  if (!window.success) return { ok: false, reason: "invalid_window" };
  const c = verified.checkpoint;
  const since = window.data.since ? ms(window.data.since) : -Infinity;
  const until = window.data.until ? ms(window.data.until) : Infinity;
  const floor = c.floorTimestamp ? ms(c.floorTimestamp) : -Infinity;
  const emitted = new Set(c.recent.map((r) => r.key));
  const seen = new Set<string>();
  const suppressed: Extract<ReplayPlanResult, { ok: true }>["suppressed"] = [];
  const eligible: ReplayPlanEntry[] = [];

  request.records.forEach((record, index) => {
    const eventKey = typeof record.eventKey === "string" && record.eventKey.length > 0 && record.eventKey.length <= 512 ? record.eventKey : undefined;
    const idempotencyKey = eventKey ? connectorEventIdempotencyKey({ workspaceId: c.workspaceId, sourceId: c.sourceId, provider: c.provider, eventKey }) : null;
    const at = typeof record.cursorAt === "string" ? normalize(record.cursorAt) : undefined;
    if (!idempotencyKey || !at) return void suppressed.push({ index, idempotencyKey, reason: "invalid_cursor" });
    const t = ms(at);
    if (t < since || t >= until) return void suppressed.push({ index, idempotencyKey, reason: "out_of_window" });
    if (emitted.has(idempotencyKey) || seen.has(idempotencyKey)) return void suppressed.push({ index, idempotencyKey, reason: "duplicate" });
    if (t < floor) return void suppressed.push({ index, idempotencyKey, reason: "behind_checkpoint" });
    seen.add(idempotencyKey);
    eligible.push({ index, idempotencyKey, position: { timestamp: at, id: idempotencyKey } });
  });

  eligible.sort((a, b) => compare(a.position, b.position));
  const emit = eligible.slice(0, window.data.limit);
  return {
    ok: true, emit, suppressed,
    deferred: eligible.slice(window.data.limit).map((e) => e.index),
    nextCheckpoint: advanceCursorCheckpoint(c, emit.map((e) => e.position)),
  };
}
