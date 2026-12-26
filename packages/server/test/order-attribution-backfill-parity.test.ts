// For migration 0023, compare each readable order in two histories and prove each difference against the data actually retained.
//   world 1  every message arrives after the migration (the live step records all of them).
//   world 2  the "old" messages are stored as main stores them, with no attribution rows (they are sent, then every attribution table is dropped and the migration is applied again, which runs the backfill),
//            then the "new" messages arrive.
// Either direction can differ only under a documented storage or consent limitation. A documented difference still holds that order out of the comparison.
// Each difference that the test accepts has a label that names its limit, and the docs name the same limit. A difference with no label fails.
// The corpus holds every event type that names a visitor, an order, a checkout or a previous id, each with every consent; the clocks of the sender; ids as a Shopify gid and with spaces; and, as the new messages, a
// signed paid order that the old event names (or whose cart names the old visitor), then a denial or an erasure of each key that the old event held.
import { compareAttribution } from "../src/admin/compare-attribution.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { runWithSystemScope } from "../src/db/client.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { api, attrs, reset, startAttribution } from "./attribution-harness.ts";
import type { ReadRow } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); });
after(async () => { await h.t.drop(); });

/** Applies migration 0023 again over the rows that exist now: the tables of attribution are dropped, and the migration (with its backfill) runs. */
async function reapplyMigration(): Promise<void> {
  await runWithSystemScope(async () => {
    const run = (text: string) => h.t.runtimeDb.execute(sql.raw(text));
    await run("drop view order_attribution_readable");
    await run("drop function attribution_reach(uuid, text[])");
    await run("drop table attribution_links");
    await run("drop table attribution_refusals");
    await run("drop table order_attribution");
    for (const statement of readFileSync(new URL("../migrations/0023_order_attribution.sql", import.meta.url), "utf8").split("--> statement-breakpoint")) await run(statement);
    await run("select public.archway_apply_workspace_rls()");
    await run("select public.archway_force_workspace_rls()");
  });
}

// The keys that an old event holds.
const V = "v_old";
const U = "u_old_1";
const E = "old.shopper@example.test";
const P = "+15125550123";
const PV = "prev_old";
const OTHER = "v_other";

/** The ids of the order and the checkout as the old event writes them, and as the new messages name them. */
type Ids = { name: string; order: string; checkout: string; newOrder: string; newCheckout: string };
const PLAIN: Ids = { name: "plain ids", order: "o9", checkout: "ck9", newOrder: "o9", newCheckout: "ck9" };
const GID: Ids = { name: "gid ids", order: "gid://shopify/Order/9001", checkout: "gid://shopify/Checkout/7001", newOrder: "9001", newCheckout: "7001" };
const SPACES: Ids = { name: "ids with spaces", order: " o 9 ", checkout: "  ck 9 ", newOrder: "o 9", newCheckout: "ck 9" };

/** The times of the old event: what the sender wrote, and the time of receipt is the clock of the tests, 12:00:00. */
type Clock = { name: string; occurred_at: string; sent_at?: string; /** When the new order is dated. */ orders: string[] };
const PLAIN_CLOCK: Clock = { name: "plain clock", occurred_at: "2026-12-06T10:00:00Z", orders: ["2026-12-06T11:00:00Z"] };
const BEHIND: Clock = { name: "sender clock two hours behind", occurred_at: "2026-12-06T10:00:00Z", sent_at: "2026-12-06T10:00:00Z", orders: ["2026-12-06T11:00:00Z", "2026-12-06T12:00:30Z"] };
const AHEAD: Clock = { name: "sender clock two hours ahead", occurred_at: "2026-12-06T14:00:00Z", sent_at: "2026-12-06T14:00:00Z", orders: ["2026-12-06T11:00:00Z", "2026-12-06T12:00:30Z"] };
const FORWARD: Clock = { name: "event dated a minute after its sending, sender clock two minutes behind", occurred_at: "2026-12-06T11:59:00Z", sent_at: "2026-12-06T11:58:00Z", orders: ["2026-12-06T11:30:00Z", "2026-12-06T12:00:30Z"] };

/** A sent time that is no time, and an event with no time of its own: the live step takes the time of receipt for both, exactly. */
const GARBAGE_SENT: Clock = { name: "sent time that is no time", occurred_at: "2026-12-06T10:00:00Z", sent_at: "yesterday", orders: ["2026-12-06T11:00:00Z", "2026-12-06T12:00:30Z"] };
const NO_TIME: Clock = { name: "event with no time of its own", occurred_at: undefined as unknown as string, orders: ["2026-12-06T11:00:00Z", "2026-12-06T12:00:30Z"] };

