// Apache Parquet for warehouse rows, with no dependencies: a writer (`encodeWarehouseParquet`) and a footer reader (`inspectParquetFooter`).
// Facts, from github.com/apache/parquet-format (Encodings.md, parquet.thrift) and the Thrift compact protocol spec:
//   File: "PAR1", column chunks, FileMetaData (Thrift compact), 4-byte little-endian footer length, "PAR1".
//   Each column chunk here is one DATA_PAGE (v1): repetition levels, then definition levels, each as a 4-byte length plus the RLE/bit-packed hybrid,
//   then PLAIN values (BYTE_ARRAY: 4-byte LE length + bytes; INT64: 8 bytes LE). With GZIP the whole page body is compressed.
//   A required column has no levels. A list column is the three-level LIST: optional group <name> (LIST) { repeated group list { required binary element (STRING) } }.
// Rows are sorted by insert_id first, so the same batch gives the same bytes in whatever order the worker sent it.
import { gzipSync } from "node:zlib";
import { batchToken, stripPii, WAREHOUSE_COLUMNS, WAREHOUSE_SCHEMA_VERSION } from "./common.ts";
import type { ColumnKind, WarehouseEventRow } from "./common.ts";

// ---------------------------------------------------------------------------------------------------------------------------------
// Columns

/** A column an open-table file carries: every `WAREHOUSE_COLUMNS` entry, then any added columns. */
export type OpenTableColumn = { readonly name: string; readonly kind: ColumnKind; readonly required?: boolean };

/** Names written into Parquet schemas, Iceberg and Delta schemas and Databricks SQL. Lower case, so every engine sees the same name. */
export const OPEN_TABLE_COLUMN_NAME = /^[a-z_][a-z0-9_]{0,127}$/;
const KINDS: ReadonlySet<ColumnKind> = new Set(["string", "int64", "timestamp", "string_array", "json"]);

/**
 * The warehouse columns plus checked added columns. An added column must have a safe new name that does not name identity data
 * (`email`, `ip`: the same list `stripPii` removes), a known kind, and be nullable: old rows have no value for it.
 */
export function openTableColumns(added: readonly OpenTableColumn[] = []): OpenTableColumn[] {
  const seen = new Set<string>(WAREHOUSE_COLUMNS.map((c) => c.name));
  for (const c of added) {
    if (!OPEN_TABLE_COLUMN_NAME.test(c.name)) throw new Error(`added column name ${JSON.stringify(c.name)} is not a lower-case identifier`);
    if (seen.has(c.name)) throw new Error(`column ${c.name} already exists`);
    if (!KINDS.has(c.kind)) throw new Error(`column ${c.name} has unknown kind ${String(c.kind)}`);
    if (c.required) throw new Error(`added column ${c.name} must be nullable`);
    if (Object.keys(stripPii({ [c.name]: 0 }) as object).length === 0) throw new Error(`added column ${c.name} names identity data`);
    seen.add(c.name);
  }
  return [...WAREHOUSE_COLUMNS, ...added.map((c) => ({ name: c.name, kind: c.kind, required: false }))];
}

/** Parquet `field_id`s by column name. For a list column `elementId` is the id of its `element` leaf (Iceberg's `element-id`). */
export type ParquetFieldIds = Readonly<Record<string, { readonly id: number; readonly elementId?: number }>>;

// ---------------------------------------------------------------------------------------------------------------------------------
// Thrift compact protocol

const T = { TRUE: 1, FALSE: 2, BYTE: 3, I16: 4, I32: 5, I64: 6, DOUBLE: 7, BINARY: 8, LIST: 9, SET: 10, MAP: 11, STRUCT: 12 } as const;

/** A Thrift value to write. A struct is its present fields in id order. */
type TValue =
  | { t: "i32"; v: number }
  | { t: "i64"; v: number }
  | { t: "i16"; v: number }
  | { t: "bool"; v: boolean }
  | { t: "bin"; v: Uint8Array | string }
  | { t: "list"; elem: "i32" | "bin" | "struct"; items: TValue[] }
  | { t: "struct"; fields: readonly (readonly [number, TValue | undefined])[] };

