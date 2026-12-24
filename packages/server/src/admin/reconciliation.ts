// Commerce revenue reconciliation and signal quality: what verified commerce says happened, and what each destination was told.
// One read-only statement over events, deliveries, delivery_log, destinations, order_attribution and the view order_attribution_readable aggregates in PostgreSQL;
// the code below only merges the aggregates and scores them. Nothing returned is a personal value, an identifier of a person, a click id, an order id or an event id.
//
// Units:
//   verified order   a trust >= 2 purchase or order_completed in the window, one per order (properties.order_id, else the event id), first received wins.
//   verified refund  a trust >= 2 refund or order_refunded in the window, one per (order, refund_id), first received wins. refund_minor, else value_minor; never a cumulative amount.
//   browser order    a trust < 2 purchase or purchase_observed in the window, one per order.
//   held             one browser purchase event at one destination that the paired-shop rule held (router.ts), read from the delivery row or, when a verified
//                    event with the same event id has since replaced that row, from its delivery_log entry.
// The window is [now - days, now] on the event's own time (occurred_at). A currency that is not three capital letters is reported as XXX (ISO 4217: no currency).
import { LEGACY_MONEY, MoneyMappingSchema } from "@archwayai/connections-sdk";
import type { MoneyMapping } from "@archwayai/connections-sdk";
import { and, eq, sql } from "drizzle-orm";
import { WITHDRAWN } from "../consent-withdrawal.ts";
import { runWithWorkspaceScope } from "../db/client.ts";
import { destinations } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { hasActiveEngineSource, PAIRED_BROWSER_PURCHASE_HOLD_REASON } from "../router.ts";

export const RECONCILIATION_MAX_DAYS = 90;

export type CurrencyLedger = {
  currency: string;
  verified_orders_count: number;
  /** revenue_minor, else value_minor. */
  verified_gross_revenue_minor: number;
  /** order_total_minor, else value_minor. */
  verified_order_total_minor: number;
  verified_refunds_count: number;
  verified_refunds_minor: number;
  /** verified_gross_revenue_minor - verified_refunds_minor. */
  verified_net_revenue_minor: number;
  browser_observed_orders_count: number;
  browser_observed_value_minor: number;
  /** Browser value minus verified value, summed over orders seen both ways. Negative: the browser under-reported. */
  browser_vs_verified_drift_minor: number;
  /** Browser purchase deliveries the paired-shop rule held, so no ad or analytics tool counted them on top of the verified order. */
  duplicate_browser_purchases_prevented: number;
  /** The browser value those held deliveries would have reported. */
  over_reported_revenue_prevented_minor: number;
  /** Verified orders that at least one destination refused for the event's consent scope. */
  consent_blocked_orders_count: number;
  /** Verified orders that a withdrawal blocked at a destination, or whose attribution a refusal, withdrawal or erasure hides. */
  consent_withdrawn_orders_count: number;
};

export const MATCH_INPUTS = ["em", "ph", "external_id", "fbc", "fbp", "gclid", "wbraid", "gbraid", "ga", "client_ip_address", "client_user_agent"] as const;
export type MatchInput = (typeof MATCH_INPUTS)[number];

export type SignalComponent = { signal: string; inputs: MatchInput[]; weight: number; coverage: number; points: number };
export type SignalQuality = {
  /** Verified purchases at this destination that carried match inputs (every row that was or will be sent). */
  purchases_with_inputs: number;
  /** Share of those purchases that carried each input, 0..1. */
  coverage: Record<MatchInput, number>;
  profile: string;
  /** score = sum of weight x coverage over the profile's signals; the weights of a profile sum to 10. Null when no purchase carried inputs. */
  score: number | null;
  components: SignalComponent[];
  recommendations: string[];
};

export type DestinationMoney = {
  currency: string;
  /** Verified net on the basis this destination sends (its money_mode), so the variance is delivery alone. */
  verified_net_minor: number;
  delivered_revenue_minor: number;
  delivered_refunds_minor: number;
  net_delivered_minor: number;
  /** net_delivered_minor - verified_net_minor. Positive: the destination was told more than verified commerce says. */
  variance_vs_verified_minor: number;
};

