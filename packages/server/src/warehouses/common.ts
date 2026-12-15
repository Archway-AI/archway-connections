import { createPrivateKey, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { validateReadOnlySql } from "../retl/sql-guard.ts";
import type { ExternalWarehouseKind, WarehouseParameter, WarehouseQuery } from "@archwayai/connections-cdp";

export const MAX_WAREHOUSE_ROWS = 50_000;
export const MAX_WAREHOUSE_BYTES = 16 * 1024 * 1024;
export const MAX_WAREHOUSE_RESPONSES = 128;

export class WarehouseSafeError extends Error {
  readonly code: "invalid" | "upstream" | "limit";

  constructor(message: string, code: WarehouseSafeError["code"] = "invalid") {
    super(message);
    this.name = "WarehouseSafeError";
    this.code = code;
  }
}

export type WarehouseDriverRuntime = {
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  /** Runtime injection for offline HTTP tests only. Never resolved from a connection or request. */
  readonly loopbackOrigin?: string;
};

export function validateWarehouseSql(raw: string): ReturnType<typeof validateReadOnlySql> {
  // Reject alternate quote and comment forms that the shared SQL lexer cannot interpret identically across providers.
  const unsafe = /[\\\r#]|\x60{2}|'{3}|"{3}|--|\/\*|\bSYSTEM\$|\b(?:EXTERNAL_QUERY|READ_FILES|AI_QUERY|TO_QUERY)\b/i;
  if (raw.includes("\0") || unsafe.test(raw)) return { ok: false, error: "unsupported SQL syntax; use scalar parameters and a single SELECT" };
  const checked = validateReadOnlySql(raw);
  if (!checked.ok) return { ok: false, error: "only a single read-only SELECT is permitted" };
  return checked;
}

export function invalidConfig(kind: ExternalWarehouseKind) {
  return new WarehouseSafeError(`invalid ${kind} warehouse configuration`);
}

export function malformed() {
  return new WarehouseSafeError("invalid warehouse response", "upstream");
}

export function incomplete() {
  return new WarehouseSafeError("incomplete warehouse response", "upstream");
}

export function rowLimit() {
  return new WarehouseSafeError("warehouse query returned more than the row limit", "limit");
}

export function prepareQuery(query: WarehouseQuery, maxRows: number) {
  const check = validateWarehouseSql(query.sql);
  if (!check.ok) throw new WarehouseSafeError(`invalid read-only SQL: ${check.error}`);
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > MAX_WAREHOUSE_ROWS) {
    throw new WarehouseSafeError("invalid warehouse row limit");
  }
  const parameters = query.parameters ?? [];
  const seen = new Set<string>();
  if (parameters.length > 1024) throw new WarehouseSafeError("too many warehouse parameters");
  for (const parameter of parameters) {
    const { name, value, type } = parameter;
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(name) || seen.has(name) || !validParameter(type, value)) {
      throw new WarehouseSafeError("invalid warehouse parameters");
    }
    seen.add(name);
  }
  return {
    sql: check.sql,
    boundedSql: `SELECT * FROM (\n${check.sql}\n) AS _archway_warehouse LIMIT ${maxRows + 1}`,
    parameters,
  };
}

function validParameter(type: WarehouseParameter["type"], value: unknown): boolean {
  switch (type) {
    case "string": return typeof value === "string" && value.length <= 4096;
    case "integer": return typeof value === "number" && Number.isSafeInteger(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "boolean": return typeof value === "boolean";
    default: return false;
  }
}

export function loopbackOrigin(runtime: WarehouseDriverRuntime): string | undefined {
  if (runtime.loopbackOrigin === undefined) return;
  const origin = runtime.loopbackOrigin;
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}$/.test(origin)) {
    throw new WarehouseSafeError("invalid warehouse loopback origin");
  }
  try {
    if (new URL(origin).origin === origin) return origin;
  } catch {
    // Invalid ports or IP syntax.
  }
  throw new WarehouseSafeError("invalid warehouse loopback origin");
}

function parseBearer(value: unknown) {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,16384}$/.test(value)) throw malformed();
  return `Bearer ${value}`;
}

export function loadRsaKey(pem: string, kind: ExternalWarehouseKind, passphrase?: string): KeyObject {
  try {
    const key = createPrivateKey({ key: pem, ...(passphrase === undefined ? {} : { passphrase }) });
    if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw invalidConfig(kind);
    return key;
  } catch {
    throw invalidConfig(kind);
  }
}

