// Reverse ETL SQL diff runner: executes read-only Postgres or ClickHouse SQL queries, diffs rows by SHA-256 hash
// against `retl_sync_state` (zero raw PII stored in diff state), and emits canonical server events into Connections ingestion.
import { createHash, randomUUID } from "node:crypto";
import { EXTERNAL_WAREHOUSE_KINDS, hashRetlRowsBatch } from "@archwayai/connections-cdp";
import { ConsentScope, EventName, parseEvent, satisfies } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { MissingCredentials } from "@archwayai/connections-sdk";
import { chQuery, clickhouseUrlProblem } from "@archwayai/connections-destinations";
import { and, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import pg from "pg";
import { z } from "zod";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { destinations, RETL_DRIVERS, retlSyncState, retlSyncs, sources } from "../db/schema.ts";
import type { RetlColumnMappingRecord, RetlRowIdentityRecord, RetlRunSummaryRecord } from "../db/schema.ts";
import { enforceTrackingPlan } from "../contracts/enforce.ts";
import type { BlockedContract } from "../contracts/enforce.ts";
import { activeTrackingPlan } from "../contracts/plans.ts";
import { defaultsFor, prelockEventsBatch, storeAndRouteIn } from "../ingest.ts";
import { errorLabel } from "../safe-error.ts";
import { validateReadOnlySql } from "./sql-guard.ts";
import { validateWarehouseSql, WarehouseSafeError } from "../warehouses/common.ts";
import { queryWarehouseConnection } from "../warehouses/connections.ts";

export const DEFAULT_RETL_MAX_ROWS = 10_000;
const INGEST_CHUNK_SIZE = 100;
const SYNC_LEASE_MS = 5 * 60_000;

export type RetlSyncRow = typeof retlSyncs.$inferSelect;

const FORBIDDEN_MAP_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const colName = z.string().min(1).max(128).refine((k) => !FORBIDDEN_MAP_KEYS.has(k), "forbidden column name");
const safeMapKey = z.string().min(1).max(64).refine((k) => !FORBIDDEN_MAP_KEYS.has(k), "forbidden key name");

export const RetlColumnMappingSchema: z.ZodType<RetlColumnMappingRecord> = z.object({
  user_id: colName.optional(),
  instance_id: colName.optional(),
  group_id: colName.optional(),
  email: colName.optional(),
  phone: colName.optional(),
  first_name: colName.optional(),
  last_name: colName.optional(),
  city: colName.optional(),
  region: colName.optional(),
  postal_code: colName.optional(),
  country: colName.optional(),
  consent_scope: colName.optional(),
  traits: z.record(safeMapKey, colName).optional(),
  properties: z.record(safeMapKey, colName).optional(),
});

export const RetlSyncBaseSchema = z.object({
  name: z.string().min(1).max(128),
  enabled: z.boolean().optional(),
  driver: z.enum(RETL_DRIVERS),
  connection_ref: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  query_sql: z.string().min(1).max(16_384),
  /** Prefer opaque entity IDs (user_id, account_id, order_id) rather than raw email/phone. */
  primary_key_column: colName,
  event_name: EventName,
  event_type: z.enum(["track", "identify", "group"]),
  sync_mode: z.enum(["upsert", "insert_only", "diff"]),
  removed_event_name: EventName.nullable().optional(),
  column_mapping: RetlColumnMappingSchema,
  default_consent_scope: ConsentScope,
  schedule_minutes: z.number().int().min(1).max(10_080).nullable().optional(),
});

export const RetlSyncPatchSchema = RetlSyncBaseSchema.partial();

export const RetlSyncInputSchema = RetlSyncBaseSchema.extend({
  event_name: EventName.default("identify"),
  event_type: z.enum(["track", "identify", "group"]).default("identify"),
  sync_mode: z.enum(["upsert", "insert_only", "diff"]).default("upsert"),
  column_mapping: RetlColumnMappingSchema.default({}),
  default_consent_scope: ConsentScope.default("unknown"),
}).superRefine((data, ctx) => {
  const check = validateRetlSql(data.query_sql, data.driver);
  if (!check.ok) ctx.addIssue({ code: "custom", path: ["query_sql"], message: check.error });
  if (data.sync_mode === "diff" && !data.removed_event_name) {
    ctx.addIssue({ code: "custom", path: ["removed_event_name"], message: "diff mode requires removed_event_name" });
  }
});

export function validateRetlSql(raw: string, driver: RetlSyncRow["driver"]): ReturnType<typeof validateReadOnlySql> {
  return driver === "postgres" || driver === "clickhouse" ? validateReadOnlySql(raw) : validateWarehouseSql(raw);
}

export type RetlQueryDriver = {
  query(sync: RetlSyncRow, deps: Deps, maxRows: number): Promise<Record<string, unknown>[]>;
};

export class RetlSafeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetlSafeError";
  }
}

