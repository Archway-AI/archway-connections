import { sql } from "drizzle-orm";
import { events } from "./schema.ts";

/** Custom events may carry arbitrary JSON in these fields. Keep oversized values out of B-tree tuples. */
export function matchesCommerceId(key: "order_id" | "checkout_id", id: string) {
  const value = key === "order_id"
    ? sql`(${events.payload} -> 'properties' ->> 'order_id')`
    : sql`(${events.payload} -> 'properties' ->> 'checkout_id')`;
  return Buffer.byteLength(id) <= 1024
    ? sql`(octet_length(${value}) <= 1024 AND ${value} = ${id})`
    : sql`${value} = ${id}`;
}
