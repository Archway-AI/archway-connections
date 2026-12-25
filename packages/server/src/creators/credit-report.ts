// The creator credit report: a shopper types a creator's discount code at checkout, and the creator gets the sale, also when the shopper never clicked a link. It does not look at
// links at all, and the link attribution report does not look at codes. One order can be in both, so the two reports are never added together.
//
// Which order credits whom:
//   verified   only `purchase` events with trust >= 2. A browser event never creates credit.
//   name       `properties.order_id`, else the id in the event id `purchase_<id>`. A purchase with neither (the webhook source below analytics consent) cannot be matched with its
//              refunds or with a refusal. It gets no credit and is counted in `unidentified_orders`.
//   one copy   of the verified copies of an order that hold a code, one is used: the highest trust, then the first received, then the id. Its codes, its time and its money count.
//              The window takes the order by the time of that copy, whichever copies the other sources sent and when.
//   code       the codes are read in stored order (`discount_codes`, else `coupon`). The first that a creator owned at the order's time (starts_at <= t < ends_at) takes the whole order.
//   refused    the code is part of the sale, not of browsing, so an order with no stated consent is credited. It is left out when a refusal of analytics consent (kind order, checkout
//              or visitor, covering the order's time) or an erasure tombstone matches a key of the order: what its hash reaches (`attribution_reach`, migration 0023) and what its
//              attribution fact holds, as `order_attribution_readable` reads them. A closure of one order and a refusal of marketing consent do not count. A fact that prune emptied
//              leaves its order out: it was hidden, and nothing says why any more. So an order that was hidden only because a later copy differed is left out after a prune too.
//              A left-out order is only counted, in `refused_orders`. The check runs only for orders that a code would credit.
// The answer is computed at read time, so a later refusal or erasure changes the next report. Money: order-money-sql.ts, which the link attribution report shares. The report is in one
// currency: the one asked for, else that of the most credited orders. An order in another currency is counted in `other_currency_orders` and adds no money.
// The report holds no order id, event id, visitor id or person key: creator names and keys, codes, counts and sums.
import { asc, eq, sql } from "drizzle-orm";
import { runWithWorkspaceScope } from "../db/client.ts";
import { codeKey, creatorCodes, creators } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { DEFAULT_REPORT_DAYS, MAX_REPORT_DAYS, pickCurrency } from "../links/attribution-loop.ts";
import { purchaseMoney, refundCtes } from "../order-money-sql.ts";

/** The creators a report lists, by net revenue, then orders, then key. The totals are over every creator. */
export const MAX_REPORT_CREATORS = 1000;

type Money = { credited_orders: number; credited_gross_revenue_minor: number; credited_refunds_minor: number; credited_net_revenue_minor: number; other_currency_orders: number };

export type CreatorCreditRow = Money & {
  creator_id: string;
  key: string;
  name: string;
  codes: { code: string; starts_at: string; ends_at: string | null; credited_orders: number; credited_net_revenue_minor: number }[];
};

export type CreatorCreditReport = {
  workspace_id: string;
  window: { days: number; from: string; to: string };
  currency: string | null;
  model: "discount_code";
  privacy: { order_source: "verified_purchases"; refused_orders: "left_out" };
  creators: CreatorCreditRow[];
  totals: Money & { refused_orders: number; unidentified_orders: number };
};

/** The orders of one assignment, outcome and currency. */
type Aggregate = { outcome: "credited" | "refused" | "unidentified"; code_id: string; currency: string | null; orders: string | number; gross: string | number; refunds: string | number };