/** Deterministic canonical JSON serialization (recursively sorted object keys) for stable SHA-256 diffing. */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const asString = (v: unknown): string | undefined => {
  if (v === null || v === undefined) return undefined;
  if (typeof v === "string") return v.trim() || undefined;
  if (typeof v === "number" || typeof v === "bigint" || typeof v === "boolean") return String(v);
  return undefined;
};

/** Built-in read-only warehouse query drivers used by API and scheduled syncs. */
export const defaultRetlDriver: RetlQueryDriver = {
  async query(sync, deps, maxRows) {
    const validated = validateRetlSql(sync.querySql, sync.driver);
    if (!validated.ok) throw new RetlSafeError(`invalid Reverse ETL SQL: ${validated.error}`);

    if (sync.driver === "postgres") {
      const creds = await deps.credentials.get({
        workspaceId: sync.workspaceId,
        destinationId: sync.id,
        type: "retl_postgres",
        ref: sync.connectionRef,
        keys: ["url"],
      });
      const client = new pg.Client({ connectionString: creds.url! });
      await client.connect();
      try {
        await client.query("BEGIN TRANSACTION READ ONLY");
        await client.query("SET LOCAL statement_timeout = '30000'");
        await client.query("SET LOCAL lock_timeout = '5000'");
        // Bound parameter forces PostgreSQL's Extended Query Protocol, structurally preventing multi-statement execution.
        const res = await client.query(`SELECT * FROM (\n${validated.sql}\n) AS _archway_retl LIMIT $1`, [maxRows + 1]);
        await client.query("COMMIT");
        return res.rows as Record<string, unknown>[];
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        await client.end().catch(() => {});
      }
    }

    const kind = sync.driver;
    if (kind !== "clickhouse") {
      if (!EXTERNAL_WAREHOUSE_KINDS.includes(kind)) throw new RetlSafeError("unsupported Reverse ETL warehouse driver");
      try {
        return await queryWarehouseConnection(deps, { workspaceId: sync.workspaceId, kind, ref: sync.connectionRef }, sync.id,
          { sql: validated.sql }, maxRows);
      } catch (error) {
        if (error instanceof WarehouseSafeError) throw new RetlSafeError(error.message);
        throw error;
      }
    }

    const creds = await deps.credentials.get({
      workspaceId: sync.workspaceId,
      destinationId: sync.id,
      type: "retl_clickhouse",
      ref: sync.connectionRef,
      keys: ["url", "user", "password"],
    });
    const problem = clickhouseUrlProblem(creds.url!);
    if (problem) throw new RetlSafeError(problem);
    const text = await chQuery(
      { url: creds.url!, user: creds.user, password: creds.password, fetch: deps.fetch },
      `SELECT * FROM (\n${validated.sql}\n) LIMIT ${maxRows + 1} FORMAT JSONEachRow`,
      { settings: { readonly: 1, max_execution_time: 30, allow_introspection_functions: 0 } },
    );
    return text
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  },
};

type ConsentScopeValue = "marketing" | "analytics" | "denied" | "unknown";

