// The money of an order, in SQL, for the reports that credit a sale: the link attribution report (links/attribution-loop.ts) and the creator credit report
// (creators/credit-report.ts). Both take their amounts from verified (trust >= 2) events, by the same rules.
//   Purchase   `value_minor` of the one purchase event that the report chose for the order (0 when it is no number), and its `currency` in upper case.
//   Refunds    the verified `refund` events of the order in the purchase's currency, or with no currency, whatever their date. The order of a refund is `properties.order_id`;
//              when the consent gate removed it, the one inside the event id `refund_<order>_<refund id>`. One for each refund (`refund_id`, else the event id; the highest
//              trust, then the first received), so a refund that two sources sent counts once. The amount is the sum of the individual amounts (`refund_minor`, else
//              `value_minor` when there is no cumulative figure) or the largest cumulative snapshot, whichever is larger, and never more than the purchase.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

/** The select list `gross, currency` of a purchase event, from the SQL of its `properties`. */
export const purchaseMoney = (properties: SQL): SQL => sql`
  CASE WHEN jsonb_typeof(${properties} -> 'value_minor') = 'number' THEN (${properties} ->> 'value_minor')::numeric ELSE 0 END AS gross,
  upper(${properties} ->> 'currency') AS currency`;

/**
 * The common table expressions `refund_events` and `refunds (order_id, amount)`. `purchases` names an earlier one with the columns `order_id`, `gross` and `currency` and one row for
 * each order. `refunds` then holds one row for each of its orders, with the amount 0 (or the purchase's own, when that is below 0) for an order without a refund.
 */
export const refundCtes = (workspaceId: string, purchases: SQL): SQL => sql`
  refund_events AS (
    SELECT DISTINCT ON (p.order_id, COALESCE(e.payload -> 'properties' ->> 'refund_id', e.event_id)) p.order_id,
           CASE WHEN jsonb_typeof(e.payload -> 'properties' -> 'refund_minor') = 'number' THEN (e.payload -> 'properties' ->> 'refund_minor')::numeric
                WHEN e.payload -> 'properties' -> 'cumulative_refund_minor' IS NULL AND jsonb_typeof(e.payload -> 'properties' -> 'value_minor') = 'number' THEN (e.payload -> 'properties' ->> 'value_minor')::numeric
                ELSE 0 END AS single,
           CASE WHEN jsonb_typeof(e.payload -> 'properties' -> 'cumulative_refund_minor') = 'number' THEN (e.payload -> 'properties' ->> 'cumulative_refund_minor')::numeric ELSE 0 END AS cumulative
    FROM ${purchases} p
    JOIN events e ON e.workspace_id = ${workspaceId}::uuid AND e.event_name = 'refund' AND e.trust >= 2
      AND (e.payload -> 'properties' ->> 'order_id' = p.order_id
           OR (e.payload -> 'properties' ->> 'order_id' IS NULL AND e.event_id = 'refund_' || p.order_id || '_' || (e.payload -> 'properties' ->> 'refund_id')))
      AND (e.payload -> 'properties' ->> 'currency' IS NULL OR upper(e.payload -> 'properties' ->> 'currency') IS NOT DISTINCT FROM p.currency)
    ORDER BY p.order_id, COALESCE(e.payload -> 'properties' ->> 'refund_id', e.event_id), e.trust DESC, e.received_at, e.id
  ),
  refunds AS (
    SELECT p.order_id, LEAST(COALESCE(f.amount, 0), p.gross) AS amount
    FROM ${purchases} p
    LEFT JOIN (SELECT order_id, GREATEST(sum(single), max(cumulative)) AS amount FROM refund_events GROUP BY order_id) f ON f.order_id = p.order_id
  )`;
