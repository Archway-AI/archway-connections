// Apache Iceberg v2 table metadata and Delta Lake transaction logs for the warehouse Parquet files, with no dependencies.
// Facts, from iceberg.apache.org/spec (Table Metadata, Schemas, Partitioning, Snapshots) and github.com/delta-io/delta/blob/master/PROTOCOL.md:
//   Iceberg: `format-version` 2, field ids unique across the schema (a list's `element-id` included), `last-column-id` the highest id ever given,
//   partition field ids from 1000, transforms identity/day/hour, every snapshot with a `sequence-number` above its parent's.
//   Delta: `_delta_log/<20-digit version>.json` holds one action per line. Column mapping `name` needs reader version 2 and writer version 5;
//   each field then carries `delta.columnMapping.id` and `delta.columnMapping.physicalName`. Partition values are strings in each `add`.
// Schema evolution here is additive only: a new nullable column at the end with a fresh id. Dropping, renaming, reusing an id, changing a type
// or tightening nullability throws, so a table can never lose or reinterpret data it already holds.
// Commits read the real Parquet footer of each data file, so record counts, null counts and partition values come from the file, not the caller.
import { createHash } from "node:crypto";
import { WAREHOUSE_SCHEMA_VERSION } from "./common.ts";
import type { ColumnKind } from "./common.ts";
import { inspectParquetFooter, openTableColumns, PARQUET_FORMAT } from "./parquet-writer.ts";
import type { OpenTableColumn, ParquetFieldIds, ParquetFooter } from "./parquet-writer.ts";

const sha256 = (text: string | Uint8Array): string => createHash("sha256").update(text).digest("hex");

/** JSON with object keys sorted at every depth: the form every digest here is taken over. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((k) => (value as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TABLE_LOCATION = /^(?:(?:s3|s3a|gs|r2):\/\/[a-z0-9][a-z0-9._-]{1,62}|abfss:\/\/[a-z0-9-]{3,63}@[a-z0-9]{3,24}\.dfs\.core\.windows\.net)(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._=-]+)*$/;
const ENCODED_TRAVERSAL = /%(?:2e|2f|5c)/i;

function isSafeDeltaRelativePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0) return false;
  if (path.startsWith("/") || path.includes("://") || path.includes("\\") || ENCODED_TRAVERSAL.test(path)) return false;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  const segments = path.split("/");
  return !segments.some((s) => s === "" || s === "." || s === "..");
}

/** A schema change the catalog refuses. Nothing was changed. */
export class SchemaEvolutionError extends Error {
  override name = "SchemaEvolutionError";
}

/** A column in a desired schema. `id`, when given, must be the id the column already has. */
export type DesiredColumn = OpenTableColumn & { readonly id?: number };

type ExistingColumn = { name: string; id: number; typeKey: string; required: boolean };

/**
 * The columns `desired` adds to `existing`, or a SchemaEvolutionError. Every existing column must appear by name with the same type and nullability;
 * an id may only confirm the id a column already has; new columns are checked by `openTableColumns` (safe name, nullable, not identity data).
 */
function planAddedColumns(existing: readonly ExistingColumn[], desired: readonly DesiredColumn[], typeKey: (kind: ColumnKind) => string): OpenTableColumn[] {
  const byName = new Map(existing.map((c) => [c.name, c]));
  const byId = new Map(existing.map((c) => [c.id, c]));
  const names = new Set<string>();
  const added: OpenTableColumn[] = [];
  for (const d of desired) {
    if (names.has(d.name)) throw new SchemaEvolutionError(`column ${d.name} is listed twice`);
    names.add(d.name);
    const current = byName.get(d.name);
    if (d.id !== undefined) {
      const owner = byId.get(d.id);
      if (!owner) throw new SchemaEvolutionError(`field id ${d.id} is not in the schema: the catalog assigns ids to new columns`);
      if (owner.name !== d.name) throw new SchemaEvolutionError(`field id ${d.id} belongs to ${owner.name}: renaming a column or reusing its field id is refused`);
    }
    if (!current) {
      added.push({ name: d.name, kind: d.kind, required: d.required });
      continue;
    }
    if (typeKey(d.kind) !== current.typeKey) throw new SchemaEvolutionError(`changing ${d.name} from ${current.typeKey} to ${typeKey(d.kind)} is refused`);
    if (d.required !== undefined && d.required !== current.required) throw new SchemaEvolutionError(`changing ${d.name} from ${current.required ? "required" : "nullable"} to ${d.required ? "required" : "nullable"} is refused`);
  }
  for (const c of existing) if (!names.has(c.name)) throw new SchemaEvolutionError(`dropping column ${c.name} is refused: evolution is additive only`);
  try {
    openTableColumns(added);
  } catch (e) {
    throw new SchemaEvolutionError((e as Error).message);
  }
  return added;
}