export type DestinationParity = {
  id: string;
  name: string;
  type: string;
  test_mode: boolean;
  money_mode: MoneyMapping;
  /** Verified orders this destination routed (not filtered out). */
  eligible_verified_orders: number;
  orders_delivered: number;
  /** pending, in flight, or possibly delivered (an answer that was lost). */
  orders_pending: number;
  orders_failed_or_dead: number;
  orders_blocked_consent: number;
  orders_skipped: number;
  /** orders_delivered / eligible_verified_orders; null with no eligible order. */
  order_match_rate: number | null;
  browser_purchases_held: number;
  money: DestinationMoney[];
  signal: SignalQuality;
};

export type WorkspaceReconciliationScorecard = {
  workspace: { id: string; slug: string };
  window: { days: number; from: string; to: string; currency: string | null };
  generated_at: string;
  paired_shop: boolean;
  ledgers: CurrencyLedger[];
  destinations: DestinationParity[];
};

// ---- Signal quality ---------------------------------------------------------------------------------------------------------------------

/** Every name an adapter writes to deliveries.match_inputs that means one of MATCH_INPUTS. Other names (fn, zp, twclid, ...) are not scored. */
const INPUT_ALIASES: Record<string, MatchInput> = {
  em: "em", email: "em", hashed_email: "em",
  ph: "ph", phone: "ph", phone_number: "ph", hashed_phone_number: "ph",
  external_id: "external_id", uid: "external_id", user_id: "external_id",
  fbc: "fbc", fbp: "fbp", gclid: "gclid", wbraid: "wbraid", gbraid: "gbraid", ga: "ga",
  client_ip_address: "client_ip_address", ip_address: "client_ip_address",
  client_user_agent: "client_user_agent", user_agent: "client_user_agent",
};

type Signal = { signal: string; inputs: MatchInput[]; weight: number };
const s = (signal: string, weight: number, inputs: MatchInput[] = [signal as MatchInput]): Signal => ({ signal, inputs, weight });
const GOOGLE_CLICK = s("google_click", 5, ["gclid", "wbraid", "gbraid"]);

/** What each kind of destination matches on, and how much each signal is worth. Each profile's weights sum to 10. A signal is present when any of its inputs is. */
const SIGNAL_PROFILES: Record<string, Signal[]> = {
  meta: [s("em", 3), s("ph", 2), s("external_id", 1), s("fbc", 2), s("fbp", 1), s("client_ip_address", 0.5), s("client_user_agent", 0.5)],
  google_ads: [GOOGLE_CLICK, s("em", 3), s("ph", 2)],
  google_ads_data_manager: [GOOGLE_CLICK, s("em", 3), s("ph", 2)],
  ga4: [s("ga", 8), s("external_id", 2)],
  default: [s("em", 4), s("ph", 2), s("external_id", 2), s("ad_click", 1, ["gclid", "wbraid", "gbraid", "fbc"]), s("client_ip_address", 0.5), s("client_user_agent", 0.5)],
};

