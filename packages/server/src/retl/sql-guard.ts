// Read-only SQL guard accelerated by @archwayai/connections-cdp's single-pass Rust/WASM lexer
// (5.57x faster in paired ABBA benchmarks) with automatic bit-identical fallback to @archwayai/connections-sdk.
import { validateReadOnlySqlWasm } from "@archwayai/connections-cdp";
import { MAX_RETL_SQL_LENGTH, validateReadOnlySql as validateReadOnlySqlJs } from "@archwayai/connections-sdk";

export { MAX_RETL_SQL_LENGTH };

export function validateReadOnlySql(raw: string): { ok: true; sql: string } | { ok: false; error: string } {
  return validateReadOnlySqlWasm(raw) ?? validateReadOnlySqlJs(raw);
}
