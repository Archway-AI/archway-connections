// Values the database cannot store. Postgres refuses a NUL (U+0000) in any text or jsonb value, and jsonb also refuses a lone surrogate.
// Found by test against Postgres 18 (6 Dec 2026): NUL fails in jsonb values and keys and in text[]; a lone surrogate fails in jsonb and passes in plain text.
// Checking at validation turns one such event into one rejected result, where the insert would fail the whole batch and log the event's parameters.
// The message names the path and the reason, never the value.

export type Unstorable = { path: string; message: string };

const REASON = (s: string): string | undefined => (s.includes("\u0000") ? "contains a NUL character (U+0000), which cannot be stored" : s.isWellFormed() ? undefined : "contains a lone UTF-16 surrogate, which cannot be stored");
/** A key shown in a path: the same text with control and unpaired characters escaped, so the path itself is safe to log and return. */
const shown = (key: string): string => Array.from(key, (c) => (c < " " || /[\ud800-\udfff]/.test(c) ? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}` : c)).join("");

function hasUnstorable(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\u0000") || !value.isWellFormed();
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (hasUnstorable(value[i])) return true;
    }
    return false;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    for (const k in rec) {
      if (!Object.hasOwn(rec, k)) continue;
      if (k.includes("\u0000") || !k.isWellFormed()) return true;
      if (hasUnstorable(rec[k])) return true;
    }
  }
  return false;
}

function locateUnstorable(value: unknown, path: string): Unstorable | undefined {
  if (typeof value === "string") {
    const why = REASON(value);
    return why ? { path, message: `value ${why}` } : undefined;
  }
  if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) { const bad = locateUnstorable(v, path ? `${path}.${i}` : String(i)); if (bad) return bad; }
    return undefined;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      const here = path ? `${path}.${shown(k)}` : shown(k);
      const why = REASON(k);
      if (why) return { path: here, message: `key ${why}` };
      const bad = locateUnstorable(v, here);
      if (bad) return bad;
    }
  }
  return undefined;
}

/** The first string, or key, in `value` that the database cannot store, with its path; undefined when everything can be stored. Depth-first, in key order. */
export function firstUnstorable(value: unknown, path = ""): Unstorable | undefined {
  if (!hasUnstorable(value)) return undefined;
  return locateUnstorable(value, path);
}
