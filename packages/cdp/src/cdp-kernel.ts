// Zero-Rust-install WASM bridge + automatic pure-TS fallback for @archwayai/connections-cdp.
// Bundles the prebuilt Apache-2.0 Rust/WASM kernel (`../wasm/archway_cdp_kernel.wasm`) and verifies
// bit-identical output against pure TypeScript fallbacks across all exported functions.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isPoisonIdentityId } from "@archwayai/connections-spec";
import { deterministicBucket } from "./journey.ts";

interface CdpWasmExports {
  readonly memory: WebAssembly.Memory;
  wasm_in_ptr(len: number): number;
  wasm_in2_ptr(len: number): number;
  wasm_out_ptr(): number;
  wasm_out_len(): number;
  wasm_bucket_batch(saltLen: number, idsLen: number): number;
  wasm_canonicalize_json(len: number): number;
  wasm_retl_hash_batch(len: number): number;
  wasm_is_bot_ua(len: number): number;
  wasm_bot_ua_batch(len: number): number;
  wasm_is_poison_id(len: number): number;
  wasm_poison_id_batch(len: number): number;
  wasm_validate_readonly_sql(len: number): number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

let wasmExports: CdpWasmExports | null = null;
let wasmInitAttempted = false;

function loadWasm(): CdpWasmExports | null {
  if (wasmInitAttempted) return wasmExports;
  wasmInitAttempted = true;
  try {
    const wasmUrl = new URL("../wasm/archway_cdp_kernel.wasm", import.meta.url);
    const bytes = readFileSync(wasmUrl);
    const mod = new WebAssembly.Module(bytes);
    const inst = new WebAssembly.Instance(mod, {});
    wasmExports = inst.exports as unknown as CdpWasmExports;
  } catch {
    wasmExports = null;
  }
  return wasmExports;
}

/** Returns true when the prebuilt Rust/WASM CDP kernel is loaded and active. */
export function isCdpKernelWasmLoaded(): boolean {
  return loadWasm() !== null;
}

export interface KernelCallOptions {
  /** Force the pure-TypeScript fallback (used for conformance verification and paired ABBA benchmarks). */
  readonly forceJsFallback?: boolean;
  /** Force the Rust/WASM path even when pure-JS is empirically faster (e.g. already-parsed JS objects). */
  readonly forceWasm?: boolean;
}

function writeInBuf(wasm: CdpWasmExports, text: string): number {
  const maxBytes = text.length * 3 + 4;
  const ptr = wasm.wasm_in_ptr(maxBytes);
  const view = new Uint8Array(wasm.memory.buffer, ptr, maxBytes);
  const { written } = encoder.encodeInto(text, view);
  return written;
}

function writeInBuf2(wasm: CdpWasmExports, text: string): number {
  const maxBytes = text.length * 3 + 4;
  const ptr = wasm.wasm_in2_ptr(maxBytes);
  const view = new Uint8Array(wasm.memory.buffer, ptr, maxBytes);
  const { written } = encoder.encodeInto(text, view);
  return written;
}

function readOutText(wasm: CdpWasmExports): string {
  const ptr = wasm.wasm_out_ptr();
  const len = wasm.wasm_out_len();
  return decoder.decode(new Uint8Array(wasm.memory.buffer, ptr, len));
}

// ============================================================================
// Pure-TS reference fallbacks (used when WASM is unavailable or forceJsFallback=true)
// ============================================================================

const BOT_UA_RE =
  /(?:googlebot|bingbot|yandexbot|baiduspider|duckduckbot|slurp|facebookexternalhit|twitterbot|linkedinbot|semrushbot|ahrefsbot|mj12bot|dotbot|petalbot|bytespider|headlesschrome|phantomjs|puppeteer|playwright|lighthouse|uptimebot|pingdom|datadoghq)/i;

function canonicalJsonValueJs(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJsonValueJs(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonValueJs(obj[k])}`).join(",")}}`;
}

// ============================================================================
// 1. Batch Deterministic Holdout Bucketing
// ============================================================================

/**
 * Computes deterministic salted SHA-256 holdout buckets in `[0, 9999]` for a batch of profile IDs.
 * Bit-identical across Rust/WASM, Node.js TypeScript, Postgres 18, and ClickHouse.
 */
export function deterministicBucketBatch(
  salt: string,
  profileIds: readonly string[],
  opts?: KernelCallOptions,
): Uint32Array {
  const n = profileIds.length;
  if (n === 0) return new Uint32Array(0);
  const wasm = opts?.forceJsFallback ? null : loadWasm();
  // Avoid empty-payload framing ambiguity for single empty string `[""]` and any newline-containing IDs.
  if (wasm && !(n === 1 && profileIds[0] === "") && !profileIds.some((id) => id.includes("\n"))) {
    const saltLen = writeInBuf(wasm, salt);
    const idsLen = writeInBuf2(wasm, profileIds.join("\n"));
    const count = wasm.wasm_bucket_batch(saltLen, idsLen);
    const outPtr = wasm.wasm_out_ptr();
    const out = new Uint32Array(count);
    const bytes = new Uint8Array(wasm.memory.buffer, outPtr, count * 4);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < count; i++) {
      out[i] = dv.getUint32(i * 4, true);
    }
    return out;
  }
  const out = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = deterministicBucket(salt, profileIds[i]!);
  }
  return out;
}