const CONSENTS = { denied: { scope: "denied" }, unknown: { scope: "unknown" }, analytics: { scope: "analytics" }, marketing: { scope: "marketing" } } as const;
type Consent = keyof typeof CONSENTS;

type Send = () => Promise<unknown>;
const post = (path: string, body: Record<string, unknown>): Send => () => h.t.call("POST", path, { key: h.w.writeKey, body });
const whoOf = { identity: { instance_id: V, user_id: U }, traits: { email: E, phone: P } };

/** The ids that an old event names, or none. */
const named = (ids: Ids | undefined) => (ids ? { order_id: ids.order, checkout_id: ids.checkout } : {});
const times = (c: Clock) => ({ occurred_at: c.occurred_at, ...(c.sent_at ? { sent_at: c.sent_at } : {}) });
/** An old event of each type that names a visitor, an order, a checkout or a previous id. */
const KINDS: Record<string, (consent: Consent, ids: Ids | undefined, clock: Clock) => Send> = {
  track: (consent, ids, c) => post("/v1/track", { event_id: "old_track_1", event_name: "checkout_started", ...times(c), ...whoOf, consent: CONSENTS[consent], properties: { ...named(ids), currency: "USD" } }),
  page: (consent, ids, c) => post("/v1/page", { event_id: "old_page_01", ...times(c), ...whoOf, consent: CONSENTS[consent], properties: named(ids) }),
  identify: (consent, ids, c) => post("/v1/identify", { event_id: "old_identify_1", ...times(c), ...whoOf, consent: CONSENTS[consent], properties: named(ids) }),
  alias: (consent, ids, c) => post("/v1/alias", { event_id: "old_alias_001", previousId: PV, userId: U, identity: { instance_id: V }, ...times(c), consent: CONSENTS[consent], properties: named(ids) }),
  consent_updated: (consent, ids, c) => post("/v1/track", { event_id: "old_consent_1", event_name: "consent_updated", ...times(c), ...whoOf, consent: CONSENTS[consent], properties: named(ids) }),
  pixel: (consent, ids, c) => post("/v1/track", { event_id: "old_pixel_01", event_name: "checkout_started", ...times(c), identity: { instance_id: V, user_id: U }, consent: CONSENTS[consent], data: { checkout: { ...(ids ? { token: ids.checkout, order: { id: ids.order } } : {}), email: E, phone: P } } }),
  purchase: (consent, ids, c) => post("/v1/track", { event_id: `purchase_${ids?.order ?? "o9"}`, event_name: "purchase", ...times(c), ...whoOf, consent: CONSENTS[consent], properties: { ...named(ids), order_id: ids?.order ?? "o9", currency: "USD", value_minor: 4250 } }),
};

/** The new messages. */
/** The engine route answers 429 for the 601st post of a shop in a minute, and the clock of the tests does not move, so the app is replaced before that (`rotate`) and every post must be accepted. */
let posts = 0;
const order = (ids: Ids, visitor: string, at: string): Send => async () => {
  posts += 1;
  const r = await a.post("orders/paid", a.order(ids.newOrder, attrs("marketing", { cid: visitor }), { checkout_token: ids.newCheckout, processed_at: at }));
  assert.notEqual(r.status, 429, "a post of the corpus was refused by the allowance of the shop: the corpus would be empty from here on");
};
async function rotate(): Promise<void> {
  await h.t.drop();
  h = await startAttribution();
  a = api(h.t, h.w);
  posts = 0;
}
const WHO: Record<string, { instance_id?: string; user_id?: string; email?: string; phone?: string }> = { visitor: { instance_id: V }, user: { user_id: U }, email: { email: E }, phone: { phone: P }, previous: { instance_id: PV } };
const denial = (who: keyof typeof WHO): Send => () => {
  const w = WHO[who]!;
  return h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: { event_id: `new_denial_${who}`, event_name: "consent_updated", occurred_at: "2026-12-06T11:30:00Z", identity: { ...(w.instance_id ? { instance_id: w.instance_id } : {}), ...(w.user_id ? { user_id: w.user_id } : {}) }, ...(w.email || w.phone ? { traits: { ...(w.email ? { email: w.email } : {}), ...(w.phone ? { phone: w.phone } : {}) } } : {}), consent: CONSENTS.denied } });
};
const erasure = (who: keyof typeof WHO): Send => () => erasePerson(h.t.deps, h.w.workspaceId, WHO[who]!);