const PIXEL_BRIDGE = "check @archwayai/pixel cart-attribute bridging";
const SIGNAL_ADVICE: Record<string, { label: string; hint: string }> = {
  em: { label: "email", hint: "send the order email from the server order (Commerce order or trackOrder traits.email)" },
  ph: { label: "phone", hint: "send the order phone with its country code from the server order" },
  external_id: { label: "external_id", hint: "send identity.user_id, or keep the pixel instance id on the order" },
  fbc: { label: "fbc", hint: `${PIXEL_BRIDGE} of the fbclid` },
  fbp: { label: "_fbp", hint: `${PIXEL_BRIDGE} of the _fbp cookie` },
  ga: { label: "_ga", hint: PIXEL_BRIDGE },
  google_click: { label: "Google click id (gclid, wbraid or gbraid)", hint: `${PIXEL_BRIDGE} of landing-page click ids` },
  ad_click: { label: "ad click id", hint: `${PIXEL_BRIDGE} of landing-page click ids` },
  client_ip_address: { label: "client IP address", hint: "send context.ip from the checkout session" },
  client_user_agent: { label: "client user agent", hint: "send context.user_agent from the checkout session" },
};
/** A signal worth at least this much and present on less than this share of purchases gets a recommendation. */
const ADVISE_MIN_WEIGHT = 1;
const ADVISE_BELOW_COVERAGE = 0.9;

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/** Pure: coverage, score and recommendations from the match-input sets of a destination's verified purchases (each set with how many purchases carried it). */
export function scoreSignals(type: string, sets: ReadonlyArray<{ inputs: readonly string[]; n: number }>): SignalQuality {
  const profile = Object.hasOwn(SIGNAL_PROFILES, type) ? type : "default";
  const signals = SIGNAL_PROFILES[profile]!;
  const canonical = sets.map(({ inputs, n }) => ({ n, has: new Set(inputs.flatMap((i) => (Object.hasOwn(INPUT_ALIASES, i) ? [INPUT_ALIASES[i]!] : []))) }));
  const total = canonical.reduce((sum, c) => sum + c.n, 0);
  const share = (present: (has: Set<MatchInput>) => boolean) => (total === 0 ? 0 : canonical.reduce((sum, c) => sum + (present(c.has) ? c.n : 0), 0) / total);
  const coverage = Object.fromEntries(MATCH_INPUTS.map((input) => [input, share((has) => has.has(input))])) as Record<MatchInput, number>;
  const components = signals.map(({ signal, inputs, weight }) => {
    const c = share((has) => inputs.some((i) => has.has(i)));
    return { signal, inputs, weight, coverage: c, points: round(weight * c, 2) };
  });
  const recommendations = total === 0 ? [] : components
    .filter((c) => c.weight >= ADVISE_MIN_WEIGHT && c.coverage < ADVISE_BELOW_COVERAGE)
    .sort((a, b) => b.weight * (1 - b.coverage) - a.weight * (1 - a.coverage) || a.signal.localeCompare(b.signal))
    .map((c) => `${SIGNAL_ADVICE[c.signal]!.label} missing on ${Math.round((1 - c.coverage) * 100)}% of verified purchases — ${SIGNAL_ADVICE[c.signal]!.hint}`);
  return {
    purchases_with_inputs: total,
    coverage,
    profile,
    score: total === 0 ? null : round(components.reduce((sum, c) => sum + c.weight * c.coverage, 0), 1),
    components,
    recommendations,
  };
}

// ---- The read ---------------------------------------------------------------------------------------------------------------------------

type LedgerParts = {
  verified: { currency: string; orders: number; gross: number; order_total: number; value: number }[];
  refunds: { currency: string; refunds: number; amount: number; value: number }[];
  browser: { currency: string; orders: number; value: number; drift: number }[];
  held: { currency: string; destination_id: string; held: number; value: number }[];
  consent: { currency: string; blocked: number; withdrawn: number }[];
  purchases: { destination_id: string; currency: string; status: string; orders: number; value: number; revenue: number; order_total: number }[];
  refund_deliveries: { destination_id: string; currency: string; value: number; refund: number }[];
  inputs: { destination_id: string; inputs: string[]; n: number }[];
};

/** A minor amount from properties, or null when it is not a JSON number. */
const minor = (field: string) => sql.raw(`case when jsonb_typeof(e.payload -> 'properties' -> '${field}') = 'number' then (e.payload -> 'properties' ->> '${field}')::numeric end`);