const i32 = (v: number): TValue => ({ t: "i32", v });
const i64 = (v: number): TValue => ({ t: "i64", v });
const bin = (v: Uint8Array | string): TValue => ({ t: "bin", v });
const struct = (...fields: (readonly [number, TValue | undefined])[]): TValue => ({ t: "struct", fields });
const list = (elem: "i32" | "bin" | "struct", items: TValue[]): TValue => ({ t: "list", elem, items });
const EMPTY = struct();

class ByteSink {
  private chunks: Uint8Array[] = [];
  length = 0;
  push(bytes: Uint8Array): void {
    this.chunks.push(bytes);
    this.length += bytes.byteLength;
  }
  byte(b: number): void {
    this.push(Uint8Array.of(b & 0xff));
  }
  varint(n: bigint): void {
    const out: number[] = [];
    let v = n;
    while (v >= 0x80n) {
      out.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    out.push(Number(v));
    this.push(Uint8Array.from(out));
  }
  bytes(): Buffer {
    return Buffer.concat(this.chunks, this.length);
  }
}

const zigzag = (n: number): bigint => {
  const b = BigInt(n);
  return b >= 0n ? b << 1n : ((-b) << 1n) - 1n;
};
const typeCode = (v: TValue): number => {
  switch (v.t) {
    case "i32": return T.I32;
    case "i64": return T.I64;
    case "i16": return T.I16;
    case "bool": return v.v ? T.TRUE : T.FALSE;
    case "bin": return T.BINARY;
    case "list": return T.LIST;
    case "struct": return T.STRUCT;
  }
};
const ELEM_CODE = { i32: T.I32, bin: T.BINARY, struct: T.STRUCT } as const;

function writeValue(out: ByteSink, v: TValue): void {
  switch (v.t) {
    case "i16":
    case "i32":
    case "i64":
      out.varint(zigzag(v.v));
      return;
    case "bool":
      out.byte(v.v ? T.TRUE : T.FALSE);
      return;
    case "bin": {
      const b = typeof v.v === "string" ? Buffer.from(v.v, "utf8") : v.v;
      out.varint(BigInt(b.byteLength));
      out.push(b);
      return;
    }
    case "list":
      if (v.items.length < 15) out.byte((v.items.length << 4) | ELEM_CODE[v.elem]);
      else {
        out.byte(0xf0 | ELEM_CODE[v.elem]);
        out.varint(BigInt(v.items.length));
      }
      for (const item of v.items) writeValue(out, item);
      return;
    case "struct": {
      let last = 0;
      for (const [id, field] of v.fields) {
        if (field === undefined) continue;
        const delta = id - last;
        if (delta > 0 && delta <= 15) out.byte((delta << 4) | typeCode(field));
        else {
          out.byte(typeCode(field));
          out.varint(zigzag(id));
        }
        // A bool field's value is its type code: nothing follows.
        if (field.t !== "bool") writeValue(out, field);
        last = id;
      }
      out.byte(0);
      return;
    }
  }
}

const thrift = (v: TValue): Buffer => {
  const out = new ByteSink();
  writeValue(out, v);
  return out.bytes();
};

/** A decoded Thrift value. Structs decode to a map from field id, so unknown fields are kept and ignored. */
type TDecoded = number | bigint | boolean | Uint8Array | TDecoded[] | TStruct;
type TStruct = Map<number, TDecoded>;

class ThriftReader {
  pos = 0;
  private readonly buf: Uint8Array;
  constructor(buf: Uint8Array) {
    this.buf = buf;
  }
  private byte(): number {
    if (this.pos >= this.buf.byteLength) throw new Error("Parquet footer ends mid-structure");
    return this.buf[this.pos++]!;
  }
  private varint(): bigint {
    let result = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const b = this.byte();
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
    }
    throw new Error("Parquet footer has a varint longer than 10 bytes");
  }
  private zigzag(): bigint {
    const v = this.varint();
    return (v & 1n) === 0n ? v >> 1n : -((v + 1n) >> 1n);
  }
  private readCollectionValue(type: number, depth: number): TDecoded {
    if (type === T.TRUE || type === T.FALSE) {
      if (depth > 32) throw new Error("Parquet footer nests deeper than 32 levels");
      return this.byte() === T.TRUE;
    }
    return this.value(type, depth);
  }
  private value(type: number, depth: number): TDecoded {
    if (depth > 32) throw new Error("Parquet footer nests deeper than 32 levels");
    switch (type) {
      case T.TRUE: return true;
      case T.FALSE: return false;
      case T.BYTE: return (this.byte() << 24) >> 24;
      case T.I16:
      case T.I32: return Number(this.zigzag());
      case T.I64: {
        const v = this.zigzag();
        return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
      }
      case T.DOUBLE: {
        const end = this.pos + 8;
        if (end > this.buf.byteLength) throw new Error("Parquet footer ends mid-double");
        const v = Buffer.from(this.buf.buffer, this.buf.byteOffset + this.pos, 8).readDoubleLE(0);
        this.pos = end;
        return v;
      }
      case T.BINARY: {
        const len = Number(this.varint());
        if (!Number.isSafeInteger(len) || len > this.buf.byteLength - this.pos) throw new Error("Parquet footer binary runs past the footer");
        const end = this.pos + len;
        const v = this.buf.subarray(this.pos, end);
        this.pos = end;
        return v;
      }
      case T.LIST:
      case T.SET: {
        const head = this.byte();
        const size = head >> 4 === 15 ? Number(this.varint()) : head >> 4;
        const elem = head & 0x0f;
        if (!Number.isSafeInteger(size) || size > this.buf.byteLength - this.pos) {
          throw new Error("Parquet footer collection exceeds remaining bytes");
        }
        const items: TDecoded[] = [];
        for (let i = 0; i < size; i++) items.push(this.readCollectionValue(elem, depth + 1));
        return items;
      }
      case T.MAP: {
        const size = Number(this.varint());
        if (size === 0) return [];
        const kinds = this.byte();
        if (!Number.isSafeInteger(size) || size * 2 > this.buf.byteLength - this.pos) {
          throw new Error("Parquet footer map exceeds remaining bytes");
        }
        const items: TDecoded[] = [];
        for (let i = 0; i < size; i++) {
          items.push([this.readCollectionValue(kinds >> 4, depth + 1), this.readCollectionValue(kinds & 0x0f, depth + 1)]);
        }
        return items;
      }
      case T.STRUCT: return this.struct(depth + 1);
      default: throw new Error(`Parquet footer has unknown Thrift type ${type}`);
    }
  }
  struct(depth = 0): TStruct {
    const fields: TStruct = new Map();
    let last = 0;
    for (;;) {
      const head = this.byte();
      if (head === 0) return fields;
      const type = head & 0x0f;
      const delta = head >> 4;
      const id = delta === 0 ? Number(this.zigzag()) : last + delta;
      fields.set(id, this.value(type, depth));
      last = id;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Parquet enums (parquet.thrift)

const PHYSICAL = { BOOLEAN: 0, INT32: 1, INT64: 2, INT96: 3, FLOAT: 4, DOUBLE: 5, BYTE_ARRAY: 6, FIXED_LEN_BYTE_ARRAY: 7 } as const;
const REPETITION = { REQUIRED: 0, OPTIONAL: 1, REPEATED: 2 } as const;
const CONVERTED = { UTF8: 0, LIST: 3, TIMESTAMP_MILLIS: 9, TIMESTAMP_MICROS: 10, JSON: 19 } as const;
const ENCODING = { PLAIN: 0, RLE: 3 } as const;
const CODEC = { UNCOMPRESSED: 0, GZIP: 2 } as const;
const PAGE_DATA = 0;

export type ParquetCompression = keyof typeof CODEC;
type PhysicalName = keyof typeof PHYSICAL;
type RepetitionName = keyof typeof REPETITION;

const nameOf = <K extends string>(table: Readonly<Record<K, number>>, code: unknown): K | `UNKNOWN(${string})` =>
  (Object.keys(table) as K[]).find((k) => table[k] === code) ?? `UNKNOWN(${String(code)})`;

const LOGICAL_IDS: Readonly<Record<number, string>> = { 1: "STRING", 2: "MAP", 3: "LIST", 4: "ENUM", 5: "DECIMAL", 6: "DATE", 7: "TIME", 8: "TIMESTAMP", 10: "INTEGER", 11: "UNKNOWN", 12: "JSON", 13: "BSON", 14: "UUID" };

// ---------------------------------------------------------------------------------------------------------------------------------
// Levels and values

/** The RLE/bit-packed hybrid. A run of eight or more equal levels is an RLE run; everything else goes out in bit-packed groups of eight. */
export function encodeLevels(levels: readonly number[], bitWidth: number): Buffer {
  const out = new ByteSink();
  const byteWidth = Math.ceil(bitWidth / 8);
  const runAt = (i: number): number => {
    let r = 1;
    while (i + r < levels.length && levels[i + r] === levels[i]) r++;
    return r;
  };
  let i = 0;
  while (i < levels.length) {
    const run = runAt(i);
    if (run >= 8) {
      out.varint(BigInt(run) << 1n);
      for (let b = 0; b < byteWidth; b++) out.byte(levels[i]! >> (8 * b));
      i += run;
      continue;
    }
    const start = i;
    let groups = 0;
    while (i < levels.length && (groups === 0 || runAt(i) < 8)) {
      i = Math.min(i + 8, levels.length);
      groups++;
    }
    out.varint((BigInt(groups) << 1n) | 1n);
    const packed = new Uint8Array(groups * bitWidth);
    for (let k = 0; k < groups * 8; k++) {
      const v = start + k < i ? levels[start + k]! : 0;
      for (let bit = 0; bit < bitWidth; bit++) if ((v >> bit) & 1) packed[(k * bitWidth + bit) >> 3]! |= 1 << ((k * bitWidth + bit) & 7);
    }
    out.push(packed);
  }
  return out.bytes();
}

const withLength = (body: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.byteLength, 0);
  return Buffer.concat([len, body]);
};

const bitWidthOf = (maxLevel: number): number => (maxLevel === 0 ? 0 : 32 - Math.clz32(maxLevel));

type Leaf = {
  column: OpenTableColumn;
  /** `path_in_schema`: the column name, or name/list/element for a list. */
  path: string[];
  physical: PhysicalName;
  maxDef: number;
  maxRep: number;
};

const leafOf = (c: OpenTableColumn): Leaf => {
  if (c.kind === "string_array") return { column: c, path: [c.name, "list", "element"], physical: "BYTE_ARRAY", maxDef: c.required ? 1 : 2, maxRep: 1 };
  const physical = c.kind === "int64" || c.kind === "timestamp" ? "INT64" : "BYTE_ARRAY";
  return { column: c, path: [c.name], physical, maxDef: c.required ? 0 : 1, maxRep: 0 };
};

/** One row's value for a leaf, as plain bytes (no length prefix): the form stats keep. Throws on a value that does not fit the column. */
function plainOf(leaf: Leaf, value: unknown): Buffer {
  const { name, kind } = leaf.column;
  if (kind === "int64" || kind === "timestamp") {
    let rawInt: bigint;
    if (kind === "timestamp") {
      const ms = typeof value === "string" ? Date.parse(value) : Number.NaN;
      if (!Number.isSafeInteger(ms)) throw new TypeError(`column ${name} needs an RFC 3339 timestamp`);
      // Iceberg v2 `timestamptz` requires Parquet INT64 TIMESTAMP(isAdjustedToUTC=true, MICROS).
      rawInt = BigInt(ms) * 1000n;
    } else {
      if (!Number.isSafeInteger(value)) throw new TypeError(`column ${name} needs a safe integer`);
      rawInt = BigInt(value as number);
    }
    const b = Buffer.alloc(8);
    b.writeBigInt64LE(rawInt, 0);
    return b;
  }
  if (typeof value !== "string") throw new TypeError(`column ${name} needs a string`);
  return Buffer.from(value, "utf8");
}

const EMBEDDED_EMAIL = /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/;
/** High-cardinality / URL / commerce columns whose raw min/max values are omitted from Parquet footer statistics. */
const OMIT_FOOTER_MIN_MAX: ReadonlySet<string> = new Set([
  "order_id", "page_url", "page_path", "referrer", "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
]);

function hasEmbeddedEmail(value: unknown): boolean {
  if (typeof value === "string") return EMBEDDED_EMAIL.test(value);
  if (Array.isArray(value)) return value.some(hasEmbeddedEmail);
  if (value && typeof value === "object") return Object.values(value).some(hasEmbeddedEmail);
  return false;
}

type Chunk = { leaf: Leaf; numValues: number; nullCount: number; min?: Buffer; max?: Buffer; page: Buffer; uncompressedBody: number; compressedBody: number };

/** Signed compare for INT64, unsigned bytewise for strings: the Parquet type-defined orders. */
const compare = (leaf: Leaf, a: Buffer, b: Buffer): number => (leaf.physical === "INT64" ? Number(a.readBigInt64LE(0) - b.readBigInt64LE(0)) : Buffer.compare(a, b));

function encodeChunk(leaf: Leaf, rows: readonly Record<string, unknown>[], codec: ParquetCompression, isAdded: boolean): Chunk {
  const reps: number[] = [];
  const defs: number[] = [];
  const values: Buffer[] = [];
  let min: Buffer | undefined;
  let max: Buffer | undefined;
  const omitStats = leaf.column.kind === "json"
    || OMIT_FOOTER_MIN_MAX.has(leaf.column.name)
    || (isAdded && (leaf.column.kind === "string" || leaf.column.kind === "string_array"));
  const take = (v: unknown) => {
    if (isAdded && typeof v === "string") {
      if (EMBEDDED_EMAIL.test(v)) throw new TypeError(`column ${leaf.column.name} holds an email-shaped value`);
      if (leaf.column.kind === "json") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(v);
        } catch {
          throw new TypeError(`column ${leaf.column.name} needs valid JSON`);
        }
        if (hasEmbeddedEmail(parsed)) throw new TypeError(`column ${leaf.column.name} holds an email-shaped value`);
        if (JSON.stringify(stripPii(parsed)) !== JSON.stringify(parsed)) throw new TypeError(`column ${leaf.column.name} holds identity data`);
      }
    }
    const plain = plainOf(leaf, v);
    values.push(plain);
    if (!omitStats) {
      if (!min || compare(leaf, plain, min) < 0) min = plain;
      if (!max || compare(leaf, plain, max) > 0) max = plain;
    }
  };
  for (const row of rows) {
    const v = row[leaf.column.name];
    if (leaf.maxRep === 1) {
      if (v === null || v === undefined) {
        if (leaf.column.required) throw new TypeError(`column ${leaf.column.name} is required`);
        reps.push(0);
        defs.push(0);
        continue;
      }
      if (!Array.isArray(v)) throw new TypeError(`column ${leaf.column.name} needs an array of strings`);
      if (v.length === 0) {
        reps.push(0);
        defs.push(leaf.maxDef - 1);
        continue;
      }
      v.forEach((item, k) => {
        reps.push(k === 0 ? 0 : 1);
        defs.push(leaf.maxDef);
        take(item);
      });
      continue;
    }
    if (v === null || v === undefined) {
      if (leaf.maxDef === 0) throw new TypeError(`column ${leaf.column.name} is required`);
      defs.push(0);
      continue;
    }
    if (leaf.maxDef > 0) defs.push(1);
    take(v);
  }
  const parts: Buffer[] = [];
  if (leaf.maxRep > 0) parts.push(withLength(encodeLevels(reps, bitWidthOf(leaf.maxRep))));
  if (leaf.maxDef > 0) parts.push(withLength(encodeLevels(defs, bitWidthOf(leaf.maxDef))));
  for (const v of values) parts.push(leaf.physical === "BYTE_ARRAY" ? withLength(v) : v);
  const raw = Buffer.concat(parts);
  const body = codec === "GZIP" ? gzipSync(raw) : raw;
  const numValues = Math.max(defs.length, values.length);
  // Leaf slots with no value: null rows, and empty lists.
  const nullCount = numValues - values.length;
  const header = thrift(struct(
    [1, i32(PAGE_DATA)],
    [2, i32(raw.byteLength)],
    [3, i32(body.byteLength)],
    [5, struct([1, i32(numValues)], [2, i32(ENCODING.PLAIN)], [3, i32(ENCODING.RLE)], [4, i32(ENCODING.RLE)])],
  ));
  return {
    leaf, numValues, nullCount, min, max,
    page: Buffer.concat([header, body]),
    uncompressedBody: header.byteLength + raw.byteLength,
    compressedBody: header.byteLength + body.byteLength,
  };
}

