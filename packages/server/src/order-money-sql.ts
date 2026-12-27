// The money of an order, in SQL, for the reports that credit a sale: the link attribution report (links/attribution-loop.ts) and the creator credit report
// (creators/credit-report.ts). Both take their amounts from verified (trust >= 2) events, by the same rules.
//   Purchase   `value_minor` of the one purchase event that the report chose for the order (0 when it is no number), and its `currency` in upper case.
//   Refunds    the verified `refund` events of the order in the purchase's currency, or with no currency, whatever their date. The order of a refund is `properties.order_id`;
//              when the consent gate removed it, the one inside the event id `refund_<order>_<refund id>`. Copies with one `refund_id` (else the one
//              inside the event id, else the event id)
//              are one refund, so a refund that two sources sent counts once: its individual amount comes from the copy with the highest trust, then the first received, that
//              has one, and its cumulative figure is the largest of the copies, because one source can send the first and another source the second. The amount is the sum of the individual amounts (`refund_minor`, else
//              `value_minor` when there is no cumulative figure) or the largest cumulative snapshot, whichever is larger, and never more than the purchase.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

/** The select list `gross, currency` of a purchase event, from the SQL of its `properties`. */
export const purchaseMoney = (properties: SQL): SQL => sql`
  CASE WHEN jsonb_typeof(${properties} -> 'value_minor') = 'number' THEN (${properties} ->> 'value_minor')::numeric ELSE 0 END AS gross,
  upper(${properties} ->> 'currency') AS currency`;

/**
 * The common table expression `refunds`: one row for each order of `purchases`, with its columns and `amount`, what was refunded (0 without a refund, or the purchase's own amount when
 * that is below 0). `purchases` names an earlier one with one row for each order and the columns `order_id`, `gross`, `currency` and `credit`, the id that the report credits.
 * The refunds of the workspace are read once, each with the order that it names, and grouped with the purchases by order. They are not joined: the planner cannot estimate the row
 * security filter, expects one row from each side, and would compare every order with every refund.
 */
export const refundCtes = (workspaceId: string, purchases: SQL, credit: SQL): SQL => sql`
  refund_copies AS (
    SELECT COALESCE(r.order_id,
                    CASE WHEN starts_with(e.event_id, 'refund_') AND right(e.event_id, length(r.refund_id) + 1) = '_' || r.refund_id AND length(e.event_id) >= length(r.refund_id) + 8
                         THEN substr(e.event_id, 8, length(e.event_id) - length(r.refund_id) - 8) END) AS order_id,
           COALESCE(r.refund_id, CASE WHEN starts_with(e.event_id, 'refund_' || r.order_id || '_') THEN NULLIF(substr(e.event_id, length(r.order_id) + 9), '') END, e.event_id) AS refund, upper(e.payload -> 'properties' ->> 'currency') AS currency,
           CASE WHEN jsonb_typeof(e.payload -> 'properties' -> 'refund_minor') = 'number' THEN (e.payload -> 'properties' ->> 'refund_minor')::numeric
                WHEN e.payload -> 'properties' -> 'cumulative_refund_minor' IS NULL AND jsonb_typeof(e.payload -> 'properties' -> 'value_minor') = 'number' THEN (e.payload -> 'properties' ->> 'value_minor')::numeric END AS single,
           CASE WHEN jsonb_typeof(e.payload -> 'properties' -> 'cumulative_refund_minor') = 'number' THEN (e.payload -> 'properties' ->> 'cumulative_refund_minor')::numeric END AS cumulative,
           e.trust, e.received_at, e.id
    FROM events e CROSS JOIN LATERAL (SELECT e.payload -> 'properties' ->> 'order_id' AS order_id, e.payload -> 'properties' ->> 'refund_id' AS refund_id) r
    WHERE e.workspace_id = ${workspaceId}::uuid AND e.event_name = 'refund' AND e.trust >= 2
  ),
  order_lines AS ( -- each purchase (refund IS NULL) and every refund
    SELECT order_id, NULL AS refund, currency, NULL::numeric AS single, NULL::numeric AS cumulative, NULL::smallint AS trust, NULL::timestamptz AS received_at, NULL::uuid AS id, gross, ${credit} FROM ${purchases}
    UNION ALL
    SELECT order_id, refund, currency, single, cumulative, trust, received_at, id, NULL, NULL FROM refund_copies
  ),
  refund_events AS (
    SELECT order_id, refund, order_currency, max(gross) AS gross, (array_agg(${credit}) FILTER (WHERE refund IS NULL))[1] AS ${credit},
           (array_agg(single ORDER BY trust DESC, received_at, id) FILTER (WHERE single IS NOT NULL))[1] AS single, max(cumulative) AS cumulative
    FROM (
      SELECT *, bool_or(refund IS NULL) OVER o AS purchased, max(currency) FILTER (WHERE refund IS NULL) OVER o AS order_currency FROM order_lines WINDOW o AS (PARTITION BY order_id)
    ) l
    WHERE purchased AND (refund IS NULL OR currency IS NULL OR currency IS NOT DISTINCT FROM order_currency)
    GROUP BY order_id, refund, order_currency
  ),
  refunds AS (
    SELECT order_id, order_currency AS currency, max(gross) AS gross, (array_agg(${credit}) FILTER (WHERE refund IS NULL))[1] AS ${credit},
           LEAST(GREATEST(COALESCE(sum(single), 0), COALESCE(max(cumulative), 0)), max(gross)) AS amount
    FROM refund_events GROUP BY order_id, order_currency
  )`;