/** What a case is made of, to name the limit that explains a difference. */
type Tags = { kind: string; consent: Consent; ids: Ids | undefined; clock: Clock };
/** `rebuild` makes the same old event with another consent or another clock: the worlds that prove the cause of a limit that hides more. */
type Case = { name: string; tags: Tags; old: Send; oldWithoutIds: Send; rebuild: (consent: Consent, clock: Clock) => Send; next: Send[] };

/** One world: the old messages, the migration if `upgrade`, then the new messages. The readable rows at the end. */
async function world(c: Case, upgrade: boolean, old: Send = c.old): Promise<ReadRow[]> {
  await reset(h.t);
  await old();
  if (upgrade) await reapplyMigration();
  for (const message of c.next) await message();
  return a.read();
}
const nothing: Send = async () => undefined;

/** What world 2 shows that world 1 hides: a row, a more generous scope, or a click id. */
function shownMore(live: readonly ReadRow[], upgraded: readonly ReadRow[]): string[] {
  return upgraded.flatMap((r) => {
    const l = live.find((x) => x.order_id === r.order_id);
    if (!l) return [`shows the order ${r.order_id} (${r.consent_scope}) that the live step hides`];
    const problems: string[] = [];
    if (r.consent_scope === "marketing" && l.consent_scope !== "marketing") problems.push(`shows ${r.order_id} at marketing where the live step shows it at ${l.consent_scope}`);
    for (const [key, value] of Object.entries(r.click_ids)) if (l.click_ids[key] !== value) problems.push(`shows the click id ${key} of ${r.order_id} that the live step hides`);
    return problems;
  });
}
/** What world 2 hides that world 1 shows. */
function shownLess(live: readonly ReadRow[], upgraded: readonly ReadRow[]): string[] {
  return live.flatMap((l) => {
    const r = upgraded.find((x) => x.order_id === l.order_id);
    // By order only: the proof world may show the order at another scope than the live world, and the same order must give the same text.
    if (!r) return [`hides the order ${l.order_id}`];
    return Object.keys(l.click_ids).some((k) => r.click_ids[k] !== l.click_ids[k]) ? [`hides the click ids of ${l.order_id}`] : [];
  });
}

/**
 * The limits that the docs name (docs/engine-source.md, "Before this migration"). A difference with no limit is a failure. A limit is a reason that the test proves for the case, and not a name for a group of cases:
 *  ids-lost-by-gate     main stores an event after the consent gate, which removes the order id and the checkout id of an event below analytics (the order of a `purchase_<id>` event id stays), so the backfill cannot
 *                       refuse or link what it was never given. World 2 shows more. The test proves the reason: the same old event sent with no ids at all, live, must show everything that world 2 shows.
 *  never-stored         main rejects an event whose sent time is no time, and a purchase whose event id (`purchase_<id>`) holds a character that an event id cannot hold (a gid has `/`, an id with spaces has spaces): 400, and
 *                       it stores nothing. World 2 shows more. The test proves the reason: with no old event at all, the live world must show everything
 *                       that world 2 shows.
 *  unknown-placeholder  main records `{ "scope": "unknown" }` as a stated consent; the live step reads it as no statement. The backfill copies the withdrawal that main recorded (and, for a purchase, refuses the
 *                       order of the event id `purchase_<id>`). World 2 hides more. The test proves the cause: the live world of the same old event sent as a denial at the same time must hide everything
 *                       that world 2 hides (the backfill treats the placeholder as the denial that main recorded, and no more).
 *  sender-clock-ahead   the stored time of a withdrawal that a sender dated after its receipt is kept as written; the live step corrects it with the sent time. World 2 hides more. The test proves the cause: the live
 *                       world of the same old event sent with no sent time (so that nothing corrects it) must hide everything that world 2 hides (the backfill dates the withdrawal as written, and no later).
 *  A case of an undecided placeholder on an ahead clock has both causes, and its proof world has both changes.
 */
function labelOf(t: Tags, direction: "more"): string | undefined {
  if (direction === "more" && t.ids !== undefined && (t.consent === "denied" || t.consent === "unknown") && t.kind !== "purchase") return "ids-lost-by-gate";
  if (direction === "more" && (t.clock === GARBAGE_SENT || (t.kind === "purchase" && t.ids !== undefined && t.ids !== PLAIN))) return "never-stored";
  return undefined;
}
/** The causes that can explain a difference that shows less, and the consent and the clock of the world that proves them all together. */
function lessCauses(t: Tags): { labels: string[]; consent: Consent; clock: Clock } {
  const labels: string[] = [];
  let consent = t.consent;
  let clock = t.clock;
  if (t.consent === "unknown") { labels.push("unknown-placeholder"); consent = "denied"; }
  if (t.clock === AHEAD) { labels.push("sender-clock-ahead"); clock = { ...t.clock, sent_at: undefined }; }
  return { labels, consent, clock };
}

