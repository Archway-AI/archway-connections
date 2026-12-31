/**
 * Single source of truth for extracting and matching commerce order IDs during privacy erasures
 * across TypeScript, PostgreSQL (`cdp_events` / `events`), and ClickHouse (`events`).
 *
 * All three engines share the exact same rules so underscore-containing order IDs (e.g. `552_us`)
 * and explicit underscore-containing refund IDs (e.g. `refund_552_ext_901` with `refund_id="ext_901"`
 * when consent strips `properties.order_id`) never diverge across engines:
 *   1. Explicit trimmed `properties.order_id` (<= 1024 bytes) always wins when non-empty.
 *   2. Otherwise `purchase_<oid>` yields `<oid>`.
 *   3. Otherwise `refund_<oid>_<refund_id>`:
 *      - When explicit trimmed `properties.refund_id` is non-empty (<= 1024 bytes), strip ONLY the
 *        exact `_${refund_id}` suffix and NEVER fall back to last-underscore splitting.
 *      - When `properties.refund_id` is empty/absent, strip the final `_`-delimited token.
 */
import { sql, type SQL } from "drizzle-orm";

export const MAX_ORDER_MATCH_PROP_BYTES = 1024;

/**
 * Required row projection for TypeScript order-ID extraction.
 * Both `orderId` and `refundId` are intentionally required properties (pass `null`/`undefined`
 * explicitly when selected from SQL) so callers cannot silently omit `properties -> 'refund_id'`.
 */
export interface OrderIdRow {
  readonly eventId: string;
  readonly orderId: unknown;
  readonly refundId: unknown;
}

function normalizeScalarProp(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

/**
 * Extracts the canonical order ID from a stored event row without truncating underscore-containing
 * order IDs or ignoring an explicit `properties.refund_id` suffix.
 */
export function extractRowOrderId(row: OrderIdRow): string | undefined {
  const orderId = normalizeScalarProp(row.orderId);
  if (orderId !== undefined) return orderId;
  if (row.eventId.startsWith("purchase_")) {
    return row.eventId.slice("purchase_".length) || undefined;
  }
  if (row.eventId.startsWith("refund_")) {
    const body = row.eventId.slice("refund_".length);
    const refundId = normalizeScalarProp(row.refundId);
    if (refundId !== undefined) {
      // Explicit refund_id present: strip exact `_${refundId}` suffix and never fall back to
      // last-underscore splitting, matching pgRefundOrderMatch and clickHouseOrderMatchClause.
      const suffix = `_${refundId}`;
      if (body.length > suffix.length && body.endsWith(suffix)) {
        return body.slice(0, body.length - suffix.length) || undefined;
      }
      return undefined;
    }
    const lastUnderscore = body.lastIndexOf("_");
    return lastUnderscore > 0 ? body.slice(0, lastUnderscore) : undefined;
  }
  return undefined;
}

/**
 * Returns true when `row` resolves to an order ID outside `allowedOrderIds` (or any order ID when
 * `allowedOrderIds` is empty).
 */
export function hasConflictingOrderId(
  row: OrderIdRow,
  allowedOrderIds: ReadonlySet<string>,
): boolean {
  const oid = extractRowOrderId(row);
  if (oid === undefined) return false;
  return allowedOrderIds.size === 0 || !allowedOrderIds.has(oid);
}

/**
 * PostgreSQL predicate matching refund rows by explicit trimmed `order_id` or `refund_<oid>_<refund_id>`
 * without truncating underscore-containing order IDs or falling back when `refund_id` is explicit.
 */
export function pgRefundOrderMatch(
  eventIdExpr: SQL,
  orderIdPropExpr: SQL,
  refundIdPropExpr: SQL,
  orderIdsArrayExpr: SQL,
): SQL {
  const trimmedOrderId = sql`btrim(COALESCE((${orderIdPropExpr}), ''))`;
  const trimmedRefundId = sql`btrim(COALESCE((${refundIdPropExpr}), ''))`;
  const maxBytes = sql.raw(String(MAX_ORDER_MATCH_PROP_BYTES));
  return sql`(
    (${trimmedOrderId} <> '' AND octet_length(${trimmedOrderId}) <= ${maxBytes} AND ${trimmedOrderId} = ANY(${orderIdsArrayExpr}))
    OR (${trimmedOrderId} = '' AND ${eventIdExpr} LIKE 'refund!_%' ESCAPE '!' AND (
      (${trimmedRefundId} <> '' AND octet_length(${trimmedRefundId}) <= ${maxBytes}
        AND right(${eventIdExpr}, length(${trimmedRefundId}) + 1) = '_' || ${trimmedRefundId}
        AND length(${eventIdExpr}) > 8 + length(${trimmedRefundId})
        AND substring(${eventIdExpr} FROM 8 FOR GREATEST(length(${eventIdExpr}) - 8 - length(${trimmedRefundId}), 0)) = ANY(${orderIdsArrayExpr}))
      OR (${trimmedRefundId} = ''
        AND ${eventIdExpr} LIKE 'refund!_%!_%' ESCAPE '!'
        AND regexp_replace(substring(${eventIdExpr} FROM 8), '_[^_]+$', '') = ANY(${orderIdsArrayExpr}))
    ))
  )`;
}

export interface ClickHouseOrderMatchOptions {
  readonly orderIds: readonly string[];
  readonly quoteString: (value: string) => string;
  /** Optional ` AND occurred_at <= '...'` cutoff clause (empty string when unbounded). */
  readonly orderCutoffSql: string;
}

/**
 * ClickHouse predicate matching authenticated server commerce (`trust >= 2` and `purchase`/`refund`)
 * rows by complete trimmed `order_id`, exact `purchase_<oid>`, or exact `refund_<oid>_<refund_id>`
 * honoring explicit `properties_json.refund_id` without underscore truncation.
 */
export function clickHouseOrderMatchClause(opts: ClickHouseOrderMatchOptions): string {
  const list = (values: readonly string[]): string => values.map((v) => opts.quoteString(v)).join(", ");
  const orderList = list(opts.orderIds);
  const purchaseIds = list(opts.orderIds.map((id) => `purchase_${id}`));
  const orderIdExpr = "trimBoth(coalesce(order_id, ''))";
  const refundIdExpr = "trimBoth(JSONExtractString(properties_json, 'refund_id'))";
  const refundMatch = `(startsWith(event_id, 'refund_') AND ((notEmpty(${refundIdExpr}) AND endsWith(event_id, concat('_', ${refundIdExpr})) AND length(event_id) > 8 + length(${refundIdExpr}) AND substring(event_id, 8, greatest(toInt64(length(event_id)) - 8 - toInt64(length(${refundIdExpr})), 0)) IN (${orderList})) OR (empty(${refundIdExpr}) AND arrayStringConcat(arrayPopBack(arrayPopFront(splitByChar('_', event_id))), '_') IN (${orderList}))))`;
  return `(trust >= 2 AND event_name IN ('purchase', 'refund') AND ((${orderIdExpr} != '' AND ${orderIdExpr} IN (${orderList})) OR (${orderIdExpr} = '' AND (event_id IN (${purchaseIds}) OR ${refundMatch})))${opts.orderCutoffSql})`;
}