/** The single Parquet partition of a data file, from its footer statistics. Throws when the file spans two (workspace, hour) partitions. */
function partitionOfFooter(footer: ParquetFooter): { workspaceId: string; dt: string; hr: string; dayOrdinal: number; hourOrdinal: number; batchToken: string } {
  if (footer.keyValueMetadata["archway.format"] !== PARQUET_FORMAT) throw new Error("data file was not written by encodeWarehouseParquet");
  if (footer.keyValueMetadata["archway.schema_version"] !== String(WAREHOUSE_SCHEMA_VERSION)) throw new Error("data file has a different warehouse schema version");
  const token = footer.keyValueMetadata["archway.batch_token"];
  if (!token || !/^[0-9a-f]{64}$/.test(token)) throw new Error("data file has no batch token");
  const bounds = (name: string) => {
    const chunks = footer.rowGroups.map((g) => g.columns.find((c) => c.path.length === 1 && c.path[0] === name));
    if (chunks.length === 0 || chunks.some((c) => !c?.min || !c.max)) throw new Error(`data file has no ${name} statistics`);
    return chunks as { min: Buffer; max: Buffer }[];
  };
  const ws = bounds("workspace_id");
  const workspaceIds = new Set(ws.flatMap((c) => [c.min.toString("utf8"), c.max.toString("utf8")]));
  if (workspaceIds.size !== 1) throw new Error("data file spans more than one workspace");
  const tsCol = footer.columns.find((c) => c.name === "occurred_at");
  const tsUnit = tsCol?.timestamp?.unit ?? "MILLIS";
  const toMs = (raw: bigint): number => (tsUnit === "MICROS" ? Number(raw / 1000n) : tsUnit === "NANOS" ? Number(raw / 1_000_000n) : Number(raw));
  const times = bounds("occurred_at").flatMap((c) => [toMs(c.min.readBigInt64LE(0)), toMs(c.max.readBigInt64LE(0))]);
  const hours = new Set(times.map((ms) => Math.floor(ms / 3_600_000)));
  if (hours.size !== 1) throw new Error("data file spans more than one hour partition");
  const hourOrdinal = [...hours][0]!;
  const iso = new Date(hourOrdinal * 3_600_000).toISOString();
  return { workspaceId: [...workspaceIds][0]!, dt: iso.slice(0, 10), hr: iso.slice(11, 13), dayOrdinal: Math.floor(hourOrdinal / 24), hourOrdinal, batchToken: token };
}

const hivePath = (p: { workspaceId: string; dt: string; hr: string; batchToken: string }): string =>
  `workspace_id=${encodeURIComponent(p.workspaceId)}/dt=${p.dt}/hr=${p.hr}/${p.batchToken}.parquet`;

// ---------------------------------------------------------------------------------------------------------------------------------
// Iceberg

export type IcebergListType = { type: "list"; "element-id": number; element: "string"; "element-required": true };
export type IcebergType = "string" | "long" | "timestamptz" | IcebergListType;
export type IcebergField = { id: number; name: string; required: boolean; type: IcebergType };
export type IcebergSchema = { type: "struct"; "schema-id": number; fields: IcebergField[] };
export type IcebergPartitionField = { name: string; transform: "identity" | "day" | "hour"; "source-id": number; "field-id": number };
export type IcebergSnapshot = {
  "snapshot-id": number;
  "parent-snapshot-id"?: number;
  "sequence-number": number;
  "timestamp-ms": number;
  "manifest-list": string;
  summary: Record<string, string>;
  "schema-id": number;
};
export type IcebergTableMetadata = {
  "format-version": 2;
  "table-uuid": string;
  location: string;
  "last-sequence-number": number;
  "last-updated-ms": number;
  "last-column-id": number;
  "current-schema-id": number;
  schemas: IcebergSchema[];
  "default-spec-id": number;
  "partition-specs": { "spec-id": number; fields: IcebergPartitionField[] }[];
  "last-partition-id": number;
  "default-sort-order-id": number;
  "sort-orders": { "order-id": number; fields: unknown[] }[];
  properties: Record<string, string>;
  "current-snapshot-id"?: number;
  refs: Record<string, { "snapshot-id": number; type: "branch" | "tag" }>;
  snapshots: IcebergSnapshot[];
  "snapshot-log": { "timestamp-ms": number; "snapshot-id": number }[];
  "metadata-log": { "timestamp-ms": number; "metadata-file": string }[];
};

const ICEBERG_SCALAR: Record<Exclude<ColumnKind, "string_array">, IcebergType> = { string: "string", int64: "long", timestamp: "timestamptz", json: "string" };
const icebergTypeKey = (kind: ColumnKind): string => (kind === "string_array" ? "list<string>" : (ICEBERG_SCALAR[kind] as string));
const typeKeyOfIceberg = (t: IcebergType): string => (typeof t === "string" ? t : `list<${t.element}>`);

