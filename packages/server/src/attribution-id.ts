// The one reading of an id for order attribution. An order, a checkout, a customer, a user or a visitor that a message names has one text, whatever the form in which the message gives it, and whichever
// reader of the repository meets it: the step, the erasure (which refuses the orders and checkouts of the events that it deletes), and the readers of a signed body.
//   a string          its text, trimmed; an empty or blank string is no id
//   a number          its decimal text: an integer by its digits (the same digits that a jsonb `->>` gives), another finite number as JavaScript writes it. `idForms` gives every text that a reader can
//                     make of the number: the digits of the double, and the text that `String` gives (they differ above 2^53, and at 1e21 and above).
//   a boolean         "true" or "false": ingest matches an order that a browser event names by the text of the stored value (`->>`), and that text of a boolean is one of these two
//   anything else     no id (an object, an array, null)
// A Shopify gid also has a bare form (the normalizer reduces a browser's order id to it): `idForms` gives both, so the step names the order under each form that any reader may use.
// A number above 2^53 loses digits in `JSON.parse`. `bodyReadings` parses a signed body twice when it holds one: with the digits that the sender wrote, and as every other reader parses it.

import { createHash } from "node:crypto";
import { Touch } from "@archwayai/connections-spec";

const GID_RE = /^gid:\/\/shopify\/[A-Za-z]+\/([^/?#]+)(?:[?#].*)?$/i;
/** What the normalizer of a Shopify pixel checkout keeps of a gid with a parameter: the text after the last `/`, so `gid://shopify/Order/5551234568?key=1` is stored as `5551234568?key=1`. */
const PARAM_NUMBER_RE = /^(\d+)[?#]/;

export function idText(value: unknown): string | undefined {
  if (typeof value === "string") {
    const text = value.trim();
    return text || undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return Number.isInteger(value) ? BigInt(value).toString() : String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean") return String(value);
  return undefined;
}

/**
 * A time that the schema reads (an ISO time with an offset) and that a date holds. Every reader of a time of a message in this step asks this one question, of the text as the sender wrote it: the schema
 * does not trim, so a time with a space around it is no time that it reads, and the message takes effect at the time of receipt.
 */
export const readableTime = (v: unknown): v is string => typeof v === "string" && Touch.shape.at.safeParse(v).success && !Number.isNaN(Date.parse(v));

/** Switches for the tests only: the reading before a number was known by every text that a reader can make of it. The entry points of the step set it from `attributionVariant` on every call. */
export const testReading = { oneForm: false };

/**
 * Every text under which a reader may know the id: its own text, the text that `String` gives a number (the digits of the double differ from it above 2^53), the bare id of a Shopify gid, and the number
 * in front of a query or a fragment (`5551234568?key=1` is also `5551234568`: the spec accepts a gid with a parameter, and a stored pixel event keeps it in this form). The step and the erasure both read an id here.
 */
export function idForms(value: unknown): string[] {
  const text = idText(value);
  if (!text) return [];
  const texts = typeof value === "number" && !testReading.oneForm && String(value) !== text ? [text, String(value)] : [text];
  return [...new Set(texts.flatMap((t) => { const bare = GID_RE.exec(t)?.[1] ?? PARAM_NUMBER_RE.exec(t)?.[1]; return bare && bare !== t ? [t, bare] : [t]; }))];
}

/**
 * A hash of a value in a stable serialization: members of an object in the order of their names, nothing else normalized. It keeps no stack of calls, so a value of any depth has one (the body is at most 512 KB).
 * Two messages that are equal as JSON have the same hash, and two that differ in any member, element or order of elements have another.
 */
export function stableHash(value: unknown): string {
  const hash = createHash("sha256");
  const work: ({ value: unknown } | string)[] = [{ value }];
  while (work.length > 0) {
    const item = work.pop()!;
    if (typeof item === "string") { hash.update(item, "utf8"); continue; }
    const v = item.value;
    if (Array.isArray(v)) {
      hash.update("[");
      work.push("]");
      for (let i = v.length - 1; i >= 0; i--) { work.push({ value: v[i] }); if (i > 0) work.push(","); }
    } else if (v !== null && typeof v === "object") {
      const names = Object.keys(v).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort();
      hash.update("{");
      work.push("}");
      for (let i = names.length - 1; i >= 0; i--) { work.push({ value: (v as Record<string, unknown>)[names[i]!] }); work.push(`${JSON.stringify(names[i])}:`); if (i > 0) work.push(","); }
    } else {
      hash.update(typeof v === "bigint" ? `${v}n` : JSON.stringify(v) ?? "null", "utf8");
    }
  }
  return hash.digest("hex");
}

/**
 * The readings of a body that holds JSON: first the one that keeps every integer above 2^53 as the digits that the sender wrote (as a string), and when the body has such a number, second the one that
 * every other reader makes (the number, with the digits that a double keeps). Throws when the text is not JSON. A body that the reviver cannot handle (one nested very deeply) has the plain reading only.
 */
export function bodyReadings(text: string): unknown[] {
  let unsafe = false;
  try {
    const exact = JSON.parse(text, (_name: string, value: unknown, context?: { source?: string }) => {
      if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source)) { unsafe = true; return context.source; }
      return value;
    });
    return unsafe ? [exact, JSON.parse(text)] : [exact];
  } catch {
    return [JSON.parse(text)];
  }
}