type ProjectedRow = {
  rowKey: string;
  rowHash: string;
  identity: { user_id?: string; instance_id?: string };
  traits: Record<string, unknown>;
  properties: Record<string, unknown>;
  consent?: { scope: ConsentScopeValue };
  effectiveConsentScope: ConsentScopeValue;
  storedIdentity: RetlRowIdentityRecord;
};

function ownCell(row: Record<string, unknown>, col: string): unknown {
  return Object.hasOwn(row, col) ? row[col] : undefined;
}

function projectRow(row: Record<string, unknown>, sync: RetlSyncRow): Omit<ProjectedRow, "rowHash"> {
  const rowKey = asString(ownCell(row, sync.primaryKeyColumn));
  if (!rowKey) throw new RetlSafeError(`Reverse ETL row is missing primary key column '${sync.primaryKeyColumn}'`);

  const m = sync.columnMapping;
  const identity: { user_id?: string; instance_id?: string } = {};
  const userId = m.user_id ? asString(ownCell(row, m.user_id)) : sync.eventType === "identify" ? rowKey : undefined;
  if (userId) identity.user_id = userId;
  const instanceId = m.instance_id ? asString(ownCell(row, m.instance_id)) : undefined;
  if (instanceId) identity.instance_id = instanceId;

  const traits: Record<string, unknown> = {};
  for (const field of ["email", "phone", "first_name", "last_name", "city", "region", "postal_code", "country"] as const) {
    const col = m[field];
    if (col) {
      const v = asString(ownCell(row, col));
      if (v !== undefined) traits[field] = v;
    }
  }
  const extraTraits: Record<string, string | number | boolean | null> = {};
  for (const [traitKey, col] of Object.entries(m.traits ?? {})) {
    if (FORBIDDEN_MAP_KEYS.has(traitKey)) continue;
    const v = ownCell(row, col);
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) extraTraits[traitKey] = v;
    else if (v instanceof Date) extraTraits[traitKey] = v.toISOString();
  }
  if (Object.keys(extraTraits).length > 0) traits.extra = extraTraits;

  const properties: Record<string, unknown> = {};
  let groupId: string | undefined;
  if (m.group_id) {
    groupId = asString(ownCell(row, m.group_id));
    if (groupId) properties.group_id = groupId;
  } else if (sync.eventType === "group") {
    groupId = rowKey;
    properties.group_id = rowKey;
  }
  for (const [propKey, col] of Object.entries(m.properties ?? {})) {
    if (FORBIDDEN_MAP_KEYS.has(propKey)) continue;
    const v = ownCell(row, col);
    if (v !== undefined) properties[propKey] = v instanceof Date ? v.toISOString() : typeof v === "bigint" ? Number(v) : v;
  }

  let consent: { scope: ConsentScopeValue } | undefined;
  if (m.consent_scope) {
    const rawScope = asString(ownCell(row, m.consent_scope))?.toLowerCase();
    const parsed = ConsentScope.safeParse(rawScope);
    consent = { scope: parsed.success ? parsed.data : "unknown" };
  }

  const effectiveConsentScope: ConsentScopeValue = consent?.scope ?? sync.defaultConsentScope;
  // Retain only opaque non-PII identity fields, and only while consent permits identity linking.
  const storedIdentity: RetlRowIdentityRecord = satisfies(effectiveConsentScope, "analytics")
    ? {
        ...(identity.user_id ? { user_id: identity.user_id } : {}),
        ...(identity.instance_id ? { instance_id: identity.instance_id } : {}),
        ...(groupId ? { group_id: groupId } : {}),
      }
    : {};

  return { rowKey, identity, traits, properties, consent, effectiveConsentScope, storedIdentity };
}

export type RetlRunOptions = {
  dryRun?: boolean;
  maxRows?: number;
  driver?: RetlQueryDriver;
  /** Optional tenant guard for defense-in-depth when called directly outside HTTP routes. */
  workspaceId?: string;
  /** When true (used by scheduled pollers), atomically requires the sync to still be enabled and schedule-due during lease claim. */
  requireScheduleDue?: boolean;
};

