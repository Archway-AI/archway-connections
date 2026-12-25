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
//   refused    the code is part of the sale, not of browsing, so an order with no stated consent is credited. It is left out when its attribution fact is hidden: the shopper refused or
//              withdrew analytics consent or was erased, or copies of the order disagree, which closes it for good (order-attribution.ts). `order_attribution_readable` decides that, so
//              a prune changes nothing. An order without a fact is left out when a refusal of analytics consent or an erasure tombstone matches a key that its hash reaches, or
//              when a prune removed its fact. A
//              refusal of marketing consent does not count. A left-out order is only counted, in `refused_orders`. The check runs only for orders that a code would credit.
// The answer is computed at read time, so a later refusal or erasure changes the next report. Money: order-money-sql.ts, which the link attribution report shares. The report is in one
// currency: the one asked for, else that of the most credited orders. An order in another currency is counted in `other_currency_orders` and adds no money.
// The report holds no order id, event id, visitor id or person key: creator names and keys, codes, counts and sums.
import { asc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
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

// `coded` reads the verified purchases of the workspace once, whatever their date, so the copy that counts is known before the window is applied. No step looks an order up in
// events. Row security lets an index serve only a plain comparison of columns, not one with an expression (`payload ->> 'order_id'`, `'purchase_' || order_id`), so each lookup
// would read every event of the workspace. `fact_id` is a column of `credited` for the same reason: it is looked up in order_attribution.
// Nor does a step join the codes: the planner cannot estimate the row security filter, expects a few codes, and would compare every order with every one. The map is looked up instead.
export function creditQuery(ws: string, fromIso: string, toIso: string): SQL {
  const inWindow = (at: SQL) => sql`${at} >= ${fromIso}::timestamptz AND ${at} < ${toIso}::timestamptz`;
  return sql`
    WITH book AS MATERIALIZED ( -- one map from a code to its assignments
      SELECT jsonb_object_agg(code, held) AS held FROM (
        SELECT ${codeKey(sql`c.code`)} AS code, jsonb_agg(jsonb_build_object('code_id', c.id, 'starts_at', c.starts_at, 'ends_at', c.ends_at)) AS held
        FROM creator_codes c WHERE c.workspace_id = ${ws}::uuid GROUP BY 1) k
    ),
    coded AS (
      SELECT * FROM (
        SELECT e.id, e.trust, e.received_at, e.occurred_at, ${purchaseMoney(sql`e.payload -> 'properties'`)},
          COALESCE(NULLIF(e.payload -> 'properties' ->> 'order_id', ''), CASE WHEN starts_with(e.event_id, 'purchase_') THEN NULLIF(substr(e.event_id, 10), '') END) AS order_id,
          CASE WHEN jsonb_typeof(e.payload -> 'properties' -> 'discount_codes') = 'array' AND e.payload -> 'properties' -> 'discount_codes' <> '[]'::jsonb THEN e.payload -> 'properties' -> 'discount_codes'
               WHEN jsonb_typeof(e.payload -> 'properties' -> 'coupon') = 'string' AND e.payload -> 'properties' ->> 'coupon' <> '' THEN jsonb_build_array(e.payload -> 'properties' -> 'coupon') END AS codes
        FROM events e WHERE e.workspace_id = ${ws}::uuid AND e.event_name = 'purchase' AND e.trust >= 2
      ) p WHERE codes IS NOT NULL
    ),
    chosen AS (
      SELECT DISTINCT ON (order_id, CASE WHEN order_id IS NULL THEN id END) * FROM coded
      ORDER BY order_id, CASE WHEN order_id IS NULL THEN id END, trust DESC, received_at, id
    ),
    credited AS (
      SELECT DISTINCT ON (c.id) c.id, c.order_id, c.occurred_at, c.gross, c.currency, o.code_id,
        btrim(c.order_id, E' \\t\\n\\r\\f\\x0B') AS fact_id -- the id as attribution reads it (trimmed)
      FROM chosen c
      CROSS JOIN LATERAL jsonb_array_elements(c.codes) WITH ORDINALITY AS t(code, n)
      CROSS JOIN LATERAL (SELECT b.held -> ${codeKey(sql`t.code #>> '{}'`)} AS held FROM book b WHERE jsonb_typeof(t.code) = 'string') h
      CROSS JOIN LATERAL jsonb_to_recordset(h.held) AS o(code_id uuid, starts_at timestamptz, ends_at timestamptz)
      WHERE ${inWindow(sql`c.occurred_at`)} AND o.starts_at <= c.occurred_at AND (o.ends_at IS NULL OR c.occurred_at < o.ends_at)
      ORDER BY c.id, t.n
    ),
    judged AS (
      SELECT c.*, c.order_id IS NOT NULL AND CASE
        -- An order with an attribution fact: the view decides, as for every other reader of the facts, and it hides a fact that prune emptied too.
        WHEN EXISTS (SELECT 1 FROM order_attribution a WHERE a.workspace_id = ${ws}::uuid AND a.order_id = c.fact_id)
          THEN NOT EXISTS (SELECT 1 FROM order_attribution_readable r WHERE r.workspace_id = ${ws}::uuid AND r.order_id = c.fact_id)
        -- An order without one (the Shopify app bridge writes none): what its own hash reaches, by the rules of the view. A closure means that prune removed the fact after
        -- the retention, with all that it knew of the shopper, while a delivery still holds the event. Such an order has no credit any more.
        ELSE EXISTS (
          SELECT 1 FROM (SELECT o.hash AS own, ARRAY(SELECT h.hash FROM attribution_reach(${ws}::uuid, ARRAY[o.hash]) h) AS hashes
                         FROM (SELECT encode(sha256(convert_to('erasure:order:' || c.fact_id, 'UTF8')), 'hex') AS hash OFFSET 0) o OFFSET 0) r
          WHERE EXISTS (SELECT 1 FROM attribution_refusals f WHERE f.workspace_id = ${ws}::uuid AND f.kind = ANY (ARRAY['order', 'checkout', 'visitor']) AND f.scope = 'analytics'
                          AND f.subject_hash = ANY (r.hashes) AND c.occurred_at <= f.covers_until)
             OR EXISTS (SELECT 1 FROM attribution_refusals f WHERE f.workspace_id = ${ws}::uuid AND f.kind = 'closed' AND f.subject_hash = r.own)
             OR EXISTS (SELECT 1 FROM privacy_erasure_tombstones s WHERE s.workspace_id = ${ws}::uuid AND s.person_key_hash = ANY (r.hashes)))
        END AS refused
      FROM credited c
    ),
    purchases AS (
      SELECT order_id, code_id, gross, currency FROM judged WHERE order_id IS NOT NULL AND NOT refused
    ),
    ${refundCtes(ws, sql`purchases`, sql`code_id`)}
    SELECT 'credited' AS outcome, code_id::text AS code_id, currency, count(*) AS orders, sum(gross) AS gross, sum(amount) AS refunds
    FROM refunds GROUP BY code_id, currency
    UNION ALL
    SELECT CASE WHEN order_id IS NULL THEN 'unidentified' ELSE 'refused' END, code_id::text, NULL, count(*), 0, 0
    FROM judged WHERE order_id IS NULL OR refused GROUP BY 1, 2`;
}

/** The report for the window [now - days, now), from one snapshot (one read-only REPEATABLE READ transaction). */
export async function creatorCreditReport(deps: Deps, workspaceId: string, q: { days?: number; currency?: string } = {}): Promise<CreatorCreditReport> {
  const days = Math.min(Math.max(Math.trunc(q.days ?? DEFAULT_REPORT_DAYS), 1), MAX_REPORT_DAYS);
  const to = nowOf(deps);
  const from = new Date(to.getTime() - days * 86_400_000);
  const ws = workspaceId;
  const [fromIso, toIso] = [from.toISOString(), to.toISOString()];

  const read = await runWithWorkspaceScope(ws, () =>
    deps.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL jit = off`);
      const people = await tx.select().from(creators).where(eq(creators.workspaceId, ws));
      const codes = await tx.select().from(creatorCodes).where(eq(creatorCodes.workspaceId, ws)).orderBy(asc(creatorCodes.startsAt), asc(creatorCodes.createdAt), asc(creatorCodes.id));
      const orders = await tx.execute<Aggregate>(creditQuery(ws, fromIso, toIso));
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
