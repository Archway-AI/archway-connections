// The arrival order of messages never changes which attribution rows are readable.
// Each set below is a few messages about one shopper: signed copies of a paid order (also copies that differ), browser events, a withdrawal, a new yes, a denied batch, an erasure.
// Every set runs in EVERY order, with a fixed clock, and must give the rows written next to it. A failure prints the order of arrival.
// Then each behavior of the step is broken once, and the sets must notice. The break that adds a lock to the step is shown in order-attribution-locks.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { erasePerson, pruneOnce } from "../src/lifecycle.ts";
import { api, attrs, DENIED, FRESH_AT, MARKETING, reset, setClock, startAttribution, webhook } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
// The engine limits the posts of a shop per minute, and the clock is fixed. Each set therefore runs in an app of its own (a set has at most 120 orders of arrival with 3 posts of a shop).
const fresh = async () => { h = await startAttribution(); a = api(h.t, h.w); };
after(async () => { await h?.t.drop(); });

const at = (hhmm: string) => `2026-12-06T${hhmm}:00Z`;
const V1 = "v_arr_1";
const GOLD = { gclid: "g1" };
const E1 = "arr.one@example.test";

/** A message of a set. A message of one browser event carries it as `event`, so a set can also send its browser messages together in one batch. */
type Message = { name: string; send: () => Promise<unknown>; event?: Record<string, unknown> };
const track = (name: string, event: Record<string, unknown>): Message => ({ name, event, send: () => h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: event }) });
const batchOf = (name: string, events: Record<string, unknown>[], consent?: unknown): Message => ({ name, send: () => h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { events, ...(consent ? { consent } : {}) } }) });
const consentOf = (name: string, scope: string, when: string, visitor = V1, over: Record<string, unknown> = {}): Message => track(name, { event_id: `arr_event_${name}`, event_name: "consent_updated", occurred_at: when, identity: { instance_id: visitor }, consent: { scope }, ...over });
const hookOf = (name: string, topic: string, body: Record<string, unknown>): Message => ({ name, send: async () => (await webhook(h.t, h.w))(topic, body) });
const copy = (name: string, id: string, cart: unknown, o: Record<string, unknown> = {}): Message => ({ name, send: () => a.post("orders/paid", a.order(id, cart as never, { processed_at: at("11:00"), ...o })) });
const browser = (name: string, event: Record<string, unknown>): Message => track(name, { event_id: `arr_event_${name}`, occurred_at: at("10:59"), identity: { instance_id: V1 }, ...event });

