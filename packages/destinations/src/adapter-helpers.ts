import { isSha256Hex } from "@archwayai/connections-sdk";

export type ScalarPropValue = string | number | boolean | null;

/**
 * Copies only own enumerable scalar properties (`string`, finite `number`, `boolean`, `null`)
 * into a fresh plain object without invoking prototype setters.
 */
export function scalarProps(src: Record<string, unknown>): Record<string, ScalarPropValue> {
  const out: Record<string, ScalarPropValue> = {};
  for (const [key, value] of Object.entries(src)) {
    if (
      typeof value === "string" ||
      typeof value === "boolean" ||
      value === null ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      Object.defineProperty(out, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/**
 * Normalizes a raw identifier value for ad/conversion APIs:
 * trims whitespace, returns `undefined` when empty, passes an existing 64-hex SHA-256 digest
 * through lowercased, and otherwise delegates to `normalise(trimmed)`.
 */
export function normalized(
  raw: string | null | undefined,
  normalise: (value: string) => string | undefined,
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return isSha256Hex(trimmed) ? trimmed.toLowerCase() : normalise(trimmed);
}