/** Fresh ids for new columns, as Iceberg assigns them: each top-level column in order, then each list's element. */
function assignIcebergIds(columns: readonly OpenTableColumn[], lastColumnId: number): { fields: IcebergField[]; lastColumnId: number } {
  let next = lastColumnId;
  const ids = columns.map(() => ++next);
  const fields = columns.map((c, i): IcebergField => ({
    id: ids[i]!, name: c.name, required: Boolean(c.required),
    type: c.kind === "string_array" ? { type: "list", "element-id": ++next, element: "string", "element-required": true } : ICEBERG_SCALAR[c.kind],
  }));
  return { fields, lastColumnId: next };
}

const currentSchema = (m: IcebergTableMetadata): IcebergSchema => {
  const s = m.schemas.find((x) => x["schema-id"] === m["current-schema-id"]);
  if (!s) throw new Error(`current schema ${m["current-schema-id"]} is missing`);
  return s;
};

/** The Parquet field ids for the current schema: pass them to `encodeWarehouseParquet` so the files map to the table by id. */
export function icebergFieldIds(metadata: IcebergTableMetadata): ParquetFieldIds {
  return Object.fromEntries(currentSchema(metadata).fields.map((f) => [f.name, { id: f.id, ...(typeof f.type === "object" ? { elementId: f.type["element-id"] } : {}) }]));
}

/** A new events table: the warehouse columns (plus checked added columns) with ids from 1, partitioned by workspace, day and hour of occurred_at. */
export function buildIcebergTableMetadata(o: { tableUuid: string; location: string; now: Date; extraColumns?: readonly OpenTableColumn[] }): IcebergTableMetadata {
  if (!UUID.test(o.tableUuid)) throw new Error("tableUuid must be a lower-case UUID");
  if (!TABLE_LOCATION.test(o.location)) throw new Error("location must be s3://, s3a://, gs://, r2:// or abfss:// with a plain path and no trailing slash");
  const { fields, lastColumnId } = assignIcebergIds(openTableColumns(o.extraColumns), 0);
  const idOf = (name: string) => fields.find((f) => f.name === name)!.id;
  const ms = o.now.getTime();
  return {
    "format-version": 2,
    "table-uuid": o.tableUuid,
    location: o.location,
    "last-sequence-number": 0,
    "last-updated-ms": ms,
    "last-column-id": lastColumnId,
    "current-schema-id": 0,
    schemas: [{ type: "struct", "schema-id": 0, fields }],
    "default-spec-id": 0,
    "partition-specs": [{
      "spec-id": 0,
      fields: [
        { name: "workspace_id", transform: "identity", "source-id": idOf("workspace_id"), "field-id": 1000 },
        { name: "dt", transform: "day", "source-id": idOf("occurred_at"), "field-id": 1001 },
        { name: "hr", transform: "hour", "source-id": idOf("occurred_at"), "field-id": 1002 },
      ],
    }],
    "last-partition-id": 1002,
    "default-sort-order-id": 0,
    "sort-orders": [{ "order-id": 0, fields: [] }],
    properties: { "write.format.default": "parquet", "archway.schema_version": String(WAREHOUSE_SCHEMA_VERSION) },
    refs: {},
    snapshots: [],
    "snapshot-log": [],
    "metadata-log": [],
  };
}

/**
 * The table with `desired` as its schema, when `desired` only adds nullable columns. Returns `metadata` itself when nothing is added,
 * so running the same evolution twice changes nothing. Throws SchemaEvolutionError on a drop, rename, id reuse, type or nullability change.
 */
export function evolveIcebergSchema(metadata: IcebergTableMetadata, desired: readonly DesiredColumn[], now: Date): IcebergTableMetadata {
  const schema = currentSchema(metadata);
  const existing = schema.fields.map((f) => ({ name: f.name, id: f.id, typeKey: typeKeyOfIceberg(f.type), required: f.required }));
  const added = planAddedColumns(existing, desired, icebergTypeKey);
  if (added.length === 0) return metadata;
  const { fields, lastColumnId } = assignIcebergIds(added, metadata["last-column-id"]);
  const schemaId = Math.max(...metadata.schemas.map((s) => s["schema-id"])) + 1;
  return {
    ...metadata,
    "last-updated-ms": now.getTime(),
    "last-column-id": lastColumnId,
    "current-schema-id": schemaId,
    schemas: [...metadata.schemas, { type: "struct", "schema-id": schemaId, fields: [...schema.fields, ...fields] }],
  };
}

