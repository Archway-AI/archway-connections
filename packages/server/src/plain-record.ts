/**
 * Returns true when `value` is a plain JSON-like record (`Object.prototype` or `null` prototype),
 * rejecting `null`, primitives, arrays, and built-in/custom class instances (`Date`, `Map`, `RegExp`, etc.).
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