function readParts(workspaceId: string, from: Date, to: Date, currency: string | null) {
  const agg = (q: ReturnType<typeof sql>) => sql`(select coalesce(jsonb_agg(x), '[]'::jsonb) from (${q}) x)`;
  const isDryRun = sql`(coalesce(d.last_error_class, '') = 'dry_run' or (d.status = 'delivered' and exists (select 1 from delivery_log l where l.delivery_id = d.id and l.outcome = 'dry_run' and not exists (select 1 from delivery_log l2 where l2.delivery_id = d.id and l2.outcome = 'delivered' and l2.id > l.id))))`;
  return sql`
    with m as (
      select e.id, e.event_id, e.event_name, e.trust, e.received_at,
        case when e.payload -> 'properties' ->> 'currency' ~ '^[A-Z]{3}$' then e.payload -> 'properties' ->> 'currency' else 'XXX' end as currency,
        coalesce(e.payload -> 'properties' ->> 'order_id', e.event_id) as order_key,
        coalesce(e.payload -> 'properties' ->> 'refund_id', e.event_id) as refund_key,
        ${minor("value_minor")} as value_minor, ${minor("revenue_minor")} as revenue_minor,
        ${minor("order_total_minor")} as order_total_minor, ${minor("refund_minor")} as refund_minor,
        ${minor("cumulative_refund_minor")} as cumulative_refund_minor
      from events e
      where e.workspace_id = ${workspaceId}::uuid and e.occurred_at >= ${from.toISOString()}::timestamptz and e.occurred_at <= ${to.toISOString()}::timestamptz
        and e.event_name in ('purchase', 'order_completed', 'purchase_observed', 'refund', 'order_refunded')
    ),
    f as (select * from m where ${currency}::text is null or m.currency = ${currency}::text),
    vo as (select distinct on (order_key) * from f where trust >= 2 and event_name in ('purchase', 'order_completed') order by order_key, received_at, id),
    vr as (select distinct on (order_key, refund_key) * from f where trust >= 2 and event_name in ('refund', 'order_refunded') order by order_key, refund_key, received_at, id),
    vr_order as (
      select currency, order_key, count(*) as refunds,
        greatest(
          coalesce(sum(coalesce(refund_minor, value_minor)) filter (where cumulative_refund_minor is null or refund_minor is not null), 0),
          coalesce(max(cumulative_refund_minor), 0)
        ) as amount,
        greatest(
          coalesce(sum(value_minor) filter (where cumulative_refund_minor is null or refund_minor is not null), 0),
          coalesce(max(cumulative_refund_minor), 0)
        ) as value
      from vr group by currency, order_key
    ),
    bo as (select * from f where trust < 2 and event_name in ('purchase', 'purchase_observed')),
    bd as (select distinct on (order_key) * from bo order by order_key, received_at, id),
    held as (
      select distinct dest.id as destination_id, b.id as row_id, b.currency, coalesce(b.value_minor, 0) as value_minor
      from bo b
      join destinations dest on dest.workspace_id = ${workspaceId}::uuid
      join deliveries d on d.destination_id = dest.id and d.event_id = b.event_id
      where (d.event_row_id = b.id and d.status = 'skipped' and d.last_error = ${PAIRED_BROWSER_PURCHASE_HOLD_REASON})
         or exists (select 1 from delivery_log l where l.delivery_id = d.id and l.outcome = 'skipped' and l.error = ${PAIRED_BROWSER_PURCHASE_HOLD_REASON})
    ),
    oc as (
      select v.currency,
        exists (select 1 from deliveries d where d.event_row_id = v.id and d.status = 'blocked_consent' and coalesce(d.last_error, '') not like ${`${WITHDRAWN}%`}) as blocked,
        exists (select 1 from deliveries d where d.event_row_id = v.id and d.status = 'blocked_consent' and d.last_error like ${`${WITHDRAWN}%`})
          or exists (
            select 1 from order_attribution a
            where a.workspace_id = ${workspaceId}::uuid and a.order_id = v.order_key and a.scope <> 'none'
              and not exists (select 1 from order_attribution_readable r where r.workspace_id = a.workspace_id and r.order_id = a.order_id and r.consent_scope = a.scope)
          ) as withdrawn
      from vo v
    )
    select
      ${agg(sql`select currency, count(*) as orders, coalesce(sum(coalesce(revenue_minor, value_minor)), 0) as gross,
        coalesce(sum(coalesce(order_total_minor, value_minor)), 0) as order_total, coalesce(sum(value_minor), 0) as value from vo group by currency`)} as verified,
      ${agg(sql`select currency, coalesce(sum(refunds), 0) as refunds, coalesce(sum(amount), 0) as amount, coalesce(sum(value), 0) as value from vr_order group by currency`)} as refunds,
      ${agg(sql`select b.currency, count(*) as orders, coalesce(sum(b.value_minor), 0) as value,
        coalesce(sum(b.value_minor - v.value_minor) filter (where v.id is not null), 0) as drift
        from bd b left join vo v on v.order_key = b.order_key and v.currency = b.currency group by b.currency`)} as browser,
      ${agg(sql`select currency, destination_id, count(*) as held, sum(value_minor) as value from held group by currency, destination_id`)} as held,
      ${agg(sql`select currency, count(*) filter (where blocked) as blocked, count(*) filter (where withdrawn) as withdrawn from oc group by currency`)} as consent,
      ${agg(sql`select d.destination_id, v.currency, d.status, count(*) as orders, coalesce(sum(v.value_minor), 0) as value,
        coalesce(sum(v.revenue_minor), 0) as revenue, coalesce(sum(v.order_total_minor), 0) as order_total
        from vo v join deliveries d on d.event_row_id = v.id where not ${isDryRun} group by d.destination_id, v.currency, d.status`)} as purchases,
      ${agg(sql`select destination_id, currency, coalesce(sum(value), 0) as value, coalesce(sum(refund), 0) as refund from (
          select d.destination_id, r.currency, r.order_key,
            coalesce(sum(r.value_minor), 0) as value,
            case
              when bool_or(r.refund_minor is not null) then
                coalesce(sum(coalesce(r.refund_minor, r.value_minor)) filter (where r.cumulative_refund_minor is null or r.refund_minor is not null), 0)
              else
                greatest(
                  coalesce(sum(r.value_minor) filter (where r.cumulative_refund_minor is null), 0),
                  coalesce(max(r.cumulative_refund_minor), 0)
                )
            end as refund
          from vr r join deliveries d on d.event_row_id = r.id where d.status = 'delivered' and not ${isDryRun}
          group by d.destination_id, r.currency, r.order_key
        ) rd group by destination_id, currency`)} as refund_deliveries,
      ${agg(sql`select d.destination_id, d.match_inputs as inputs, count(*) as n
        from vo v join deliveries d on d.event_row_id = v.id where d.match_inputs is not null and not ${isDryRun} group by d.destination_id, d.match_inputs`)} as inputs`;
}