export function signJwt(key: KeyObject, claims: Record<string, string | number>, kid?: string): string {
  const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT", ...(kid === undefined ? {} : { kid }) });
  const body = `${header}.${encode(claims)}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
}

export type VendorObject = Record<string, unknown>;

export function vendorObject(value: unknown): VendorObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed();
  return value as VendorObject;
}

export function vendorArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw malformed();
  return value;
}

export function vendorHandle(value: unknown): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(value)) throw malformed();
  return value;
}

export function vendorCount(value: unknown): number {
  if (typeof value === "string" && /^[0-9]{1,20}$/.test(value)) value = Number(value);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw malformed();
  return value;
}

export type WarehouseRow = Record<string, unknown>;
type Column = { name: string; type: string; scale?: number };

export function resultColumns(raw: unknown, typeKey = "type"): Column[] {
  const columns = vendorArray(raw);
  if (columns.length === 0 || columns.length > 1024) throw malformed();
  const seen = new Set<string>();
  return columns.map((value) => {
    const { name, scale } = vendorObject(value);
    const type = vendorObject(value)[typeKey];
    if (typeof name !== "string" || !name || name.length > 512 || seen.has(name) ||
      ["__proto__", "constructor", "prototype"].includes(name)) throw malformed();
    if (typeof type !== "string") throw malformed();
    seen.add(name);
    return { name, type: type.toUpperCase(), ...(typeof scale === "number" ? { scale } : {}) };
  });
}

const INTEGER_TYPES = new Set(["BYTE", "SHORT", "INT", "INTEGER", "INT64", "LONG", "BIGINT", "SMALLINT", "TINYINT"]);
const FLOAT_TYPES = new Set(["FLOAT", "FLOAT64", "DOUBLE", "REAL"]);
const INTEGER = /^[+-]?[0-9]+$/;
const DECIMAL = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i;

function decodeScalar(raw: unknown, { type, scale }: Column): unknown {
  if (raw === null) return null;
  if (type === "BOOL" || type === "BOOLEAN") {
    if (raw === "true" || raw === true) return true;
    if (raw === "false" || raw === false) return false;
    throw malformed();
  }
  if (INTEGER_TYPES.has(type) || (type === "FIXED" && scale === 0)) {
    if ((typeof raw !== "number" && typeof raw !== "string") || !INTEGER.test(String(raw))) throw malformed();
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? parsed : String(raw);
  }
  if (FLOAT_TYPES.has(type)) {
    if ((typeof raw !== "number" && typeof raw !== "string") || !DECIMAL.test(String(raw))) throw malformed();
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) throw malformed();
    return parsed;
  }
  // Preserve decimal precision, nested values, and provider-formatted temporal values.
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean" || typeof raw === "object") return raw;
  throw malformed();
}

export function appendRows(
  target: WarehouseRow[], cells: unknown, columns: Column[], maxRows: number,
  unpack: (row: unknown) => unknown[] = vendorArray,
): void {
  const table = vendorArray(cells);
  if (target.length + table.length > maxRows) throw rowLimit();
  for (const row of table) {
    const values = unpack(row);
    if (values.length !== columns.length) throw malformed();
    target.push(Object.fromEntries(columns.map((column, index) => [column.name, decodeScalar(values[index], column)])));
  }
}

export class WarehouseRequest {
  readonly #kind: ExternalWarehouseKind;
  readonly #fetch: typeof fetch;
  readonly #loopback?: string;
  readonly #signal: AbortSignal;
  #remainingBytes = MAX_WAREHOUSE_BYTES;
  #remainingRequests = MAX_WAREHOUSE_RESPONSES;

  constructor(kind: ExternalWarehouseKind, runtime: WarehouseDriverRuntime, timeoutMs: number) {
    this.#kind = kind;
    this.#fetch = runtime.fetch ?? fetch;
    this.#loopback = loopbackOrigin(runtime);
    this.#signal = AbortSignal.timeout(timeoutMs);
  }

  async pause(): Promise<void> {
    try {
      await pause(100, undefined, { signal: this.#signal });
    } catch {
      throw new WarehouseSafeError(`${this.#kind} warehouse query timed out`, "upstream");
    }
  }

  async json(origin: string, path: string, input: { json?: object; form?: URLSearchParams; token?: unknown; tokenType?: string } = {}) {
    if (--this.#remainingRequests < 0) throw new WarehouseSafeError("warehouse response exceeded the request limit", "limit");
    const headers = new Headers({ accept: "application/json" });
    if (input.token !== undefined) headers.set("authorization", parseBearer(input.token));
    if (input.tokenType) headers.set("x-snowflake-authorization-token-type", input.tokenType);
    if (input.json) headers.set("content-type", "application/json");
    if (input.form) headers.set("content-type", "application/x-www-form-urlencoded");
    try {
      const response = await this.#fetch((this.#loopback ?? origin) + path, {
        method: input.json || input.form ? "POST" : "GET", headers, redirect: "manual", credentials: "omit", signal: this.#signal,
        body: input.form ?? (input.json ? JSON.stringify(input.json) : undefined),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new WarehouseSafeError(`${this.#kind} warehouse request failed (HTTP ${response.status})`, "upstream");
      }
      if (!response.body) throw malformed();
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        this.#remainingBytes -= value.byteLength;
        if (this.#remainingBytes < 0) {
          void reader.cancel().catch(() => {});
          throw new WarehouseSafeError("warehouse response exceeded the byte limit", "limit");
        }
        chunks.push(value);
      }
      return { status: response.status, body: vendorObject(JSON.parse(Buffer.concat(chunks).toString("utf8"))) };
    } catch (error) {
      if (error instanceof WarehouseSafeError) throw error;
      if (this.#signal.aborted) throw new WarehouseSafeError(`${this.#kind} warehouse query timed out`, "upstream");
      throw new WarehouseSafeError(`${this.#kind} warehouse request failed`, "upstream");
    }
  }
}