// ============================================================================
// 2. Canonical JSON & Batch Reverse ETL Row Hashing
// ============================================================================

/** Parses a JSON string and returns its canonical JSON representation (recursively sorted keys). */
export function canonicalizeJsonString(rawJson: string, opts?: KernelCallOptions): string {
  const wasm = opts?.forceJsFallback ? null : loadWasm();
  if (wasm && rawJson.isWellFormed()) {
    const inLen = writeInBuf(wasm, rawJson);
    const ok = wasm.wasm_canonicalize_json(inLen);
    const payload = readOutText(wasm);
    if (ok === 1) return payload;
    // Preserve ECMAScript JSON.parse parity for escaped lone UTF-16 surrogates (e.g. `"\uD800"`).
    if (!payload.includes("surrogate")) {
      throw new SyntaxError(`canonicalizeJsonString failed: ${payload}`);
    }
  }
  return canonicalJsonValueJs(JSON.parse(rawJson));
}

/**
 * Computes canonical-JSON SHA-256 hex digests for a batch of Reverse ETL rows (NDJSON string or JS objects).
 * When passed NDJSON directly (e.g. from ClickHouse `FORMAT JSONEachRow`), the Rust/WASM kernel parses,
 * canonicalizes, and streams directly into SHA-256 in a single boundary crossing with zero JS allocations per row.
 */