const M = {
  A: copy("A", "o1", attrs("marketing", { cid: V1 }), { checkout_token: "co1", email: E1 }),
  A2: copy("A2", "o1", attrs("marketing", { cid: "v_arr_9" }), { checkout_token: "co1", email: E1 }),
  Cn: copy("Cn", "o1", attrs("analytics", { cid: V1 }), { checkout_token: "co1", email: E1 }),
  B2: copy("B2", "o2", attrs("marketing", { cid: V1 }), { processed_at: at("12:30"), checkout_token: "co2" }),
  D: browser("D", { event_name: "purchase", consent: DENIED, properties: { order_id: "o1", checkout_id: "co1", currency: "USD", value_minor: 4250 } }),
  W: consentOf("W", "denied", at("11:30")),
  Y: consentOf("Y", "marketing", at("12:15")),
  G: { name: "G", send: () => h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { events: [{ event_id: "arr_event_G", event_name: "page_view", occurred_at: at("11:45"), identity: { instance_id: V1 } }], consent: DENIED } }) } as Message,
  E: { name: "E", send: () => erasePerson(h.t.deps, h.w.workspaceId, { instance_id: V1 }) } as Message,
  // An erasure of the email of A. The workspace default is unknown, so the stored event of A holds no email and only the fact does.
  Ee: { name: "Ee", send: () => erasePerson(h.t.deps, h.w.workspaceId, { email: E1 }) } as Message,
  // An order whose cart names another visitor, and a browser event of the erased visitor that names that order.
  A3: copy("A3", "o4", attrs("marketing", { cid: "v_arr_4" })),
  L3: browser("L3", { event_name: "purchase", consent: MARKETING, properties: { order_id: "o4", currency: "USD", value_minor: 4250 } }),
  // An order whose cart names one visitor and no checkout, a denied checkout of another visitor, and a browser event of a third visitor that names both the checkout and the order.
  A0: copy("A0", "o5", attrs("marketing", { cid: "v_arr_5" })),
  X: browser("X", { event_name: "checkout_started", consent: DENIED, identity: { instance_id: "v_arr_6" }, properties: { checkout_id: "co5", currency: "USD" } }),
  L: browser("L", { event_name: "purchase", consent: MARKETING, identity: { instance_id: "v_arr_7" }, properties: { order_id: "o5", checkout_id: "co5", currency: "USD", value_minor: 4250 } }),
  // An order, a browser event of another visitor that names it and is sampled out before storage, and an erasure of that visitor.
  A6: copy("A6", "o6", attrs("marketing", { cid: "v_arr_8" })),
  P: browser("P", { event_name: "probe_sampled", consent: MARKETING, identity: { instance_id: "v_arr_9" }, properties: { order_id: "o6", currency: "USD", value_minor: 4250 } }),
  E9: { name: "E9", send: () => erasePerson(h.t.deps, h.w.workspaceId, { instance_id: "v_arr_9" }) } as Message,
  // A chain: an erased email named with a checkout, another event that names that checkout and an order, and the signed order, whose fact does not carry the checkout.
  Ee7: { name: "Ee7", send: () => erasePerson(h.t.deps, h.w.workspaceId, { email: "arr.seven@example.test" }) } as Message,
  N1: browser("N1", { event_name: "checkout_started", consent: MARKETING, identity: { instance_id: "v_arr_10" }, traits: { email: "arr.seven@example.test" }, properties: { checkout_id: "co7", currency: "USD" } }),
  N2: browser("N2", { event_name: "purchase", consent: MARKETING, identity: { instance_id: "v_arr_11" }, properties: { order_id: "o7", checkout_id: "co7", currency: "USD", value_minor: 4250 } }),
  A7: copy("A7", "o7", attrs("marketing", { cid: "v_arr_12" })),
  // An order that names two emails (its own and its customer's), and an erasure of the second one.
  Ab: copy("Ab", "o8", attrs("marketing", { cid: "v_arr_13" }), { email: "arr.a@example.test", customer: { id: "cu_arr_8", email: "arr.b@example.test" } }),
  Eb: { name: "Eb", send: () => erasePerson(h.t.deps, h.w.workspaceId, { email: "arr.b@example.test" }) } as Message,
  // Copies of one order that differ in a click id, in the consent that reads it, or only in the order's time.
  Ca: copy("Ca", "o10", attrs("analytics", { cid: V1 })),
  Cg1: copy("Cg1", "o10", attrs("marketing", { cid: V1, clicks: { gclid: "g1" } })),
  Cg2: copy("Cg2", "o10", attrs("marketing", { cid: V1, clicks: { gclid: "g2" } })),
  T11: copy("T11", "o11", attrs("marketing", { cid: V1 }), { processed_at: at("11:00") }),
  T1230: copy("T1230", "o11", attrs("marketing", { cid: V1 }), { processed_at: at("12:30") }),
  // An order, a refund of it that states no consent and names an email, and an erasure of that email. The refund inherits the order's consent and keeps the email; the order's own copy never names it.
  A21: copy("A21", "o21", attrs("marketing", { cid: "v_arr_21" }), { archway: { client_id: "v_arr_21", consent_scope: "marketing" } }),
  R21: { name: "R21", send: () => a.post("refunds/create", { order_id: "o21", refundId: "r21", currency: "USD", amountMinor: "500", processed_at: at("11:30"), email: "arr.refund@example.test" }) } as Message,
  E21: { name: "E21", send: () => erasePerson(h.t.deps, h.w.workspaceId, { email: "arr.refund@example.test" }) } as Message,
  // An order without its checkout, a browser purchase that states no consent and names the order and the checkout, and a denied checkout of another visitor.
  Lu: browser("Lu", { event_name: "purchase", identity: { instance_id: "v_arr_7" }, properties: { order_id: "o5", checkout_id: "co5", currency: "USD", value_minor: 4250 } }),
  // Two denials that share one event id and differ in the time they state, and an order between them.
  A12: copy("A12", "o12", attrs("marketing", { cid: V1 })),
  Wr10: track("Wr10", { event_id: "wd_repeat", event_name: "consent_updated", occurred_at: at("10:00"), identity: { instance_id: V1 }, consent: DENIED }),
  // A denial of the visitor that is rejected (400) because of a context field that attribution never reads. It still states the denial.
  Wbad: track("Wbad", { event_id: "wd_bad_context", event_name: "consent_updated", occurred_at: at("11:30"), identity: { instance_id: "v_arr_23" }, consent: DENIED, context: { click_ids: "x" } }),
  A23: copy("A23", "o23", attrs("marketing", { cid: "v_arr_23" })),
  Wr1130: track("Wr1130", { event_id: "wd_repeat", event_name: "consent_updated", occurred_at: at("11:30"), identity: { instance_id: V1 }, consent: DENIED }),
  // An order whose body names its customer only as a top-level customer_id, and an erasure of that customer.
  Ac: copy("Ac", "o13", attrs("marketing", { cid: "v_arr_14" }), { customer_id: "cu_arr_1" }),
  Ec: { name: "Ec", send: () => erasePerson(h.t.deps, h.w.workspaceId, { user_id: "cu_arr_1" }) } as Message,
  // An order, and a page view of its visitor with a nested consent that vetoes advertising and decides nothing else.
  A14: copy("A14", "o14", attrs("marketing", { cid: "v_arr_15" })),
  N14: track("N14", { event_id: "arr_event_N14", event_name: "page_view", occurred_at: at("11:30"), identity: { instance_id: "v_arr_15" }, context: { archway: { consent: { scope: "unknown", analytics_storage: "unknown", ad_storage: "denied" } } } }),
  // Two copies of one order, where the second also names an email that the first did not.
  Ak1: copy("Ak1", "o22", attrs("marketing", { cid: "v_arr_22" })),
  Ak2: copy("Ak2", "o22", attrs("marketing", { cid: "v_arr_22" }), { email: "arr.k@example.test" }),
  // Two orders that share a checkout, a denial of the first visitor, and a differing copy of the first order.
  S1: copy("S1", "o15", attrs("marketing", { cid: "v_arr_16" }), { checkout_token: "co15", archway: { consent_scope: "marketing" } }),
  S1x: copy("S1x", "o15", attrs("marketing", { cid: "v_arr_17" }), { checkout_token: "co15", archway: { consent_scope: "marketing" } }),
  S2: copy("S2", "o16", attrs("marketing", { cid: "v_arr_18" }), { checkout_token: "co15", archway: { consent_scope: "marketing" } }),
  Ws: consentOf("Ws", "denied", at("11:30"), "v_arr_16"),
  // An order, and a denied browser event that names it and has an invalid property.
  A17: copy("A17", "o17", attrs("marketing", { cid: "v_arr_19" })),
  Dinv: browser("Dinv", { event_name: "purchase", consent: DENIED, identity: { instance_id: "v_arr_19" }, properties: { order_id: "o17", currency: "USD", value_minor: "not a number" } }),
  // An order, and a batch with a batch consent that cannot be read and one denied event that names the order.
  A18: copy("A18", "o18", attrs("marketing", { cid: "v_arr_20" })),
  Bb: { name: "Bb", send: () => h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { consent: { scope: "bogus" }, events: [{ event_id: "arr_event_Bb", event_name: "purchase", occurred_at: at("10:59"), identity: { instance_id: "v_arr_20" }, consent: DENIED, properties: { order_id: "o18", currency: "USD", value_minor: 4250 } }] } }) } as Message,
  // A webhook order body that names the order and an email under a key that its mapper does not read, and an erasure of the email.
  Wh2: hookOf("Wh2", "orders/create", { id: "o25", order_number: 1, updated_at: FRESH_AT, subtotal_price: "42.50", currency: "USD", contact_email: "arr.wh@example.test" }),
  A25: copy("A25", "o25", attrs("marketing", { cid: "v_arr_40" })),
  Ewh: { name: "Ewh", send: () => erasePerson(h.t.deps, h.w.workspaceId, { email: "arr.wh@example.test" }) } as Message,
  // A webhook order body whose cart denies, for the order that the signed copy made.
  Wc3: hookOf("Wc3", "orders/paid", { id: "o26", order_number: 1, updated_at: FRESH_AT, subtotal_price: "42.50", currency: "USD", note_attributes: attrs("denied", { cid: "v_arr_41" }) }),
  A26: copy("A26", "o26", attrs("marketing", { cid: "v_arr_41" })),
  // A denial of the visitor whose event id is sent under another name (`id`), with a field that attribution does not read in a form that fails.
  A27: copy("A27", "o27", attrs("marketing", { cid: "v_arr_42" })),
  Wid: track("Wid", { id: "denial_03", event_name: "consent_updated", identity: { instance_id: "v_arr_42" }, consent: DENIED, occurred_at: at("11:30"), context: { title: 123 } }),
  // An order whose body names a visitor in its Archway block (and whose cart names another), and a denial or an analytics statement of the visitor of the Archway block.
  Av: copy("Av", "o28", attrs("marketing", { cid: "v_arr_43" }), { archway: { client_id: "v_arr_44", consent_scope: "marketing" } }),
  Wv: consentOf("Wv", "denied", at("11:30"), "v_arr_44"),
  Wva: consentOf("Wva", "analytics", at("11:30"), "v_arr_44"),
  // An order whose body holds 51 emails in one object, and an erasure of the last of them (the 51st is the one that a walk with a limit of 50 does not read).
  Ao50: copy("Ao50", "o29", attrs("marketing", { cid: "v_arr_45" }), { extra: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}_email`, `arr.other${i}@example.test`])) }),
  Etop: { name: "Etop", send: () => erasePerson(h.t.deps, h.w.workspaceId, { email: "arr.other50@example.test" }) } as Message,
  // An order and a page view of its visitor in a batch whose consent is an undecided placeholder.
  Au: copy("Au", "o31", attrs("marketing", { cid: "v_arr_46" })),
  Bu: batchOf("Bu", [{ event_id: "arr_event_Bu", event_name: "page_view", occurred_at: at("11:30"), identity: { instance_id: "v_arr_46" } }], { scope: "unknown" }),
};

/** The sets, the rows that every order of arrival must give, and the break each set is meant to catch. */
const SETS: { name: string; messages: Message[]; expected: unknown[]; catches?: string }[] = [
  { name: "two copies that name different visitors", messages: [M.A, M.A2], expected: [], catches: "copies" },
  { name: "a copy and a copy with a lower cart consent", messages: [M.A, M.Cn], expected: [], catches: "copies" },
  { name: "a copy, a lower copy and a browser denial of the order", messages: [M.A, M.Cn, M.D], expected: [] },
  { name: "a copy, a withdrawal, a new yes and a later order", messages: [M.A, M.W, M.Y, M.B2], expected: [["o2", "marketing", GOLD]], catches: "view" },
  { name: "a copy, a denied batch, a later order and a new yes", messages: [M.A, M.G, M.B2, M.Y], expected: [["o2", "marketing", GOLD]] },
  { name: "a copy, an erasure of the visitor and a later order", messages: [M.A, M.E, M.B2], expected: [] },
  { name: "an order whose email the stored event does not hold, and an erasure of the email", messages: [M.A, M.Ee, M.B2], expected: [["o2", "marketing", GOLD]] },
  { name: "an order, an erasure of the visitor and a browser event of the visitor that names the order", messages: [M.A3, M.E, M.L3], expected: [], catches: "linking" },
  { name: "an order without its checkout, a denied checkout and a browser event that names both", messages: [M.A0, M.X, M.L], expected: [], catches: "linking" },
  { name: "an order, a browser event of another visitor that names it and is sampled out, and an erasure of that visitor", messages: [M.A6, M.P, M.E9], expected: [], catches: "linking" },
  { name: "an erased email named with a checkout, an event that names the checkout and an order, and the order", messages: [M.Ee7, M.N1, M.N2, M.A7], expected: [], catches: "linking" },
  { name: "an order with two emails, and an erasure of the second", messages: [M.Ab, M.Eb], expected: [] },
  { name: "two copies of one order, the second of which also names an email", messages: [M.Ak1, M.Ak2], expected: [], catches: "keys" },
  { name: "copies of one order: analytics, marketing with a click id, marketing with another click id", messages: [M.Ca, M.Cg1, M.Cg2], expected: [], catches: "copies" },
  { name: "two identical copies at different times and a withdrawal of the visitor between them", messages: [M.T11, M.T1230, M.W], expected: [], catches: "copies" },
  { name: "an order, a refund that states no consent and names an email, and an erasure of the email", messages: [M.A21, M.R21, M.E21], expected: [], catches: "gated" },
  { name: "an order without its checkout, a browser purchase that states no consent and names both, and a denied checkout", messages: [M.A0, M.Lu, M.X], expected: [], catches: "gated" },
  { name: "an order and a denial of its visitor that is rejected because of a field that attribution does not read", messages: [M.A23, M.Wbad], expected: [], catches: "gated" },
  { name: "an order and two denials of its visitor with one event id and two times", messages: [M.A12, M.Wr10, M.Wr1130], expected: [], catches: "untimed" },
  { name: "an order whose body names its customer only as customer_id, and an erasure of the customer", messages: [M.Ac, M.Ec], expected: [] },
  { name: "an order and a page view of its visitor whose nested consent vetoes advertising and decides nothing else", messages: [M.A14, M.N14], expected: [] },
  { name: "two orders that share a checkout and a denial of the first visitor", messages: [M.S1, M.S2, M.Ws], expected: [["o16", "marketing", GOLD]], catches: "closure" },
  { name: "two orders that share a checkout and a differing copy of the first order", messages: [M.S1, M.S1x, M.S2], expected: [["o16", "marketing", GOLD]], catches: "closure" },
  { name: "an order and a denied browser event that names it and has an invalid property", messages: [M.A17, M.Dinv], expected: [] },
  { name: "an order and a batch with an unreadable batch consent and one denied event that names the order", messages: [M.A18, M.Bb], expected: [] },
  { name: "a webhook order body with an email that its mapper does not read, the signed order and an erasure of the email", messages: [M.Wh2, M.A25, M.Ewh], expected: [], catches: "bodies" },
  { name: "the signed order and a webhook order body whose cart denies", messages: [M.A26, M.Wc3], expected: [], catches: "bodies" },
  { name: "an order and a denial of its visitor whose event id is sent as `id`, with a failing field that attribution does not read", messages: [M.A27, M.Wid], expected: [], catches: "gated" },
  { name: "an order whose body names a visitor in its Archway block, and a denial of that visitor", messages: [M.Av, M.Wv], expected: [], catches: "reach" },
  { name: "an order whose body names a visitor in its Archway block, and an analytics statement of that visitor", messages: [M.Av, M.Wva], expected: [["o28", "analytics", {}]], catches: "reach" },
  { name: "an order whose body holds 51 emails in one object, and an erasure of the last of them", messages: [M.Ao50, M.Etop], expected: [], catches: "overflow" },
  { name: "an order and a page view of its visitor in a batch whose consent is an undecided placeholder", messages: [M.Au, M.Bu], expected: [["o31", "marketing", GOLD]] },
  { name: "five: copies, a lower copy, a withdrawal, a new yes and a later order", messages: [M.A, M.Cn, M.W, M.Y, M.B2], expected: [["o2", "marketing", GOLD]] },
  { name: "five: copies that differ, a browser denial, a withdrawal and a later order", messages: [M.A, M.A2, M.D, M.W, M.B2], expected: [["o2", "marketing", GOLD]] },
];

function* permutations<T>(items: readonly T[]): Generator<T[]> {
  if (items.length <= 1) { yield [...items]; return; }
  for (let i = 0; i < items.length; i++) for (const rest of permutations([...items.slice(0, i), ...items.slice(i + 1)])) yield [items[i]!, ...rest];
}

/** Runs one order of arrival and returns the readable rows by order id. With `prune`, a prune pass runs after each message. */
async function arrive(order: Message[], prune: boolean): Promise<unknown[]> {
  await reset(h.t);
  for (const m of order) { await m.send(); if (prune) await pruneOnce(h.t.deps); }
  return (await a.shape()).sort(([x], [y]) => String(x).localeCompare(String(y)));
}

/**
 * All the orders of arrival of one set, once as they are and once with a prune pass after each message: a prune pass removes rows and changes nothing that is readable.
 * Each pass runs in an app of its own, because the engine limits the posts of a shop per minute. Returns the first order that gives other rows than expected.
 */
async function check(set: (typeof SETS)[number], mutate?: () => Promise<void>): Promise<{ runs: number; failure?: string }> {
  let runs = 0;
  for (const prune of [false, true]) {
    await h?.t.drop();
    await fresh();
    await mutate?.();
    for (const order of permutations(set.messages)) {
      runs++;
      const got = await arrive(order, prune);
      if (JSON.stringify(got) !== JSON.stringify(set.expected)) return { runs, failure: `${order.map((m) => m.name).join(" -> ")}${prune ? " with a prune pass after each message" : ""} gave ${JSON.stringify(got)}, expected ${JSON.stringify(set.expected)}` };
    }
  }
  return { runs };
}

const VIEW_SQL = readFileSync(new URL("../migrations/0023_order_attribution.sql", import.meta.url), "utf8").split("--> statement-breakpoint").pop()!;
const run = (text: string) => h.t.runtimeDb.execute(sql.raw(text));
/** The view broken: a refusal that arrived before the fact does not hide it. The tables get a write time, and the view looks at it. */
async function breakView(on: boolean): Promise<void> {
  await run("drop view if exists order_attribution_readable");
  if (!on) {
    await run("alter table order_attribution drop column if exists wrote_at"); await run("alter table attribution_refusals drop column if exists wrote_at");
    await run(VIEW_SQL);
    await run("alter view order_attribution_readable set (security_invoker = true)");
    return;
  }
  await run("alter table order_attribution add column wrote_at timestamptz default clock_timestamp()"); await run("alter table attribution_refusals add column wrote_at timestamptz default clock_timestamp()");
  const later = "r.wrote_at >= (SELECT wrote_at FROM order_attribution o WHERE o.workspace_id = a.workspace_id AND o.order_id = a.order_id) AND";
  await run(VIEW_SQL.replaceAll("r.covers_until FROM attribution_refusals r WHERE", `r.covers_until FROM attribution_refusals r WHERE ${later}`));
  await run("alter view order_attribution_readable set (security_invoker = true)");
}

const REACH_PROBE = "SELECT r.scope, r.covers_until FROM attribution_refusals r WHERE r.workspace_id = a.workspace_id AND r.kind = ANY (ARRAY['order', 'checkout', 'visitor']) AND r.subject_hash = ANY (fx.hashes)";
const OWN_VISITOR_PROBES = `SELECT r.scope, r.covers_until FROM attribution_refusals r WHERE r.workspace_id = a.workspace_id AND r.kind = ANY (ARRAY['order', 'checkout']) AND r.subject_hash = ANY (fx.hashes)
    UNION ALL
    SELECT r.scope, r.covers_until FROM attribution_refusals r WHERE r.workspace_id = a.workspace_id AND r.kind = 'visitor' AND r.subject_hash = a.visitor_hash`;
/** The view broken: a refusal of a visitor matches the visitor of the fact's cart only, and not every key that the fact reaches. */
async function breakReach(on: boolean): Promise<void> {
  await run("drop view if exists order_attribution_readable");
  assert.ok(VIEW_SQL.includes(REACH_PROBE), "the probe of the view that the break replaces");
  await run(on ? VIEW_SQL.replace(REACH_PROBE, OWN_VISITOR_PROBES) : VIEW_SQL);
  await run("alter view order_attribution_readable set (security_invoker = true)");
}

describe("every order of arrival gives the same readable rows", () => {
  let total = 0;
  for (const set of SETS) {
    it(`${set.name}: ${[...permutations(set.messages)].length} orders of arrival`, async () => {
      const r = await check(set);
      total += r.runs;
      assert.equal(r.failure, undefined, r.failure);
    });
  }
  it("ran the whole table", () => { console.log(`arrival order: ${SETS.length} sets, ${total} orders of arrival`); assert.ok(total >= 600, String(total)); });
});

describe("each rule broken once is noticed", () => {
  /** The sets that are meant to catch a break and do not. Every one of them must notice it on its own. */
  const missed = async (rule: string, mutate?: () => Promise<void>) => {
    const out: string[] = [];
    for (const set of SETS.filter((s) => s.catches === rule)) {
      const r = await check(set, mutate);
      if (r.failure) console.log(`break ${rule}: ${set.name}: ${r.failure}`); else out.push(set.name);
    }
    return out;
  };
  it("one view that subtracts every refusal at read time: a refusal that arrives first is ignored", async () => {
    // The step also takes away what a refusal hides, which would hide the break: that is left to the prune here, so that only the view can hide them.
    assert.deepEqual(await missed("view", async () => { h.t.deps.attributionVariant = "later"; await breakView(true); }), []);
  });
  it("the fact keeps every key the order names: without them a copy that names one more key is not seen to differ", async () => {
    assert.deepEqual(await missed("keys", async () => { h.t.deps.attributionVariant = "keys"; }), []);
  });
  it("a later copy never adds: copies that differ are not refused", async () => {
    assert.deepEqual(await missed("copies", async () => { h.t.deps.attributionVariant = "copies"; }), []);
  });
  it("links: a message that names an order or checkout with another key writes no link, so a refusal or erasure of the other key does not reach the order", async () => {
    assert.deepEqual(await missed("linking", async () => { h.t.deps.attributionVariant = "linking"; }), []);
  });
  it("reading as received: read as ingest stores it (and without the projection of a message that fails the full parse), a refund, a browser event that states no consent or a rejected denial names nothing", async () => {
    assert.deepEqual(await missed("gated", async () => { h.t.deps.attributionVariant = "gated"; }), []);
  });
  it("a dated refusal belongs to the message with its own times: two denials with one event id and two times keep only the first time", async () => {
    assert.deepEqual(await missed("untimed", async () => { h.t.deps.attributionVariant = "untimed"; }), []);
  });
  it("a closure stays with its order: written as a refusal of the shopper, it travels through the checkout and hides another order", async () => {
    assert.deepEqual(await missed("closure", async () => { h.t.deps.attributionVariant = "closure"; }), []);
  });
  it("one reader of a signed body: a webhook that records only what its mapper makes of the body names neither its email nor its cart's denial", async () => {
    assert.deepEqual(await missed("bodies", async () => { h.t.deps.attributionVariant = "bodies"; }), []);
  });
  it("the whole reach of a fact: a dated withdrawal that meets only the visitor of the cart does not hide an order whose body names the visitor", async () => {
    assert.deepEqual(await missed("reach", async () => { h.t.deps.attributionVariant = "later"; await breakReach(true); }), []);
  });
  it("a body that is not read in full is a refusal: read up to the limit and no further, an erasure of an email beyond the limit does not hide the order", async () => {
    assert.deepEqual(await missed("overflow", async () => { h.t.deps.attributionVariant = "overflow"; }), []);
  });
});

describe("the browser messages of a set, sent together in one batch, give the rows that they give one by one", () => {
  for (const set of SETS.filter((x) => x.messages.filter((m) => m.event).length >= 2)) {
    it(set.name, async () => {
      await h?.t.drop();
      await fresh();
      const events = set.messages.filter((m) => m.event);
      const others = set.messages.filter((m) => !m.event);
      for (const reversed of [false, true]) {
        for (const batchFirst of [false, true]) {
          await reset(h.t);
          const batch = batchOf("batch", (reversed ? [...events].reverse() : events).map((m) => m.event!));
          for (const m of batchFirst ? [batch, ...others] : [...others, batch]) await m.send();
          const got = (await a.shape()).sort(([x], [y]) => String(x).localeCompare(String(y)));
          assert.deepEqual(got, set.expected, `${events.length} browser messages in one batch${reversed ? ", reversed" : ""}, ${batchFirst ? "before" : "after"} the others`);
        }
      }
    });
  }
});

describe("a dated message that is sent again 8 days later changes nothing, with or without a prune pass before it", () => {
  const datedRows = async () => Number((await h.t.db.execute<{ n: number }>(sql`select count(*)::int as n from attribution_refusals where covers_until < 'infinity'`)).rows[0]!.n);
  let replayed = 0;
  for (const set of SETS) {
    it(set.name, async () => {
      await h?.t.drop();
      await fresh();
      let dated: Message | undefined;
      for (const m of set.messages) {
        await reset(h.t);
        await m.send();
        if (await datedRows() > 0) { dated = m; break; }
      }
      if (!dated) return;
      replayed++;
      for (const prune of [false, true]) {
        await reset(h.t);
        for (const m of set.messages) await m.send();
        setClock("2026-12-14T12:00:00Z");
        if (prune) await pruneOnce(h.t.deps);
        await dated.send();
        const got = (await a.shape()).sort(([x], [y]) => String(x).localeCompare(String(y)));
        assert.deepEqual(got, set.expected, `${dated.name} sent again 8 days later${prune ? ", after a prune pass" : ""}`);
      }
    });
  }
  it("replayed the first dated message of many sets", () => { console.log(`replay: ${replayed} sets`); assert.ok(replayed >= 10, String(replayed)); });
});
