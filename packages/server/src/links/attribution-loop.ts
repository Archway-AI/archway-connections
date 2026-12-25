// The closed loop from an owned link to verified revenue: a short link or QR click (and a deferred deep link that the app resolves) sends the shopper to the link's target with the
// link's UTM values, the visit's `context.touch` records them, the cart carries the touches into the signed paid order, and the order's fact lands in `order_attribution`.
// This report joins the three ends, per short link:
//   clicks              `link_clicked` events of the link in the window. The links router writes one for each counted click. It counts no HEAD request, no speculative load
//                       (prefetch, prerender, preview), no crawler and no link preview. A repeat click that the browser answers from its own cache, for up to a minute, never
//                       reaches the server. A click has consent `unknown`, so no destination that needs analytics or marketing consent receives it. Ad click ids of the request
//                       pass through to the web destination and are not stored.
//   deferred_resolves   deferred intents of the link consumed in the window.
//   attributed_*        readable paid orders in the window whose last touch that a link explains carries the link's UTM values, with the verified (trust >= 2) purchase amount,
//                       minus verified refunds, never more than the purchase.
//
// The privacy rule: order facts are read from `order_attribution_readable` only, never from `order_attribution`. That view decides at read time, so a consent refusal, a withdrawal or an
// erasure tombstone of any key that an order reaches hides the order from this report at once, with no job to run. Amounts are read from the verified purchase and refund events of
// the orders that the view returns, and of no other order. The report holds no order id, visitor id, click id or person key: link codes, campaign and UTM values, counts and sums.
//
// Matching (deterministic). A link explains a touch when it sets at least one UTM value, every UTM value that it sets (utm_source, utm_medium, utm_campaign, utm_content, utm_term)
// equals the touch's, and the touch is not older than the link. An order is credited to one link: the latest touch that some link explains wins (later in the cart's list on a tie),
// and among the links that explain it the one that sets the most UTM values, then the oldest, then the lowest code. A link that sets its own code as `utm_content` is never confused
// with another link or campaign that shares its other values.
//
// Money. One verified purchase for each order (the highest trust, then the first received). Refunds of the order in the same currency, one for each event id (the highest trust):
// the sum of the individual refund amounts, or the largest cumulative refund snapshot, whichever is larger, never more than the purchase. The report is in one currency: the one
// asked for, else the currency of the most attributed orders (alphabetical on a tie). An order in another currency is counted in `other_currency_orders` and adds no money.
import { createHmac } from "node:crypto";
import { signClickToken, verifyClickToken } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { runWithWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { canonicalUuid } from "../lifecycle.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_REPORT_DAYS = 365;
export const DEFAULT_REPORT_DAYS = 30;
/** The links a report lists, by net revenue, then clicks, then code. Matching always uses every link of the workspace. */
export const MAX_REPORT_LINKS = 1000;
const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const;

export type LinkAttributionRow = {
  link_id: string;
  code: string;
  campaign_id: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  clicks: number;
  deferred_resolves: number;
  attributed_orders: number;
  attributed_gross_revenue_minor: number;
  attributed_refunds_minor: number;
  attributed_net_revenue_minor: number;
  /** Attributed orders in another currency than the report's. They add no money. */
  other_currency_orders: number;
  /** attributed_orders / clicks, four decimals; null without clicks. */
  conversion_rate: number | null;
};

export type LinkAttributionReport = {
  workspace_id: string;
  window: { days: number; from: string; to: string };
  currency: string | null;
  model: "last_link_touch";
  privacy: { order_source: "order_attribution_readable" };
  links: LinkAttributionRow[];
  totals: {
    clicks: number;
    deferred_resolves: number;
    attributed_orders: number;
    attributed_gross_revenue_minor: number;
    attributed_refunds_minor: number;
    attributed_net_revenue_minor: number;
    other_currency_orders: number;
    /** Readable orders of the window that a link explains but that have no verified purchase event (not yet received, or pruned). */
    unverified_orders: number;
  };
};

type Aggregate = { link_id: string; currency: string | null; orders: string | number; gross: string | number; refunds: string | number };
type LinkRow = { id: string; code: string; campaign_id: string | null; utm: Record<string, string>; created_at: string | Date };
type CountRow = { link_id: string; n: string | number };

const num = (v: string | number | null | undefined): number => (v === null || v === undefined ? 0 : Number(v));

/**
 * The report for the window [now - days, now). Runs in one read-only REPEATABLE READ transaction, so the links, clicks and orders come from one snapshot, with PostgreSQL's
 * just-in-time compiler off: the view's read-time checks are priced high, and compiling costs more than the read (see `listOrderAttribution`).
 */
export async function linkAttributionReport(deps: Deps, workspaceId: string, q: { days?: number; currency?: string } = {}): Promise<LinkAttributionReport> {
  const days = Math.min(Math.max(Math.trunc(q.days ?? DEFAULT_REPORT_DAYS), 1), MAX_REPORT_DAYS);
  const to = nowOf(deps);
  const from = new Date(to.getTime() - days * 86_400_000);
  const ws = workspaceId;
  const [fromIso, toIso] = [from.toISOString(), to.toISOString()];

  const read = await runWithWorkspaceScope(ws, () =>
    deps.db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL jit = off`);
    const links = await tx.execute<LinkRow>(sql`
      SELECT l.id, l.code, l.campaign_id, l.created_at, u.utm
      FROM short_links l
      CROSS JOIN LATERAL (
        SELECT COALESCE(jsonb_object_agg(k.key, btrim(k.value)) FILTER (WHERE k.key = ANY(${sql.param([...UTM_KEYS])}::text[]) AND btrim(k.value) <> ''), '{}'::jsonb) AS utm
        FROM jsonb_each_text(CASE WHEN jsonb_typeof(l.utm_params) = 'object' THEN l.utm_params ELSE '{}'::jsonb END) k
      ) u
      WHERE l.workspace_id = ${ws}::uuid`);
    const clicks = await tx.execute<CountRow>(sql`
      SELECT e.payload -> 'properties' ->> 'link_id' AS link_id, count(*) AS n
      FROM events e
      WHERE e.workspace_id = ${ws}::uuid AND e.event_name = 'link_clicked'
        AND e.occurred_at >= ${fromIso}::timestamptz AND e.occurred_at < ${toIso}::timestamptz
      GROUP BY 1`);
    const resolves = await tx.execute<CountRow>(sql`
      SELECT d.link_id::text AS link_id, count(*) AS n
      FROM deferred_link_intents d
      WHERE d.workspace_id = ${ws}::uuid AND d.consumed_at >= ${fromIso}::timestamptz AND d.consumed_at < ${toIso}::timestamptz
      GROUP BY 1`);
    // The privacy rule: the order facts come from the view, and every amount from the events of the orders that the view returned.
    const orders = await tx.execute<Aggregate & { verified: boolean }>(sql`
      WITH links AS (
        SELECT l.id, l.code, l.created_at, u.utm, u.n AS specificity
        FROM short_links l
        CROSS JOIN LATERAL (
          SELECT COALESCE(jsonb_object_agg(k.key, btrim(k.value)) FILTER (WHERE k.key = ANY(${sql.param([...UTM_KEYS])}::text[]) AND btrim(k.value) <> ''), '{}'::jsonb) AS utm,
                 count(*) FILTER (WHERE k.key = ANY(${sql.param([...UTM_KEYS])}::text[]) AND btrim(k.value) <> '') AS n
          FROM jsonb_each_text(CASE WHEN jsonb_typeof(l.utm_params) = 'object' THEN l.utm_params ELSE '{}'::jsonb END) k
        ) u
        WHERE l.workspace_id = ${ws}::uuid AND u.n > 0
      ),
      readable AS (
        SELECT r.order_id, r.touches FROM order_attribution_readable r
        WHERE r.workspace_id = ${ws}::uuid AND r.ordered_at >= ${fromIso}::timestamptz AND r.ordered_at < ${toIso}::timestamptz
      ),
      credited AS (
        SELECT DISTINCT ON (o.order_id) o.order_id, k.id AS link_id
        FROM readable o
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o.touches) = 'array' THEN o.touches ELSE '[]'::jsonb END) WITH ORDINALITY AS t(touch, n)
        CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(t.touch) = 'object' AND t.touch ->> 'at' ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d+)?Z$' THEN (t.touch ->> 'at')::timestamptz END AS at) ta
        JOIN links k ON ta.at IS NOT NULL AND t.touch @> k.utm AND k.created_at <= ta.at
        ORDER BY o.order_id, ta.at DESC, t.n DESC, k.specificity DESC, k.created_at, k.code
      ),
      purchases AS (
        SELECT DISTINCT ON (c.order_id) c.order_id, c.link_id,
               CASE WHEN jsonb_typeof(e.payload -> 'properties' -> 'value_minor') = 'number' THEN (e.payload -> 'properties' ->> 'value_minor')::numeric ELSE 0 END AS gross,
               upper(e.payload -> 'properties' ->> 'currency') AS currency
        FROM credited c
        JOIN events e ON e.workspace_id = ${ws}::uuid AND e.event_name = 'purchase' AND e.trust >= 2
          AND (e.payload -> 'properties' ->> 'order_id' = c.order_id OR e.event_id = 'purchase_' || c.order_id)
        ORDER BY c.order_id, e.trust DESC, e.received_at, e.id
      ),
      refund_events AS (
        SELECT DISTINCT ON (e.event_id) p.order_id,
               CASE WHEN jsonb_typeof(e.payload -> 'properties' -> 'refund_minor') = 'number' THEN (e.payload -> 'properties' ->> 'refund_minor')::numeric
                    WHEN e.payload -> 'properties' -> 'cumulative_refund_minor' IS NULL AND jsonb_typeof(e.payload -> 'properties' -> 'value_minor') = 'number' THEN (e.payload -> 'properties' ->> 'value_minor')::numeric
                    ELSE 0 END AS single,
               CASE WHEN jsonb_typeof(e.payload -> 'properties' -> 'cumulative_refund_minor') = 'number' THEN (e.payload -> 'properties' ->> 'cumulative_refund_minor')::numeric ELSE 0 END AS cumulative
        FROM purchases p
        JOIN events e ON e.workspace_id = ${ws}::uuid AND e.event_name = 'refund' AND e.trust >= 2
          AND (e.payload -> 'properties' ->> 'order_id' = p.order_id
               OR (e.payload -> 'properties' ->> 'order_id' IS NULL AND e.event_id = 'refund_' || p.order_id || '_' || (e.payload -> 'properties' ->> 'refund_id')))
          AND (e.payload -> 'properties' ->> 'currency' IS NULL OR upper(e.payload -> 'properties' ->> 'currency') IS NOT DISTINCT FROM p.currency)
        ORDER BY e.event_id, e.trust DESC, e.received_at, e.id
      ),
      refunds AS (
        SELECT order_id, GREATEST(sum(single), max(cumulative)) AS amount FROM refund_events GROUP BY order_id
      )
      SELECT c.link_id::text AS link_id, p.currency, p.order_id IS NOT NULL AS verified, count(*) AS orders,
             COALESCE(sum(p.gross), 0) AS gross, COALESCE(sum(LEAST(COALESCE(f.amount, 0), p.gross)), 0) AS refunds
      FROM credited c
      LEFT JOIN purchases p ON p.order_id = c.order_id
      LEFT JOIN refunds f ON f.order_id = c.order_id
      GROUP BY 1, 2, 3`);
    return { links: links.rows, clicks: clicks.rows, resolves: resolves.rows, orders: orders.rows };
  }, { isolationLevel: "repeatable read", accessMode: "read only" }),
  );

  const verified = read.orders.filter((o) => o.verified);
  const asked = q.currency?.trim().toUpperCase();
  const currency = asked || pickCurrency(verified);
  const clicksOf = new Map(read.clicks.map((r) => [r.link_id, num(r.n)]));
  const resolvesOf = new Map(read.resolves.map((r) => [r.link_id, num(r.n)]));

  const rows = read.links.map((l): LinkAttributionRow => {
    const mine = verified.filter((o) => o.link_id === l.id);
    const same = mine.filter((o) => (o.currency ?? null) === currency);
    const orders = same.reduce((s, o) => s + num(o.orders), 0);
    const gross = same.reduce((s, o) => s + num(o.gross), 0);
    const refunds = same.reduce((s, o) => s + num(o.refunds), 0);
    const clicks = clicksOf.get(l.id) ?? 0;
    return {
      link_id: l.id, code: l.code, campaign_id: l.campaign_id,
      utm_source: l.utm.utm_source ?? null, utm_medium: l.utm.utm_medium ?? null, utm_campaign: l.utm.utm_campaign ?? null,
      clicks, deferred_resolves: resolvesOf.get(l.id) ?? 0,
      attributed_orders: orders, attributed_gross_revenue_minor: gross, attributed_refunds_minor: refunds, attributed_net_revenue_minor: gross - refunds,
      other_currency_orders: mine.reduce((s, o) => s + num(o.orders), 0) - orders,
      conversion_rate: clicks > 0 ? Math.round((orders / clicks) * 10_000) / 10_000 : null,
    };
  });
  rows.sort((a, b) => b.attributed_net_revenue_minor - a.attributed_net_revenue_minor || b.clicks - a.clicks || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const sum = (pick: (r: LinkAttributionRow) => number) => rows.reduce((s, r) => s + pick(r), 0);
  return {
    workspace_id: ws,
    window: { days, from: fromIso, to: toIso },
    currency,
    model: "last_link_touch",
    privacy: { order_source: "order_attribution_readable" },
    links: rows.slice(0, MAX_REPORT_LINKS),
    totals: {
      clicks: sum((r) => r.clicks), deferred_resolves: sum((r) => r.deferred_resolves), attributed_orders: sum((r) => r.attributed_orders),
      attributed_gross_revenue_minor: sum((r) => r.attributed_gross_revenue_minor), attributed_refunds_minor: sum((r) => r.attributed_refunds_minor),
      attributed_net_revenue_minor: sum((r) => r.attributed_net_revenue_minor), other_currency_orders: sum((r) => r.other_currency_orders),
      unverified_orders: read.orders.filter((o) => !o.verified).reduce((s, o) => s + num(o.orders), 0),
    },
  };
}

// The click token (`_kx`). A message link carries a signed token naming the profile the message went to, so the click and the landing visit can be tied to
// that profile without a login. The short link verifies it on click and forwards it to the web target (it is an ad click-id parameter, see `withIncomingClickIds`);
// a deferred intent created by the click remembers the profile for the app that installs later; the landing page posts it with its `instance_id` to
// `POST /v1/links/click-token/stitch`. The token is signed with a key derived from CONNECTIONS_SECRET_KEY for this purpose alone, so it is never a customer token.

const CLICK_TOKEN_KEY_LABEL = "archway-click-token-v1";

function deriveClickTokenKey(secretKey: string): string {
  const raw = Buffer.from(secretKey, "base64");
  if (raw.length !== 32) throw new Error("CONNECTIONS_SECRET_KEY must be 32 bytes, base64 encoded");
  return createHmac("sha256", raw).update(CLICK_TOKEN_KEY_LABEL).digest("hex");
}

/** The current key first, then the keys of earlier secrets, so tokens in sent messages survive a key rotation. */
function clickTokenKeyring(deps: Pick<Deps, "secretKey" | "previousSecretKeys">): string[] {
  return [deps.secretKey, ...(deps.previousSecretKeys ?? [])].map(deriveClickTokenKey);
}

/** Mints the `_kx` value for a link in a message to `profileId`. Bind it to the short link when the message renders one, so it works on no other link. */
export function mintClickToken(
  deps: Pick<Deps, "secretKey" | "previousSecretKeys" | "now">,
  claims: { workspaceId: string; profileId: string; linkId?: string; campaignId?: string; ttlSec?: number },
): string {
  return signClickToken({ ...claims, nowSec: Math.floor(nowOf(deps).getTime() / 1000) }, deriveClickTokenKey(deps.secretKey));
}

/** Adds `_kx` to a rendered message URL, replacing any earlier value. Other parameters and the fragment are kept as they are. */
export function withClickToken(url: string, token: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set("_kx", token);
  return parsed.toString();
}

/** The profile a click token names, when it is valid for this workspace (and link). Any failure, a misconfigured key included, is no profile. */
export function profileOfClickToken(
  deps: Pick<Deps, "secretKey" | "previousSecretKeys" | "now">,
  token: string | undefined,
  expected: { workspaceId: string; linkId?: string },
): string | null {
  if (!token) return null;
  try {
    const verified = verifyClickToken(token, clickTokenKeyring(deps), {
      expectedWorkspaceId: expected.workspaceId,
      ...(expected.linkId ? { expectedLinkId: expected.linkId } : {}),
      nowSec: Math.floor(nowOf(deps).getTime() / 1000),
    });
    return verified.ok && UUID_RE.test(verified.claims.profileId) ? canonicalUuid(verified.claims.profileId) : null;
  } catch {
    return null;
  }
}

/** The currency of the most verified attributed orders, alphabetical on a tie; null when there is none. */
function pickCurrency(orders: readonly Aggregate[]): string | null {
  const counts = new Map<string, number>();
  for (const o of orders) if (o.currency) counts.set(o.currency, (counts.get(o.currency) ?? 0) + num(o.orders));
  return [...counts.entries()].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))[0]?.[0] ?? null;
}