/** The report for the window [now - days, now), from one snapshot (one read-only REPEATABLE READ transaction). */
export async function creatorCreditReport(deps: Deps, workspaceId: string, q: { days?: number; currency?: string } = {}): Promise<CreatorCreditReport> {
  const days = Math.min(Math.max(Math.trunc(q.days ?? DEFAULT_REPORT_DAYS), 1), MAX_REPORT_DAYS);
  const to = nowOf(deps);
  const from = new Date(to.getTime() - days * 86_400_000);
  const ws = workspaceId;
  const [fromIso, toIso] = [from.toISOString(), to.toISOString()];

  const inWindow = (at: ReturnType<typeof sql>) => sql`${at} >= ${fromIso}::timestamptz AND ${at} < ${toIso}::timestamptz`;
  const verified = sql`e.workspace_id = ${ws}::uuid AND e.event_name = 'purchase' AND e.trust >= 2`;
  // One copy of a purchase. `codes` is the list that it holds, in stored order, or NULL.
  const copy = sql`e.id, e.trust, e.received_at, e.occurred_at, e.payload -> 'properties' AS properties,
    COALESCE(NULLIF(e.payload -> 'properties' ->> 'order_id', ''), CASE WHEN starts_with(e.event_id, 'purchase_') THEN NULLIF(substr(e.event_id, 10), '') END) AS order_id,
    CASE WHEN jsonb_typeof(e.payload -> 'properties' -> 'discount_codes') = 'array' AND e.payload -> 'properties' -> 'discount_codes' <> '[]'::jsonb THEN e.payload -> 'properties' -> 'discount_codes'
         WHEN jsonb_typeof(e.payload -> 'properties' -> 'coupon') = 'string' AND e.payload -> 'properties' ->> 'coupon' <> '' THEN jsonb_build_array(e.payload -> 'properties' -> 'coupon') END AS codes`;

  const read = await runWithWorkspaceScope(ws, () =>
    deps.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL jit = off`);
      const people = await tx.select().from(creators).where(eq(creators.workspaceId, ws));
      const codes = await tx.select().from(creatorCodes).where(eq(creatorCodes.workspaceId, ws)).orderBy(asc(creatorCodes.startsAt), asc(creatorCodes.createdAt), asc(creatorCodes.id));
      // `copies` holds every code-holding copy of each order that has one in the window, also a copy outside the window: each lookup of `names` uses an index of events.
      const orders = await tx.execute<Aggregate>(sql`
        WITH owners AS (
          SELECT c.id AS code_id, ${codeKey(sql`c.code`)} AS code, c.starts_at, c.ends_at FROM creator_codes c WHERE c.workspace_id = ${ws}::uuid
        ),
        windowed AS MATERIALIZED (
          SELECT ${copy} FROM events e WHERE ${verified} AND ${inWindow(sql`e.occurred_at`)}
        ),
        names AS (
          SELECT DISTINCT order_id FROM windowed WHERE order_id IS NOT NULL AND codes IS NOT NULL
        ),
        copies AS (
          SELECT * FROM windowed WHERE codes IS NOT NULL
          UNION ALL
          SELECT m.* FROM names n
          CROSS JOIN LATERAL (
            SELECT ${copy} FROM events e WHERE ${verified} AND e.event_id = 'purchase_' || n.order_id
            UNION ALL
            SELECT ${copy} FROM events e WHERE ${verified} AND e.payload -> 'properties' ->> 'order_id' = n.order_id AND octet_length((e.payload -> 'properties' ->> 'order_id')) <= 1024
          ) m
          WHERE m.order_id = n.order_id AND m.codes IS NOT NULL
        ),
        chosen AS (
          SELECT DISTINCT ON (order_id, CASE WHEN order_id IS NULL THEN id END) * FROM copies
          ORDER BY order_id, CASE WHEN order_id IS NULL THEN id END, trust DESC, received_at, id
        ),
        credited AS (
          SELECT DISTINCT ON (c.id) c.id, c.order_id, c.occurred_at, c.properties, o.code_id
          FROM chosen c
          CROSS JOIN LATERAL jsonb_array_elements(c.codes) WITH ORDINALITY AS t(code, n)
          JOIN owners o ON jsonb_typeof(t.code) = 'string' AND o.code = ${codeKey(sql`t.code #>> '{}'`)}
            AND o.starts_at <= c.occurred_at AND (o.ends_at IS NULL OR c.occurred_at < o.ends_at)
          WHERE ${inWindow(sql`c.occurred_at`)}
          ORDER BY c.id, t.n
        ),
        judged AS (
          SELECT c.*, c.order_id IS NOT NULL AND (
            -- A fact with no hash is one that prune emptied because the view hid it. Nothing says why any more, so the order stays out.
            (a.order_id IS NOT NULL AND a.order_hash IS NULL)
            OR EXISTS (
              SELECT 1
              -- The keys of the order: what its hash reaches, and what its stored attribution fact holds (the cart's visitor is on the fact only, with no link to it).
              FROM (SELECT ARRAY(SELECT h.hash FROM attribution_reach(${ws}::uuid, ARRAY[encode(sha256(convert_to('erasure:order:' || k.id, 'UTF8')), 'hex'), a.checkout_hash]) h)
                      || COALESCE(a.person_hashes, '{}') || ARRAY[a.visitor_hash] AS hashes OFFSET 0) r
              WHERE EXISTS (SELECT 1 FROM attribution_refusals f WHERE f.workspace_id = ${ws}::uuid AND f.kind = ANY (ARRAY['order', 'checkout', 'visitor']) AND f.scope = 'analytics'
                              AND f.subject_hash = ANY (r.hashes) AND c.occurred_at <= f.covers_until)
                 OR EXISTS (SELECT 1 FROM privacy_erasure_tombstones s WHERE s.workspace_id = ${ws}::uuid AND s.person_key_hash = ANY (r.hashes))
            )
          ) AS refused
          FROM credited c
          -- The id as attribution reads it (trimmed).
          CROSS JOIN LATERAL (SELECT btrim(c.order_id, E' \\t\\n\\r\\f\\x0B') AS id) k
          LEFT JOIN order_attribution a ON a.workspace_id = ${ws}::uuid AND a.order_id = k.id
        ),
        purchases AS (
          SELECT order_id, ${purchaseMoney(sql`properties`)} FROM judged WHERE order_id IS NOT NULL AND NOT refused
        ),
        ${refundCtes(ws, sql`purchases`)}
        SELECT CASE WHEN j.order_id IS NULL THEN 'unidentified' WHEN j.refused THEN 'refused' ELSE 'credited' END AS outcome,
               j.code_id::text AS code_id, p.currency, count(*) AS orders, COALESCE(sum(p.gross), 0) AS gross, COALESCE(sum(f.amount), 0) AS refunds
        FROM judged j
        LEFT JOIN purchases p ON p.order_id = j.order_id
        LEFT JOIN refunds f ON f.order_id = j.order_id
        GROUP BY 1, 2, 3`);
      return { people, codes, orders: orders.rows };
    }, { isolationLevel: "repeatable read", accessMode: "read only" }),
  );

  const credited = read.orders.filter((o) => o.outcome === "credited");
  const currency = q.currency?.trim().toUpperCase() || pickCurrency(credited);
  const total = (rows: readonly Aggregate[], pick: (o: Aggregate) => string | number) => rows.reduce((sum, o) => sum + Number(pick(o)), 0);
  const moneyOf = (rows: readonly Aggregate[]): Money => {
    const same = rows.filter((o) => o.currency === currency);
    const [gross, refunds] = [total(same, (o) => o.gross), total(same, (o) => o.refunds)];
    const orders = total(same, (o) => o.orders);
    return {
      credited_orders: orders, credited_gross_revenue_minor: gross, credited_refunds_minor: refunds, credited_net_revenue_minor: gross - refunds,
      other_currency_orders: total(rows, (o) => o.orders) - orders,
    };
  };
  const byCode = Map.groupBy(credited, (o) => o.code_id);
  const byCreator = Map.groupBy(read.codes, (c) => c.creatorId);
  const rows = read.people.map((person): CreatorCreditRow => {
    const held = byCreator.get(person.id) ?? [];
    return {
      creator_id: person.id, key: person.key, name: person.name,
      ...moneyOf(held.flatMap((c) => byCode.get(c.id) ?? [])),
      codes: held.map((c) => {
        const m = moneyOf(byCode.get(c.id) ?? []);
        return {
          code: c.code, starts_at: c.startsAt.toISOString(), ends_at: c.endsAt?.toISOString() ?? null,
          credited_orders: m.credited_orders, credited_net_revenue_minor: m.credited_net_revenue_minor,
        };
      }),
    };
  });
  rows.sort((a, b) => b.credited_net_revenue_minor - a.credited_net_revenue_minor || b.credited_orders - a.credited_orders || (a.key < b.key ? -1 : 1));
  return {
    workspace_id: ws,
    window: { days, from: fromIso, to: toIso },
    currency,
    model: "discount_code",
    privacy: { order_source: "verified_purchases", refused_orders: "left_out" },
    creators: rows.slice(0, MAX_REPORT_CREATORS),
    totals: {
      ...moneyOf(credited),
      refused_orders: total(read.orders.filter((o) => o.outcome === "refused"), (o) => o.orders),
      unidentified_orders: total(read.orders.filter((o) => o.outcome === "unidentified"), (o) => o.orders),
    },
  };
}