/** The differences that no limit explains, and those that a limit explains (by label). */
const unexplained: string[] = [];
const explained = new Map<string, number>();
// Several fields on a single order can differ. Count the affected histories once.
const heldHistories = new Map<string, number>();
/** How many cases the corpus ran, and in how many the live world and the upgraded world read a row: a corpus whose worlds are empty proves nothing. */
const ran = { cases: 0, liveRows: 0, upgradedRows: 0 };
const conflicts = { consent_scope: 0, visitor_id: 0, ordered_at: 0, touches: 0, click_ids: 0 };
const comparisons = { matched: 0, hold: 0, empty: 0, agreed: 0, liveOnly: 0, backfillOnly: 0, different: 0 };
async function check(c: Case): Promise<void> {
  if (posts > 150) await rotate();
  const live = await world(c, false);
  const upgraded = await world(c, true);
  // A world holds nothing of the world before it: the same case, run again, reads the same rows.
  const again = JSON.stringify(await world(c, true));
  if (again !== JSON.stringify(upgraded)) unexplained.push(`${c.name}: the upgraded world reads other rows when it is run again`);
  ran.cases += 1;
  if (live.length > 0) ran.liveRows += 1;
  if (upgraded.length > 0) ran.upgradedRows += 1;
  const scope = { workspace_id: h.w.workspaceId, from: "2020-01-01T00:00:00Z", to: "2030-01-01T00:00:00Z", next_cursor: null };
  const result = compareAttribution({ ...scope, rows: live }, { ...scope, rows: upgraded });
  comparisons[result.status]++;
  for (const key of Object.keys(conflicts) as (keyof typeof conflicts)[]) conflicts[key] += result.conflicts[key];
  for (const key of ["agreed", "liveOnly", "backfillOnly", "different"] as const) comparisons[key] += result[key];
  assert.equal(result.agreed + result.liveOnly + result.different, live.length);
  assert.equal(result.agreed + result.backfillOnly + result.different, upgraded.length);
  const more = shownMore(live, upgraded);
  const less = shownLess(live, upgraded);
  if (more.length || less.length) assert.equal(result.status, "hold");
  // The reason of a limit that shows more is proved against the world that holds what main stored.
  const proof = new Map<string, string[]>();
  const proofOf = async (label: string): Promise<string[]> => {
    if (!proof.has(label)) proof.set(label, shownMore(await world(c, false, label === "ids-lost-by-gate" ? c.oldWithoutIds : nothing), upgraded));
    return proof.get(label)!;
  };
  const causes = new Set<string>();
  const accept = (label: string, direction: string) => {
    causes.add(label);
    const key = `${label}: ${direction}`;
    explained.set(key, (explained.get(key) ?? 0) + 1);
  };
  for (const problem of more) {
    const label = labelOf(c.tags, "more");
    if (label && !(await proofOf(label)).includes(problem)) accept(label, "more");
    else unexplained.push(`${c.name}: ${problem}${label ? ` (the limit ${label} does not explain it: the world that holds what main stored hides it)` : ""}`);
  }
  if (less.length > 0) {
    // The world that holds the cause alone: the live world of the same old event, sent as the cause says the live step would have read it. It must hide whatever world 2 hides.
    const cause = lessCauses(c.tags);
    const proven = cause.labels.length > 0 ? shownLess(await world(c, false, c.rebuild(cause.consent, cause.clock)), upgraded) : [];
    for (const problem of less) {
      if (cause.labels.length > 0 && !proven.includes(problem)) accept(cause.labels.join("+"), "less");
      else unexplained.push(`${c.name}: ${problem}${cause.labels.length > 0 ? ` (the cause ${cause.labels.join("+")} does not explain it: the live world of the same event read as the cause says shows it)` : ""}`);
    }
  }
  if (result.status === "hold") {
    assert.equal(result.held, 1, "Each isolated history covers one order");
    assert.ok(causes.size, "No proven cause for an attribution hold");
    const side = result.different ? "field disagreement" : result.liveOnly ? "live only" : "backfill only";
    const key = side + " / " + [...causes].sort().join(", ");
    heldHistories.set(key, (heldHistories.get(key) ?? 0) + 1);
  }
}

