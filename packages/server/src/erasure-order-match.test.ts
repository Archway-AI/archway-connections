import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  clickHouseOrderMatchClause,
  extractRowOrderId,
  hasConflictingOrderId,
  MAX_ORDER_MATCH_PROP_BYTES,
  pgRefundOrderMatch,
  type OrderIdRow,
} from "./erasure-order-match.ts";

const pgDialect = new PgDialect();

function quoteCh(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

/**
 * Behavioral reference evaluator mirroring the exact Postgres `pgRefundOrderMatch` & ClickHouse
 * `clickHouseOrderMatchClause` SQL predicates so every adversarial case is cross-checked for
 * 3-engine parity without requiring live Postgres or ClickHouse.
 */
function evalSqlRefundParity(
  row: { readonly eventId: string; readonly orderId?: string | null; readonly refundId?: string | null },
  targetOrderIds: ReadonlySet<string>,
): boolean {
  const trimmedOrderId = (row.orderId ?? "").trim();
  if (trimmedOrderId.length > 0) {
    return Buffer.byteLength(trimmedOrderId, "utf8") <= MAX_ORDER_MATCH_PROP_BYTES && targetOrderIds.has(trimmedOrderId);
  }
  if (!row.eventId.startsWith("refund_")) return false;
  const trimmedRefundId = (row.refundId ?? "").trim();
  if (trimmedRefundId.length > 0) {
    if (Buffer.byteLength(trimmedRefundId, "utf8") > MAX_ORDER_MATCH_PROP_BYTES) return false;
    const suffix = `_${trimmedRefundId}`;
    if (!row.eventId.endsWith(suffix)) return false;
    if (row.eventId.length <= 8 + trimmedRefundId.length) return false;
    const extracted = row.eventId.slice(7, row.eventId.length - 1 - trimmedRefundId.length);
    return targetOrderIds.has(extracted);
  }
  const rest = row.eventId.slice(7);
  const lastIdx = rest.lastIndexOf("_");
  if (lastIdx <= 0) return false;
  return targetOrderIds.has(rest.slice(0, lastIdx));
}

describe("cross-engine erasure order-ID matching (TypeScript / Postgres / ClickHouse)", () => {
  const parityMatrix: readonly {
    readonly label: string;
    readonly row: OrderIdRow;
    readonly expectedOrderId: string | undefined;
    readonly checkRefundSql?: boolean;
  }[] = [
    {
      label: "explicit order_id with underscores overrides event_id",
      row: { eventId: "refund_other_r1", orderId: "  552_us_west  ", refundId: "r1" },
      expectedOrderId: "552_us_west",
      checkRefundSql: true,
    },
    {
      label: "numeric order_id is stringified",
      row: { eventId: "purchase_ignored", orderId: 90421, refundId: undefined },
      expectedOrderId: "90421",
    },
    {
      label: "purchase event_id with underscores preserves full order ID (#87)",
      row: { eventId: "purchase_ord_552_us", orderId: null, refundId: null },
      expectedOrderId: "ord_552_us",
    },
    {
      label: "refund event_id with underscore order ID and no explicit refund_id strips only last token (#87)",
      row: { eventId: "refund_ord_552_us_ref9", orderId: "", refundId: "" },
      expectedOrderId: "ord_552_us",
      checkRefundSql: true,
    },
    {
      label: "refund event_id with underscore refund_id strips exact explicit suffix (#88)",
      row: { eventId: "refund_552_ext_901", orderId: null, refundId: "ext_901" },
      expectedOrderId: "552",
      checkRefundSql: true,
    },
    {
      label: "refund event_id with whitespace-padded explicit refund_id trims identically across engines (#88)",
      row: { eventId: "refund_552_us_ext_901", orderId: "   ", refundId: "  ext_901  " },
      expectedOrderId: "552_us",
      checkRefundSql: true,
    },
    {
      label: "explicit mismatched refund_id refuses fallback to last-underscore splitting (#88)",
      row: { eventId: "refund_552_ext_901", orderId: null, refundId: "different_999" },
      expectedOrderId: undefined,
      checkRefundSql: true,
    },
    {
      label: "explicit refund_id matching entire body leaves empty order ID and returns undefined",
      row: { eventId: "refund__ext_901", orderId: null, refundId: "ext_901" },
      expectedOrderId: undefined,
      checkRefundSql: true,
    },
    {
      label: "refund event_id missing second underscore returns undefined",
      row: { eventId: "refund_552", orderId: null, refundId: null },
      expectedOrderId: undefined,
      checkRefundSql: true,
    },
    {
      label: "non-commerce event without order_id returns undefined",
      row: { eventId: "page_view_123", orderId: undefined, refundId: undefined },
      expectedOrderId: undefined,
    },
  ];

  it("extracts identical order IDs across every #87/#88 adversarial edge case and matches SQL parity", () => {
    for (const tc of parityMatrix) {
      const actual = extractRowOrderId(tc.row);
      assert.equal(actual, tc.expectedOrderId, tc.label);

      if (tc.checkRefundSql) {
        const orderIdStr = typeof tc.row.orderId === "string" ? tc.row.orderId : null;
        const refundIdStr = typeof tc.row.refundId === "string" ? tc.row.refundId : null;
        const targets = new Set(tc.expectedOrderId ? [tc.expectedOrderId] : ["552", "552_ext"]);
        const sqlMatched = evalSqlRefundParity(
          { eventId: tc.row.eventId, orderId: orderIdStr, refundId: refundIdStr },
          targets,
        );
        assert.equal(sqlMatched, tc.expectedOrderId !== undefined, `SQL parity mismatch: ${tc.label}`);
      }
    }

    // Two-direction regression from PR #88: erasing "552" must match refund_552_ext_901 (refund_id=ext_901),
    // while erasing "552_ext" must NOT match it.
    const refundRow: OrderIdRow = { eventId: "refund_552_ext_901", orderId: null, refundId: "ext_901" };
    assert.equal(hasConflictingOrderId(refundRow, new Set(["552"])), false);
    assert.equal(hasConflictingOrderId(refundRow, new Set(["552_ext"])), true);
    assert.equal(hasConflictingOrderId(refundRow, new Set()), true);
  });

  it("emits canonical PostgreSQL pgRefundOrderMatch SQL without naive split_part truncation", () => {
    const query = pgDialect.sqlToQuery(
      pgRefundOrderMatch(
        sql`event_id`,
        sql`properties ->> 'order_id'`,
        sql`properties ->> 'refund_id'`,
        sql`ARRAY['552_us']::text[]`,
      ),
    );
    assert.match(query.sql, /btrim\(COALESCE\(\(properties ->> 'order_id'\), ''\)\)/);
    assert.match(query.sql, /btrim\(COALESCE\(\(properties ->> 'refund_id'\), ''\)\)/);
    assert.match(query.sql, /octet_length\(.+\) <= 1024/);
    assert.match(query.sql, /right\(event_id, length\(.+\) \+ 1\)/);
    assert.match(query.sql, /regexp_replace\(substring\(event_id FROM 8\), '_\[\^_\]\+\$', ''\)/);
    assert.equal(/split_part\s*\(\s*event_id/i.test(query.sql), false, "must never use naive split_part(event_id, '_', 2)");
  });

  it("emits canonical ClickHouse order-match SQL enforcing trust >= 2, occurred_at cutoff, trimBoth, and explicit refund_id", () => {
    const clause = clickHouseOrderMatchClause({
      orderIds: ["552", "ord_552_us"],
      quoteString: quoteCh,
      orderCutoffSql: " AND occurred_at <= '2026-12-25 18:00:00.000'",
    });
    assert.match(clause, /trust >= 2 AND event_name IN \('purchase', 'refund'\)/);
    assert.match(clause, /trimBoth\(coalesce\(order_id, ''\)\)/);
    assert.match(clause, /trimBoth\(JSONExtractString\(properties_json, 'refund_id'\)\)/);
    assert.match(clause, /event_id IN \('purchase_552', 'purchase_ord_552_us'\)/);
    assert.match(clause, /endsWith\(event_id, concat\('_', trimBoth\(JSONExtractString\(properties_json, 'refund_id'\)\)\)\)/);
    assert.match(clause, /AND occurred_at <= '2026-12-25 18:00:00\.000'\)$/);
    assert.equal(/splitByChar\('_', event_id\)\[2\]/.test(clause), false, "must never truncate with splitByChar[2]");
  });
});