const sum = <T>(rows: readonly T[], pick: (r: T) => number) => rows.reduce((acc, r) => acc + Number(pick(r)), 0);
const STATUS_BUCKET: Record<string, "delivered" | "pending" | "failed" | "blocked" | "skipped"> = {
  delivered: "delivered", dry_run: "skipped", pending: "pending", in_flight: "pending", maybe_delivered: "pending", dead: "failed", dropped: "failed", blocked_consent: "blocked", skipped: "skipped",
};

function ledgerOf(parts: LedgerParts, currency: string): CurrencyLedger {
  const of = <T extends { currency: string }>(rows: T[]) => rows.filter((r) => r.currency === currency);
  const v = of(parts.verified);
  const r = of(parts.refunds);
  const b = of(parts.browser);
  const h = of(parts.held);
  const c = of(parts.consent);
  const gross = sum(v, (x) => x.gross);
  const refunds = sum(r, (x) => x.amount);
  return {
    currency,
    verified_orders_count: sum(v, (x) => x.orders),
    verified_gross_revenue_minor: gross,
    verified_order_total_minor: sum(v, (x) => x.order_total),
    verified_refunds_count: sum(r, (x) => x.refunds),
    verified_refunds_minor: refunds,
    verified_net_revenue_minor: gross - refunds,
    browser_observed_orders_count: sum(b, (x) => x.orders),
    browser_observed_value_minor: sum(b, (x) => x.value),
    browser_vs_verified_drift_minor: sum(b, (x) => x.drift),
    duplicate_browser_purchases_prevented: sum(h, (x) => x.held),
    over_reported_revenue_prevented_minor: sum(h, (x) => x.value),
    consent_blocked_orders_count: sum(c, (x) => x.blocked),
    consent_withdrawn_orders_count: sum(c, (x) => x.withdrawn),
  };
}

function moneyModeOf(config: Record<string, unknown>): MoneyMapping {
  const parsed = MoneyMappingSchema.safeParse(config.money);
  return parsed.success ? parsed.data : LEGACY_MONEY;
}