/**
 * The new sequences after an old event. `basic` is the order of the visitor at each time and its denial before and after. `full` adds the order of another visitor (it names the order and the checkout only), the order
 * of the previous visitor of an alias, and a denial or an erasure of each key that the old event held.
 */
function sequences(ids: Ids, clock: Clock, level: "full" | "basic" | "clock"): { name: string; next: Send[] }[] {
  const [first] = clock.orders as [string, ...string[]];
  const out = clock.orders.map((at) => ({ name: `order of the visitor at ${at.slice(11, 19)}`, next: [order(ids, V, at)] }));
  if (level === "clock") return out;
  const basic = [...out, { name: "order of the visitor, then a denial of the visitor", next: [order(ids, V, first), denial("visitor")] }, { name: "a denial of the visitor, then the order", next: [denial("visitor"), order(ids, V, first)] }];
  if (level === "basic") return basic;
  return [
    ...basic,
    { name: "order of another visitor (it names the order and the checkout only)", next: [order(ids, OTHER, first)] },
    { name: "order of the previous visitor of an alias", next: [order(ids, PV, first)] },
    ...(["visitor", "user", "email", "phone", "previous"] as const).map((who) => ({ name: `order of another visitor, then an erasure of the ${who}`, next: [order(ids, OTHER, first), erasure(who)] })),
    ...(["email", "previous"] as const).map((who) => ({ name: `order of another visitor, then a denial of the ${who}`, next: [order(ids, OTHER, first), denial(who)] })),
  ];
}

const CONSENT_NAMES = Object.keys(CONSENTS) as Consent[];
const run = async (kind: string, consent: Consent, ids: Ids | undefined, clock: Clock, label: string, level: "full" | "basic" | "clock"): Promise<void> => {
  const build = KINDS[kind]!;
  for (const s of sequences(ids ?? PLAIN, clock, level)) {
    await check({ name: `${kind} ${consent}, ${label}, ${s.name}`, tags: { kind, consent, ids, clock }, old: build(consent, ids, clock), oldWithoutIds: build(consent, undefined, clock), rebuild: (cn, ck) => build(cn, ids, ck), next: s.next });
  }
};

describe("the backfill never shows more than the live step", () => {
  for (const kind of Object.keys(KINDS)) {
    it(`${kind}: every consent, an event that names an order and a checkout, every new message`, async () => {
      for (const consent of CONSENT_NAMES) await run(kind, consent, PLAIN, PLAIN_CLOCK, "plain ids", "full");
    });
    if (kind !== "purchase") {
      // A purchase event names its order by its event id whatever it holds, so it has no variant without ids.
      it(`${kind}: every consent, an event that names no order and no checkout`, async () => {
        for (const consent of CONSENT_NAMES) await run(kind, consent, undefined, PLAIN_CLOCK, "no ids", "basic");
      });
    }
    it(`${kind}: the clock of the sender behind and ahead, and a time that cannot be read (the event names no order and no checkout)`, async () => {
      for (const clock of [BEHIND, AHEAD, FORWARD, GARBAGE_SENT, NO_TIME]) for (const consent of ["denied", "unknown", "analytics"] as const) await run(kind, consent, undefined, clock, clock.name, "clock");
    });
    it(`${kind}: ids as a Shopify gid and with spaces`, async () => {
      for (const ids of [GID, SPACES]) for (const consent of ["denied", "analytics", "marketing"] as const) await run(kind, consent, ids, PLAIN_CLOCK, ids.name, "clock");
    });
  }
  it("every difference that the test accepted, by limit", () => {
    for (const [label, count] of [...explained].sort()) console.log(`ACCEPTED ${label}: ${count}`);
    console.log(`CASES: ${ran.cases}, live world reads a row in ${ran.liveRows}, upgraded world in ${ran.upgradedRows}`);
    assert.ok(ran.liveRows > ran.cases / 4 && ran.upgradedRows > ran.cases / 4, "most of the corpus must read a row, or it proves nothing");
    assert.equal([...heldHistories.values()].reduce((total, count) => total + count, 0), comparisons.hold);
    console.log("HOLDS", JSON.stringify(Object.fromEntries([...heldHistories].sort())));
    console.log("COMPARISON", JSON.stringify({ ...comparisons, conflicts }));
    assert.equal(comparisons.matched + comparisons.hold + comparisons.empty, ran.cases);
    assert.ok(comparisons.hold > 0 && comparisons.matched > 0);
    console.log(`UNEXPLAINED: ${unexplained.length}`);
    for (const line of unexplained) console.log(`  ${line}`);
    assert.deepEqual(unexplained, []);
  });
});