export type IcebergDataFile = {
  content: 0;
  "file-path": string;
  "file-format": "PARQUET";
  /** Iceberg partition values: the workspace id, days and hours since the epoch. */
  partition: { workspace_id: string; dt: number; hr: number };
  "record-count": number;
  "file-size-in-bytes": number;
  /** By field id (a list's element id for a list). */
  "value-counts": Record<string, number>;
  "null-value-counts": Record<string, number>;
  "archway.batch_token": string;
};

export type IcebergSnapshotCommit = {
  kind: "archway.iceberg_commit.v1";
  /** sha256 over the sorted batch tokens: the same files give the same key. */
  commit_key: string;
  /** True when the table already holds a snapshot with this key: `metadata` is the input, unchanged. */
  already_committed: boolean;
  snapshot: IcebergSnapshot;
  data_files: IcebergDataFile[];
  /** The table metadata after the commit. */
  metadata: IcebergTableMetadata;
  /** sha256 over the canonical JSON of every field above. */
  commit_sha256: string;
};

function icebergDataFile(metadata: IcebergTableMetadata, bytes: Uint8Array): IcebergDataFile {
  const footer = inspectParquetFooter(bytes);
  const part = partitionOfFooter(footer);
  const schema = currentSchema(metadata);
  const idOfPath = new Map<string, number>();
  for (const f of schema.fields) idOfPath.set(typeof f.type === "object" ? `${f.name}.list.element` : f.name, typeof f.type === "object" ? f.type["element-id"] : f.id);
  const valueCounts: Record<string, number> = {};
  const nullCounts: Record<string, number> = {};
  const seen = new Set<string>();
  for (const group of footer.rowGroups) {
    for (const c of group.columns) {
      const id = idOfPath.get(c.path.join("."));
      if (id === undefined) throw new Error(`data file column ${c.path.join(".")} is not in the table schema`);
      seen.add(c.path[0]!);
      valueCounts[id] = (valueCounts[id] ?? 0) + c.numValues;
      nullCounts[id] = (nullCounts[id] ?? 0) + (c.nullCount ?? 0);
    }
  }
  for (const f of schema.fields) if (f.required && !seen.has(f.name)) throw new Error(`data file lacks required column ${f.name}`);
  return {
    content: 0,
    "file-path": `${metadata.location}/data/${hivePath(part)}`,
    "file-format": "PARQUET",
    partition: { workspace_id: part.workspaceId, dt: part.dayOrdinal, hr: part.hourOrdinal },
    "record-count": footer.numRows,
    "file-size-in-bytes": bytes.byteLength,
    "value-counts": valueCounts,
    "null-value-counts": nullCounts,
    "archway.batch_token": part.batchToken,
  };
}

const commitDigest = (c: Omit<IcebergSnapshotCommit, "commit_sha256">): string => sha256(canonicalJson(c));

/**
 * An append snapshot for Parquet files from `encodeWarehouseParquet`, and the metadata after it. The snapshot id and manifest-list path come from
 * the table uuid and the files' batch tokens, so a retry builds the same commit; once committed, the same files return `already_committed`.
 * The loader writes the Avro manifest and manifest list at `snapshot["manifest-list"]` (or hands `data_files` to a REST catalog) and then swaps in `metadata`.
 */