export function hashRetlRowsBatch(
  rowsOrNdjson: string | readonly unknown[],
  opts?: KernelCallOptions,
): string[] {
  const isNdjson = typeof rowsOrNdjson === "string";
  if (isNdjson && rowsOrNdjson.length === 0) return [];
  if (!isNdjson && rowsOrNdjson.length === 0) return [];

  const useWasm = !opts?.forceJsFallback && (isNdjson || opts?.forceWasm === true);
  const wasm = useWasm ? loadWasm() : null;
  if (wasm) {
    const ndjson = isNdjson
      ? rowsOrNdjson
      : rowsOrNdjson
          .map((row) =>
            JSON.stringify(row, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? "null",
          )
          .join("\n");
    if (ndjson.isWellFormed()) {
      const inLen = writeInBuf(wasm, ndjson);
      const ok = wasm.wasm_retl_hash_batch(inLen);
      const payload = readOutText(wasm);
      if (ok === 1) return payload.length === 0 ? [] : payload.split("\n");
      if (!payload.includes("surrogate")) {
        throw new SyntaxError(`hashRetlRowsBatch failed: ${payload}`);
      }
    }
  }

  if (isNdjson) {
    const trimmed = rowsOrNdjson.replace(/[\r\n]+$/, "");
    if (!trimmed) return [];
    return trimmed.split("\n").map((line) => {
      const canonical = canonicalJsonValueJs(JSON.parse(line));
      return createHash("sha256").update(canonical, "utf8").digest("hex");
    });
  }
  return rowsOrNdjson.map((row) => {
    const canonical = canonicalJsonValueJs(row);
    return createHash("sha256").update(canonical, "utf8").digest("hex");
  });
}

// ============================================================================
// 3. Edge Bot User-Agent Classifier (single + batch)
// ============================================================================

/** Returns true when a User-Agent matches known crawler/headless-bot signatures. */
export function isBotUserAgentKernel(ua: string | null | undefined, opts?: KernelCallOptions): boolean {
  if (!ua || !ua.trim()) return false;
  const wasm = opts?.forceJsFallback ? null : loadWasm();
  if (wasm) {
    const inLen = writeInBuf(wasm, ua);
    return wasm.wasm_is_bot_ua(inLen) === 1;
  }
  return BOT_UA_RE.test(ua);
}

/** Classifies a batch of User-Agent strings in one WASM call (1 = bot, 0 = human/unknown). */
export function classifyBotUserAgentsBatch(
  userAgents: readonly (string | null | undefined)[],
  opts?: KernelCallOptions,
): Uint8Array {
  const n = userAgents.length;
  if (n === 0) return new Uint8Array(0);
  const wasm = opts?.forceJsFallback ? null : loadWasm();
  const normalized = userAgents.map((ua) => ua ?? "");
  if (wasm && !(n === 1 && normalized[0] === "") && !normalized.some((s) => s.includes("\n"))) {
    const inLen = writeInBuf(wasm, normalized.join("\n"));
    const count = wasm.wasm_bot_ua_batch(inLen);
    const outPtr = wasm.wasm_out_ptr();
    return new Uint8Array(wasm.memory.buffer, outPtr, count).slice();
  }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = BOT_UA_RE.test(normalized[i]!) ? 1 : 0;
  }
  return out;
}

// ============================================================================
// 4. Poison-ID Sentinel Classifier (single + batch)
// ============================================================================

/** Returns true when an identity ID is a known poison sentinel or all-zero/hyphen placeholder. */
export function isPoisonIdentityIdKernel(value: string, opts?: KernelCallOptions): boolean {
  const wasm = opts?.forceJsFallback ? null : loadWasm();
  if (wasm) {
    const inLen = writeInBuf(wasm, value);
    return wasm.wasm_is_poison_id(inLen) === 1;
  }
  return isPoisonIdentityId(value);
}

/** Classifies a batch of candidate identity IDs in one WASM call (1 = poison, 0 = valid). */
export function classifyPoisonIdsBatch(ids: readonly string[], opts?: KernelCallOptions): Uint8Array {
  const n = ids.length;
  if (n === 0) return new Uint8Array(0);
  const wasm = opts?.forceJsFallback ? null : loadWasm();
  if (wasm && !(n === 1 && ids[0] === "") && !ids.some((s) => s.includes("\n"))) {
    const inLen = writeInBuf(wasm, ids.join("\n"));
    const count = wasm.wasm_poison_id_batch(inLen);
    const outPtr = wasm.wasm_out_ptr();
    return new Uint8Array(wasm.memory.buffer, outPtr, count).slice();
  }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = isPoisonIdentityId(ids[i]!) ? 1 : 0;
  }
  return out;
}

// ============================================================================
// 5. Read-Only SQL Guard (WASM single-pass lexer + fallback hook)
// ============================================================================

export type SqlGuardVerdict = { readonly ok: true; readonly sql: string } | { readonly ok: false; readonly error: string };

/**
 * Validates a Reverse ETL read-only SQL query using the compiled Rust/WASM single-pass lexer.
 * Returns `null` only if the WASM module is unavailable (callers should fall back to `@archwayai/connections-sdk`'s `validateReadOnlySql`).
 */
export function validateReadOnlySqlWasm(raw: string, opts?: KernelCallOptions): SqlGuardVerdict | null {
  const wasm = opts?.forceJsFallback ? null : loadWasm();
  if (!wasm) return null;
  const inLen = writeInBuf(wasm, raw);
  const ok = wasm.wasm_validate_readonly_sql(inLen);
  const payload = readOutText(wasm);
  return ok === 1 ? { ok: true, sql: payload } : { ok: false, error: payload };
}