export type RetlRunResult = RetlRunSummaryRecord & {
  sync_id: string;
  sample_changes?: { change: "added" | "updated" | "removed"; row_key_hash: string; event_name: string }[];
};

const safeErrorText = (err: unknown): string => {
  if (err instanceof RetlSafeError || err instanceof MissingCredentials) return err.message.slice(0, 300);
  // Never store raw database driver messages (they may include SQL parameters or connection strings).
  return `warehouse query failed (${errorLabel(err)})`;
};

async function assertAndRenewLease(deps: Deps, syncId: string, leaseToken: string): Promise<void> {
  const leaseNow = nowOf(deps);
  const renewedUntil = new Date(leaseNow.getTime() + SYNC_LEASE_MS);
  const [held] = await deps.db
    .update(retlSyncs)
    .set({ runningUntil: renewedUntil })
    .where(and(eq(retlSyncs.id, syncId), eq(retlSyncs.runningToken, leaseToken)))
    .returning({ id: retlSyncs.id });
  if (!held) throw new RetlSafeError("Reverse ETL sync lease expired or was superseded by another run");
}

/**
 * Runs one Reverse ETL SQL diff cycle:
 *   - Acquires an atomic row lease (`running_token`/`running_until`) for live runs, renewing and verifying it inside every write transaction.
 *   - Queries a read-only warehouse via CredentialSource.
 *   - Diffs SHA-256 hashes against `retl_sync_state` (no raw PII stored in diff state; `removed` tombstones preserve monotonic versions on re-entry).
 *   - In `dryRun: true` mode, returns exact diff counts without modifying state or emitting events.
 *   - In live mode, commits lease check + event ingestion/routing + `retl_sync_state` upserts atomically per chunk so crashes or lease loss never leave state and events out of sync.
 */
