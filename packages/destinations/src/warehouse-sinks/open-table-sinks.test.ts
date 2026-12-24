import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import type { DeliveryError, ItemOutcome, MappedItem } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import { batchToken, personKeyHash, verifyErasureReceipt, WAREHOUSE_COLUMNS } from "./common.ts";
import type { WarehouseErasureReceipt, WarehouseEventRow } from "./common.ts";
import {
  createDatabricksSinkAdapter, databricksErasureSql, databricksEventsTableDdl, databricksHostProblem, databricksMergeSql, databricksSchemaEvolutionSql,
  databricksSinkAdapter, databricksSinkConfig, databricksStatementsUrl, resolveDatabricksFetch, verifyDatabricksErasureReceipt,
} from "./databricks-sink.ts";
import type { DatabricksSinkConfig } from "./databricks-sink.ts";
import {
  buildDeltaCommitLog, buildIcebergSnapshotCommit, buildIcebergTableMetadata, deltaTableMetaData, evolveDeltaSchema, evolveIcebergSchema, icebergFieldIds,
  SchemaEvolutionError, verifyDeltaCommitLog, verifyIcebergCommit, verifyIcebergMetadata,
} from "./iceberg-catalog.ts";
import type { DeltaField, IcebergTableMetadata } from "./iceberg-catalog.ts";
import { encodeLevels, encodeWarehouseParquet, inspectParquetFooter } from "./parquet-writer.ts";
import type { OpenTableColumn, ParquetFooter, WarehouseParquetRow } from "./parquet-writer.ts";

const WORKSPACE = "0198a000-0000-7000-8000-000000000001";
const OTHER_WORKSPACE = "0198a000-0000-7000-8000-000000000002";
const NOW = new Date("2026-12-06T12:00:00.000Z");
const TABLE_UUID = "0198a000-1111-7000-8000-00000000abcd";
const LOCATION = "s3://acme-lake/warehouse/archway/events";
const EMAIL = "sarah.mason@example.com";
const PHONE = "+15005550006";
const RAW_PII = [EMAIL, encodeURIComponent(EMAIL), PHONE, "Sarah", "Mason", "Springfield", "203.0.113.9", "UniqueAgent", "cust_42", "cid_1", "sess_9", "gclid_secret_1", "tok_frag_123"];

function rowOf(raw: Record<string, unknown> = {}, workspace = WORKSPACE): WarehouseEventRow {
  const r = parseEvent({ event_id: "evt_ot_0001", event_name: "page_view", occurred_at: "2026-12-06T10:15:00Z", identity: { instance_id: "cid_1" }, ...raw }, { consent: { scope: "marketing" }, now: NOW });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  const m = databricksSinkAdapter.map({ ...r.event, tenant_id: workspace }, { config: CONFIG, testMode: false, now: NOW });
  assert.equal(m.kind, "item", m.kind === "skip" ? m.reason : "");
  if (m.kind !== "item") throw new Error("unreachable");
  return m.item as WarehouseEventRow;
}

const withPii = (eventId: string) => ({
  event_id: eventId, event_name: "purchase", source: "server", identity: { user_id: "cust_42", instance_id: "cid_1", session_id: "sess_9" },
  traits: { email: EMAIL, phone: PHONE, first_name: "Sarah", last_name: "Mason", city: "Springfield" },
  context: {
    ip: "203.0.113.9", user_agent: "Mozilla/5.0 (UniqueAgent 77)",
    page_url: `https://shop.example.com/thanks?email=${encodeURIComponent(EMAIL)}&utm_source=news&gclid=abc123#access_token=tok_frag_123`,
    click_ids: { gclid: "gclid_secret_1" },
  },
  properties: { order_id: "1234", currency: "USD", value_minor: 2998, email: EMAIL, note: EMAIL, items: [{ item_id: "1", quantity: 1, customer_email: EMAIL }] },
});

const sampleRows = (): WarehouseEventRow[] => [
  rowOf(withPii("evt_ot_0001")),
  rowOf({ event_id: "evt_ot_0002", occurred_at: "2026-12-06T10:59:59.999Z", context: { page_path: "/a" } }),
  rowOf({ event_id: "evt_ot_0003", identity: {}, properties: { tags: ["x", "y"] } }),
];

// ---------------------------------------------------------------------------------------------------------------------------------
// A small Parquet reader for the tests: page headers (Thrift compact, i32 and struct fields only), RLE/bit-packed levels, PLAIN values.

function readPageHeader(buf: Buffer, start: number): { end: number; fields: Map<number, number | Map<number, number>> } {
  let pos = start;
  const varint = () => {
    let r = 0n;
    for (let s = 0n; ; s += 7n) {
      const b = buf[pos++]!;
      r |= BigInt(b & 0x7f) << s;
      if (!(b & 0x80)) return r;
    }
  };
  const zz = () => { const v = varint(); return Number((v & 1n) === 0n ? v >> 1n : -((v + 1n) >> 1n)); };
  const struct = (): Map<number, number | Map<number, number>> => {
    const out = new Map<number, number | Map<number, number>>();
    let last = 0;
    for (;;) {
      const head = buf[pos++]!;
      if (head === 0) return out;
      const id = head >> 4 ? last + (head >> 4) : zz();
      last = id;
      if ((head & 0x0f) === 5) out.set(id, zz());
      else if ((head & 0x0f) === 12) out.set(id, struct() as Map<number, number>);
      else throw new Error(`unexpected page header field type ${head & 0x0f}`);
    }
  };
  const fields = struct();
  return { end: pos, fields };
}

function decodeLevels(buf: Buffer, bitWidth: number, count: number): number[] {
  const out: number[] = [];
  let pos = 0;
  while (out.length < count) {
    let header = 0n;
    for (let s = 0n; ; s += 7n) { const b = buf[pos++]!; header |= BigInt(b & 0x7f) << s; if (!(b & 0x80)) break; }
    if ((header & 1n) === 0n) {
      const run = Number(header >> 1n);
      let v = 0;
      for (let b = 0; b < Math.ceil(bitWidth / 8); b++) v |= buf[pos++]! << (8 * b);
      for (let k = 0; k < run; k++) out.push(v);
    } else {
      const n = Number(header >> 1n) * 8;
      for (let k = 0; k < n; k++) {
        let v = 0;
        for (let bit = 0; bit < bitWidth; bit++) { const at = k * bitWidth + bit; if ((buf[pos + (at >> 3)]! >> (at & 7)) & 1) v |= 1 << bit; }
        out.push(v);
      }
      pos += Number(header >> 1n) * bitWidth;
    }
  }
  return out.slice(0, count);
}

/** Every row's value for one top-level column, across all row groups, decoded from the data pages. */
function readColumn(bytes: Buffer, footer: ParquetFooter, name: string): unknown[] {
  const schema = footer.columns.find((c) => c.name === name)!;
  const isList = schema.convertedType === 3;
  const maxRep = isList ? 1 : 0;
  const maxDef = (schema.repetition === "OPTIONAL" ? 1 : 0) + (isList ? 1 : 0);
  const out: unknown[] = [];
  for (const group of footer.rowGroups) {
    const chunk = group.columns.find((c) => c.path[0] === name)!;
    const { end, fields } = readPageHeader(bytes, chunk.dataPageOffset);
    assert.equal(fields.get(1), 0, "DATA_PAGE");
    const compressed = bytes.subarray(end, end + (fields.get(3) as number));
    const body = chunk.codec === "GZIP" ? gunzipSync(compressed) : compressed;
    assert.equal(body.byteLength, fields.get(2), "uncompressed_page_size");
    const numValues = (fields.get(5) as Map<number, number>).get(1)!;
    assert.equal(numValues, chunk.numValues);
    let pos = 0;
    const levels = (max: number) => {
      if (max === 0) return Array<number>(numValues).fill(0);
      const len = body.readUInt32LE(pos);
      const v = decodeLevels(body.subarray(pos + 4, pos + 4 + len), 32 - Math.clz32(max), numValues);
      pos += 4 + len;
      return v;
    };
    const reps = levels(maxRep);
    const defs = levels(maxDef);
    const value = () => {
      if (chunk.physicalType === "INT64") {
        const raw = body.readBigInt64LE(pos);
        pos += 8;
        if (schema.logicalType === "TIMESTAMP") {
          const ms = schema.timestamp?.unit === "MICROS" ? Number(raw / 1000n) : Number(raw);
          return new Date(ms).toISOString();
        }
        return Number(raw);
      }
      const len = body.readUInt32LE(pos);
      const v = body.subarray(pos + 4, pos + 4 + len).toString("utf8");
      pos += 4 + len;
      return v;
    };
    for (let i = 0; i < numValues; i++) {
      if (!isList) { out.push(defs[i] === maxDef ? value() : null); continue; }
      if (reps[i] === 0) out.push(defs[i] === 0 && maxDef === 2 ? null : []);
      if (defs[i] === maxDef) (out.at(-1) as unknown[]).push(value());
    }
    assert.equal(pos, body.byteLength, "every byte of the page is read");
  }
  return out;
}

const byInsertId = <R extends { insert_id: string }>(rows: readonly R[]): R[] => [...rows].sort((a, b) => (a.insert_id < b.insert_id ? -1 : 1));

// ---------------------------------------------------------------------------------------------------------------------------------

