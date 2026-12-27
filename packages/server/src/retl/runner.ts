import { createHash, randomUUID } from "node:crypto";
import { EXTERNAL_WAREHOUSE_KINDS } from "@archwayai/connections-cdp";
import { ConsentScope, EventName, Identity, Traits, parseEvent, satisfies } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { MissingCredentials, validateReadOnlySql } from "@archwayai/connections-sdk";
import { chQuery, clickhouseUrlProblem } from "@archwayai/connections-destinations";
import { and, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import pg from "pg";
import { z } from "zod";
import { runWithSystemScope, runWithWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { RETL_DRIVERS, destinations, retlSyncRuns, retlSyncState, retlSyncs, retlSyncTriggers as requests, sources, workspaces } from "../db/schema.ts";
import type { RetlColumnMappingRecord, RetlRowIdentityRecord, RetlRunSummaryRecord } from "../db/schema.ts";
import { resolveCorrections } from "../contracts/review.ts";
import { enforceTrackingPlan } from "../contracts/enforce.ts";
import type { BlockedContract } from "../contracts/enforce.ts";
import { activeTrackingPlan } from "../contracts/plans.ts";
import { applyReviewedProfileConsent, defaultsFor, reviewedProfileKeys, storeAndRouteBatchIn } from "../ingest.ts";
import { errorLabel } from "../safe-error.ts";
import { validateWarehouseSql, type WarehouseReadControl, WarehouseSafeError } from "../warehouses/common.ts";
import { queryWarehouseConnection } from "../warehouses/connections.ts";
import type { inspectProfile } from "./review-target.ts";
import { dependencyBlock, RetlBlocked } from "./dependencies.ts";
import { ownAttempt, readPostgres, watchRead } from "./read-control.ts";
import { isIsolatedTestWorkspace } from "../test-workspace.ts";

export const DEFAULT_RETL_MAX_ROWS = 10_000;
const INGEST_CHUNK_SIZE = 100;
const SYNC_LEASE_MS = 5 * 60_000;

export type RetlSyncRow = typeof retlSyncs.$inferSelect;

const FORBIDDEN_MAP_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const colName = z.string().min(1).max(128).refine((k) => !FORBIDDEN_MAP_KEYS.has(k), "forbidden column name");
export { colName as RetlColumnName };
const safeMapKey = z.string().min(1).max(64).refine((k) => !FORBIDDEN_MAP_KEYS.has(k), "forbidden key name");

export const OptionalProfileColumns = z.object({
  first_name: colName.optional(),
  last_name: colName.optional(),
  city: colName.optional(),
  region: colName.optional(),
  postal_code: colName.optional(),
  country: colName.optional(),
});
const optionalProfileFields = OptionalProfileColumns.keyof().options;
const profileFields = ["email", "phone", ...optionalProfileFields] as const;

export const RetlColumnMappingSchema: z.ZodType<RetlColumnMappingRecord> = z.object({
  user_id: colName.optional(),
  instance_id: colName.optional(),
  group_id: colName.optional(),
  email: colName.optional(),
  phone: colName.optional(),
  ...OptionalProfileColumns.shape,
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
  primary_key_column: colName,
  event_name: EventName,
  event_type: z.enum(["track", "identify", "group"]),
  sync_mode: z.enum(["upsert", "insert_only", "diff"]),
  removed_event_name: EventName.nullable().optional(),
  column_mapping: RetlColumnMappingSchema,
  default_consent_scope: ConsentScope,
  depends_on_sync_id: z.uuid().nullable().optional(),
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
  query(sync: RetlSyncRow, deps: Deps, maxRows: number, testOnly?: boolean, control?: WarehouseReadControl): Promise<Record<string, unknown>[]>;
};

export class RetlSafeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetlSafeError";
  }
}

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
const hashRetlRowsBatch = (rows: readonly unknown[]): string[] => rows.map((row) => sha256(canonicalJson(row)));
const asString = (v: unknown): string | undefined => {
  if (v === null || v === undefined) return undefined;
  if (typeof v === "string") return v.trim() || undefined;
  if (typeof v === "number" || typeof v === "bigint" || typeof v === "boolean") return String(v);
  return undefined;
};

export const defaultRetlDriver: RetlQueryDriver = {
  async query(sync, deps, maxRows, testOnly = false, control) {
    if (testOnly && (sync.connectionRef !== "test_warehouse" ||
        !(sync.driver === "postgres" || (sync.driver === "bigquery" && deps.warehouseLoopbackOrigin)))) {
      throw new RetlSafeError("Configure an isolated warehouse test connection.");
    }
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
      if (testOnly) {
        const url = URL.parse(creds.url ?? "");
        if (!url || !["postgres:", "postgresql:"].includes(url.protocol) ||
            !["127.0.0.1", "[::1]"].includes(url.hostname) || url.search) {
          throw new RetlSafeError("The test warehouse must be a local PostgreSQL fixture.");
        }
      }
      const client = new pg.Client({ connectionString: creds.url! });
      await client.connect();
      try {
        await client.query("BEGIN TRANSACTION READ ONLY");
        await client.query("SET LOCAL statement_timeout = '30000'");
        await client.query("SET LOCAL lock_timeout = '5000'");
        // Bound parameter forces PostgreSQL's Extended Query Protocol, structurally preventing multi-statement execution.
        const res = await readPostgres(client, creds.url!, `SELECT * FROM (\n${validated.sql}\n) AS _archway_retl LIMIT $1`,
          maxRows + 1, testOnly ? control : undefined);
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
          { sql: validated.sql }, maxRows, testOnly ? control : undefined);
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

function projectRow(row: Record<string, unknown>, sync: RetlSyncRow, testOnly: boolean): Omit<ProjectedRow, "rowHash"> {
  const rowKey = asString(ownCell(row, sync.primaryKeyColumn));
  if (!rowKey) throw new RetlSafeError(`Reverse ETL row is missing primary key column '${sync.primaryKeyColumn}'`);

  const m = sync.columnMapping;
  const identity: { user_id?: string; instance_id?: string } = {};
  const userId = m.user_id ? asString(ownCell(row, m.user_id)) : sync.eventType === "identify" ? rowKey : undefined;
  if (userId) identity.user_id = userId;
  const instanceId = m.instance_id ? asString(ownCell(row, m.instance_id)) : undefined;
  if (instanceId) identity.instance_id = instanceId;

  let consent: { scope: ConsentScopeValue } | undefined;
  if (m.consent_scope) {
    const rawScope = asString(ownCell(row, m.consent_scope))?.toLowerCase();
    const parsed = ConsentScope.safeParse(rawScope);
    consent = { scope: parsed.success ? parsed.data : "unknown" };
  }
  const effectiveConsentScope: ConsentScopeValue = consent?.scope ?? sync.defaultConsentScope;

  const traits: Record<string, unknown> = {};
  for (const field of profileFields) {
    const col = m[field];
    if (col) {
      const v = asString(ownCell(row, col));
      if (v !== undefined) traits[field] = v;
    }
  }
  const extraTraits: Record<string, string | number | boolean | null> = {};
  const custom = testOnly && effectiveConsentScope !== "marketing" ? undefined : m.traits;
  for (const [traitKey, col] of Object.entries(custom ?? {})) {
    if (FORBIDDEN_MAP_KEYS.has(traitKey)) continue;
    const v = ownCell(row, col);
    if (testOnly && v === null) continue;
    if (testOnly && typeof v === "number" && (!Number.isFinite(v) || Math.abs(v) > Number.MAX_SAFE_INTEGER)) {
      throw new RetlSafeError("Use finite numbers within the safe range for custom properties.");
    }
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) extraTraits[traitKey] = v;
    else if (v instanceof Date && (!testOnly || Number.isFinite(v.getTime()))) extraTraits[traitKey] = v.toISOString();
    else if (testOnly) throw new RetlSafeError("Use text, numbers, booleans or dates for custom properties.");
  }
  if (testOnly && custom && !Traits.shape.extra.safeParse(extraTraits).success) {
    throw new RetlSafeError("Check the lengths of custom properties.");
  }
  if (Object.keys(extraTraits).length > 0) traits.extra = extraTraits;
  // Leave 1 KiB for the profile-import envelope in the 64 KiB test receiver.
  if (testOnly && custom && Buffer.byteLength(JSON.stringify({ identity, traits })) > 63 * 1024) {
    throw new RetlSafeError("Keep the mapped profile within 63 KiB of encoded JSON.");
  }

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

  const storedIdentity: RetlRowIdentityRecord = satisfies(effectiveConsentScope, "analytics")
    ? {
        ...(identity.user_id ? { user_id: identity.user_id } : {}),
        ...(identity.instance_id ? { instance_id: identity.instance_id } : {}),
        ...(groupId ? { group_id: groupId } : {}),
      }
    : {};

  return { rowKey, identity, traits, properties, consent, effectiveConsentScope, storedIdentity };
}

type SyncState = Map<string, typeof retlSyncState.$inferSelect>;

function mappedProfileColumns(mapping: RetlColumnMappingRecord) {
  return ["email" as const, ...optionalProfileFields].flatMap(field => mapping[field] ?? []);
}

function boundRowHash(fingerprint: string, contentHash: string) {
  return `${fingerprint}:${contentHash}`;
}

function boundFingerprint(rowHash: string) {
  return rowHash.split(":", 1)[0]!;
}

function withdrawalsFromRejectedSnapshot(rawRows: Record<string, unknown>[], sync: RetlSyncRow, existing: SyncState) {
  const { primaryKeyColumn } = sync;
  const { user_id = primaryKeyColumn, consent_scope, email } = sync.columnMapping;
  if (!consent_scope || !email) return [];
  const columns = [...mappedProfileColumns(sync.columnMapping), ...Object.values(sync.columnMapping.traits ?? {})];
  const keyByCustomer = new Map<string, string>();
  for (const prior of existing.values()) {
    if (prior.lastConsentScope === "marketing" && prior.lastIdentity.user_id) {
      keyByCustomer.set(prior.lastIdentity.user_id, prior.rowKey);
    }
  }
  const withdrawals = new Map<string, Record<string, unknown>>();
  for (const raw of rawRows) {
    if (!Object.hasOwn(raw, consent_scope)) continue;
    const scope = asString(raw[consent_scope])?.toLowerCase();
    if (scope === "marketing") continue;
    const key = asString(ownCell(raw, primaryKeyColumn));
    const customer = asString(ownCell(raw, user_id));
    for (const originalKey of new Set([key, customer && keyByCustomer.get(customer)])) {
      if (!originalKey) continue;
      const prior = existing.get(originalKey);
      if (prior?.lastConsentScope !== "marketing" || !prior.lastIdentity.user_id) continue;
      const earlier = withdrawals.get(originalKey);
      if (earlier && (earlier[consent_scope] === "denied" || scope === "analytics")) continue;
      withdrawals.set(originalKey, {
        ...Object.fromEntries(columns.map(column => [column, ownCell(raw, column) ?? null])),
        [primaryKeyColumn]: originalKey,
        [user_id]: prior.lastIdentity.user_id,
        [consent_scope]: scope,
      });
    }
  }
  return [...withdrawals.values()];
}

export function projectRetlRows(rawRows: Record<string, unknown>[], sync: RetlSyncRow, testOnly: boolean, existing?: SyncState) {
  const matchColumn = sync.columnMapping.user_id ?? sync.primaryKeyColumn;
  const separateMatch = testOnly && matchColumn !== sync.primaryKeyColumn;
  const owners = new Map<string, string>();
  if (separateMatch && existing) {
    for (const entry of existing.values()) owners.set(boundFingerprint(entry.rowHash), entry.rowKey);
  }
  const columns = testOnly ? mappedProfileColumns(sync.columnMapping) : [];
  if (testOnly) {
    const { email, consent_scope } = sync.columnMapping;
    const required = [sync.primaryKeyColumn, matchColumn, consent_scope, ...columns, ...Object.values(sync.columnMapping.traits ?? {})];
    if (!email || rawRows.some(row => required.some(key => !key || !Object.hasOwn(row, key)))) {
      throw new RetlSafeError("Check the primary key, profile and consent columns in the model.");
    }
  }
  const projected = new Map<string, ProjectedRow>();
  for (let offset = 0; offset < rawRows.length; offset += INGEST_CHUNK_SIZE) {
    const rows = rawRows.slice(offset, offset + INGEST_CHUNK_SIZE).map((raw) => projectRow(raw, sync, testOnly));
    const hashes = hashRetlRowsBatch(rows.map(({ identity, traits, properties, effectiveConsentScope }) =>
      ({ identity, traits, properties, consent: { scope: effectiveConsentScope } }),
    ));
    rows.forEach((row, i) => {
      if (projected.has(row.rowKey)) throw new RetlSafeError("Reverse ETL query returned duplicate primary key values");
      let rowHash = hashes[i]!;
      if (testOnly) {
        const rawId = ownCell(rawRows[offset + i]!, matchColumn);
        const rawKey = ownCell(rawRows[offset + i]!, sync.primaryKeyColumn);
        const identity = Identity.safeParse(row.identity);
        if (!identity.success || !identity.data.user_id || identity.data.user_id !== String(rawId) || row.rowKey !== String(rawKey) ||
            [rawId, rawKey].some(value => typeof value === "boolean" || (typeof value === "number" && !Number.isSafeInteger(value)))) {
          throw new RetlSafeError("Use a stable customer ID that is valid as a Klaviyo external ID.");
        }
        if (separateMatch) {
          const fingerprint = sha256(canonicalJson([sync.workspaceId, sync.name, identity.data.user_id]));
          const owner = owners.get(fingerprint);
          const previous = existing?.get(row.rowKey);
          if ((owner && owner !== row.rowKey) || (previous && boundFingerprint(previous.rowHash) !== fingerprint)) {
            throw new RetlSafeError("Each warehouse key must match one unique, stable Klaviyo external ID.");
          }
          owners.set(fingerprint, row.rowKey);
          rowHash = boundRowHash(fingerprint, rowHash);
        }
        if (row.effectiveConsentScope !== "marketing") {
          row.traits = {};
          row.storedIdentity = {};
        } else {
          const raw = rawRows[offset + i]!;
          for (const column of columns) {
            const value = raw[column];
            if (value !== null && typeof value !== "string" && typeof value !== "bigint" && !Number.isSafeInteger(value)) {
              throw new RetlSafeError("Use text or whole numbers for mapped profile fields.");
            }
          }
        }
      }
      projected.set(row.rowKey, { ...row, rowHash });
    });
  }
  return projected;
}

export function retlRowChange(previous: typeof retlSyncState.$inferSelect | undefined, hash: string, mode: RetlSyncRow["syncMode"]) {
  if (!previous || previous.status === "removed") return "added";
  return previous.rowHash !== hash && mode !== "insert_only" ? "updated" : "unchanged";
}

export async function checkTestWarehouse(deps: Deps, workspaceId: string, sync?: RetlSyncRow) {
  const all = await deps.db.select().from(destinations).where(eq(destinations.workspaceId, workspaceId));
  if (!deps.adapters.klaviyo || !await isIsolatedTestWorkspace(deps, workspaceId, all)) {
    throw new RetlSafeError("Use an isolated test workspace with Klaviyo available.");
  }
  if (!sync && !all.some(d => d.enabled && !d.eventFilter.source_ids)) return;
  const direct = sync && testWarehouseRoute(all, sync);
  if (!direct) throw new RetlSafeError("Isolate this source to one test Klaviyo profile destination.");
  return direct;
}

export function testWarehouseRoute(all: (typeof destinations.$inferSelect)[], sync: RetlSyncRow) {
  const routes = all.filter(d => {
    const ids = d.eventFilter.source_ids;
    if (!ids) return d.enabled;
    return ids.includes(sync.sourceId) && (d.enabled || d.eventFilter.rehearsal === "warehouse");
  });
  const [direct] = routes;
  if (routes.length !== 1 || !direct || direct.enabled !== sync.enabled || direct.type !== "klaviyo" || !direct.testMode ||
      direct.consentCategory !== "marketing" || direct.credentialRef !== "test_klaviyo" || Object.keys(direct.config).length ||
      canonicalJson(direct.eventFilter) !== canonicalJson({ source_ids: [sync.sourceId], include: ["identify"], rehearsal: "warehouse" })) {
    return;
  }
  return direct;
}

export type RetlRunOptions = {
  dryRun?: boolean;
  maxRows?: number;
  driver?: RetlQueryDriver;
  workspaceId?: string;
  requireScheduleDue?: boolean;
  observedAt?: Date;
  testProfileOnly?: boolean;
};

export type RetlRunResult = RetlRunSummaryRecord & {
  sync_id: string;
  sample_changes?: { change: "added" | "updated" | "removed"; row_key_hash: string; event_name: string }[];
};

const safeErrorText = (err: unknown): string => {
  if (err instanceof RetlSafeError || err instanceof MissingCredentials) return err.message.slice(0, 300);
  return `warehouse query failed (${errorLabel(err)})`;
};

export class RetlQueueConflict extends RetlSafeError {}

export class RetlCancelled extends RetlSafeError {
  constructor() {
    super("Reverse ETL run cancelled before applying changes");
    this.name = "RetlCancelled";
  }
}

// Sampling time before a lock wait could revive a lease that expired in the queue.
async function lockLiveLease(tx: Deps, sync: RetlSyncRow, leaseToken: string) {
  const [row] = await tx.db.select({ until: retlSyncs.runningUntil }).from(retlSyncs).where(and(
    eq(retlSyncs.workspaceId, sync.workspaceId), eq(retlSyncs.id, sync.id), eq(retlSyncs.runningToken, leaseToken),
  )).for("update");
  const checkedAt = nowOf(tx);
  return row?.until && row.until > checkedAt ? { checkedAt, deadline: row.until } : null;
}

function checkDeadline(tx: Deps, deadline: Date) {
  if (nowOf(tx) >= deadline) throw new RetlSafeError("Reverse ETL sync lease expired during write");
}

async function recordRun(
  tx: Deps, sync: RetlSyncRow, leaseToken: string,
  update: { status: "applying" } | { status: "completed"; summary: RetlRunSummaryRecord; finishedAt: Date }
    | { status: "failed"; finishedAt: Date },
) {
  const [recorded] = await tx.db.update(retlSyncRuns).set(update).where(and(
    eq(retlSyncRuns.workspaceId, sync.workspaceId), eq(retlSyncRuns.syncId, sync.id),
    eq(retlSyncRuns.leaseToken, leaseToken), isNull(retlSyncRuns.finishedAt),
  )).returning({ id: retlSyncRuns.id });
  if (!recorded) throw new RetlSafeError("Reverse ETL run no longer active");
}

async function assertAndRenewLease(tx: Deps, sync: RetlSyncRow, leaseToken: string) {
  const lease = await lockLiveLease(tx, sync, leaseToken);
  if (!lease) throw new RetlSafeError("Reverse ETL sync lease expired or was superseded by another run");
  const renewedUntil = new Date(lease.checkedAt.getTime() + SYNC_LEASE_MS);
  await tx.db.update(retlSyncs).set({ runningUntil: renewedUntil }).where(eq(retlSyncs.id, sync.id));
  // The renewal is invisible to other workers until this transaction commits.
  return lease.deadline;
}

// Keep exactly one comparison in the existing JSON column, even across intervening failures.
function lastCompletion(sync: RetlSyncRow) {
  if (!sync.lastRunSummary) return undefined;
  const { previous: _previous, ...summary } = sync.lastRunSummary;
  return summary;
}

function runCounts(summary: RetlRunSummaryRecord) {
  return {
    kind: summary.phase === "Silent baseline" ? "silent_baseline" : "sync",
    as_of: summary.as_of ?? null,
    rows_scanned: summary.rows_scanned, added: summary.added, updated: summary.updated,
    removed: summary.removed, unchanged: summary.unchanged, held_by_consent: summary.held_by_consent ?? null,
    events_accepted: summary.events_accepted, events_rejected: summary.events_rejected,
    queued_for_test: summary.queued_for_test ?? null,
  };
}

function syncFinding(
  status: RetlSyncRow["lastRunStatus"],
  current: ReturnType<typeof runCounts> | null,
  acceptedChange: number | undefined,
) {
  if (status === "cancelled") return "The last attempt was cancelled before changes applied. The saved checkpoint is unchanged.";
  if (status === "error") return "The latest attempt failed. Any previous counts belong to an earlier completion.";
  if (!current) return "No completed run is available.";
  if (current.kind === "silent_baseline") return "The silent baseline recorded rows without sending events.";
  const counts = [
    `${current.rows_scanned} rows scanned`,
    `${current.held_by_consent ?? "unknown"} held by consent`,
    `${current.events_rejected} events rejected`,
  ].join(", ");
  let comparison = "No comparable prior sync.";
  if (acceptedChange === 0) comparison = "Event acceptance was unchanged.";
  else if (acceptedChange !== undefined) {
    const count = Math.abs(acceptedChange);
    comparison = `${count} ${acceptedChange > 0 ? "more" : "fewer"} event${count === 1 ? "" : "s"} accepted than in the prior sync.`;
  }
  return `${counts}. ${comparison} Acceptance does not confirm delivery.`;
}

export function diagnoseRetlSync(sync: RetlSyncRow, revision: string) {
  const latest = sync.lastRunSummary;
  const current = sync.lastRunStatus === "ok" && latest ? runCounts(latest) : null;
  const prior = current ? latest?.previous : latest;
  const previous = prior ? runCounts(prior) : null;
  const comparable = current?.kind === "sync" && previous?.kind === "sync";
  const change = comparable ? {
    rows_scanned: current.rows_scanned - previous.rows_scanned,
    events_accepted: current.events_accepted - previous.events_accepted,
    events_rejected: current.events_rejected - previous.events_rejected,
    queued_for_test: current.queued_for_test === null || previous.queued_for_test === null
      ? null : current.queued_for_test - previous.queued_for_test,
    held_by_consent: current.held_by_consent === null || previous.held_by_consent === null
      ? null : current.held_by_consent - previous.held_by_consent,
  } : null;
  // Only standard, optional profile targets can be proposed for removal. Never echo column names.
  const diff = optionalProfileFields.filter(key => sync.columnMapping[key]).map(key => ({
    op: "remove", path: `/column_mapping/${key}`,
  }));
  return {
    source: current ? "retl_syncs.last_run_summary" : "retl_syncs.last_run_status",
    sync_id: sync.id, last_attempt_at: sync.lastRunAt,
    as_of: sync.lastRunStatus !== "ok" ? sync.lastRunAt : current?.as_of ?? null,
    finding: syncFinding(sync.lastRunStatus, current, change?.events_accepted),
    mapping_draft: diff.length ? { status: "review_required", base_revision: revision, diff } : null,
    status: sync.lastRunStatus, current, previous, change, activation_allowed: false,
  };
}

export function runRetlSync(deps: Deps, syncId: string, opts: RetlRunOptions = {}) {
  return execute(deps, syncId, opts);
}

type QueuedRun = {
  workspaceId: string;
  requestId: string;
  inspectProfile: typeof inspectProfile;
};

export async function runQueuedRetlSync(
  deps: Deps, syncId: string,
  opts: Pick<RetlRunOptions, "driver" | "maxRows" | "observedAt"> & { workspaceId: string }, requestId: string,
) {
  // The Klaviyo profile definition itself depends on the runner's column schema.
  const { inspectProfile } = await import("./review-target.ts");
  return execute(deps, syncId, { ...opts, testProfileOnly: true }, { workspaceId: opts.workspaceId, requestId, inspectProfile });
}

async function execute(deps: Deps, syncId: string, opts: RetlRunOptions, queuedRun?: QueuedRun): Promise<RetlRunResult> {
  const started = performance.now();
  const maxRows = opts.maxRows ?? DEFAULT_RETL_MAX_ROWS;
  const dryRun = opts.dryRun ?? false;
  const driver = opts.driver ?? defaultRetlDriver;
  const now = nowOf(deps);

  const runLookupScope = <T>(fn: () => Promise<T>): Promise<T> =>
    opts.workspaceId ? runWithWorkspaceScope(opts.workspaceId, fn) : runWithSystemScope(fn);

  let sync: RetlSyncRow | undefined;
  const leaseToken = dryRun ? undefined : randomUUID();
  let runId: string | undefined;
  let warehouseStop: (typeof retlSyncRuns.$inferSelect)["warehouseStop"] = null;
  let request: typeof requests.$inferSelect | undefined;

  async function checkReview(tx: Deps) {
    if (!queuedRun || !request) return;
    const { state, routes } = await queuedRun.inspectProfile(tx, queuedRun.workspaceId, syncId, true);
    if (!state.eligible || state.version !== request.revision) throw new RetlSafeError("The reviewed test sync changed.");
    return routes.routes;
  }

  if (!leaseToken) {
    [sync] = await runLookupScope(() =>
      deps.db
        .select()
        .from(retlSyncs)
        .where(opts.workspaceId ? and(eq(retlSyncs.id, syncId), eq(retlSyncs.workspaceId, opts.workspaceId)) : eq(retlSyncs.id, syncId))
        .limit(1),
    );
    if (!sync) throw new RetlSafeError(`Reverse ETL sync not found: ${syncId}`);
  } else {
    const until = new Date(now.getTime() + SYNC_LEASE_MS);
    const dueAt = opts.observedAt ?? now;
    const nowIso = dueAt.toISOString();
    sync = await runLookupScope(() => inTransaction(deps, async (tx) => {
      if (queuedRun) {
        // Lock the reviewed target before the request, in the same order as admission.
        const { workspaceId, requestId } = queuedRun;
        const { state } = await queuedRun.inspectProfile(tx, workspaceId, syncId, true);
        const pending = and(eq(requests.workspaceId, workspaceId), eq(requests.syncId, syncId),
          eq(requests.requestId, requestId), isNull(requests.runId), eq(requests.stale, false));
        [request] = await tx.db.select().from(requests).where(pending).for("update");
        if (!request) return;
        if (!state.eligible || state.version !== request.revision) {
          await tx.db.update(requests).set({ stale: true }).where(pending);
          return;
        }
      }
      const [claimed] = await tx.db
        .update(retlSyncs)
        .set({ runningToken: leaseToken, runningUntil: until })
        .where(
          and(
            eq(retlSyncs.id, syncId),
            ...(opts.workspaceId ? [eq(retlSyncs.workspaceId, opts.workspaceId)] : []),
            or(isNull(retlSyncs.runningUntil), lte(retlSyncs.runningUntil, now)),
            sql`(${dependencyBlock(now)}) IS NULL`,
            ...(opts.testProfileOnly ? [eq(retlSyncs.enabled, true)] : []),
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
      if (!claimed) return undefined;
      const { workspaceId } = claimed;
      if (!queuedRun) {
        // Take a fresh snapshot after the lease UPDATE acquired the sync lock. A
        // previously selected scheduled run must not overtake a committed reset.
        const [pending] = await tx.db.select({ id: requests.requestId }).from(requests).where(and(
          eq(requests.workspaceId, workspaceId), eq(requests.syncId, syncId),
          isNull(requests.runId), eq(requests.stale, false),
        ));
        if (pending) throw new RetlQueueConflict("A custom run is queued. Check its status before running again.");
      }
      await tx.db.update(retlSyncRuns).set({ status: "expired", finishedAt: now }).where(and(
        eq(retlSyncRuns.workspaceId, workspaceId), eq(retlSyncRuns.syncId, syncId), isNull(retlSyncRuns.finishedAt),
      ));
      const [attempt] = await tx.db.insert(retlSyncRuns).values({
        workspaceId, syncId, leaseToken, startedAt: now,
        trigger: opts.requireScheduleDue ? "scheduled" : "manual", status: "reading",
      }).returning({ id: retlSyncRuns.id });
      if (request) {
        await tx.db.update(requests).set({ runId: attempt!.id }).where(and(
          eq(requests.workspaceId, workspaceId), eq(requests.requestId, request.requestId),
        ));
      }
      checkDeadline(tx, until);
      runId = attempt!.id;
      return claimed;
    }));
    if (!sync) {
      if (queuedRun) throw new RetlQueueConflict("Queued request is already running or no longer available");
      const [exists] = await runLookupScope(() =>
        deps.db
          .select({
            id: retlSyncs.id,
            name: retlSyncs.name,
            enabled: retlSyncs.enabled,
            dependsOnSyncId: retlSyncs.dependsOnSyncId,
            blocked: dependencyBlock(now),
            scheduleMinutes: retlSyncs.scheduleMinutes,
            lastRunAt: retlSyncs.lastRunAt,
            runningUntil: retlSyncs.runningUntil,
          })
          .from(retlSyncs)
          .where(opts.workspaceId ? and(eq(retlSyncs.id, syncId), eq(retlSyncs.workspaceId, opts.workspaceId)) : eq(retlSyncs.id, syncId))
          .limit(1),
      );
      if (!exists) throw new RetlSafeError(`Reverse ETL sync not found: ${syncId}`);
      if (
        opts.requireScheduleDue &&
        (!exists.runningUntil || exists.runningUntil.getTime() <= now.getTime()) &&
        (!exists.enabled ||
          exists.scheduleMinutes === null ||
          (exists.lastRunAt !== null && exists.lastRunAt.getTime() + exists.scheduleMinutes * 60_000 > dueAt.getTime()))
      ) {
        throw new RetlSafeError(`Reverse ETL sync ${exists.name} is not due yet`);
      }
      if (exists.dependsOnSyncId && exists.blocked) throw new RetlBlocked(syncId, exists.dependsOnSyncId, exists.blocked);
      throw new RetlSafeError(`Reverse ETL sync ${exists.name} is already running`);
    }
  }

  const activeSync = sync;
  return runWithWorkspaceScope(activeSync.workspaceId, async () => {
  try {
    const [source] = await deps.db.select().from(sources).where(eq(sources.id, activeSync.sourceId)).limit(1);
    if (!source) throw new RetlSafeError(`Reverse ETL source not found: ${activeSync.sourceId}`);

    const testOnly = source.environment === "test";
    if (opts.testProfileOnly && !testOnly) throw new RetlSafeError("Use a test warehouse sync.");
    if (testOnly) {
      if (!activeSync.enabled || source.disabledAt) throw new RetlSafeError("This warehouse sync is paused.");
      await checkTestWarehouse(deps, activeSync.workspaceId, activeSync);
    }
    const watcher = testOnly && leaseToken && runId
      ? watchRead(deps, { workspaceId: activeSync.workspaceId, syncId, id: runId, leaseToken }, SYNC_LEASE_MS)
      : undefined;
    let rawRows: Record<string, unknown>[];
    try {
      rawRows = await driver.query(activeSync, deps, maxRows, testOnly, watcher?.control);
      watcher?.control.report("finished");
    } finally {
      warehouseStop = watcher?.dispose() ?? null;
    }
    if (rawRows.length > maxRows) {
      throw new RetlSafeError(`Reverse ETL query returned more than maxRows (${maxRows}); add a filter or raise maxRows`);
    }

    if (leaseToken) {
      await inTransaction(deps, async tx => {
        await checkReview(tx);
        const deadline = await assertAndRenewLease(tx, activeSync, leaseToken);
        await recordRun(tx, activeSync, leaseToken, { status: "applying" });
        checkDeadline(tx, deadline);
      });
    }

    const existingRows = await deps.db.select().from(retlSyncState).where(eq(retlSyncState.syncId, activeSync.id));
    const existing = new Map(existingRows.map((r) => [r.rowKey, r]));
    let projected: Map<string, ProjectedRow>;
    let projectionError: RetlSafeError | undefined;
    try {
      projected = projectRetlRows(rawRows, activeSync, testOnly, existing);
    } catch (error) {
      if (!testOnly || dryRun || !(error instanceof RetlSafeError)) throw error;
      const withdrawals = withdrawalsFromRejectedSnapshot(rawRows, activeSync, existing);
      if (!withdrawals.length) throw error;
      projected = projectRetlRows(withdrawals, activeSync, true, existing);
      projectionError = error;
    }

    type Change =
      | { kind: "added" | "updated"; row: ProjectedRow; version: number; stated: boolean; event: Record<string, unknown> }
      | { kind: "removed"; rowKey: string; version: number; lastConsentScope: ConsentScopeValue; stated: false; event?: Record<string, unknown> };

    const changes: Change[] = [];
    let added = 0;
    let updated = 0;
    let removed = 0;
    let unchanged = 0;

    const buildEventId = (rowKey: string, version: number) => `retl_${sync.id}_${sha256(rowKey).slice(0, 12)}_v${version}`;

    for (const [rowKey, p] of projected.entries()) {
      const prev = existing.get(rowKey);
      const diff = retlRowChange(prev, p.rowHash, sync.syncMode);
      const refresh = request?.mode === "full_resync" && p.effectiveConsentScope === "marketing";
      const kind = refresh && diff === "unchanged" ? "updated" : diff;
      if (kind === "unchanged") {
        unchanged++;
        continue;
      }
      if (kind === "added") added++;
      else updated++;
      const version = (prev?.version ?? 0) + 1;
      changes.push({
        kind,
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
          properties: { ...p.properties, retl_sync: sync.name, retl_change: kind },
          ...(p.consent ? { consent: p.consent } : {}),
        },
      });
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

    if (!leaseToken) {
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
    let queued = 0;
    let held = 0;
    const parseDefaults = defaultsFor(source, {}, deps);

    for (let i = 0; i < changes.length; i += INGEST_CHUNK_SIZE) {
      const slice = changes.slice(i, i + INGEST_CHUNK_SIZE);
      const parsedItems: { change: Change; event: ArchwayEvent; stated: boolean; blocked?: BlockedContract }[] = [];
      const eventlessUpserts: StateUpsert[] = [];
      const baseline: { userId: string; scope: ConsentScopeValue; checkpointKeys: string[]; state: StateUpsert }[] = [];
      let chunkEmitted = 0;
      let chunkRejected = 0;

      for (const c of slice) {
        if (!c.event) {
          eventlessUpserts.push(toStateUpsert(c));
          continue;
        }
        if (request?.mode !== "reset_cdc") chunkEmitted++;
        const p = parseEvent(c.event, parseDefaults);
        if (!p.ok) {
          chunkRejected++;
          continue;
        }
        if (request?.mode === "reset_cdc" && c.kind !== "removed") {
          baseline.push({
            userId: c.row.identity.user_id!, scope: c.row.effectiveConsentScope,
            checkpointKeys: reviewedProfileKeys(c.row), state: toStateUpsert(c),
          });
          continue;
        }
        parsedItems.push({ change: c, event: p.event, stated: c.stated });
      }

      const chunk = await inTransaction(deps, async (tx) => {
        let testDestinationId: string | undefined;
        const reviewedRoutes = await checkReview(tx);
        if (reviewedRoutes) {
          testDestinationId = testWarehouseRoute(reviewedRoutes, sync)?.id;
        } else if (testOnly) {
          // Serialize the route check and the outbox write with destination edits.
          await tx.db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, activeSync.workspaceId)).for("share");
          testDestinationId = (await checkTestWarehouse(tx, activeSync.workspaceId, activeSync))?.id;
        }
        const deadline = await assertAndRenewLease(tx, sync, leaseToken);
        if (reviewedRoutes && baseline.length) {
          const live = await applyReviewedProfileConsent(tx, sync.workspaceId, reviewedRoutes, now, baseline);
          for (const row of live) {
            if (row.scope !== "marketing") held++;
            eventlessUpserts.push(row.state);
          }
        }
        const plan = parsedItems.length > 0 ? await activeTrackingPlan(tx, source.workspaceId) : undefined;
        const items = plan ? await enforceTrackingPlan(tx, source, plan, parsedItems, nowOf(tx)) : parsedItems;
        const results =
          items.length > 0
            ? await storeAndRouteBatchIn(
                tx,
                source,
                items.map((item) => ({ event: item.event, stated: item.stated, blocked: item.blocked })),
              )
            : [];
        await resolveCorrections(tx, source, plan, items, results, nowOf(tx));
        let accepted = 0;
        let rejected = 0;
        const upserts: StateUpsert[] = [...eventlessUpserts];
        for (let idx = 0; idx < items.length; idx++) {
          const res = results[idx]!;
          if (res.status === "accepted") {
            accepted++;
            if (testDestinationId) {
              const decision = res.routed[testDestinationId];
              if (decision === "pending") queued++;
              if (decision === "blocked_consent") held++;
            }
          }
          if (res.status === "accepted" || res.status === "duplicate") upserts.push(toStateUpsert(items[idx]!.change));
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
        checkDeadline(tx, deadline);
        return { accepted, rejected };
      });

      eventsEmitted += chunkEmitted;
      eventsAccepted += chunk.accepted;
      eventsRejected += chunkRejected + chunk.rejected;
    }

    if (projectionError) throw projectionError;
    if (request && eventsRejected) throw new RetlSafeError("Some test rows were rejected. Review the profile mapping.");
    const summary: RetlRunSummaryRecord = {
      ...(request?.mode === "reset_cdc" && { phase: "Silent baseline" }),
      as_of: now.toISOString(),
      dry_run: false,
      rows_scanned: projected.size,
      added,
      updated,
      removed,
      unchanged,
      events_emitted: eventsEmitted,
      events_accepted: eventsAccepted,
      events_rejected: eventsRejected,
      ...(testOnly && { queued_for_test: queued, held_by_consent: held }),
      duration_ms: Math.round(performance.now() - started),
    };

    await inTransaction(deps, async tx => {
      const lease = await lockLiveLease(tx, activeSync, leaseToken);
      if (!lease) throw new RetlSafeError("Reverse ETL sync lease expired or was superseded by another run");
      await tx.db.update(retlSyncs)
        .set({ lastRunAt: now, lastRunStatus: "ok", lastRunError: null, lastRunSummary: { ...summary, previous: lastCompletion(activeSync) }, runningToken: null, runningUntil: null, updatedAt: now })
        .where(eq(retlSyncs.id, activeSync.id));
      await recordRun(tx, activeSync, leaseToken, { status: "completed", finishedAt: lease.checkedAt, summary });
      checkDeadline(tx, lease.deadline);
    });
    return { sync_id: activeSync.id, ...summary };
  } catch (e) {
    if (leaseToken && runId) {
      const attemptId = runId;
      const cancelled = await inTransaction(deps, async tx => {
        const lease = await lockLiveLease(tx, activeSync, leaseToken);
        if (!lease) {
          const attempt = ownAttempt({ workspaceId: activeSync.workspaceId, syncId, id: attemptId, leaseToken });
          if (warehouseStop) {
            await tx.db.update(retlSyncRuns).set({ warehouseStop }).where(and(
              attempt, eq(retlSyncRuns.status, "cancelled"), isNull(retlSyncRuns.warehouseStop),
            ));
          }
          const [row] = await tx.db.select({ status: retlSyncRuns.status }).from(retlSyncRuns).where(attempt);
          return row?.status === "cancelled";
        }
        const finishedAt = lease.checkedAt;
        await tx.db.update(retlSyncs)
          .set({ lastRunAt: finishedAt, lastRunStatus: "error", lastRunError: safeErrorText(e), runningToken: null, runningUntil: null, updatedAt: finishedAt })
          .where(eq(retlSyncs.id, activeSync.id));
        await recordRun(tx, activeSync, leaseToken, { status: "failed", finishedAt });
        checkDeadline(tx, lease.deadline);
        return false;
      });
      if (cancelled) throw new RetlCancelled();
    }
    throw e;
  }
  });
}