export function buildIcebergSnapshotCommit(metadata: IcebergTableMetadata, o: { dataFiles: readonly { bytes: Uint8Array }[]; now: Date }): IcebergSnapshotCommit {
  if (o.dataFiles.length === 0) throw new Error("a commit needs at least one data file");
  const dataFiles = o.dataFiles.map((f) => icebergDataFile(metadata, f.bytes)).sort((a, b) => (a["file-path"] < b["file-path"] ? -1 : 1));
  const tokens = dataFiles.map((f) => f["archway.batch_token"]);
  if (new Set(tokens).size !== tokens.length) throw new Error("the same data file is listed twice");
  const commitKey = sha256(tokens.join("\n"));
  const finish = (body: Omit<IcebergSnapshotCommit, "commit_sha256">): IcebergSnapshotCommit => ({ ...body, commit_sha256: commitDigest(body) });

  const prior = metadata.snapshots.find((s) => s.summary["archway.commit-key"] === commitKey);
  if (prior) return finish({ kind: "archway.iceberg_commit.v1", commit_key: commitKey, already_committed: true, snapshot: prior, data_files: dataFiles, metadata });

  // 52 bits of the digest: a positive id that survives JSON number parsing.
  const snapshotId = Number.parseInt(sha256(`${metadata["table-uuid"]}:${commitKey}`).slice(0, 13), 16);
  if (metadata.snapshots.some((s) => s["snapshot-id"] === snapshotId)) throw new Error("snapshot id collision");
  const parent = metadata.snapshots.find((s) => s["snapshot-id"] === metadata["current-snapshot-id"]);
  const total = (key: string) => Number(parent?.summary[key] ?? 0);
  const added = { files: dataFiles.length, records: dataFiles.reduce((n, f) => n + f["record-count"], 0), bytes: dataFiles.reduce((n, f) => n + f["file-size-in-bytes"], 0) };
  const sequenceNumber = metadata["last-sequence-number"] + 1;
  const ms = o.now.getTime();
  const snapshot: IcebergSnapshot = {
    "snapshot-id": snapshotId,
    ...(parent ? { "parent-snapshot-id": parent["snapshot-id"] } : {}),
    "sequence-number": sequenceNumber,
    "timestamp-ms": ms,
    "manifest-list": `${metadata.location}/metadata/snap-${snapshotId}-1-${commitKey.slice(0, 32)}.avro`,
    summary: {
      operation: "append",
      "added-data-files": String(added.files),
      "added-records": String(added.records),
      "added-files-size": String(added.bytes),
      "total-data-files": String(total("total-data-files") + added.files),
      "total-records": String(total("total-records") + added.records),
      "total-files-size": String(total("total-files-size") + added.bytes),
      "archway.commit-key": commitKey,
    },
    "schema-id": metadata["current-schema-id"],
  };
  const next: IcebergTableMetadata = {
    ...metadata,
    "last-sequence-number": sequenceNumber,
    "last-updated-ms": ms,
    "current-snapshot-id": snapshotId,
    refs: { ...metadata.refs, main: { "snapshot-id": snapshotId, type: "branch" } },
    snapshots: [...metadata.snapshots, snapshot],
    "snapshot-log": [...metadata["snapshot-log"], { "timestamp-ms": ms, "snapshot-id": snapshotId }],
  };
  return finish({ kind: "archway.iceberg_commit.v1", commit_key: commitKey, already_committed: false, snapshot, data_files: dataFiles, metadata: next });
}

export type Verification = { ok: boolean; problems: string[] };

/** Structural checks a catalog would make before accepting the metadata: ids, schema history, partition sources, snapshot lineage. */
export function verifyIcebergMetadata(m: IcebergTableMetadata): Verification {
  const problems: string[] = [];
  const check = (ok: boolean, problem: string) => { if (!ok) problems.push(problem); };
  check(m["format-version"] === 2, "format-version must be 2");
  check(UUID.test(m["table-uuid"]), "table-uuid must be a UUID");
  check(TABLE_LOCATION.test(m.location), "location is not a plain object-store path");
  check(new Set(m.schemas.map((s) => s["schema-id"])).size === m.schemas.length, "schema ids repeat");
  const current = m.schemas.find((s) => s["schema-id"] === m["current-schema-id"]);
  check(current !== undefined, "current-schema-id names no schema");
  const nameOfId = new Map<number, string>();
  const idOfName = new Map<string, number>();
  for (const s of m.schemas) {
    const ids = new Set<number>();
    const names = new Set<string>();
    for (const f of s.fields) {
      const fieldIds = typeof f.type === "object" ? [f.id, f.type["element-id"]] : [f.id];
      for (const id of fieldIds) {
        check(Number.isSafeInteger(id) && id > 0 && id <= m["last-column-id"], `schema ${s["schema-id"]}: field id ${id} is outside 1..last-column-id`);
        check(!ids.has(id), `schema ${s["schema-id"]}: field id ${id} repeats`);
        ids.add(id);
      }
      check(!names.has(f.name), `schema ${s["schema-id"]}: column ${f.name} repeats`);
      names.add(f.name);
      const knownName = nameOfId.get(f.id);
      check(knownName === undefined || knownName === f.name, `field id ${f.id} is ${knownName} in one schema and ${f.name} in another`);
      const knownId = idOfName.get(f.name);
      check(knownId === undefined || knownId === f.id, `column ${f.name} has field id ${knownId} in one schema and ${f.id} in another`);
      nameOfId.set(f.id, f.name);
      idOfName.set(f.name, f.id);
    }
  }
  const spec = m["partition-specs"].find((s) => s["spec-id"] === m["default-spec-id"]);
  check(spec !== undefined, "default-spec-id names no partition spec");
  for (const p of spec?.fields ?? []) {
    check(current?.fields.some((f) => f.id === p["source-id"] && typeof f.type === "string") ?? false, `partition ${p.name} has no primitive source column`);
    check(p["field-id"] >= 1000 && p["field-id"] <= m["last-partition-id"], `partition ${p.name} field id is outside 1000..last-partition-id`);
    check(["identity", "day", "hour"].includes(p.transform), `partition ${p.name} has an unsupported transform`);
  }
  check(m["sort-orders"].some((o) => o["order-id"] === m["default-sort-order-id"]), "default-sort-order-id names no sort order");
  const snapshots = new Map(m.snapshots.map((s) => [s["snapshot-id"], s]));
  check(snapshots.size === m.snapshots.length, "snapshot ids repeat");
  for (const s of m.snapshots) {
    check(s["sequence-number"] > 0 && s["sequence-number"] <= m["last-sequence-number"], `snapshot ${s["snapshot-id"]} sequence number is outside 1..last-sequence-number`);
    check(m.schemas.some((x) => x["schema-id"] === s["schema-id"]), `snapshot ${s["snapshot-id"]} names a missing schema`);
    if (s["parent-snapshot-id"] !== undefined) {
      const parent = snapshots.get(s["parent-snapshot-id"]);
      check(parent !== undefined, `snapshot ${s["snapshot-id"]} names a missing parent`);
      check(!parent || parent["sequence-number"] < s["sequence-number"], `snapshot ${s["snapshot-id"]} does not follow its parent's sequence number`);
    }
  }
  if (m["current-snapshot-id"] !== undefined) {
    check(snapshots.has(m["current-snapshot-id"]), "current-snapshot-id names no snapshot");
    check(m.refs.main?.["snapshot-id"] === m["current-snapshot-id"], "refs.main does not point at the current snapshot");
  }
  return { ok: problems.length === 0, problems };
}