const statistics = (c: Chunk): TValue =>
  struct([3, i64(c.nullCount)], [5, c.max ? bin(c.max) : undefined], [6, c.min ? bin(c.min) : undefined]);

function schemaElements(columns: readonly OpenTableColumn[], fieldIds: ParquetFieldIds | undefined): TValue[] {
  const out: TValue[] = [struct([4, bin("schema")], [5, i32(columns.length)])];
  for (const c of columns) {
    const ids = fieldIds?.[c.name];
    const repetition = i32(c.required ? REPETITION.REQUIRED : REPETITION.OPTIONAL);
    const fieldId = ids ? i32(ids.id) : undefined;
    switch (c.kind) {
      case "string":
        out.push(struct([1, i32(PHYSICAL.BYTE_ARRAY)], [3, repetition], [4, bin(c.name)], [6, i32(CONVERTED.UTF8)], [9, fieldId], [10, struct([1, EMPTY])]));
        break;
      case "json":
        out.push(struct([1, i32(PHYSICAL.BYTE_ARRAY)], [3, repetition], [4, bin(c.name)], [6, i32(CONVERTED.JSON)], [9, fieldId], [10, struct([12, EMPTY])]));
        break;
      case "int64":
        out.push(struct([1, i32(PHYSICAL.INT64)], [3, repetition], [4, bin(c.name)], [9, fieldId]));
        break;
      case "timestamp":
        // TimestampType { isAdjustedToUTC: true, unit: MICROS } (Iceberg v2 timestamptz spec)
        out.push(struct([1, i32(PHYSICAL.INT64)], [3, repetition], [4, bin(c.name)], [6, i32(CONVERTED.TIMESTAMP_MICROS)], [9, fieldId], [10, struct([8, struct([1, { t: "bool", v: true }], [2, struct([2, EMPTY])])])]));
        break;
      case "string_array":
        out.push(struct([3, repetition], [4, bin(c.name)], [5, i32(1)], [6, i32(CONVERTED.LIST)], [9, fieldId], [10, struct([3, EMPTY])]));
        out.push(struct([3, i32(REPETITION.REPEATED)], [4, bin("list")], [5, i32(1)]));
        out.push(struct([1, i32(PHYSICAL.BYTE_ARRAY)], [3, i32(REPETITION.REQUIRED)], [4, bin("element")], [6, i32(CONVERTED.UTF8)], [9, ids?.elementId === undefined ? undefined : i32(ids.elementId)], [10, struct([1, EMPTY])]));
        break;
    }
  }
  return out;
}