function parityOf(parts: LedgerParts, d: typeof destinations.$inferSelect, currencies: string[]): DestinationParity {
  const mode = moneyModeOf(d.config);
  const purchases = parts.purchases.filter((p) => p.destination_id === d.id);
  const count = (bucket: string) => sum(purchases.filter((p) => STATUS_BUCKET[p.status] === bucket), (p) => p.orders);
  const eligible = sum(purchases, (p) => p.orders);
  const delivered = count("delivered");
  const purchaseBasis = mode.purchase === "revenue" ? "revenue" : mode.purchase === "order_total" ? "order_total" : "value";
  const money = currencies.map((currency): DestinationMoney => {
    const v = parts.verified.filter((x) => x.currency === currency);
    const r = parts.refunds.filter((x) => x.currency === currency);
    const verifiedNet = (purchaseBasis === "revenue" ? sum(v, (x) => x.gross) : purchaseBasis === "order_total" ? sum(v, (x) => x.order_total) : sum(v, (x) => x.value))
      - (mode.refund === "refund" ? sum(r, (x) => x.amount) : sum(r, (x) => x.value));
    const sent = purchases.filter((p) => p.currency === currency && p.status === "delivered");
    const revenue = sum(sent, (p) => p[purchaseBasis]);
    const refunds = sum(parts.refund_deliveries.filter((x) => x.destination_id === d.id && x.currency === currency), (x) => (mode.refund === "refund" ? x.refund : x.value));
    return {
      currency, verified_net_minor: verifiedNet, delivered_revenue_minor: revenue, delivered_refunds_minor: refunds,
      net_delivered_minor: revenue - refunds, variance_vs_verified_minor: revenue - refunds - verifiedNet,
    };
  });
  return {
    id: d.id, name: d.name, type: d.type, test_mode: d.testMode, money_mode: mode,
    eligible_verified_orders: eligible,
    orders_delivered: delivered,
    orders_pending: count("pending"),
    orders_failed_or_dead: count("failed"),
    orders_blocked_consent: count("blocked"),
    orders_skipped: count("skipped"),
    order_match_rate: eligible === 0 ? null : delivered / eligible,
    browser_purchases_held: sum(parts.held.filter((h) => h.destination_id === d.id), (h) => h.held),
    money,
    signal: scoreSignals(d.type, parts.inputs.filter((i) => i.destination_id === d.id)),
  };
}

export async function reconciliationScorecard(
  deps: Deps,
  workspace: { id: string; slug: string },
  q: { days: number; currency?: string },
): Promise<WorkspaceReconciliationScorecard> {
  const to = nowOf(deps);
  const from = new Date(to.getTime() - q.days * 86_400_000);
  const currency = q.currency ?? null;
  // One snapshot for every read. The view's read-time lookups are priced high, so the just-in-time compiler is kept out (see listOrderAttribution).
  const [parts, dests, pairedShop] = await runWithWorkspaceScope(workspace.id, () =>
    deps.db.transaction(async (tx) => {
      await tx.execute(sql`set local jit = off`);
      const res = await tx.execute<LedgerParts>(readParts(workspace.id, from, to, currency));
      const rows = await tx.select().from(destinations).where(and(eq(destinations.workspaceId, workspace.id), eq(destinations.enabled, true))).orderBy(destinations.name, destinations.id);
      return [res.rows[0]!, rows, await hasActiveEngineSource({ ...deps, db: tx as unknown as Deps["db"] }, workspace.id)] as const;
    }, { isolationLevel: "repeatable read", accessMode: "read only" }),
  );

  const currencies = [...new Set([...parts.verified, ...parts.refunds, ...parts.browser, ...parts.held, ...parts.purchases].map((r) => r.currency))].sort();
  return {
    workspace: { id: workspace.id, slug: workspace.slug },
    window: { days: q.days, from: from.toISOString(), to: to.toISOString(), currency },
    generated_at: to.toISOString(),
    paired_shop: pairedShop,
    ledgers: currencies.map((c) => ledgerOf(parts, c)),
    destinations: dests.map((d) => parityOf(parts, d, currencies)),
  };
}