export async function runRetlSync(deps: Deps, syncId: string, opts: RetlRunOptions = {}): Promise<RetlRunResult> {
  const started = performance.now();
  const maxRows = opts.maxRows ?? DEFAULT_RETL_MAX_ROWS;
  const dryRun = opts.dryRun ?? false;
  const driver = opts.driver ?? defaultRetlDriver;
  const now = nowOf(deps);

  let sync: RetlSyncRow | undefined;
  let leaseToken: string | undefined;

  if (dryRun) {
    [sync] = await deps.db
      .select()
      .from(retlSyncs)
      .where(opts.workspaceId ? and(eq(retlSyncs.id, syncId), eq(retlSyncs.workspaceId, opts.workspaceId)) : eq(retlSyncs.id, syncId))
      .limit(1);
    if (!sync) throw new RetlSafeError(`Reverse ETL sync not found: ${syncId}`);
  } else {
    leaseToken = randomUUID();
    const until = new Date(now.getTime() + SYNC_LEASE_MS);
    const nowIso = now.toISOString();
    [sync] = await deps.db
      .update(retlSyncs)
      .set({ runningToken: leaseToken, runningUntil: until })
      .where(
        and(
          eq(retlSyncs.id, syncId),
          ...(opts.workspaceId ? [eq(retlSyncs.workspaceId, opts.workspaceId)] : []),
          or(isNull(retlSyncs.runningUntil), lte(retlSyncs.runningUntil, now)),
          ...(opts.requireScheduleDue
            ? [
                eq(retlSyncs.enabled, true),
                isNotNull(retlSyncs.scheduleMinutes),
                or(
                  isNull(retlSyncs.lastRunAt),
                  sql`${retlSyncs.lastRunAt} + (${retlSyncs.scheduleMinutes} * interval '1 minute') <= ${nowIso}::timestamptz`,
                ),
              ]
            : []),
        ),
      )
      .returning();
    if (!sync) {
      const [exists] = await deps.db
        .select({
          id: retlSyncs.id,
          name: retlSyncs.name,
          enabled: retlSyncs.enabled,
          scheduleMinutes: retlSyncs.scheduleMinutes,
          lastRunAt: retlSyncs.lastRunAt,
          runningUntil: retlSyncs.runningUntil,
        })
        .from(retlSyncs)
        .where(opts.workspaceId ? and(eq(retlSyncs.id, syncId), eq(retlSyncs.workspaceId, opts.workspaceId)) : eq(retlSyncs.id, syncId))
        .limit(1);
      if (!exists) throw new RetlSafeError(`Reverse ETL sync not found: ${syncId}`);
      if (
        opts.requireScheduleDue &&
        (!exists.runningUntil || exists.runningUntil.getTime() <= now.getTime()) &&
        (!exists.enabled ||
          exists.scheduleMinutes === null ||
          (exists.lastRunAt !== null && exists.lastRunAt.getTime() + exists.scheduleMinutes * 60_000 > now.getTime()))
      ) {
        throw new RetlSafeError(`Reverse ETL sync ${exists.name} is not due yet`);
      }
      throw new RetlSafeError(`Reverse ETL sync ${exists.name} is already running`);
    }
  }

  try {
    const [source] = await deps.db.select().from(sources).where(eq(sources.id, sync.sourceId)).limit(1);
    if (!source) throw new RetlSafeError(`Reverse ETL source not found: ${sync.sourceId}`);

    const rawRows = await driver.query(sync, deps, maxRows);
    if (rawRows.length > maxRows) {
      throw new RetlSafeError(`Reverse ETL query returned more than maxRows (${maxRows}); add a filter or raise maxRows`);
    }

    // Re-verify & extend lease after potentially long warehouse query before reading diff state.
    if (!dryRun) await assertAndRenewLease(deps, sync.id, leaseToken!);

    const projected = new Map<string, ProjectedRow>();
    for (let offset = 0; offset < rawRows.length; offset += INGEST_CHUNK_SIZE) {
      const rows = rawRows.slice(offset, offset + INGEST_CHUNK_SIZE).map((raw) => projectRow(raw, sync));
      // These are already mapped JS objects. Re-encoding them as NDJSON can change decimal rounding.
      const hashes = hashRetlRowsBatch(rows.map(({ identity, traits, properties, effectiveConsentScope }) =>
        ({ identity, traits, properties, consent: { scope: effectiveConsentScope } }),
      ));
      rows.forEach((row, i) => {
        if (projected.has(row.rowKey)) throw new RetlSafeError("Reverse ETL query returned duplicate primary key values");
        projected.set(row.rowKey, { ...row, rowHash: hashes[i]! });
      });
    }

    const existingRows = await deps.db.select().from(retlSyncState).where(eq(retlSyncState.syncId, sync.id));
    const existing = new Map(existingRows.map((r) => [r.rowKey, r]));

    type Change =
      | { kind: "added" | "updated"; row: ProjectedRow; version: number; stated: boolean; event: Record<string, unknown> }
      | { kind: "removed"; rowKey: string; version: number; lastConsentScope: ConsentScopeValue; stated: false; event?: Record<string, unknown> };

    const changes: Change[] = [];
    let added = 0;
    let updated = 0;
    let removed = 0;
    let unchanged = 0;

    // Include full sync.id (UUIDv7 shares its 8-char timestamp prefix across ~65s buckets) so event_ids never collide across syncs.
    const buildEventId = (rowKey: string, version: number) => `retl_${sync.id}_${sha256(rowKey).slice(0, 12)}_v${version}`;

    for (const [rowKey, p] of projected.entries()) {
      const prev = existing.get(rowKey);
      if (!prev || prev.status === "removed") {
        added++;
        const version = prev ? prev.version + 1 : 1;
        changes.push({
          kind: "added",
          row: p,
          version,
          stated: p.consent !== undefined,
          event: {
            event_id: buildEventId(rowKey, version),
            type: sync.eventType,
            event_name: sync.eventName,
            occurred_at: now.toISOString(),
            source: "server",
            environment: source.environment,
            identity: p.identity,
            traits: p.traits,
            properties: { ...p.properties, retl_sync: sync.name, retl_change: "added" },
            ...(p.consent ? { consent: p.consent } : {}),
          },
        });
      } else if (prev.rowHash !== p.rowHash) {
        if (sync.syncMode === "insert_only") {
          unchanged++;
          continue;
        }
        updated++;
        const version = prev.version + 1;
        changes.push({
          kind: "updated",
          row: p,
          version,
          stated: p.consent !== undefined,
          event: {
            event_id: buildEventId(rowKey, version),
            type: sync.eventType,
            event_name: sync.eventName,
            occurred_at: now.toISOString(),
            source: "server",
            environment: source.environment,
            identity: p.identity,
            traits: p.traits,
            properties: { ...p.properties, retl_sync: sync.name, retl_change: "updated" },
            ...(p.consent ? { consent: p.consent } : {}),
          },
        });
      } else {
        unchanged++;
      }
    }

    if (sync.syncMode === "diff") {
      for (const [rowKey, prev] of existing.entries()) {
        if (prev.status === "removed" || projected.has(rowKey)) continue;
        removed++;
        const version = prev.version + 1;
        const prevId = prev.lastIdentity ?? {};
        changes.push({
          kind: "removed",
          rowKey,
          version,
          lastConsentScope: prev.lastConsentScope,
          stated: false,
          event: sync.removedEventName
            ? {
                event_id: buildEventId(rowKey, version),
                type: "track",
                event_name: sync.removedEventName,
                occurred_at: now.toISOString(),
                source: "server",
                environment: source.environment,
                consent: { scope: prev.lastConsentScope },
                identity: {
                  ...(prevId.user_id ? { user_id: prevId.user_id } : {}),
                  ...(prevId.instance_id ? { instance_id: prevId.instance_id } : {}),
                },
                properties: {
                  ...(prevId.group_id ? { group_id: prevId.group_id } : {}),
                  retl_sync: sync.name,
                  retl_change: "removed",
                },
              }
            : undefined,
        });
      }
    }

    if (dryRun) {
      return {
        sync_id: sync.id,
        dry_run: true,
        rows_scanned: projected.size,
        added,
        updated,
        removed,
        unchanged,
        events_emitted: changes.filter((c) => c.event !== undefined).length,
        events_accepted: 0,
        events_rejected: 0,
        duration_ms: Math.round(performance.now() - started),
        sample_changes: changes.slice(0, 10).map((c) => ({
          change: c.kind,
          row_key_hash: sha256(c.kind === "removed" ? c.rowKey : c.row.rowKey).slice(0, 16),
          event_name: c.kind === "removed" ? (sync.removedEventName ?? "") : sync.eventName,
        })),
      };
    }

    type StateUpsert = {
      syncId: string;
      rowKey: string;
      rowHash: string;
      status: "active" | "removed";
      version: number;
      lastConsentScope: ConsentScopeValue;
      lastIdentity: RetlRowIdentityRecord;
      lastSeenAt: Date;
    };

    const toStateUpsert = (c: Change): StateUpsert =>
      c.kind === "removed"
        ? {
            syncId: sync.id,
            rowKey: c.rowKey,
            rowHash: "",
            status: "removed",
            version: c.version,
            lastConsentScope: c.lastConsentScope,
            lastIdentity: {},
            lastSeenAt: now,
          }
        : {
            syncId: sync.id,
            rowKey: c.row.rowKey,
            rowHash: c.row.rowHash,
            status: "active",
            version: c.version,
            lastConsentScope: c.row.effectiveConsentScope,
            lastIdentity: c.row.storedIdentity,
            lastSeenAt: now,
          };

    let eventsEmitted = 0;
    let eventsAccepted = 0;
    let eventsRejected = 0;
    const parseDefaults = defaultsFor(source, {}, deps);

    // Commit each chunk's lease verification, event ingestion/routing, and diff state upsert in ONE Postgres transaction.
    for (let i = 0; i < changes.length; i += INGEST_CHUNK_SIZE) {
      const slice = changes.slice(i, i + INGEST_CHUNK_SIZE);
      const parsedItems: { change: Change; event: ArchwayEvent; stated: boolean; blocked?: BlockedContract }[] = [];
      const eventlessUpserts: StateUpsert[] = [];
      let chunkEmitted = 0;
      let chunkRejected = 0;

      for (const c of slice) {
        if (!c.event) {
          eventlessUpserts.push(toStateUpsert(c));
          continue;
        }
        chunkEmitted++;
        const p = parseEvent(c.event, parseDefaults);
        if (!p.ok) {
          chunkRejected++;
          continue;
        }
        parsedItems.push({ change: c, event: p.event, stated: c.stated });
      }

      const chunk = await inTransaction(deps, async (tx) => {
        // Locks the retl_syncs row, verifies lease ownership, and renews running_until for this chunk.
        await assertAndRenewLease(tx, sync.id, leaseToken!);
        const plan = parsedItems.length > 0 ? await activeTrackingPlan(tx, source.workspaceId) : undefined;
        const items = plan ? await enforceTrackingPlan(tx, source, plan, parsedItems, nowOf(tx)) : parsedItems;
        // Acquire the sorted union of all chunk lock keys upfront so concurrent rETL chunks and erasures never deadlock.
        if (items.length > 0) await prelockEventsBatch(tx, source, items);
        const dests =
          items.length > 0
            ? await tx.db.select().from(destinations).where(and(eq(destinations.workspaceId, source.workspaceId), eq(destinations.enabled, true)))
            : [];
        let accepted = 0;
        let rejected = 0;
        const upserts: StateUpsert[] = [...eventlessUpserts];
        for (const item of items) {
          const res = await storeAndRouteIn(tx, source, item.event, item.stated, dests, undefined, {
            prelocked: true, blocked: item.blocked,
          });
          if (res.status === "accepted") accepted++;
          if (res.status === "accepted" || res.status === "duplicate") upserts.push(toStateUpsert(item.change));
          else rejected++;
        }
        if (upserts.length > 0) {
          await tx.db
            .insert(retlSyncState)
            .values(upserts)
            .onConflictDoUpdate({
              target: [retlSyncState.syncId, retlSyncState.rowKey],
              set: {
                rowHash: sql`excluded.row_hash`,
                status: sql`excluded.status`,
                version: sql`excluded.version`,
                lastConsentScope: sql`excluded.last_consent_scope`,
                lastIdentity: sql`excluded.last_identity`,
                lastSeenAt: sql`excluded.last_seen_at`,
              },
            });
        }
        return { accepted, rejected };
      });

      eventsEmitted += chunkEmitted;
      eventsAccepted += chunk.accepted;
      eventsRejected += chunkRejected + chunk.rejected;
    }

    const summary: RetlRunSummaryRecord = {
      dry_run: false,
      rows_scanned: projected.size,
      added,
      updated,
      removed,
      unchanged,
      events_emitted: eventsEmitted,
      events_accepted: eventsAccepted,
      events_rejected: eventsRejected,
      duration_ms: Math.round(performance.now() - started),
    };

    const [released] = await deps.db
      .update(retlSyncs)
      .set({ lastRunAt: now, lastRunStatus: "ok", lastRunError: null, lastRunSummary: summary, runningToken: null, runningUntil: null, updatedAt: now })
      .where(and(eq(retlSyncs.id, sync.id), eq(retlSyncs.runningToken, leaseToken!)))
      .returning({ id: retlSyncs.id });
    if (!released) throw new RetlSafeError("Reverse ETL sync lease expired or was superseded by another run");

    return { sync_id: sync.id, ...summary };
  } catch (e) {
    const safeMsg = safeErrorText(e);
    if (!dryRun && leaseToken) {
      await deps.db
        .update(retlSyncs)
        .set({ lastRunAt: nowOf(deps), lastRunStatus: "error", lastRunError: safeMsg, runningToken: null, runningUntil: null, updatedAt: nowOf(deps) })
        .where(and(eq(retlSyncs.id, sync.id), eq(retlSyncs.runningToken, leaseToken)))
        .catch(() => {});
    }
    throw e;
  }
}