export const PARQUET_FORMAT = "archway.warehouse_parquet.v1";
const MAGIC = Buffer.from("PAR1", "ascii");

export type ParquetWriteOptions = {
  compression?: ParquetCompression;
  /** Columns added by schema evolution, after the warehouse columns. Rows carry their values under the same names; a missing value is null. */
  extraColumns?: readonly OpenTableColumn[];
  /** Iceberg (or Delta) field ids to stamp on the schema, so a catalog maps columns by id. */
  fieldIds?: ParquetFieldIds;
  /** Rows per row group. Default 65 536. */
  rowGroupRows?: number;
};

export type WarehouseParquetRow = WarehouseEventRow & Readonly<Record<string, unknown>>;

export type ParquetFile = { bytes: Buffer; batchToken: string; rows: number };

/** One Parquet file for a batch of warehouse rows. Throws on an empty batch or a value that does not fit its column. */
export function encodeWarehouseParquet(rows: readonly WarehouseParquetRow[], options: ParquetWriteOptions = {}): ParquetFile {
  if (rows.length === 0) throw new Error("a Parquet file needs at least one row");
  const codec = options.compression ?? "UNCOMPRESSED";
  if (!(codec in CODEC)) throw new Error(`unsupported compression ${String(codec)}`);
  const groupRows = options.rowGroupRows ?? 65_536;
  if (!Number.isSafeInteger(groupRows) || groupRows < 1) throw new Error("rowGroupRows must be a positive integer");
  const columns = openTableColumns(options.extraColumns);
  const added = new Set((options.extraColumns ?? []).map((c) => c.name));
  const leaves = columns.map(leafOf);
  const sorted = [...rows].sort((a, b) => (a.insert_id < b.insert_id ? -1 : a.insert_id > b.insert_id ? 1 : 0));
  const token = batchToken(sorted);

  const parts: Buffer[] = [MAGIC];
  let offset = MAGIC.byteLength;
  const rowGroups: TValue[] = [];
  for (let start = 0; start < sorted.length; start += groupRows) {
    const group = sorted.slice(start, start + groupRows);
    const groupOffset = offset;
    const chunks: TValue[] = [];
    let totalBytes = 0;
    let totalCompressed = 0;
    for (const leaf of leaves) {
      const chunk = encodeChunk(leaf, group, codec, added.has(leaf.column.name));
      const meta = struct(
        [1, i32(PHYSICAL[leaf.physical])],
        [2, list("i32", (leaf.maxDef > 0 || leaf.maxRep > 0 ? [ENCODING.PLAIN, ENCODING.RLE] : [ENCODING.PLAIN]).map(i32))],
        [3, list("bin", leaf.path.map((p) => bin(p)))],
        [4, i32(CODEC[codec])],
        [5, i64(chunk.numValues)],
        [6, i64(chunk.uncompressedBody)],
        [7, i64(chunk.compressedBody)],
        [9, i64(offset)],
        [12, statistics(chunk)],
      );
      chunks.push(struct([2, i64(offset)], [3, meta]));
      parts.push(chunk.page);
      offset += chunk.page.byteLength;
      totalBytes += chunk.uncompressedBody;
      totalCompressed += chunk.compressedBody;
    }
    rowGroups.push(struct([1, list("struct", chunks)], [2, i64(totalBytes)], [3, i64(group.length)], [5, i64(groupOffset)], [6, i64(totalCompressed)], [7, { t: "i16", v: rowGroups.length }]));
  }
  const kv = (key: string, value: string) => struct([1, bin(key)], [2, bin(value)]);
  const footer = thrift(struct(
    [1, i32(1)],
    [2, list("struct", schemaElements(columns, options.fieldIds))],
    [3, i64(sorted.length)],
    [4, list("struct", rowGroups)],
    [5, list("struct", [kv("archway.format", PARQUET_FORMAT), kv("archway.schema_version", String(WAREHOUSE_SCHEMA_VERSION)), kv("archway.batch_token", token)])],
    [6, bin("archway-connections parquet-writer")],
    // ColumnOrder { TYPE_ORDER }: one per leaf, so readers trust min_value / max_value.
    [7, list("struct", leaves.map(() => struct([1, EMPTY])))],
  ));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(footer.byteLength, 0);
  parts.push(footer, len, MAGIC);
  return { bytes: Buffer.concat(parts), batchToken: token, rows: sorted.length };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Footer reader

export type ParquetSchemaColumn = {
  name: string;
  /** Absent on a group. */
  physicalType?: PhysicalName | `UNKNOWN(${string})`;
  repetition: RepetitionName | `UNKNOWN(${string})`;
  numChildren?: number;
  convertedType?: number;
  logicalType?: string;
  /** TIMESTAMP only. */
  timestamp?: { isAdjustedToUTC: boolean; unit: "MILLIS" | "MICROS" | "NANOS" };
  fieldId?: number;
};

export type ParquetColumnChunkInfo = {
  path: string[];
  physicalType: PhysicalName | `UNKNOWN(${string})`;
  codec: ParquetCompression | `UNKNOWN(${string})`;
  encodings: number[];
  numValues: number;
  totalUncompressedSize: number;
  totalCompressedSize: number;
  dataPageOffset: number;
  nullCount?: number;
  /** Plain-encoded bounds: 8 bytes LE for INT64, the raw bytes for BYTE_ARRAY. */
  min?: Buffer;
  max?: Buffer;
};

export type ParquetRowGroupInfo = { numRows: number; totalByteSize: number; columns: ParquetColumnChunkInfo[] };

export type ParquetFooter = {
  version: number;
  numRows: number;
  createdBy?: string;
  /** Every schema element after the root, in file order (a list column is its group, `list` and `element`). */
  columns: ParquetSchemaColumn[];
  rowGroups: ParquetRowGroupInfo[];
  keyValueMetadata: Record<string, string>;
  footerLength: number;
};

const num = (v: TDecoded | undefined): number | undefined => (typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : undefined);
const str = (v: TDecoded | undefined): string | undefined => (v instanceof Uint8Array ? Buffer.from(v).toString("utf8") : undefined);
const sub = (v: TDecoded | undefined): TStruct | undefined => (v instanceof Map ? v : undefined);
const arr = (v: TDecoded | undefined): TDecoded[] => (Array.isArray(v) ? v : []);
const need = <V>(v: V | undefined, what: string): V => {
  if (v === undefined) throw new Error(`Parquet footer is missing ${what}`);
  return v;
};

const MAX_PARQUET_FOOTER_BYTES = 64 * 1024 * 1024;

/** Reads the trailing length and magic, then decodes the Thrift FileMetaData. Throws on anything that is not a Parquet file. */
export function inspectParquetFooter(bytes: Uint8Array): ParquetFooter {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.byteLength < 12) throw new Error("too short to be a Parquet file");
  if (!buf.subarray(0, 4).equals(MAGIC)) throw new Error("missing leading PAR1 magic");
  if (!buf.subarray(buf.byteLength - 4).equals(MAGIC)) throw new Error("missing trailing PAR1 magic");
  const footerLength = buf.readUInt32LE(buf.byteLength - 8);
  if (footerLength > MAX_PARQUET_FOOTER_BYTES) throw new Error("Parquet footer length exceeds maximum size");
  const footerStart = buf.byteLength - 8 - footerLength;
  if (footerLength === 0 || footerStart < 4) throw new Error("footer length does not fit the file");
  const reader = new ThriftReader(buf.subarray(footerStart, buf.byteLength - 8));
  const meta = reader.struct();
  if (reader.pos !== footerLength) throw new Error("footer length does not match the FileMetaData");

  const schema = arr(meta.get(2)).map((e) => need(sub(e), "a schema element"));
  const columns: ParquetSchemaColumn[] = schema.slice(1).map((e) => {
    const logical = sub(e.get(10));
    const logicalId = logical ? [...logical.keys()][0] : undefined;
    const ts = logicalId === 8 ? sub(logical!.get(8)) : undefined;
    const unit = ts ? [...(sub(ts.get(2))?.keys() ?? [])][0] : undefined;
    const col: ParquetSchemaColumn = { name: need(str(e.get(4)), "a column name"), repetition: nameOf(REPETITION, num(e.get(3))) };
    if (e.has(1)) col.physicalType = nameOf(PHYSICAL, num(e.get(1)));
    if (e.has(5)) col.numChildren = num(e.get(5));
    if (e.has(6)) col.convertedType = num(e.get(6));
    if (logicalId !== undefined) col.logicalType = LOGICAL_IDS[logicalId] ?? `UNKNOWN(${logicalId})`;
    if (ts) col.timestamp = { isAdjustedToUTC: ts.get(1) === true, unit: unit === 1 ? "MILLIS" : unit === 2 ? "MICROS" : "NANOS" };
    if (e.has(9)) col.fieldId = num(e.get(9));
    return col;
  });
  const rowGroups: ParquetRowGroupInfo[] = arr(meta.get(4)).map((g) => {
    const group = need(sub(g), "a row group");
    return {
      numRows: need(num(group.get(3)), "row group num_rows"),
      totalByteSize: need(num(group.get(2)), "row group total_byte_size"),
      columns: arr(group.get(1)).map((c) => {
        const m = need(sub(need(sub(c), "a column chunk").get(3)), "column meta_data");
        const stats = sub(m.get(12));
        const info: ParquetColumnChunkInfo = {
          path: arr(m.get(3)).map((p) => need(str(p), "a path segment")),
          physicalType: nameOf(PHYSICAL, num(m.get(1))),
          codec: nameOf(CODEC, num(m.get(4))),
          encodings: arr(m.get(2)).map((x) => need(num(x), "an encoding")),
          numValues: need(num(m.get(5)), "num_values"),
          totalUncompressedSize: need(num(m.get(6)), "total_uncompressed_size"),
          totalCompressedSize: need(num(m.get(7)), "total_compressed_size"),
          dataPageOffset: need(num(m.get(9)), "data_page_offset"),
        };
        if (stats?.has(3)) info.nullCount = num(stats.get(3));
        const min = stats?.get(6) ?? stats?.get(2);
        const max = stats?.get(5) ?? stats?.get(1);
        if (min instanceof Uint8Array) info.min = Buffer.from(min);
        if (max instanceof Uint8Array) info.max = Buffer.from(max);
        return info;
      }),
    };
  });
  const keyValueMetadata: Record<string, string> = {};
  for (const kv of arr(meta.get(5))) {
    const s = need(sub(kv), "a key/value pair");
    keyValueMetadata[need(str(s.get(1)), "a metadata key")] = str(s.get(2)) ?? "";
  }
  return {
    version: need(num(meta.get(1)), "version"),
    numRows: need(num(meta.get(3)), "num_rows"),
    ...(meta.has(6) ? { createdBy: str(meta.get(6)) } : {}),
    columns, rowGroups, keyValueMetadata, footerLength,
  };
}