describe("parquet writer: binary layout", () => {
  it("writes PAR1 at both ends with a little-endian footer length around a Thrift compact FileMetaData", () => {
    const rows = sampleRows();
    const { bytes, batchToken: token, rows: n } = encodeWarehouseParquet(rows);
    assert.equal(bytes.subarray(0, 4).toString("ascii"), "PAR1");
    assert.equal(bytes.subarray(-4).toString("ascii"), "PAR1");
    const footer = inspectParquetFooter(bytes);
    assert.equal(bytes.readUInt32LE(bytes.byteLength - 8), footer.footerLength);
    assert.equal(footer.version, 1);
    assert.equal(footer.numRows, 3);
    assert.equal(n, 3);
    assert.deepEqual(footer.keyValueMetadata, { "archway.format": "archway.warehouse_parquet.v1", "archway.schema_version": "1", "archway.batch_token": batchToken(rows) });
    assert.equal(token, batchToken(rows));
    assert.equal(footer.rowGroups.length, 1);
    assert.equal(footer.rowGroups[0]!.numRows, 3);
    assert.equal(footer.rowGroups[0]!.columns.length, WAREHOUSE_COLUMNS.length);
  });

  it("maps every warehouse column kind to its Parquet type, repetition and logical type", () => {
    const footer = inspectParquetFooter(encodeWarehouseParquet(sampleRows()).bytes);
    const col = (name: string) => footer.columns.find((c) => c.name === name)!;
    assert.deepEqual(col("insert_id"), { name: "insert_id", repetition: "REQUIRED", physicalType: "BYTE_ARRAY", convertedType: 0, logicalType: "STRING" });
    assert.deepEqual(col("user_hash"), { name: "user_hash", repetition: "OPTIONAL", physicalType: "BYTE_ARRAY", convertedType: 0, logicalType: "STRING" });
    assert.deepEqual(col("value_minor"), { name: "value_minor", repetition: "OPTIONAL", physicalType: "INT64" });
    assert.deepEqual(col("occurred_at"), { name: "occurred_at", repetition: "REQUIRED", physicalType: "INT64", convertedType: 10, logicalType: "TIMESTAMP", timestamp: { isAdjustedToUTC: true, unit: "MICROS" } });
    assert.deepEqual(col("properties_json"), { name: "properties_json", repetition: "REQUIRED", physicalType: "BYTE_ARRAY", convertedType: 19, logicalType: "JSON" });
    // The three-level LIST: optional group (LIST) { repeated group list { required binary element (STRING) } }.
    const i = footer.columns.findIndex((c) => c.name === "person_key_hashes");
    assert.deepEqual(footer.columns.slice(i, i + 3), [
      { name: "person_key_hashes", repetition: "OPTIONAL", numChildren: 1, convertedType: 3, logicalType: "LIST" },
      { name: "list", repetition: "REPEATED", numChildren: 1 },
      { name: "element", repetition: "REQUIRED", physicalType: "BYTE_ARRAY", convertedType: 0, logicalType: "STRING" },
    ]);
    assert.deepEqual(footer.rowGroups[0]!.columns.find((c) => c.path[0] === "person_key_hashes")!.path, ["person_key_hashes", "list", "element"]);
    assert.equal(footer.columns.length, WAREHOUSE_COLUMNS.length + 4, "two list columns add two elements each");
  });

  for (const compression of ["UNCOMPRESSED", "GZIP"] as const) {
    it(`round-trips every column value for value (${compression})`, () => {
      const rows = sampleRows();
      const { bytes } = encodeWarehouseParquet(rows, { compression });
      const footer = inspectParquetFooter(bytes);
      for (const c of footer.rowGroups[0]!.columns) assert.equal(c.codec, compression);
      const expected = byInsertId(rows);
      for (const c of WAREHOUSE_COLUMNS) assert.deepEqual(readColumn(bytes, footer, c.name), expected.map((r) => r[c.name]), c.name);
    });
  }

  it("keeps null counts and min/max statistics, and omits min/max for JSON and URL/order/UTM columns", () => {
    const rows = sampleRows();
    const footer = inspectParquetFooter(encodeWarehouseParquet(rows).bytes);
    const chunk = (name: string) => footer.rowGroups[0]!.columns.find((c) => c.path[0] === name)!;
    assert.equal(chunk("user_hash").nullCount, rows.filter((r) => r.user_hash === null).length);
    assert.equal(chunk("insert_id").nullCount, 0);
    const times = rows.map((r) => BigInt(Date.parse(r.occurred_at)) * 1000n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.equal(chunk("occurred_at").min!.readBigInt64LE(0), times[0]);
    assert.equal(chunk("occurred_at").max!.readBigInt64LE(0), times.at(-1));
    assert.equal(chunk("workspace_id").min!.toString(), WORKSPACE);
    assert.equal(chunk("workspace_id").max!.toString(), WORKSPACE);
    for (const omitted of ["properties_json", "order_id", "page_url", "referrer", "utm_source"] as const) {
      assert.equal(chunk(omitted).min, undefined, `${omitted} min omitted`);
      assert.equal(chunk(omitted).max, undefined, `${omitted} max omitted`);
    }
  });

  it("splits row groups, and round-trips nulls, empty lists and long level runs", () => {
    const base = rowOf({ event_id: "evt_ot_base" });
    const rows: WarehouseEventRow[] = Array.from({ length: 23 }, (_, i) => ({
      ...base,
      insert_id: `id_${String(i).padStart(3, "0")}`,
      user_hash: i % 3 === 0 ? null : `u${i}`,
      value_minor: i < 12 ? null : i * 100,
      person_key_hashes: i % 5 === 0 ? [] : Array.from({ length: i % 4 }, (_, k) => `pk_${i}_${k}`),
      click_id_types: i > 15 ? ["gclid"] : [],
    }));
    const { bytes } = encodeWarehouseParquet(rows, { rowGroupRows: 10, compression: "GZIP" });
    const footer = inspectParquetFooter(bytes);
    assert.deepEqual(footer.rowGroups.map((g) => g.numRows), [10, 10, 3]);
    for (const name of ["user_hash", "value_minor", "person_key_hashes", "click_id_types"] as const) assert.deepEqual(readColumn(bytes, footer, name), rows.map((r) => r[name]), name);
  });

  it("encodes levels as an RLE/bit-packed hybrid that decodes to the same levels", () => {
    const cases = [
      { levels: Array<number>(40).fill(1), bitWidth: 1 },
      { levels: [0, 1, 0, 1, 1, 0, 0, 1, 1, 1], bitWidth: 1 },
      { levels: [...Array<number>(9).fill(2), 0, 1, 2, ...Array<number>(20).fill(0), 1], bitWidth: 2 },
    ];
    for (const { levels, bitWidth } of cases) assert.deepEqual(decodeLevels(encodeLevels(levels, bitWidth), bitWidth, levels.length), levels);
    // Forty equal levels are one RLE run: a one-byte header (40 << 1) and one value byte.
    assert.deepEqual([...encodeLevels(Array<number>(40).fill(1), 1)], [80, 1]);
  });

  it("gives the same bytes for the same batch in any order", () => {
    const rows = sampleRows();
    for (const compression of ["UNCOMPRESSED", "GZIP"] as const) {
      assert.ok(encodeWarehouseParquet(rows, { compression }).bytes.equals(encodeWarehouseParquet([...rows].reverse(), { compression }).bytes));
    }
  });

  it("holds no raw identity data in rows or metadata", () => {
    const { bytes } = encodeWarehouseParquet(sampleRows());
    const text = bytes.toString("latin1");
    for (const v of RAW_PII) assert.ok(!text.includes(v), `raw value ${v.slice(0, 4)}... reached the file`);
  });
});

describe("parquet writer: added columns", () => {
  const extra: OpenTableColumn[] = [{ name: "ab_variant", kind: "string" }, { name: "ltv_minor", kind: "int64" }, { name: "segments", kind: "string_array" }];

  it("adds nullable columns after the warehouse columns; a row without a value stores null", () => {
    const rows: WarehouseParquetRow[] = [{ ...rowOf({ event_id: "evt_ot_x1" }), ab_variant: "B", ltv_minor: 12_000, segments: ["vip"] }, rowOf({ event_id: "evt_ot_x2" })];
    const { bytes } = encodeWarehouseParquet(rows, { extraColumns: extra, compression: "GZIP" });
    const footer = inspectParquetFooter(bytes);
    assert.deepEqual(footer.columns.filter((c) => ["ab_variant", "ltv_minor", "segments"].includes(c.name)).map((c) => [c.name, c.repetition]), [["ab_variant", "OPTIONAL"], ["ltv_minor", "OPTIONAL"], ["segments", "OPTIONAL"]]);
    const expected = byInsertId(rows);
    assert.deepEqual(readColumn(bytes, footer, "ab_variant"), expected.map((r) => r.ab_variant ?? null));
    assert.deepEqual(readColumn(bytes, footer, "ltv_minor"), expected.map((r) => r.ltv_minor ?? null));
    assert.deepEqual(readColumn(bytes, footer, "segments"), expected.map((r) => r.segments ?? null));
  });

  it("stamps Iceberg field ids on the schema, list elements included", () => {
    const metadata = buildIcebergTableMetadata({ tableUuid: TABLE_UUID, location: LOCATION, now: NOW, extraColumns: extra });
    const footer = inspectParquetFooter(encodeWarehouseParquet(sampleRows(), { extraColumns: extra, fieldIds: icebergFieldIds(metadata) }).bytes);
    const fields = metadata.schemas[0]!.fields;
    for (const f of fields) assert.equal(footer.columns.find((c) => c.name === f.name)!.fieldId, f.id, f.name);
    const segments = fields.find((f) => f.name === "segments")!;
    const at = footer.columns.findIndex((c) => c.name === "segments");
    assert.equal(footer.columns[at + 2]!.fieldId, typeof segments.type === "object" ? segments.type["element-id"] : -1);
  });

  it("refuses unsafe added columns and values that do not fit", () => {
    const rows = sampleRows();
    for (const bad of [
      [{ name: "Bad-Name", kind: "string" }], [{ name: "insert_id", kind: "string" }], [{ name: "x", kind: "string", required: true }],
      [{ name: "email", kind: "string" }], [{ name: "client_ip", kind: "string" }], [{ name: "x", kind: "decimal" }], [{ name: "x", kind: "string" }, { name: "x", kind: "int64" }],
    ] as OpenTableColumn[][]) assert.throws(() => encodeWarehouseParquet(rows, { extraColumns: bad }), JSON.stringify(bad));
    assert.throws(() => encodeWarehouseParquet([{ ...rows[0]!, ab_variant: EMAIL }], { extraColumns: extra }), /email-shaped/);
    assert.throws(() => encodeWarehouseParquet([{ ...rows[0]!, ab_variant: `contact ${EMAIL} now` }], { extraColumns: extra }), /email-shaped/);
    assert.throws(() => encodeWarehouseParquet([{ ...rows[0]!, segments: ["vip", `owner: ${EMAIL}`] }], { extraColumns: extra }), /email-shaped/);
    const jsonExtra: OpenTableColumn[] = [{ name: "extra_meta", kind: "json" }];
    assert.throws(() => encodeWarehouseParquet([{ ...rows[0]!, extra_meta: JSON.stringify({ note: `reach ${EMAIL}` }) }], { extraColumns: jsonExtra }), /email-shaped/);
    assert.throws(() => encodeWarehouseParquet([{ ...rows[0]!, extra_meta: `{"note":"sarah.mason\\u0040example.com"}` }], { extraColumns: jsonExtra }), /email-shaped/);
    assert.throws(() => encodeWarehouseParquet([{ ...rows[0]!, extra_meta: JSON.stringify({ phone: PHONE }) }], { extraColumns: jsonExtra }), /identity data/);
    assert.throws(() => encodeWarehouseParquet([{ ...rows[0]!, extra_meta: JSON.stringify({ nested: { first_name: "Sarah" } }) }], { extraColumns: jsonExtra }), /identity data/);
    assert.throws(() => encodeWarehouseParquet([{ ...rows[0]!, extra_meta: JSON.stringify([{ client_ip: "203.0.113.9" }]) }], { extraColumns: jsonExtra }), /identity data/);
    assert.throws(() => encodeWarehouseParquet([{ ...rows[0]!, extra_meta: "{not-json" }], { extraColumns: jsonExtra }), /valid JSON/);
    const cleanJsonBytes = encodeWarehouseParquet([{ ...rows[0]!, extra_meta: JSON.stringify({ tier: "gold", rank: 1 }) }], { extraColumns: jsonExtra }).bytes;
    const cleanJsonFooter = inspectParquetFooter(cleanJsonBytes);
    assert.deepEqual(readColumn(cleanJsonBytes, cleanJsonFooter, "extra_meta"), ['{"tier":"gold","rank":1}']);
    assert.throws(() => encodeWarehouseParquet([{ ...rows[0]!, ltv_minor: "12" }], { extraColumns: extra }), /safe integer/);
    assert.throws(() => encodeWarehouseParquet([{ ...rows[0]!, occurred_at: "yesterday" }]), /timestamp/);
    assert.throws(() => encodeWarehouseParquet([{ ...rows[0]!, insert_id: null } as unknown as WarehouseEventRow]), /required/);
    assert.throws(() => encodeWarehouseParquet([]), /at least one row/);
  });

  it("omits footer min/max statistics for added string columns while preserving null counts and int64 bounds", () => {
    const rows: WarehouseParquetRow[] = [
      { ...rowOf({ event_id: "evt_ot_s1" }), ab_variant: "cohort_alpha", ltv_minor: 5_000, segments: ["vip"] },
      { ...rowOf({ event_id: "evt_ot_s2" }), ab_variant: "cohort_zeta", ltv_minor: 15_000, segments: ["repeat"] },
      rowOf({ event_id: "evt_ot_s3" }),
    ];
    const footer = inspectParquetFooter(encodeWarehouseParquet(rows, { extraColumns: extra }).bytes);
    const chunk = (name: string) => footer.rowGroups[0]!.columns.find((c) => c.path[0] === name)!;
    assert.equal(chunk("ab_variant").min, undefined);
    assert.equal(chunk("ab_variant").max, undefined);
    assert.equal(chunk("ab_variant").nullCount, 1);
    assert.equal(chunk("segments").min, undefined);
    assert.equal(chunk("segments").max, undefined);
    assert.equal(chunk("ltv_minor").min!.readBigInt64LE(0), 5_000n);
    assert.equal(chunk("ltv_minor").max!.readBigInt64LE(0), 15_000n);
  });
});

describe("parquet footer reader", () => {
  it("refuses bytes that are not a Parquet file", () => {
    const good = encodeWarehouseParquet(sampleRows()).bytes;
    assert.throws(() => inspectParquetFooter(Buffer.from("PAR1PAR1")), /too short/);
    assert.throws(() => inspectParquetFooter(Buffer.concat([Buffer.from("XXXX"), good.subarray(4)])), /leading PAR1/);
    assert.throws(() => inspectParquetFooter(Buffer.concat([good.subarray(0, -4), Buffer.from("PAR2")])), /trailing PAR1/);
    const badLength = Buffer.from(good);
    badLength.writeUInt32LE(good.byteLength, good.byteLength - 8);
    assert.throws(() => inspectParquetFooter(badLength), /footer length/);
    const hugeLength = Buffer.from(good);
    hugeLength.writeUInt32LE(65 * 1024 * 1024, hugeLength.byteLength - 8);
    assert.throws(() => inspectParquetFooter(hugeLength), /footer length exceeds maximum size/);
    const shortLength = Buffer.from(good);
    shortLength.writeUInt32LE(good.readUInt32LE(good.byteLength - 8) - 10, good.byteLength - 8);
    assert.throws(() => inspectParquetFooter(shortLength));
  });

  it("rejects Thrift T.MAP and T.LIST size bombs immediately and round-trips valid boolean maps", () => {
    // 20-byte crafted Parquet buffer: PAR1 + (field 1 T.MAP, size=0x7fffffff, kinds=0x11 [TRUE->TRUE], stop=0) + len=8 + PAR1.
    const mapBombFooter = Buffer.from([0x1b, 0xff, 0xff, 0xff, 0xff, 0x07, 0x11, 0x00]);
    const mapBombLen = Buffer.alloc(4);
    mapBombLen.writeUInt32LE(mapBombFooter.byteLength, 0);
    const mapBomb = Buffer.concat([Buffer.from("PAR1"), mapBombFooter, mapBombLen, Buffer.from("PAR1")]);
    assert.equal(mapBomb.byteLength, 20);
    const started = performance.now();
    assert.throws(() => inspectParquetFooter(mapBomb), /map exceeds remaining bytes/);
    assert.ok(performance.now() - started < 500, "map bomb must fail immediately without allocating");

    // Crafted T.LIST size bomb: field 1 T.LIST (0x19), head=0xf1 (long list of T.TRUE), size=0x7fffffff, stop=0.
    const listBombFooter = Buffer.from([0x19, 0xf1, 0xff, 0xff, 0xff, 0xff, 0x07, 0x00]);
    const listBombLen = Buffer.alloc(4);
    listBombLen.writeUInt32LE(listBombFooter.byteLength, 0);
    const listBomb = Buffer.concat([Buffer.from("PAR1"), listBombFooter, listBombLen, Buffer.from("PAR1")]);
    assert.throws(() => inspectParquetFooter(listBomb), /collection exceeds remaining bytes/);

    // Valid boolean map (2 entries: true->false, false->true) + empty map (size 0) injected as unknown FileMetaData fields.
    const base = encodeWarehouseParquet(sampleRows()).bytes;
    const baseFooterLen = base.readUInt32LE(base.byteLength - 8);
    const baseFooterStart = base.byteLength - 8 - baseFooterLen;
    const prefix = base.subarray(0, baseFooterStart);
    const baseFooterBody = base.subarray(baseFooterStart, base.byteLength - 9); // strip trailing struct stop byte 0x00
    assert.equal(base[base.byteLength - 9], 0x00);
    // Field id 99 (delta=0, type=T.MAP=11 -> 0x0b, zigzag(99)=198 -> [0xc6, 0x01]), size=2, kinds=0x11, entries=[1,0, 0,1].
    // Field id 100 (delta=1, type=T.MAP=11 -> 0x1b), size=0.
    const boolMapFields = Buffer.from([0x0b, 0xc6, 0x01, 0x02, 0x11, 0x01, 0x00, 0x00, 0x01, 0x1b, 0x00, 0x00]);
    const newFooter = Buffer.concat([baseFooterBody, boolMapFields]);
    const newLen = Buffer.alloc(4);
    newLen.writeUInt32LE(newFooter.byteLength, 0);
    const withBoolMap = Buffer.concat([prefix, newFooter, newLen, Buffer.from("PAR1")]);
    const parsed = inspectParquetFooter(withBoolMap);
    assert.equal(parsed.numRows, 3);
    assert.equal(parsed.footerLength, newFooter.byteLength);

    // Truncating 1 value byte from the boolean map must fail (proving boolean map entries consume 1 byte each).
    const truncatedFields = Buffer.from([0x0b, 0xc6, 0x01, 0x02, 0x11, 0x01, 0x00, 0x00, 0x00]);
    const truncatedFooter = Buffer.concat([baseFooterBody, truncatedFields]);
    const truncLen = Buffer.alloc(4);
    truncLen.writeUInt32LE(truncatedFooter.byteLength, 0);
    const truncated = Buffer.concat([prefix, truncatedFooter, truncLen, Buffer.from("PAR1")]);
    assert.throws(() => inspectParquetFooter(truncated));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------

const icebergTable = () => buildIcebergTableMetadata({ tableUuid: TABLE_UUID, location: LOCATION, now: NOW });

describe("iceberg v2 metadata", () => {
  it("assigns field ids 1..35 in column order, then list element ids, and partitions by workspace_id, day and hour", () => {
    const m = icebergTable();
    assert.equal(m["format-version"], 2);
    const fields = m.schemas[0]!.fields;
    assert.deepEqual(fields.map((f) => f.id), WAREHOUSE_COLUMNS.map((_, i) => i + 1));
    assert.deepEqual(fields.map((f) => f.name), WAREHOUSE_COLUMNS.map((c) => c.name));
    assert.deepEqual(fields.find((f) => f.name === "person_key_hashes")!.type, { type: "list", "element-id": 36, element: "string", "element-required": true });
    assert.deepEqual(fields.find((f) => f.name === "click_id_types")!.type, { type: "list", "element-id": 37, element: "string", "element-required": true });
    assert.equal(m["last-column-id"], 37);
    assert.deepEqual(fields.find((f) => f.name === "occurred_at"), { id: 7, name: "occurred_at", required: true, type: "timestamptz" });
    assert.deepEqual(fields.find((f) => f.name === "value_minor"), { id: 31, name: "value_minor", required: false, type: "long" });
    assert.deepEqual(m["partition-specs"][0]!.fields, [
      { name: "workspace_id", transform: "identity", "source-id": 3, "field-id": 1000 },
      { name: "dt", transform: "day", "source-id": 7, "field-id": 1001 },
      { name: "hr", transform: "hour", "source-id": 7, "field-id": 1002 },
    ]);
    assert.deepEqual(verifyIcebergMetadata(m), { ok: true, problems: [] });
    assert.throws(() => buildIcebergTableMetadata({ tableUuid: "not-a-uuid", location: LOCATION, now: NOW }));
    assert.throws(() => buildIcebergTableMetadata({ tableUuid: TABLE_UUID, location: "http://evil.example/x", now: NOW }));
    for (const traversal of [
      "s3://bucket/tenant-a/../../tenant-b/events",
      "s3://bucket/..",
      "s3://bucket/.",
      "s3://bucket/./a",
      "abfss://container@account.dfs.core.windows.net/tenant-a/../tenant-b",
    ]) {
      assert.throws(() => buildIcebergTableMetadata({ tableUuid: TABLE_UUID, location: traversal, now: NOW }), traversal);
      assert.match(verifyIcebergMetadata({ ...m, location: traversal }).problems.join("; "), /location is not a plain object-store path/, traversal);
    }
    assert.equal(verifyIcebergMetadata(buildIcebergTableMetadata({ tableUuid: TABLE_UUID, location: "s3://bucket/v1.2/events..archive", now: NOW })).ok, true);
  });

  it("adds nullable columns with fresh ids, keeps the old schema, and is a no-op when run again", () => {
    const m = icebergTable();
    const desired = [...WAREHOUSE_COLUMNS, { name: "ab_variant", kind: "string" as const }, { name: "segments", kind: "string_array" as const }];
    const later = new Date(NOW.getTime() + 60_000);
    const next = evolveIcebergSchema(m, desired, later);
    assert.equal(next["current-schema-id"], 1);
    assert.equal(next.schemas.length, 2);
    assert.deepEqual(next.schemas[0], m.schemas[0]);
    assert.deepEqual(next.schemas[1]!.fields.slice(-2), [
      { id: 38, name: "ab_variant", required: false, type: "string" },
      { id: 39, name: "segments", required: false, type: { type: "list", "element-id": 40, element: "string", "element-required": true } },
    ]);
    assert.equal(next["last-column-id"], 40);
    assert.equal(next["last-updated-ms"], later.getTime());
    assert.deepEqual(verifyIcebergMetadata(next), { ok: true, problems: [] });
    assert.equal(evolveIcebergSchema(next, desired, later), next, "nothing new: the same metadata");
    assert.equal(evolveIcebergSchema(next, desired.map((c) => ({ ...c, id: next.schemas[1]!.fields.find((f) => f.name === c.name)!.id })), later), next, "matching ids are accepted");
    assert.deepEqual(icebergFieldIds(next).segments, { id: 39, elementId: 40 });
  });

  it("refuses drops, renames, id reuse, type changes, nullability changes and required additions, changing nothing", () => {
    const m = evolveIcebergSchema(icebergTable(), [...WAREHOUSE_COLUMNS, { name: "ab_variant", kind: "string" }], NOW);
    const before = JSON.stringify(m);
    const base = [...WAREHOUSE_COLUMNS, { name: "ab_variant", kind: "string" as const }];
    const refused: [string, OpenTableColumn[] | (OpenTableColumn & { id?: number })[], RegExp][] = [
      ["drop a warehouse column", base.filter((c) => c.name !== "page_url"), /dropping column page_url/],
      ["drop an added column", [...WAREHOUSE_COLUMNS], /dropping column ab_variant/],
      ["rename by reusing an id", [...WAREHOUSE_COLUMNS, { name: "variant", kind: "string", id: 38 }], /field id 38 belongs to ab_variant/],
      ["rename an existing column by id", base.map((c) => (c.name === "locale" ? { ...c, name: "language", id: 22 } : c)), /field id 22 belongs to locale/],
      ["invent an id", [...base, { name: "fresh", kind: "string", id: 99 }], /field id 99 is not in the schema/],
      ["change a type", base.map((c) => (c.name === "value_minor" ? { ...c, kind: "string" as const } : c)), /changing value_minor from long to string/],
      ["string to list", base.map((c) => (c.name === "ab_variant" ? { ...c, kind: "string_array" as const } : c)), /changing ab_variant from string to list<string>/],
      ["tighten nullability", base.map((c) => (c.name === "ab_variant" ? { ...c, required: true } : c)), /from nullable to required/],
      ["add a required column", [...base, { name: "must", kind: "string", required: true }], /must be nullable/],
      ["add an identity column", [...base, { name: "email", kind: "string" }], /names identity data/],
      ["list a column twice", [...base, { name: "ab_variant", kind: "string" }], /listed twice/],
    ];
    for (const [what, desired, message] of refused) {
      assert.throws(() => evolveIcebergSchema(m, desired, NOW), (e: unknown) => e instanceof SchemaEvolutionError && message.test(e.message), what);
    }
    assert.equal(JSON.stringify(m), before);
  });

  it("finds broken metadata: repeated or out-of-range ids, an id renamed across schemas, missing parents and refs", () => {
    const m = evolveIcebergSchema(icebergTable(), [...WAREHOUSE_COLUMNS, { name: "ab_variant", kind: "string" }], NOW);
    const broken = (mutate: (x: IcebergTableMetadata) => void) => {
      const copy = JSON.parse(JSON.stringify(m)) as IcebergTableMetadata;
      mutate(copy);
      return verifyIcebergMetadata(copy).problems.join("; ");
    };
    assert.match(broken((x) => { x.schemas[1]!.fields[1]!.id = 1; }), /field id 1 repeats/);
    assert.match(broken((x) => { x["last-column-id"] = 30; }), /outside 1\.\.last-column-id/);
    assert.match(broken((x) => { x.schemas[1]!.fields[4]!.name = "renamed"; }), /field id 5 is event_name in one schema and renamed in another/);
    assert.match(broken((x) => { x["current-schema-id"] = 7; }), /current-schema-id names no schema/);
    assert.match(broken((x) => { x["format-version"] = 1 as 2; }), /format-version must be 2/);
    assert.match(broken((x) => { x["partition-specs"][0]!.fields[0]!["source-id"] = 17; }), /no primitive source column/);
    assert.match(broken((x) => { x["current-snapshot-id"] = 5; }), /current-snapshot-id names no snapshot/);
  });
});

describe("iceberg snapshot commits", () => {
  const fileFor = (rows: WarehouseEventRow[], m: IcebergTableMetadata) => encodeWarehouseParquet(rows, { compression: "GZIP", fieldIds: icebergFieldIds(m) }).bytes;

  it("takes record count, size, format, partition values and null counts from the real Parquet footer", () => {
    const m = icebergTable();
    const rows = sampleRows();
    const bytes = fileFor(rows, m);
    const commit = buildIcebergSnapshotCommit(m, { dataFiles: [{ bytes }], now: NOW });
    assert.equal(commit.already_committed, false);
    const [file] = commit.data_files;
    assert.equal(file!["file-format"], "PARQUET");
    assert.equal(file!["record-count"], 3);
    assert.equal(file!["file-size-in-bytes"], bytes.byteLength);
    const hour = Math.floor(Date.parse("2026-12-06T10:00:00Z") / 3_600_000);
    assert.deepEqual(file!.partition, { workspace_id: WORKSPACE, dt: Math.floor(hour / 24), hr: hour });
    assert.equal(file!["file-path"], `${LOCATION}/data/workspace_id=${WORKSPACE}/dt=2026-12-06/hr=10/${batchToken(rows)}.parquet`);
    assert.equal(file!["null-value-counts"]["14"], rows.filter((r) => r.user_hash === null).length, "user_hash is field 14");
    assert.equal(file!["value-counts"]["1"], 3);
    assert.equal(file!["value-counts"]["36"], rows.reduce((n, r) => n + Math.max(1, r.person_key_hashes.length), 0), "list values count by element id");
    assert.equal(commit.snapshot["sequence-number"], 1);
    assert.equal(commit.snapshot.summary["added-records"], "3");
    assert.equal(commit.snapshot.summary["total-records"], "3");
    assert.equal(commit.metadata["current-snapshot-id"], commit.snapshot["snapshot-id"]);
    assert.ok(Number.isSafeInteger(commit.snapshot["snapshot-id"]) && commit.snapshot["snapshot-id"] > 0);
    assert.deepEqual(verifyIcebergCommit(commit), { ok: true, problems: [] });
    assert.equal(commit.commit_sha256, buildIcebergSnapshotCommit(m, { dataFiles: [{ bytes }], now: NOW }).commit_sha256, "the same files build the same commit");
  });

  it("is idempotent: committing the same files again returns the existing snapshot; a new batch chains onto it", () => {
    const m0 = icebergTable();
    const first = buildIcebergSnapshotCommit(m0, { dataFiles: [{ bytes: fileFor(sampleRows(), m0) }], now: NOW });
    const again = buildIcebergSnapshotCommit(first.metadata, { dataFiles: [{ bytes: fileFor(sampleRows(), m0) }], now: new Date(NOW.getTime() + 1000) });
    assert.equal(again.already_committed, true);
    assert.equal(again.metadata, first.metadata);
    assert.deepEqual(again.snapshot, first.snapshot);
    const second = buildIcebergSnapshotCommit(first.metadata, { dataFiles: [{ bytes: fileFor([rowOf({ event_id: "evt_ot_0009" })], m0) }], now: new Date(NOW.getTime() + 2000) });
    assert.equal(second.snapshot["parent-snapshot-id"], first.snapshot["snapshot-id"]);
    assert.equal(second.snapshot["sequence-number"], 2);
    assert.equal(second.snapshot.summary["total-records"], "4");
    assert.equal(second.metadata.snapshots.length, 2);
    assert.deepEqual(verifyIcebergCommit(second), { ok: true, problems: [] });
  });

  it("refuses files that span partitions, foreign files and repeats; a tampered commit fails verification", () => {
    const m = icebergTable();
    const twoHours = encodeWarehouseParquet([rowOf({ event_id: "evt_ot_a0001" }), rowOf({ event_id: "evt_ot_a0002", occurred_at: "2026-12-06T11:00:00Z" })]).bytes;
    assert.throws(() => buildIcebergSnapshotCommit(m, { dataFiles: [{ bytes: twoHours }], now: NOW }), /more than one hour/);
    const twoWorkspaces = encodeWarehouseParquet([rowOf({ event_id: "evt_ot_b0001" }), rowOf({ event_id: "evt_ot_b0002" }, OTHER_WORKSPACE)]).bytes;
    assert.throws(() => buildIcebergSnapshotCommit(m, { dataFiles: [{ bytes: twoWorkspaces }], now: NOW }), /more than one workspace/);
    const bytes = encodeWarehouseParquet(sampleRows()).bytes;
    assert.throws(() => buildIcebergSnapshotCommit(m, { dataFiles: [{ bytes }, { bytes }], now: NOW }), /listed twice/);
    assert.throws(() => buildIcebergSnapshotCommit(m, { dataFiles: [{ bytes: Buffer.from("not parquet at all") }], now: NOW }));
    const withExtra = encodeWarehouseParquet(sampleRows(), { extraColumns: [{ name: "ab_variant", kind: "string" }] }).bytes;
    assert.throws(() => buildIcebergSnapshotCommit(m, { dataFiles: [{ bytes: withExtra }], now: NOW }), /ab_variant is not in the table schema/);
    const commit = buildIcebergSnapshotCommit(m, { dataFiles: [{ bytes }], now: NOW });
    const tampered = { ...commit, data_files: commit.data_files.map((f) => ({ ...f, "record-count": 300 })) };
    assert.equal(verifyIcebergCommit(tampered).ok, false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------

const TABLE_ID = "0198a000-2222-7000-8000-00000000beef";
const fieldsOf = (schemaString: string) => (JSON.parse(schemaString) as { fields: DeltaField[] }).fields;

describe("delta lake commit log", () => {
  it("writes version 0 as commitInfo, protocol 2/5, metaData with name column mapping, then one add per Parquet file", () => {
    const meta = deltaTableMetaData({ tableId: TABLE_ID, now: NOW });
    const rows = sampleRows();
    const bytes = encodeWarehouseParquet(rows, { compression: "GZIP" }).bytes;
    const commit = buildDeltaCommitLog({ version: 0, metaData: meta, dataFiles: [{ bytes }], now: NOW });
    assert.equal(commit.path, "_delta_log/00000000000000000000.json");
    const lines = commit.text.trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, Record<string, unknown>>);
    assert.deepEqual(lines.map((l) => Object.keys(l)[0]), ["commitInfo", "protocol", "metaData", "add"]);
    assert.deepEqual(lines[1]!.protocol, { minReaderVersion: 2, minWriterVersion: 5 });
    const md = lines[2]!.metaData as unknown as typeof meta;
    assert.equal(md.configuration["delta.columnMapping.mode"], "name");
    assert.deepEqual(md.partitionColumns, ["workspace_id", "dt", "hr"]);
    const fields = fieldsOf(md.schemaString);
    assert.deepEqual(fields.map((f) => f.metadata["delta.columnMapping.id"]), fields.map((_, i) => i + 1));
    assert.equal(md.configuration["delta.columnMapping.maxColumnId"], String(fields.length));
    assert.ok(fields.every((f) => f.metadata["delta.columnMapping.physicalName"] === f.name), "physical names are the Parquet column names");
    assert.deepEqual(fields.find((f) => f.name === "person_key_hashes")!.type, { type: "array", elementType: "string", containsNull: false });
    assert.deepEqual(fields.slice(-2).map((f) => [f.name, f.type]), [["dt", "date"], ["hr", "integer"]]);
    const add = lines[3]!.add!;
    assert.equal(add.path, `workspace_id=${WORKSPACE}/dt=2026-12-06/hr=10/${batchToken(rows)}.parquet`);
    assert.deepEqual(add.partitionValues, { workspace_id: WORKSPACE, dt: "2026-12-06", hr: "10" });
    assert.equal(add.size, bytes.byteLength);
    assert.equal(add.modificationTime, NOW.getTime());
    assert.equal(add.dataChange, true);
    const stats = JSON.parse(add.stats as string) as { numRecords: number; nullCount: Record<string, number> };
    assert.equal(stats.numRecords, 3);
    assert.equal(stats.nullCount.user_hash, rows.filter((r) => r.user_hash === null).length);
    assert.equal(commit.sha256, createHash("sha256").update(commit.text).digest("hex"));
    assert.deepEqual(verifyDeltaCommitLog(commit.text, { version: 0 }), { ok: true, problems: [] });
    assert.equal(buildDeltaCommitLog({ version: 0, metaData: meta, dataFiles: [{ bytes }], now: NOW }).text, commit.text, "same inputs, same bytes");
  });

  it("evolves additively, writes the new metaData in the next version, and is a no-op when run again", () => {
    const meta = deltaTableMetaData({ tableId: TABLE_ID, now: NOW });
    const desired = [...WAREHOUSE_COLUMNS, { name: "ab_variant", kind: "string" as const }];
    const next = evolveDeltaSchema(meta, desired);
    const added = fieldsOf(next.schemaString).at(-1)!;
    assert.deepEqual(added, { name: "ab_variant", type: "string", nullable: true, metadata: { "delta.columnMapping.id": 38, "delta.columnMapping.physicalName": "ab_variant" } });
    assert.equal(next.configuration["delta.columnMapping.maxColumnId"], "38");
    assert.equal(evolveDeltaSchema(next, desired), next);
    const bytes = encodeWarehouseParquet([{ ...rowOf({ event_id: "evt_ot_d0001" }), ab_variant: "B" }], { extraColumns: [{ name: "ab_variant", kind: "string" }] }).bytes;
    const v1 = buildDeltaCommitLog({ version: 1, metaData: next, dataFiles: [{ bytes }], now: NOW });
    assert.deepEqual(v1.text.trimEnd().split("\n").map((l) => Object.keys(JSON.parse(l) as object)[0]), ["commitInfo", "metaData", "add"]);
    assert.deepEqual(verifyDeltaCommitLog(v1.text, { version: 1 }), { ok: true, problems: [] });
    const v2 = buildDeltaCommitLog({ version: 2, dataFiles: [{ bytes: encodeWarehouseParquet([rowOf({ event_id: "evt_ot_d0002" })]).bytes }], now: NOW });
    assert.equal(v2.path, "_delta_log/00000000000000000002.json");
    assert.deepEqual(verifyDeltaCommitLog(v2.text, { version: 2, metaData: next }), { ok: true, problems: [] });
  });

  it("refuses drops, type changes, renames and the managed partition columns", () => {
    const meta = evolveDeltaSchema(deltaTableMetaData({ tableId: TABLE_ID, now: NOW }), [...WAREHOUSE_COLUMNS, { name: "ab_variant", kind: "string" }]);
    const base = [...WAREHOUSE_COLUMNS, { name: "ab_variant", kind: "string" as const }];
    const refused: [OpenTableColumn[] | (OpenTableColumn & { id?: number })[], RegExp][] = [
      [base.filter((c) => c.name !== "referrer"), /dropping column referrer/],
      [base.map((c) => (c.name === "trust" ? { ...c, kind: "string" as const } : c)), /changing trust from long to string/],
      [[...WAREHOUSE_COLUMNS, { name: "variant", kind: "string", id: 38 }], /field id 38 belongs to ab_variant/],
      [[...base, { name: "dt", kind: "string" }], /partition columns/],
    ];
    for (const [desired, message] of refused) assert.throws(() => evolveDeltaSchema(meta, desired), (e: unknown) => e instanceof SchemaEvolutionError && message.test(e.message));
    assert.throws(() => buildDeltaCommitLog({ version: 0, dataFiles: [], now: NOW }), /version 0 needs/);
  });

  it("finds broken logs: missing protocol, escaping paths, bad partition values, missing stats, repeats", () => {
    const meta = deltaTableMetaData({ tableId: TABLE_ID, now: NOW });
    const good = buildDeltaCommitLog({ version: 0, metaData: meta, dataFiles: [{ bytes: encodeWarehouseParquet(sampleRows()).bytes }], now: NOW }).text;
    const lines = good.trimEnd().split("\n");
    const add = JSON.parse(lines[3]!) as { add: Record<string, unknown> };
    const withAdd = (patch: Record<string, unknown>) => [...lines.slice(0, 3), JSON.stringify({ add: { ...add.add, ...patch } })].join("\n") + "\n";
    const problems = (text: string, version = 0) => verifyDeltaCommitLog(text, { version, metaData: meta }).problems.join("; ");
    assert.match(problems([lines[0], lines[2], lines[3]].join("\n") + "\n"), /version 0 needs protocol and metaData/);
    assert.match(problems(withAdd({ path: "/etc/passwd" })), /not a relative path/);
    assert.match(problems(withAdd({ path: "../outside.parquet" })), /not a relative path/);
    assert.match(problems(withAdd({ path: "s3://other/x.parquet" })), /not a relative path/);
    for (const badPath of [
      "workspace_id=ws\\..\\outside.parquet",
      "./workspace_id=ws/file.parquet",
      "workspace_id=ws/./file.parquet",
      "workspace_id=ws/%2e%2e/outside.parquet",
      "workspace_id=ws/%2E%2E/outside.parquet",
      "workspace_id=ws/a%2fb.parquet",
      "workspace_id=ws/a%2Fb.parquet",
      "workspace_id=ws/a%5cb.parquet",
      "workspace_id=ws/a%5Cb.parquet",
      "workspace_id=ws/a\u0000b.parquet",
      "workspace_id=ws/a\nb.parquet",
      "workspace_id=ws/a\u007fb.parquet",
    ]) {
      assert.match(problems(withAdd({ path: badPath })), /not a relative path/, badPath);
    }
    assert.match(problems(withAdd({ partitionValues: { workspace_id: WORKSPACE } })), /partition values do not match/);
    assert.match(problems(withAdd({ stats: "{}" })), /stats need numRecords/);
    assert.match(problems(withAdd({ dataChange: false })), /must set dataChange/);
    assert.match(problems(good + lines[3] + "\n"), /repeats/);
    assert.match(problems(good.trimEnd()), /does not end in a newline/);
    assert.match(problems(good + "{\"bogus\":{}}\n"), /not one Delta action/);
    assert.match(verifyDeltaCommitLog(lines[3] + "\n", { version: 3 }).problems.join("; "), /no metaData/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------

const CONFIG: DatabricksSinkConfig = databricksSinkConfig.parse({ host: "https://dbc-a1b2c3d4-e5f6.cloud.databricks.com", warehouseId: "1234567890abcdef", catalog: "main", schema: "archway" });
const PAT = { personal_access_token: "fixture-databricks-pat-token-not-secret" };
const STATEMENTS = "https://dbc-a1b2c3d4-e5f6.cloud.databricks.com/api/2.0/sql/statements";

function itemOf(raw: Record<string, unknown> = {}): MappedItem {
  const row = rowOf(raw);
  return { eventId: row.event_id, item: row, matchInputs: [], vendorEventName: row.event_name };
}

function errorOf(o: ItemOutcome | undefined): DeliveryError {
  assert.ok(o && !o.ok, "the item failed");
  return o.error;
}

type Call = { method: string; url: string; headers: Record<string, string>; body: string };
function scripted(answers: (() => Response)[]) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    calls.push({ method: init?.method ?? "GET", url: String(input), headers, body: typeof init?.body === "string" ? init.body : "" });
    const next = answers.shift();
    if (!next) throw new Error("unexpected request");
    return next();
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers });
const state = (s: string, extra: Record<string, unknown> = {}) => json({ statement_id: "01ef-stmt-0001", status: { state: s, ...extra } });

/** An adapter whose sleeps are instant and recorded, on a clock that sleeps advance. */
function instantAdapter(o: { startMs?: number } = {}) {
  let now = o.startMs ?? 0;
  const sleeps: number[] = [];
  const adapter = createDatabricksSinkAdapter({
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    clock: () => now,
    lookup: async () => { throw new Error("DNS used with an injected fetch"); },
  });
  return { adapter, sleeps };
}

describe("databricks_sink config and host", () => {
  it("accepts a public https workspace origin and fills defaults", () => {
    assert.equal(CONFIG.tableFormat, "delta");
    assert.equal(CONFIG.autoEvolveSchema, false);
    assert.equal(CONFIG.timeoutMs, 30_000);
    assert.equal(CONFIG.table, "events");
    assert.equal(databricksStatementsUrl(CONFIG.host), STATEMENTS);
    assert.equal(databricksStatementsUrl("https://adb-1234567890123456.7.azuredatabricks.net/"), "https://adb-1234567890123456.7.azuredatabricks.net/api/2.0/sql/statements");
  });

  it("refuses hosts with credentials, paths, queries, other schemes or ports, IP literals and private names", () => {
    for (const host of [
      "http://dbc-1.cloud.databricks.com", "https://user:pw@dbc-1.cloud.databricks.com", "https://dbc-1.cloud.databricks.com/api", "https://dbc-1.cloud.databricks.com?x=1",
      "https://dbc-1.cloud.databricks.com#f", "https://dbc-1.cloud.databricks.com:8443", "https://10.0.0.5", "https://[::1]", "https://8.8.8.8", "https://localhost",
      "https://metadata.google.internal", "https://intranet", "https://db.corp.local", "dbc-1.cloud.databricks.com", "",
    ]) {
      assert.ok(databricksHostProblem(host), host);
      assert.equal(databricksSinkConfig.safeParse({ ...CONFIG, host }).success, false, host);
    }
    for (const bad of [{ catalog: "main; DROP" }, { schema: "a`b" }, { table: "t--" }, { warehouseId: "../x" }, { tableFormat: "hudi" }, { timeoutMs: 10 }]) {
      assert.equal(databricksSinkConfig.safeParse({ ...CONFIG, ...bad }).success, false, JSON.stringify(bad));
    }
  });

  it("checks every resolved address and pins the fetch to public ones", async () => {
    const lookup = (addresses: string[]) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    const blocked = await resolveDatabricksFetch(CONFIG.host, lookup(["10.0.0.5"]));
    assert.ok(!blocked.ok && blocked.error.code === "url_not_allowed");
    const mixed = await resolveDatabricksFetch(CONFIG.host, lookup(["44.230.1.1", "169.254.169.254"]));
    assert.ok(!mixed.ok && mixed.error.code === "url_not_allowed");
    const pinned = await resolveDatabricksFetch(CONFIG.host, lookup(["44.230.1.1", "2600:1f14::1"]));
    assert.ok(pinned.ok && typeof pinned.fetch === "function");
    const failed = await resolveDatabricksFetch(CONFIG.host, async () => { throw new Error("ENOTFOUND"); });
    assert.ok(!failed.ok && failed.error.network === true);
  });

  it("with the global fetch, a host that resolves to a private address is refused before any request", async () => {
    const adapter = createDatabricksSinkAdapter({ lookup: async () => [{ address: "192.168.1.20", family: 4 }] });
    const res = await adapter.send([itemOf()], { config: CONFIG, credentials: PAT, testMode: false, fetch: globalThis.fetch, now: NOW });
    assert.equal(res.http.length, 0);
    assert.equal(adapter.classify(errorOf(res.outcomes[0])), "reauth");
    assert.equal(errorOf(res.outcomes[0]).code, "url_not_allowed");
  });

  it("a stored config with a bad host fails as a settings problem and sends nothing", async () => {
    const { fetch, calls } = scripted([state("SUCCEEDED")]);
    const res = await databricksSinkAdapter.send([itemOf()], { config: { ...CONFIG, host: "https://169.254.169.254" }, credentials: PAT, testMode: false, fetch, now: NOW });
    assert.equal(calls.length, 0);
    assert.equal(databricksSinkAdapter.classify(errorOf(res.outcomes[0])), "reauth");
    assert.ok(databricksSinkAdapter.configProblem!({ ...CONFIG, host: "https://169.254.169.254" }));
  });
});

describe("databricks_sink DDL and schema evolution SQL", () => {
  it("creates a Delta or managed Iceberg table with every column backtick-quoted, clustered by workspace and time", () => {
    const delta = databricksEventsTableDdl(CONFIG);
    assert.match(delta, /^CREATE TABLE IF NOT EXISTS `main`\.`archway`\.`events` \(/);
    assert.match(delta, /\nUSING DELTA\nCLUSTER BY \(`workspace_id`, `occurred_at`\)\nTBLPROPERTIES \('delta\.columnMapping\.mode' = 'name'/);
    assert.match(delta, /`occurred_at` TIMESTAMP NOT NULL,/);
    assert.match(delta, /`person_key_hashes` ARRAY<STRING>,/);
    assert.match(delta, /`value_minor` BIGINT,/);
    assert.match(delta, /`properties_json` STRING NOT NULL\n/);
    for (const c of WAREHOUSE_COLUMNS) assert.match(delta, new RegExp(`\\n  \`${c.name}\` `));
    const iceberg = databricksEventsTableDdl({ ...CONFIG, tableFormat: "iceberg" }, [{ name: "ab_variant", kind: "string" }, { name: "order", kind: "string" }]);
    assert.match(iceberg, /\nUSING ICEBERG\n/);
    assert.ok(iceberg.includes("\n  `ab_variant` STRING,\n  `order` STRING\n)"));
    assert.throws(() => databricksEventsTableDdl({ ...CONFIG, table: "events (x INT); DROP TABLE y" }));
  });

  it("adds nullable columns with ALTER TABLE ... ADD COLUMNS and backtick-quotes identifiers", () => {
    assert.equal(
      databricksSchemaEvolutionSql(CONFIG, [{ name: "ab_variant", kind: "string" }, { name: "segments", kind: "string_array" }, { name: "first_seen_at", kind: "timestamp" }, { name: "select", kind: "int64" }]),
      "ALTER TABLE `main`.`archway`.`events` ADD COLUMNS (`ab_variant` STRING, `segments` ARRAY<STRING>, `first_seen_at` TIMESTAMP, `select` BIGINT)",
    );
    for (const bad of [[], [{ name: "insert_id", kind: "string" }], [{ name: "x", kind: "string", required: true }], [{ name: "x INT); DROP TABLE y; --", kind: "string" }], [{ name: "phone", kind: "string" }]] as OpenTableColumn[][]) {
      assert.throws(() => databricksSchemaEvolutionSql(CONFIG, bad), JSON.stringify(bad));
    }
  });
});

describe("databricks_sink MERGE", () => {
  const HOSTILE = ["'); DROP TABLE main.archway.events; --", "` ; DELETE FROM events", ":rows :workspace_id", "\\'; SELECT 1; --"];

  it("deduplicates on (workspace_id, insert_id) and replaces a stored row only with a higher row_version", () => {
    const { sql, parameters } = databricksMergeSql(CONFIG, [rowOf()], [{ name: "order", kind: "string" }]);
    assert.match(sql, /^MERGE INTO `main`\.`archway`\.`events` AS t\n/);
    assert.match(sql, /QUALIFY ROW_NUMBER\(\) OVER \(PARTITION BY `workspace_id`, `insert_id` ORDER BY `row_version` DESC\) = 1/);
    assert.match(sql, /ON t\.`workspace_id` = s\.`workspace_id` AND t\.`insert_id` = s\.`insert_id`/);
    assert.match(sql, /WHEN MATCHED AND s\.`row_version` > t\.`row_version` THEN UPDATE SET t\.`insert_id` = s\.`insert_id`,/);
    assert.match(sql, /WHEN NOT MATCHED THEN INSERT \(`insert_id`, `schema_version`,/);
    assert.match(sql, /FROM inline\(from_json\(:rows, 'ARRAY<STRUCT<`insert_id`: STRING, `schema_version`: BIGINT,/);
    assert.ok(sql.includes("`order`: STRING>>'"));
    assert.ok(sql.includes("t.`order` = s.`order`"));
    for (const c of WAREHOUSE_COLUMNS) assert.ok(sql.includes(`t.\`${c.name}\` = s.\`${c.name}\``), c.name);
    assert.deepEqual(parameters.map((p) => [p.name, p.type]), [["rows", "STRING"]]);
  });

  it("is deterministic: the same rows in any order give the same statement and parameter", () => {
    const rows = sampleRows();
    assert.deepEqual(databricksMergeSql(CONFIG, rows), databricksMergeSql(CONFIG, [...rows].reverse()));
    const bound = JSON.parse(databricksMergeSql(CONFIG, rows).parameters[0]!.value) as { insert_id: string }[];
    assert.deepEqual(bound.map((r) => r.insert_id), byInsertId(rows).map((r) => r.insert_id));
    assert.deepEqual(Object.keys(bound[0]!), WAREHOUSE_COLUMNS.map((c) => c.name), "only known columns are bound");
  });

  it("keeps hostile values out of the statement text: they travel only inside the bound JSON", () => {
    const plain = databricksMergeSql(CONFIG, [rowOf()]);
    const attacked = databricksMergeSql(CONFIG, [rowOf({ event_id: "evt_ot_h0001", context: { page_path: HOSTILE[1] },properties: { note: HOSTILE[2], [HOSTILE[3]!]: HOSTILE[0] } })]);
    assert.equal(attacked.sql, plain.sql);
    for (const v of HOSTILE) assert.ok(!attacked.sql.includes(v));
    assert.equal((attacked.sql.match(/:rows\b/g) ?? []).length, 1);
    const [row] = JSON.parse(attacked.parameters[0]!.value) as { page_path: string; properties_json: string }[];
    assert.equal(row!.page_path, HOSTILE[1]);
    const props = JSON.parse(row!.properties_json) as Record<string, string>;
    assert.equal(props.note, HOSTILE[2]);
    assert.equal(props[HOSTILE[3]!], HOSTILE[0]);
  });

  it("with autoEvolveSchema, merges WITH SCHEMA EVOLUTION using UPDATE SET * and INSERT *", () => {
    const { sql } = databricksMergeSql({ ...CONFIG, autoEvolveSchema: true }, [rowOf()], [{ name: "ab_variant", kind: "string" }]);
    assert.match(sql, /^MERGE WITH SCHEMA EVOLUTION INTO `main`\.`archway`\.`events` AS t/);
    assert.match(sql, /THEN UPDATE SET \*\n/);
    assert.match(sql, /THEN INSERT \*$/);
    assert.match(sql, /`ab_variant`: STRING>>'/);
  });
});

describe("databricks_sink Statement Execution API", () => {
  it("runs a statement that finishes within the wait: one POST with the bound batch and the PAT", async () => {
    const { adapter, sleeps } = instantAdapter();
    const { fetch, calls } = scripted([state("SUCCEEDED")]);
    const items = [itemOf(), itemOf({ event_id: "evt_ot_0002" })];
    const res = await adapter.send(items, { config: CONFIG, credentials: PAT, testMode: false, fetch, now: NOW });
    assert.deepEqual(res.outcomes, [{ ok: true }, { ok: true }]);
    assert.equal(calls.length, 1);
    assert.equal(sleeps.length, 0);
    assert.equal(calls[0]!.method, "POST");
    assert.equal(calls[0]!.url, STATEMENTS);
    assert.equal(calls[0]!.headers.authorization, `Bearer ${PAT.personal_access_token}`);
    const body = JSON.parse(calls[0]!.body) as Record<string, unknown>;
    const expected = databricksMergeSql(CONFIG, items.map((i) => i.item as WarehouseEventRow));
    assert.equal(body.statement, expected.sql);
    assert.deepEqual(body.parameters, expected.parameters);
    assert.equal(body.warehouse_id, "1234567890abcdef");
    assert.equal(body.wait_timeout, "10s");
    assert.equal(body.on_wait_timeout, "CONTINUE");
    assert.equal(res.http[0]!.responseExcerpt, "SUCCEEDED");
    assert.ok(!JSON.stringify(res).includes(PAT.personal_access_token));
  });

  it("polls a PENDING then RUNNING statement with backoff until it SUCCEEDS", async () => {
    const { adapter, sleeps } = instantAdapter();
    const { fetch, calls } = scripted([state("PENDING"), state("RUNNING"), state("RUNNING"), state("SUCCEEDED")]);
    const res = await adapter.send([itemOf()], { config: CONFIG, credentials: PAT, testMode: false, fetch, now: NOW });
    assert.deepEqual(res.outcomes, [{ ok: true }]);
    assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [`POST ${STATEMENTS}`, ...Array(3).fill(`GET ${STATEMENTS}/01ef-stmt-0001`)]);
    assert.deepEqual(sleeps, [250, 500, 1000]);
    assert.deepEqual(res.http.map((h) => h.responseExcerpt), ["PENDING", "RUNNING", "RUNNING", "SUCCEEDED"]);
  });

  it("cancels a statement still running at the timeout and asks for a retry", async () => {
    const { adapter, sleeps } = instantAdapter();
    const { fetch, calls } = scripted([state("PENDING"), ...Array.from({ length: 20 }, () => state("RUNNING")), json({})]);
    const res = await adapter.send([itemOf()], { config: { ...CONFIG, timeoutMs: 5_000 }, credentials: PAT, testMode: false, fetch, now: NOW });
    const error = errorOf(res.outcomes[0]);
    assert.equal(error.code, "statement_timeout");
    assert.equal(adapter.classify(error), "retry");
    assert.equal(calls.at(-1)!.url, `${STATEMENTS}/01ef-stmt-0001/cancel`);
    assert.equal(calls.at(-1)!.method, "POST");
    assert.ok(sleeps.reduce((a, b) => a + b, 0) < 5_000, "never sleeps past the deadline");
    assert.equal(JSON.parse(calls[0]!.body).wait_timeout, "0s", "a budget under 10 s does not wait on the POST");
  });

  it("classifies FAILED statements by error class and keeps only the codes", async () => {
    const cases: [string, string, string][] = [
      ["[DELTA_CONCURRENT_APPEND] Files were added to the root of the table by a concurrent update.", "statement_conflict", "retry"],
      ["[TABLE_OR_VIEW_NOT_FOUND] The table or view `main`.`archway`.`events` cannot be found.", "config_invalid", "reauth"],
      ["[UNRESOLVED_COLUMN.WITH_SUGGESTION] A column ab_variant cannot be resolved.", "config_invalid", "reauth"],
      [`[PARSE_SYNTAX_ERROR] Syntax error at or near '${EMAIL}'`, "statement_failed", "drop"],
      [`no class here ${PAT.personal_access_token}`, "statement_failed", "drop"],
    ];
    for (const [message, code, verdict] of cases) {
      const { adapter } = instantAdapter();
      const { fetch } = scripted([state("FAILED", { error: { error_code: "BAD_REQUEST", message } })]);
      const res = await adapter.send([itemOf()], { config: CONFIG, credentials: PAT, testMode: false, fetch, now: NOW });
      const error = errorOf(res.outcomes[0]);
      assert.equal(error.code, code, message);
      assert.equal(adapter.classify(error), verdict, message);
      const text = JSON.stringify(res);
      assert.ok(!text.includes(EMAIL) && !text.includes(PAT.personal_access_token) && !text.includes("cannot be"), "the message is not kept");
    }
  });

  it("CANCELED or CLOSED by someone else is retried", async () => {
    for (const s of ["CANCELED", "CLOSED"]) {
      const { adapter } = instantAdapter();
      const { fetch } = scripted([state("RUNNING"), state(s)]);
      const res = await adapter.send([itemOf()], { config: CONFIG, credentials: PAT, testMode: false, fetch, now: NOW });
      assert.equal(adapter.classify(errorOf(res.outcomes[0])), "retry", s);
    }
  });

  it("maps HTTP failures: 401/403 reauth, 429/503 retry with Retry-After, 400 drop, an unknown warehouse parks", async () => {
    const cases: [number, string, string, Record<string, string>?][] = [
      [401, "UNAUTHENTICATED", "reauth"], [403, "PERMISSION_DENIED", "reauth"], [429, "REQUEST_LIMIT_EXCEEDED", "retry", { "retry-after": "7" }],
      [503, "TEMPORARILY_UNAVAILABLE", "retry"], [400, "INVALID_PARAMETER_VALUE", "drop"], [404, "RESOURCE_DOES_NOT_EXIST", "reauth"],
    ];
    for (const [status, errorCode, verdict, headers] of cases) {
      const { adapter } = instantAdapter();
      const { fetch } = scripted([json({ error_code: errorCode, message: `echo ${PAT.personal_access_token}` }, status, headers)]);
      const res = await adapter.send([itemOf()], { config: CONFIG, credentials: PAT, testMode: false, fetch, now: NOW });
      const error = errorOf(res.outcomes[0]);
      assert.equal(adapter.classify(error), verdict, `${status}`);
      assert.equal(res.http[0]!.responseExcerpt, errorCode);
      assert.ok(!JSON.stringify(res).includes(PAT.personal_access_token));
      if (headers) assert.equal(error.retryAfterMs, 7_000);
    }
  });

  it("a poll that fails mid-statement is retried: the MERGE is safe to run again", async () => {
    const { adapter } = instantAdapter();
    const { fetch } = scripted([state("RUNNING"), json({ error_code: "TEMPORARILY_UNAVAILABLE" }, 503)]);
    const res = await adapter.send([itemOf()], { config: CONFIG, credentials: PAT, testMode: false, fetch, now: NOW });
    assert.equal(adapter.classify(errorOf(res.outcomes[0])), "retry");
    const lost = scripted([() => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); }]);
    const res2 = await adapter.send([itemOf()], { config: CONFIG, credentials: PAT, testMode: false, fetch: lost.fetch, now: NOW });
    assert.equal(errorOf(res2.outcomes[0]).ambiguous, true);
    assert.equal(adapter.classify(errorOf(res2.outcomes[0])), "retry");
  });
});

describe("databricks_sink auth, scrubbing and test mode", () => {
  const M2M = { client_id: "sp-0198a000-client", client_secret: "dose0123456789abcdef0123456789ab" };

  it("exchanges service-principal credentials for an OAuth token once and reuses it", async () => {
    const { adapter } = instantAdapter();
    const { fetch, calls } = scripted([json({ access_token: "oauth_tok_0123456789abcdef", token_type: "Bearer", expires_in: 3600 }), state("SUCCEEDED"), state("SUCCEEDED")]);
    const first = await adapter.send([itemOf()], { config: CONFIG, credentials: M2M, testMode: false, fetch, now: NOW });
    const second = await adapter.send([itemOf()], { config: CONFIG, credentials: M2M, testMode: false, fetch, now: new Date(NOW.getTime() + 60_000) });
    assert.deepEqual([first.outcomes, second.outcomes], [[{ ok: true }], [{ ok: true }]]);
    assert.equal(calls[0]!.url, "https://dbc-a1b2c3d4-e5f6.cloud.databricks.com/oidc/v1/token");
    assert.equal(calls[0]!.headers.authorization, `Basic ${Buffer.from(`${M2M.client_id}:${M2M.client_secret}`).toString("base64")}`);
    assert.equal(calls[0]!.body, "grant_type=client_credentials&scope=all-apis");
    assert.equal(calls[1]!.headers.authorization, "Bearer oauth_tok_0123456789abcdef");
    assert.equal(calls[2]!.headers.authorization, "Bearer oauth_tok_0123456789abcdef");
    assert.equal(calls.length, 3, "one token exchange for two batches");
    for (const res of [first, second]) {
      const text = JSON.stringify(res);
      for (const secret of [M2M.client_secret, "oauth_tok_0123456789abcdef", Buffer.from(`${M2M.client_id}:${M2M.client_secret}`).toString("base64")]) assert.ok(!text.includes(secret));
    }
  });

  it("a refused client, a 401 on the statement, or missing credentials park the destination", async () => {
    const { adapter } = instantAdapter();
    const refused = scripted([json({ error: "invalid_client", error_description: "bad" }, 400)]);
    const r1 = await adapter.send([itemOf()], { config: CONFIG, credentials: M2M, testMode: false, fetch: refused.fetch, now: NOW });
    assert.equal(adapter.classify(errorOf(r1.outcomes[0])), "reauth");
    assert.equal(r1.http[0]!.responseExcerpt, "invalid_client");

    const expired = scripted([json({ access_token: "oauth_tok_expired_000000", expires_in: 3600 }), json({ error_code: "UNAUTHENTICATED" }, 401), json({ access_token: "oauth_tok_fresh_0000000", expires_in: 3600 }), state("SUCCEEDED")]);
    const r2 = await adapter.send([itemOf()], { config: CONFIG, credentials: M2M, testMode: false, fetch: expired.fetch, now: NOW });
    assert.equal(adapter.classify(errorOf(r2.outcomes[0])), "reauth");
    const r3 = await adapter.send([itemOf()], { config: CONFIG, credentials: M2M, testMode: false, fetch: expired.fetch, now: NOW });
    assert.deepEqual(r3.outcomes, [{ ok: true }]);
    assert.equal(expired.calls[3]!.headers.authorization, "Bearer oauth_tok_fresh_0000000", "a refused token is not reused");

    for (const credentials of [{}, { client_id: "only-id" }] as Record<string, string>[]) {
      const { fetch, calls } = scripted([]);
      const res = await adapter.send([itemOf()], { config: CONFIG, credentials, testMode: false, fetch, now: NOW });
      assert.equal(calls.length, 0);
      assert.equal(adapter.classify(errorOf(res.outcomes[0])), "reauth");
    }
  });

  it("test mode makes no request and no DNS lookup", async () => {
    const adapter = createDatabricksSinkAdapter({ lookup: async () => { throw new Error("DNS in test mode"); } });
    const fetch = (async () => { throw new Error("network call in test mode"); }) as typeof globalThis.fetch;
    const res = await adapter.send([itemOf()], { config: CONFIG, credentials: {}, testMode: true, fetch, now: NOW });
    assert.equal(res.dryRun, true);
    assert.deepEqual(res.outcomes, [{ ok: true }]);
    assert.equal(res.http[0]!.url, STATEMENTS);
    const viaGlobal = await adapter.send([itemOf()], { config: CONFIG, credentials: PAT, testMode: true, fetch: globalThis.fetch, now: NOW });
    assert.equal(viaGlobal.dryRun, true);
  });

  it("an empty batch sends nothing", async () => {
    const { fetch, calls } = scripted([]);
    assert.deepEqual(await databricksSinkAdapter.send([], { config: CONFIG, credentials: PAT, testMode: false, fetch, now: NOW }), { http: [], outcomes: [] });
    assert.equal(calls.length, 0);
  });

  it("always closes a closeable fetch in finally even when an unexpected error is thrown mid-send", async () => {
    let closed = 0;
    const { fetch } = scripted([state("SUCCEEDED")]);
    const closeable = Object.assign(fetch, { close: () => { closed++; } });
    const throwingAdapter = createDatabricksSinkAdapter({
      clock: () => { throw new Error("clock exploded"); },
      lookup: async () => { throw new Error("DNS unused"); },
    });
    await assert.rejects(() => throwingAdapter.send([itemOf()], { config: CONFIG, credentials: PAT, testMode: false, fetch: closeable, now: NOW }), /clock exploded/);
    assert.equal(closed, 1, "close() must run in finally on throw");

    const { adapter } = instantAdapter();
    const okRes = await adapter.send([itemOf()], { config: CONFIG, credentials: PAT, testMode: false, fetch: closeable, now: NOW });
    assert.deepEqual(okRes.outcomes, [{ ok: true }]);
    assert.equal(closed, 2, "close() must run exactly once on normal return");
  });
});

describe("databricks_sink erasure", () => {
  it("builds a DELETE with named parameters only, and a receipt that verifies with the shared layout", () => {
    const e = databricksErasureSql(CONFIG, WORKSPACE, ["uid:cust_42", "em:abc", "uid:cust_42"], NOW);
    assert.equal(e.sql, "DELETE FROM `main`.`archway`.`events` WHERE workspace_id = :workspace_id AND arrays_overlap(person_key_hashes, from_json(:person_key_hashes, 'ARRAY<STRING>'))");
    const hashes = [personKeyHash(WORKSPACE, "uid:cust_42"), personKeyHash(WORKSPACE, "em:abc")].sort();
    assert.deepEqual(e.parameters, [{ name: "workspace_id", value: WORKSPACE, type: "STRING" }, { name: "person_key_hashes", value: JSON.stringify(hashes), type: "STRING" }]);
    assert.equal(e.receipt.kind, "archway.warehouse_erasure.v1");
    assert.equal(e.receipt.sink, "databricks_sink");
    assert.equal(e.receipt.target, "main.archway.events");
    assert.deepEqual(e.receipt.person_key_hashes, hashes);
    assert.equal(e.receipt.statement_sha256, createHash("sha256").update(e.sql).digest("hex"));
    assert.equal(e.receipt.requested_at, NOW.toISOString());
    assert.ok(verifyDatabricksErasureReceipt(e.receipt));
    assert.ok(verifyErasureReceipt(e.receipt as unknown as WarehouseErasureReceipt), "common.ts verifies it: the digest layout is the same");
    assert.ok(!JSON.stringify(e).includes("cust_42"), "the receipt and parameters hold hashes only");
    assert.equal(verifyDatabricksErasureReceipt({ ...e.receipt, workspace_id: OTHER_WORKSPACE }), false);
    assert.equal(verifyDatabricksErasureReceipt({ ...e.receipt, person_key_hashes: hashes.slice(1) }), false);
    assert.throws(() => databricksErasureSql(CONFIG, WORKSPACE, []), /at least one person key/);
    assert.throws(() => databricksErasureSql({ ...CONFIG, table: "events; DROP TABLE x" }, WORKSPACE, ["uid:1"]));
  });
});