/** The commit digest recomputes, the metadata verifies, and the snapshot and file counts agree. */
export function verifyIcebergCommit(c: IcebergSnapshotCommit): Verification {
  const { commit_sha256, ...body } = c;
  const problems = [...verifyIcebergMetadata(c.metadata).problems];
  if (commitDigest(body) !== commit_sha256) problems.push("commit_sha256 does not match the commit");
  if (!c.metadata.snapshots.some((s) => s["snapshot-id"] === c.snapshot["snapshot-id"])) problems.push("the snapshot is not in the metadata");
  if (String(c.data_files.reduce((n, f) => n + f["record-count"], 0)) !== c.snapshot.summary["added-records"]) problems.push("added-records does not match the data files");
  return { ok: problems.length === 0, problems };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Delta Lake

export type DeltaArrayType = { type: "array"; elementType: "string"; containsNull: false };
export type DeltaField = {
  name: string;
  type: "string" | "long" | "timestamp" | "date" | "integer" | DeltaArrayType;
  nullable: boolean;
  metadata: { "delta.columnMapping.id": number; "delta.columnMapping.physicalName": string };
};
export type DeltaMetaData = {
  id: string;
  format: { provider: "parquet"; options: Record<string, string> };
  /** A JSON-encoded `{ type: "struct", fields: DeltaField[] }`. */
  schemaString: string;
  partitionColumns: string[];
  configuration: Record<string, string>;
  createdTime: number;
};

export const DELTA_PROTOCOL = { minReaderVersion: 2, minWriterVersion: 5 } as const;
/** Partition columns Delta keeps as columns: values come from each `add`'s partitionValues, not from the Parquet file. */
const DELTA_PARTITION_FIELDS = [{ name: "dt", type: "date" }, { name: "hr", type: "integer" }] as const;
const DELTA_PARTITION_COLUMNS = ["workspace_id", "dt", "hr"];

const DELTA_SCALAR: Record<Exclude<ColumnKind, "string_array">, DeltaField["type"]> = { string: "string", int64: "long", timestamp: "timestamp", json: "string" };
const deltaTypeKey = (kind: ColumnKind): string => (kind === "string_array" ? "array<string>" : (DELTA_SCALAR[kind] as string));
const typeKeyOfDelta = (t: DeltaField["type"]): string => (typeof t === "string" ? t : `array<${t.elementType}>`);

const deltaField = (name: string, type: DeltaField["type"], nullable: boolean, id: number): DeltaField =>
  ({ name, type, nullable, metadata: { "delta.columnMapping.id": id, "delta.columnMapping.physicalName": name } });
const deltaFieldOf = (c: OpenTableColumn, id: number): DeltaField =>
  deltaField(c.name, c.kind === "string_array" ? { type: "array", elementType: "string", containsNull: false } : DELTA_SCALAR[c.kind], !c.required, id);

const deltaFields = (m: DeltaMetaData): DeltaField[] => (JSON.parse(m.schemaString) as { fields: DeltaField[] }).fields;
const withFields = (m: DeltaMetaData, fields: DeltaField[]): DeltaMetaData => ({
  ...m,
  schemaString: JSON.stringify({ type: "struct", fields }),
  configuration: { ...m.configuration, "delta.columnMapping.maxColumnId": String(Math.max(...fields.map((f) => f.metadata["delta.columnMapping.id"]))) },
});

/**
 * The `metaData` action of a new events table, partitioned by workspace_id, dt and hr, with column mapping by name. Physical names are the
 * column names, so the Parquet files from `encodeWarehouseParquet` are read as written.
 */
export function deltaTableMetaData(o: { tableId: string; now: Date; extraColumns?: readonly OpenTableColumn[] }): DeltaMetaData {
  if (!UUID.test(o.tableId)) throw new Error("tableId must be a lower-case UUID");
  const columns = openTableColumns(o.extraColumns);
  const fields = [...columns.map((c, i) => deltaFieldOf(c, i + 1)), ...DELTA_PARTITION_FIELDS.map((p, i) => deltaField(p.name, p.type, false, columns.length + i + 1))];
  return withFields({
    id: o.tableId,
    format: { provider: "parquet", options: {} },
    schemaString: "",
    partitionColumns: DELTA_PARTITION_COLUMNS,
    configuration: { "delta.columnMapping.mode": "name", "archway.schema_version": String(WAREHOUSE_SCHEMA_VERSION) },
    createdTime: o.now.getTime(),
  }, fields);
}

/**
 * The `metaData` with `desired` (data columns, without dt and hr) as its schema, when `desired` only adds nullable columns. Returns `metaData`
 * itself when nothing is added. Throws SchemaEvolutionError on a drop, rename, id reuse, type or nullability change.
 */
export function evolveDeltaSchema(metaData: DeltaMetaData, desired: readonly DesiredColumn[]): DeltaMetaData {
  const fields = deltaFields(metaData);
  const managed = new Set<string>(DELTA_PARTITION_FIELDS.map((p) => p.name));
  if (desired.some((d) => managed.has(d.name))) throw new SchemaEvolutionError("dt and hr are partition columns the table manages");
  const existing = fields.filter((f) => !managed.has(f.name)).map((f) => ({ name: f.name, id: f.metadata["delta.columnMapping.id"], typeKey: typeKeyOfDelta(f.type), required: !f.nullable }));
  const added = planAddedColumns(existing, desired, deltaTypeKey);
  if (added.length === 0) return metaData;
  const max = Number(metaData.configuration["delta.columnMapping.maxColumnId"]);
  return withFields(metaData, [...fields, ...added.map((c, i) => deltaFieldOf(c, max + i + 1))]);
}

export type DeltaCommit = {
  version: number;
  /** Where the log entry goes, relative to the table root. Write it only if absent: that is Delta's commit. */
  path: string;
  /** Newline-delimited actions, ending in a newline. */
  text: string;
  sha256: string;
  /** Data file paths relative to the table root, for the loader to upload before it writes `path`. */
  dataFiles: { path: string; bytes: number; batchToken: string }[];
};

/**
 * One Delta commit: commitInfo, then protocol and metaData at version 0 (metaData later only when given, after `evolveDeltaSchema`),
 * then one `add` per Parquet file at `workspace_id=.../dt=.../hr=.../<batch_token>.parquet`. Same inputs, same bytes.
 */
export function buildDeltaCommitLog(o: { version: number; metaData?: DeltaMetaData; dataFiles: readonly { bytes: Uint8Array }[]; now: Date }): DeltaCommit {
  if (!Number.isSafeInteger(o.version) || o.version < 0) throw new Error("version must be a non-negative integer");
  if (o.version === 0 && !o.metaData) throw new Error("version 0 needs the table metaData");
  const ms = o.now.getTime();
  const adds = o.dataFiles.map(({ bytes }) => {
    const footer = inspectParquetFooter(bytes);
    const part = partitionOfFooter(footer);
    const nullCount: Record<string, number> = {};
    for (const g of footer.rowGroups) for (const c of g.columns) if (c.path.length === 1) nullCount[c.path[0]!] = (nullCount[c.path[0]!] ?? 0) + (c.nullCount ?? 0);
    return {
      path: hivePath(part),
      partitionValues: { workspace_id: part.workspaceId, dt: part.dt, hr: String(Number(part.hr)) },
      size: bytes.byteLength,
      modificationTime: ms,
      dataChange: true,
      stats: JSON.stringify({ numRecords: footer.numRows, nullCount }),
      batchToken: part.batchToken,
    };
  }).sort((a, b) => (a.path < b.path ? -1 : 1));
  if (new Set(adds.map((a) => a.path)).size !== adds.length) throw new Error("the same data file is listed twice");
  const actions: unknown[] = [
    { commitInfo: { timestamp: ms, operation: "WRITE", operationParameters: { mode: "Append", partitionBy: JSON.stringify(DELTA_PARTITION_COLUMNS) }, isBlindAppend: true, engineInfo: "archway-connections" } },
    ...(o.version === 0 ? [{ protocol: DELTA_PROTOCOL }] : []),
    ...(o.metaData ? [{ metaData: o.metaData }] : []),
    ...adds.map(({ batchToken: _token, ...add }) => ({ add })),
  ];
  const text = actions.map((a) => JSON.stringify(a)).join("\n") + "\n";
  return {
    version: o.version,
    path: `_delta_log/${String(o.version).padStart(20, "0")}.json`,
    text,
    sha256: sha256(text),
    dataFiles: adds.map((a) => ({ path: a.path, bytes: a.size, batchToken: a.batchToken })),
  };
}

const DELTA_ACTIONS = new Set(["commitInfo", "protocol", "metaData", "add", "remove", "txn", "cdc", "domainMetadata"]);

/**
 * Checks one commit's text as a Delta reader would: one known action per line, protocol and metaData at version 0, column mapping complete,
 * relative unique add paths whose partition values match the partition columns, and stats with numRecords. Pass the table's metaData for a later
 * version that does not carry its own.
 */
export function verifyDeltaCommitLog(text: string, o: { version: number; metaData?: DeltaMetaData }): Verification {
  const problems: string[] = [];
  const check = (ok: boolean, problem: string) => { if (!ok) problems.push(problem); };
  check(text.endsWith("\n"), "the log does not end in a newline");
  const actions: Record<string, unknown>[] = [];
  text.split("\n").slice(0, -1).forEach((line, i) => {
    try {
      const v: unknown = JSON.parse(line);
      if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length !== 1 || !DELTA_ACTIONS.has(Object.keys(v)[0]!)) problems.push(`line ${i + 1} is not one Delta action`);
      else actions.push(v as Record<string, unknown>);
    } catch {
      problems.push(`line ${i + 1} is not JSON`);
    }
  });
  const of = (kind: string) => actions.filter((a) => kind in a).map((a) => a[kind] as Record<string, unknown>);
  for (const kind of ["commitInfo", "protocol", "metaData"]) check(of(kind).length <= 1, `more than one ${kind} action`);
  const protocol = of("protocol")[0];
  const metaData = (of("metaData")[0] as DeltaMetaData | undefined) ?? o.metaData;
  if (o.version === 0) check(protocol !== undefined && of("metaData").length === 1, "version 0 needs protocol and metaData");
  check(metaData !== undefined, "no metaData: pass the table's metaData for this version");
  if (protocol) check(Number(protocol.minReaderVersion) >= 2 && Number(protocol.minWriterVersion) >= 5, "column mapping needs reader version 2 and writer version 5");
  let partitionColumns: string[] = [];
  if (metaData) {
    check(UUID.test(metaData.id), "metaData id must be a UUID");
    check(metaData.format?.provider === "parquet", "metaData format must be parquet");
    check(metaData.configuration?.["delta.columnMapping.mode"] === "name", "column mapping mode must be name");
    let fields: DeltaField[] = [];
    try {
      fields = deltaFields(metaData);
    } catch {
      problems.push("schemaString is not JSON");
    }
    const max = Number(metaData.configuration?.["delta.columnMapping.maxColumnId"]);
    const ids = fields.map((f) => f.metadata?.["delta.columnMapping.id"]);
    const physical = fields.map((f) => f.metadata?.["delta.columnMapping.physicalName"]);
    check(ids.every((id) => Number.isSafeInteger(id) && id > 0 && id <= max), "a column mapping id is missing or above maxColumnId");
    check(new Set(ids).size === ids.length, "column mapping ids repeat");
    check(physical.every((p) => typeof p === "string" && p.length > 0) && new Set(physical).size === physical.length, "physical names are missing or repeat");
    partitionColumns = metaData.partitionColumns ?? [];
    check(partitionColumns.every((p) => fields.some((f) => f.name === p)), "a partition column is not in the schema");
  }
  const paths = new Set<string>();
  for (const add of of("add")) {
    const path = add.path;
    check(isSafeDeltaRelativePath(path), `add path ${String(path)} is not a relative path inside the table`);
    check(!paths.has(String(path)), `add path ${String(path)} repeats`);
    paths.add(String(path));
    const pv = add.partitionValues as Record<string, unknown> | undefined;
    check(pv !== undefined && Object.keys(pv).sort().join(",") === [...partitionColumns].sort().join(",") && Object.values(pv).every((v) => typeof v === "string"), `add ${String(path)} partition values do not match the partition columns`);
    check(Number.isSafeInteger(add.size) && (add.size as number) > 0, `add ${String(path)} size must be a positive integer`);
    check(Number.isSafeInteger(add.modificationTime), `add ${String(path)} modificationTime must be an integer`);
    check(add.dataChange === true, `add ${String(path)} must set dataChange`);
    let numRecords: unknown;
    try {
      numRecords = (JSON.parse(String(add.stats)) as { numRecords?: unknown }).numRecords;
    } catch {
      numRecords = undefined;
    }
    check(Number.isSafeInteger(numRecords) && (numRecords as number) >= 0, `add ${String(path)} stats need numRecords`);
  }
  return { ok: problems.length === 0, problems };
}
