// A seeded random sweep over order attribution. A set is a few messages from a small universe (two orders, two checkouts, two visitors, two emails, one phone, one customer id), sent through the real routes.
// Every set is checked by a family of properties of the view order_attribution_readable. Some compare two runs with each other and need no model; some compare a run with a small model of what the messages name and state.
//   arrival   every order of arrival gives the same rows;     prune     a prune pass anywhere gives the same rows as none;     refusal   a refusal never shows more.
//   reach     a refusal or an erasure of any key that a message names together with an order hides that order, in every order of arrival (also for a webhook, and for a body padded with other values).
//   withdraw  a denial of a visitor hides the orders placed before it that the visitor's cart or a link leads to (a link is a message that names the order together with the visitor). A consent that decided nothing gives the rows of the same message with no consent.
//   batch     one request with several events gives the same rows as one request for each event, in every order of the events.
//   alias     a message that uses another spelling of a field, with or without a field that fails validation but that attribution does not read, gives the rows of the same message in its own spelling.
//   defect    a field that fails validation but that attribution does not read, or a body that is not JSON, changes nothing.
//   replay    a message that is sent again 8 days later gives the same rows with and without a prune pass before it (after 91 days a prune pass may show less, never more).
// A failing set is cut down to the fewest messages and fields, and printed with its seed, a command that replays it, and the two rows that differ. A message that answers 5xx is a failure too.
// ATTRIBUTION_SWEEP_SEED and ATTRIBUTION_SWEEP_SETS set the seed and the size; with no size the sweep stops after about 20 seconds. ATTRIBUTION_SWEEP_ONLY names the families to run (a comma list).
// ATTRIBUTION_SWEEP_CASE holds one set as JSON; ATTRIBUTION_SWEEP_OUT names a file for the report. The messages that a spec sends are in order-attribution-sweep-wire.ts.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { reconcileEffectiveAt } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { erasePerson, pruneOnce } from "../src/lifecycle.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { CLOCK, reset, setClock, startAttribution } from "./attribution-harness.ts";
import { ALIASES, at, BATCH, CO, CONSENTS, CUSTOMER_AT, DEFECTS, EM, EMAIL, EMAIL_AT, engineMessage, eventOf, G, hashOf, HOOK_TOPICS, hookMessage, junkOf, O, ORDER_AT, OTHER_AT, PADS, PHONE, PHONE_AT, sameMessage, serialize, V } from "./order-attribution-sweep-wire.ts";
import type { Case, Obj, Spec } from "./order-attribution-sweep-wire.ts";

type Rng = () => number;
const mulberry32 = (seed: number): Rng => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const some = (r: Rng, p: number, o: Spec): Spec => (r() < p ? o : {});
const other = (v: string) => V.find((x) => x !== v)!;
const minutes = (hhmm: string) => Date.parse(at(hhmm));
const DAY = 86_400_000;

const IDENTITY_FIELDS: Record<string, readonly string[]> = { em: EM, emAt: Object.keys(EMAIL_AT), ph: ["p1"], phAt: Object.keys(PHONE_AT), cu: ["cu1"], cuAt: Object.keys(CUSTOMER_AT), ac: CONSENTS, acTop: ["true"], acid: V };
const FIELDS: Record<string, Record<string, readonly string[]>> = {
  paid: { co: CO, cc: [...CONSENTS, "absent"], cv: V, cg: G, t: ["updated", "alt", "none"], pad: PADS, stale: ["true"], ...IDENTITY_FIELDS },
  refund: { rid: ["r1", "r2"], ...IDENTITY_FIELDS }, aband: { co: CO, ...IDENTITY_FIELDS }, cust: { ...IDENTITY_FIELDS },
};
const mutate = (r: Rng, s: Spec): Spec => {
  const table = FIELDS[s.k!]!;
  const field = pick(r, Object.keys(table));
  const next = { ...s };
  const value = pick(r, table[field]!);
  if (r() < 0.4) delete next[field]; else next[field] = value === "true" ? true : value;
  return next;
};

/** A paid order to copy. Copies of one order mostly agree, so that a fact is readable and the other messages have something to hide. */
const paidTemplate = (r: Rng, o: string): Spec => ({
  k: "paid", o, ...some(r, 0.6, { co: pick(r, CO) }),
  ...some(r, 0.9, { cc: pick(r, ["marketing", "marketing", "analytics", "denied", "absent"]), ...some(r, 0.9, { cv: pick(r, V) }), ...some(r, 0.8, { cg: pick(r, G) }) }),
  ...some(r, 0.4, { em: pick(r, EM), emAt: pick(r, Object.keys(EMAIL_AT)) }), ...some(r, 0.15, { cu: "cu1", cuAt: pick(r, Object.keys(CUSTOMER_AT)) }), ...some(r, 0.1, { ph: "p1", phAt: pick(r, Object.keys(PHONE_AT)) }),
  ...some(r, 0.2, { ac: pick(r, CONSENTS), ...some(r, 0.3, { acTop: true }) }), ...some(r, 0.2, { acid: pick(r, V) }), ...some(r, 0.15, { t: pick(r, ["updated", "alt"]) }), ...some(r, 0.05, { stale: true }),
});
/** A paid order that is readable: marketing cart of visitor `v` with a click id. */
const plainPaid = (r: Rng, o: string, v: string): Spec => ({ k: "paid", o, cc: "marketing", cv: v, cg: pick(r, G), ...some(r, 0.4, { co: pick(r, CO) }) });
const TYPED: Record<string, string> = { page_view: "page", consent_updated: "consent", identify: "identify", group: "group", alias: "alias" };
const drawBrowser = (r: Rng): Spec => {
  const ev = pick(r, ["purchase", "purchase", "checkout_started", "page_view", "consent_updated", "consent_updated", "probe_sampled", "probe_dropped", "identify", "group", "alias"]);
  const route = ["identify", "group", "alias"].includes(ev) ? "typed" : ev === "page_view" || ev === "consent_updated" ? pick(r, ["track", "track", "batch", "typed"]) : pick(r, ["track", "track", "batch"]);
  const o = pick(r, O);
  return {
    k: "br", ev, v: pick(r, V), ...(ev !== "checkout_started" ? some(r, 0.75, { o }) : {}), ...(ev === "checkout_started" ? { co: pick(r, CO) } : some(r, 0.4, { co: pick(r, CO) })),
    ...some(r, 0.75, { at: pick(r, ["10:00", "11:30", "11:30", "12:15"]) }), ...some(r, ev === "consent_updated" ? 0.9 : 0.6, { own: pick(r, ["denied", "denied", "analytics", "marketing", "undecided"]) }),
    ...some(r, 0.08, { gpc: true }), ...some(r, 0.2, { nest: pick(r, ["marketing", "analytics", "denied", "veto", "undecided"]) }), ...some(r, 0.15, { eid: pick(r, ["a", "b", ...(o ? ["p"] : [])]) }),
    ...(route === "track" ? {} : { route }), ...some(r, 0.12, { bc: pick(r, ["denied", "analytics", "marketing", "gpc", "invalid"]) }), ...some(r, 0.15, { uid: "cu1" }), ...some(r, 0.15, { em: pick(r, EM) }),
    ...some(r, 0.05, { cap: true }), ...some(r, 0.05, { bad: true }), ...some(r, 0.1, { sa: true }),
  };
};
const drawErase = (r: Rng): Spec => { const by = pick(r, ["email", "email", "customer", "visitor", "visitor", "phone"]); return { k: "erase", by, val: by === "email" ? pick(r, EM) : by === "customer" ? "cu1" : by === "phone" ? "p1" : pick(r, V) }; };
/** A denial, a withdrawal or an erasure. */
const drawRefusal = (r: Rng): Spec => {
  const kind = r();
  if (kind < 0.3) return { ...drawErase(r), rf: true };
  if (kind < 0.8) return { ...drawBrowser(r), ev: pick(r, ["consent_updated", "purchase", "page_view", "checkout_started"]), own: pick(r, ["denied", "denied", "analytics"]), bc: undefined, cap: undefined, rf: true };
  if (kind < 0.9) return { k: "refund", o: pick(r, O), ac: pick(r, ["denied", "analytics"]), ...some(r, 0.4, { em: pick(r, EM) }), rf: true };
  return { ...paidTemplate(r, pick(r, O)), cc: "denied", rf: true };
};

/** A message about what one paid order names: its visitor, checkout, order, email and customer. Messages like these meet the order's keys, so that refusals bite. */
const tied = (r: Rng, t: Spec): Spec => {
  const visitor = (t.cv ?? t.acid ?? pick(r, V)) as string;
  const own = { own: pick(r, ["denied", "denied", "analytics", "marketing", "marketing"]) };
  const chances = { ...some(r, 0.25, { eid: pick(r, ["a", "b"]) }), ...some(r, 0.2, { nest: pick(r, ["denied", "veto", "marketing"]) }), ...some(r, 0.15, { route: "batch", bc: pick(r, ["denied", "marketing", "gpc"]) }) };
  return pick(r, [
    { k: "br", ev: "consent_updated", v: visitor, at: pick(r, ["10:00", "11:30", "12:15"]), ...own, ...chances },
    { k: "br", ev: pick(r, ["purchase", "page_view", "identify"]), v: pick(r, V), o: t.o, ...(t.co ? { co: t.co } : {}), ...some(r, 0.6, own), ...chances },
    { k: "br", ev: "checkout_started", v: pick(r, V), co: t.co ?? pick(r, CO), ...some(r, 0.7, own), ...chances },
    { k: "erase", ...pick(r, [{ by: "visitor", val: visitor }, ...(t.em ? [{ by: "email", val: t.em as string }] : []), ...(t.cu ? [{ by: "customer", val: "cu1" }] : [])]) },
    { k: "refund", o: t.o, ...(t.em ? { em: t.em, emAt: t.emAt } : {}), ...some(r, 0.5, { ac: pick(r, CONSENTS) }) },
  ]);
};
function drawCase(seed: number, index: number): Case {
  const r = mulberry32(seed ^ Math.imul(index + 1, 0x9e3779b1));
  const tpl: Record<string, Spec> = { o1: paidTemplate(r, "o1"), o2: paidTemplate(r, "o2") };
  const copy = () => { const s = tpl[pick(r, O)]!; return r() < 0.3 ? mutate(r, s) : s; };
  const specs = [copy(), ...Array.from({ length: pick(r, [1, 2, 2, 2, 3, 3, 4, 5]) }, (): Spec => {
    const x = r();
    return x < 0.3 ? copy() : x < 0.55 ? tied(r, tpl[pick(r, O)]!) : x < 0.77 ? drawBrowser(r) : x < 0.84 ? drawErase(r)
      : x < 0.9 ? mutate(r, { k: "refund", o: pick(r, O), rid: "r1" }) : x < 0.95 ? mutate(r, { k: "aband", co: pick(r, CO) }) : mutate(r, { k: "cust", cu: "cu1" });
  })];
  // In a third of the sets a browser message often reuses one event id, so that two messages with the same id and another time meet. Then, in two of five, two denials by the cart's visitor are such a pair.
  const reuse = r() < 0.33;
  if (reuse && specs.length >= 3 && r() < 0.4) {
    const [early, late] = pick(r, [["10:00", "11:30"], ["10:00", "12:15"], ["11:30", "12:15"]]) as [string, string];
    const denial = (when: string): Spec => ({ k: "br", ev: "consent_updated", v: tpl.o1!.cv ?? tpl.o1!.acid ?? "v1", own: "denied", eid: "a", at: when });
    specs.splice(1, 2, denial(early), denial(late));
  }
  return { def: pick(r, ["unknown", "marketing"]), specs: reuse ? specs.map((s) => (s.k === "br" && !s.eid && r() < 0.6 ? { ...s, eid: pick(r, ["a", "a", "b"]) } : s)) : specs };
}
const insertAt = (c: Case, r: Rng, extra: Spec): Case => { const where = Math.floor(r() * (c.specs.length + 1)); return { ...c, specs: [...c.specs.slice(0, where), extra, ...c.specs.slice(where)] }; };
const withRefusal = (c: Case, r: Rng): Case => insertAt(c, r, drawRefusal(r));

// ---- Sets that aim at one family (each is still random: the fields that a family needs are drawn, not fixed) ----

/** Times (occurred, sent) of a browser event: with a sent time the event is effective at its time plus the lag of the sender's clock, as the normalizer says. */
const TIMES: [string, string | undefined][] = [["10:00", "10:00"], ["10:00", "11:30"], ["11:30", "11:30"], ["12:00", undefined], ["10:30", undefined], ["10:00", undefined], ["12:15", undefined]];
/** A visitor's denial sent alone on its own clock, the order, and then one request with that denial again (same id and times) and another denial of the visitor. */
function drawBatchCase(r: Rng): Case {
  const v = pick(r, V), o = pick(r, O), t0 = pick(r, ["10:00", "10:30"]);
  const early: Spec = { k: "br", ev: "consent_updated", v, own: "denied", eid: "a", at: t0, clk: t0, ...some(r, 0.8, { sa: t0 }) };
  const another = (): Spec => {
    // Often a second denial of the same visitor that takes effect at the very time of the first one (the same time, another id).
    if (r() < 0.5) return { k: "br", ev: "consent_updated", v, own: "denied", eid: pick(r, ["b", "c"]), ...pick(r, [{ at: "12:00" }, { at: "11:30", sa: "11:30" }, { at: "10:00", sa: "10:00" }]), g: true };
    const [when, sent] = pick(r, TIMES), ev = pick(r, ["consent_updated", "consent_updated", "page_view", "purchase"]);
    return { k: "br", ev, v: r() < 0.85 ? v : other(v), own: pick(r, ["denied", "denied", "analytics", "marketing"]), eid: pick(r, ["b", "c", "a"]), at: when, ...(sent ? { sa: sent } : {}), ...(ev === "purchase" ? { o } : some(r, 0.3, { o })), g: true };
  };
  const group = [...(r() < 0.75 ? [{ ...early, clk: undefined, g: true }] : []), another(), ...(r() < 0.4 ? [another()] : [])];
  if (group.length < 2) group.push(another());
  const rest: Spec[] = [...(r() < 0.9 ? [early] : []), plainPaid(r, o, v)];
  if (r() < 0.3) rest.reverse();
  return { def: pick(r, ["unknown", "marketing"]), specs: [...rest, ...group] };
}
/** A denial or another statement of a visitor that has a defect or another spelling, after a paid order. The same message in its canonical spelling is the other side. */
function drawVariantCase(r: Rng, i: number, spelled: boolean): Case {
  const v = pick(r, V), o = pick(r, O), ev = pick(r, ["consent_updated", "consent_updated", "consent_updated", "page_view", "purchase", "checkout_started"]);
  const alias = [...new Set([Object.keys(ALIASES)[i % Object.keys(ALIASES).length]!, ...(r() < 0.5 ? [pick(r, Object.keys(ALIASES))] : [])])].join("+");
  const subject: Spec = {
    k: "br", ev, v, at: pick(r, ["11:30", "12:15", "11:30", "10:00"]), ...(r() < 0.85 ? { own: pick(r, ["denied", "denied", "analytics"]) } : { nest: "denied" }),
    ...(ev === "checkout_started" ? { co: pick(r, CO) } : some(r, ev === "purchase" ? 1 : 0.5, { o })), ...some(r, 0.5, { eid: pick(r, ["a", "b"]) }), ...some(r, 0.2, { em: pick(r, EM) }), ...some(r, 0.3, { uid: "cu1" }), ...some(r, 0.25, { sa: pick(r, ["11:30", "12:00"]) }),
    ...(spelled ? { alias, ...some(r, 0.7, { dfc: pick(r, Object.keys(DEFECTS)) }) } : { dfc: pick(r, Object.keys(DEFECTS)) }),
  };
  const noise: Spec[] = r() < 0.4 ? [drawBrowser(r)] : [];
  const junk: Spec[] = !spelled && r() < 0.35 ? [{ k: "junk", to: pick(r, ["engine", "track", "batch"]) }] : [];
  return { def: pick(r, ["unknown", "marketing"]), specs: [plainPaid(r, o, v), ...noise, ...junk, subject] };
}
/** A paid order, a signed body of the webhook route for the same order or checkout, and a refusal of something that the body names: an erasure of one of its identity values, or a denial that it states itself. */
function drawHookCase(r: Rng, i: number): Case {
  const o = pick(r, O), v = pick(r, V), tp = r() < 0.7 ? HOOK_TOPICS[i % HOOK_TOPICS.length]! : pick(r, HOOK_TOPICS);
  const paid: Spec = { ...plainPaid(r, o, v), co: pick(r, CO) };
  const orderBody = tp.startsWith("orders/");
  const hook: Spec = {
    k: "hook", tp, ...(orderBody ? { o, ...some(r, 0.6, { co: paid.co, coAt: pick(r, ["token", "id"]) }) } : tp === "refunds/create" ? { o } : tp.startsWith("checkouts/") ? { co: paid.co } : { cu: "cu1" }),
    ...some(r, 0.8, { em: pick(r, EM), emAt: pick(r, Object.keys(EMAIL_AT)) }), ...some(r, 0.3, { ph: "p1", phAt: pick(r, Object.keys(PHONE_AT)) }), ...some(r, 0.3, { cu: "cu1", cuAt: pick(r, Object.keys(CUSTOMER_AT)) }),
    ...some(r, 0.2, { acid: pick(r, V) }), ...some(r, 0.15, { pad: pick(r, ["emails", "items", "deep"]) }),
  };
  const def = pick(r, ["unknown", "marketing"] as const);
  if (orderBody && r() < 0.45) return { def, specs: [paid, { ...hook, cc: "denied", rf: true, ...some(r, 0.3, { ac: "denied" }) }] };
  const who = [...(hook.em ? [{ by: "email", val: hook.em as string }] : []), ...(hook.ph ? [{ by: "phone", val: "p1" }] : []), ...(hook.cu ? [{ by: "customer", val: "cu1" }] : []), ...(hook.acid ? [{ by: "visitor", val: hook.acid as string }] : [])];
  if (who.length === 0) { hook.em = "e1"; who.push({ by: "email", val: "e1" }); }
  return { def, specs: [paid, hook, { k: "erase", ...pick(r, who), rf: true }] };
}
/** An order whose cart names a visitor, a message that names the order together with another visitor (a body's Archway block, a browser event or a webhook), and a denial of that other visitor. */
function drawLinkCase(r: Rng): Case {
  const v = pick(r, V), w = other(v), o = pick(r, O), via = pick(r, ["body", "browser", "browser", "hook"]);
  const base: Spec = { ...plainPaid(r, o, v), ...(via === "body" ? { acid: w } : {}) };
  const linking: Spec[] = via === "browser" ? [{ k: "br", ev: pick(r, ["purchase", "page_view", "checkout_started"]), v: w, o, at: pick(r, ["10:30", "11:30"]), ...(r() < 0.5 ? { own: pick(r, ["marketing", "analytics"]) } : {}), ...some(r, 0.4, { co: base.co ?? pick(r, CO) }) }]
    : via === "hook" ? [{ k: "hook", tp: pick(r, ["orders/create", "orders/paid"]), o, acid: w }] : [];
  const c: Case = { def: pick(r, ["unknown", "marketing"]), specs: [base, ...linking, ...(r() < 0.3 ? [drawBrowser(r)] : [])] };
  return withWithdrawal(c, r, w);
}
/** Two denials of a visitor with their own ids (the first with a sent time, sent on a clock that agrees with it), an order, and then the first denial again after some days. */
function drawReplayCase(r: Rng): Case {
  const v = pick(r, V), o = pick(r, O), t0 = pick(r, ["10:00", "10:30"]);
  const first: Spec = { k: "br", ev: "consent_updated", v, own: "denied", eid: "a", at: t0, clk: t0, ...some(r, 0.85, { sa: t0 }) };
  const second: Spec = { k: "br", ev: "consent_updated", v, own: "denied", eid: "b", at: t0 === "10:00" ? "10:30" : "10:45", ...some(r, 0.3, { clk: "10:45" }) };
  const specs = [first, second, plainPaid(r, o, v), ...(r() < 0.3 ? [drawBrowser(r)] : [])];
  return { def: pick(r, ["unknown", "marketing"]), specs, redo: pick(r, [0, 0, 1]), days: pick(r, [8, 8, 8, 91]) };
}
/** An order, its identity value at a position behind a lot of other values or deep in the body, and an erasure of that value. */
function drawPaddedCase(r: Rng, i: number): Case {
  const o = pick(r, O), by = pick(r, ["email", "email", "email", "phone", "customer"]), pad = i % 3 === 0 ? PADS[(i / 3) % PADS.length]! : pick(r, PADS);
  const ids = by === "email" ? { em: pick(r, EM), emAt: pick(r, Object.keys(EMAIL_AT)) } : by === "phone" ? { ph: "p1", phAt: pick(r, Object.keys(PHONE_AT)) } : { cu: "cu1", cuAt: pick(r, Object.keys(CUSTOMER_AT)) };
  const copy = plainPaid(r, o, pick(r, V)), paid: Spec = { ...copy, ac: "marketing", pad, ...ids };
  const hook: Spec = { k: "hook", tp: pick(r, ["orders/create", "orders/paid"]), o, pad, ...ids };
  // More than 200 line items fail the validation of an event, so a body with that many names its values but is not a fact: the order needs another copy to be readable.
  return { def: pick(r, ["unknown", "marketing"]), specs: [...(pad === "items" || pad === "mixed" ? [copy] : []), paid, ...(r() < 0.3 ? [hook] : []), { k: "erase", by, val: by === "email" ? ids.em! : by === "phone" ? "p1" : "cu1", rf: true }] };
}

// ---- Running a set ----

type Env = { h: Awaited<ReturnType<typeof startAttribution>>; capped: { id: string; key: string }[]; hooks: { id: string; secret: string }[]; posts: number };
const startEnv = async (): Promise<Env> => {
  const h = await startAttribution();
  const made = (ws: typeof h.w, body: Obj) => h.t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources`, { admin: true, body });
  const capped = await Promise.all([h.w, h.mk].map(async (ws) => { const r = await made(ws, { kind: "http", name: "capped", rate_limit_per_minute: 1, default_consent_scope: ws === h.w ? "unknown" : "marketing" }); return { id: r.json.id as string, key: r.json.write_key as string }; }));
  const hooks = await Promise.all([h.w, h.mk].map(async (ws) => { const secret = `whsec_sweep_secret_${ws.slug}`; const r = await made(ws, { kind: "shopify", name: "hook", hmac_secret: secret, default_consent_scope: ws === h.w ? "unknown" : "marketing" }); return { id: r.json.id as string, secret }; }));
  return { h, capped, hooks, posts: 0 };
};

type RunOpts = { pruneAt?: number | "each"; batch?: Spec[]; single?: boolean; replay?: "keep" | "prune" };
type Rows = string;
const stats = { sets: 0, orders: 0, runs: 0, checks: new Map<string, number>() };
const notes = new Map<string, string>();
/** Sends one message, at the clock that it names (else the clock of the test), and returns the status. `group` sends these events as one request; `single` sends one event as a request of its own. */
async function send(env: Env, c: Case, s: Spec, o: { group?: Spec[]; clock?: Date } = {}): Promise<number> {
  const { t, w, mk } = env.h, i = c.def === "unknown" ? 0 : 1, ws = i === 0 ? w : mk;
  setClock(o.clock ?? (s.k === "br" && s.clk ? new Date(at(s.clk as string)) : CLOCK));
  const post = (path: string, raw: string, headers: Record<string, string>) => t.call("POST", path, { raw, headers }).then((x) => x.status);
  const sign = (raw: string, topic: string, secret: string) => ({ "x-shopify-topic": topic, "x-shopify-shop-domain": `${ws.slug}.example.com`, "x-shopify-hmac-sha256": signShopifyBody(raw, secret), "x-shopify-webhook-id": `wh_${Math.random().toString(36).slice(2)}` });
  if (s.k === "erase") { await erasePerson(t.deps, ws.workspaceId, s.by === "email" ? { email: EMAIL[s.val as string] } : s.by === "customer" ? { user_id: s.val as string } : s.by === "phone" ? { phone: PHONE } : { instance_id: s.val as string }); return 200; }
  if (s.k === "junk") {
    const text = junkOf(s);
    if (s.to === "engine") { env.posts++; return post("/v1/sources/engine", text, sign(text, "orders/paid", ws.engineSecret)); }
    return t.call("POST", s.to === "batch" ? "/v1/b" : "/v1/track", { key: ws.writeKey, raw: text }).then((x) => x.status);
  }
  if (s.k === "hook") { env.posts++; const [topic, body] = hookMessage(s), raw = serialize(body); return post(`/v1/sources/webhooks/shopify/${env.hooks[i]!.id}`, raw, sign(raw, topic, env.hooks[i]!.secret)); }
  if (s.k !== "br") { env.posts++; const [topic, body] = engineMessage(s), raw = serialize(body); return post("/v1/sources/engine", raw, sign(raw, topic, ws.engineSecret)); }
  const key = s.cap ? env.capped[i]!.key : ws.writeKey;
  if (o.group) return t.call("POST", "/v1/b", { key, body: { events: o.group.map(eventOf) } }).then((x) => x.status);
  const ev = eventOf(s), batchConsent = s.bc ? { consent: BATCH[s.bc as string] } : {};
  const typed = s.route === "typed" ? TYPED[s.ev as string] : undefined;
  return (typed ? t.call("POST", `/v1/${typed}`, { key, body: ev }) : s.route === "batch" || s.bc ? t.call("POST", "/v1/b", { key, body: { events: [ev], ...batchConsent } }) : t.call("POST", "/v1/track", { key, body: ev })).then((x) => x.status);
}
/** Resets the database, sends the messages in the given order (a prune pass after message `pruneAt`, or after each; the `batch` messages as one request, or each as a request of its own; then the message `redo` again some days later, after a prune pass or not), and returns the readable rows. */
async function run(env: Env, c: Case, order: Spec[], o: RunOpts = {}): Promise<Rows> {
  if (env.posts + order.length > 400) { await env.h.t.drop(); Object.assign(env, await startEnv()); }
  const { t, w, mk } = env.h, ws = c.def === "unknown" ? w : mk;
  await reset(t);
  await t.deps.db.execute(sql`delete from source_rate_windows`);
  await t.deps.db.execute(sql`insert into source_rate_windows (source_id, window_start, count) values (${env.capped[0]!.id}, ${CLOCK.toISOString()}, 1000), (${env.capped[1]!.id}, ${CLOCK.toISOString()}, 1000)`);
  stats.runs++;
  const first = o.batch ? order.find((s) => o.batch!.includes(s)) : undefined;
  for (const [i, s] of order.entries()) {
    const member = o.batch?.includes(s) === true;
    if (member && s !== first && !o.single) continue;
    const status = await send(env, c, s, member ? { group: o.single ? [s] : o.batch! } : {});
    if (status >= 500 || (status === 429 && !s.cap && !(o.batch ?? []).some((m) => m.cap))) throw new Error(`answer ${status} to message ${i} ${JSON.stringify(s)}`);
    if (o.pruneAt === "each" || o.pruneAt === i) await pruneOnce(t.deps);
  }
  if (o.replay && c.redo !== undefined) {
    const later = new Date(CLOCK.getTime() + (c.days ?? 8) * DAY);
    setClock(later);
    if (o.replay === "prune") await pruneOnce(t.deps);
    const status = await send(env, c, { ...c.specs[c.redo]!, clk: undefined }, { clock: later });
    if (status >= 500 || (status === 429 && !c.specs[c.redo]!.cap)) throw new Error(`answer ${status} to the message sent again ${JSON.stringify(c.specs[c.redo])}`);
  }
  const res = await t.deps.db.execute<Obj>(sql`select order_id, visitor_id, consent_scope, touches, click_ids, ordered_at from order_attribution_readable where workspace_id = ${ws.workspaceId}::uuid order by order_id`);
  return JSON.stringify(res.rows.map((r) => ({ ...r, ordered_at: new Date(r.ordered_at as string).toISOString() })));
}

function* permutations<T>(items: readonly T[]): Generator<T[]> {
  if (items.length <= 1) { yield [...items]; return; }
  for (let i = 0; i < items.length; i++) for (const rest of permutations([...items.slice(0, i), ...items.slice(i + 1)])) yield [items[i]!, ...rest];
}
/** The orders of arrival to check, besides the one given: all of them up to 4 messages, else 24 shuffles seeded from the content of the set. */
function* otherOrders(specs: Spec[]): Generator<Spec[]> {
  if (specs.length <= 4) { for (const p of [...permutations([...specs.keys()])].slice(1)) yield p.map((i) => specs[i]!); return; }
  const r = mulberry32(hashOf(JSON.stringify(specs)));
  for (let n = 0; n < 24; n++) { const a = [...specs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j]!, a[i]!]; } yield a; }
}
/** The given order and up to `n - 1` others, spread over all of them. */
function sampleOrders(specs: Spec[], n: number): Spec[][] {
  const all = [...otherOrders(specs)], step = Math.max(1, all.length / Math.max(1, n - 1));
  return [specs, ...Array.from({ length: Math.min(n - 1, all.length) }, (_, k) => all[Math.floor(k * step)]!)];
}

// ---- Properties ----

type Row = { order_id: string; visitor_id: string | null; consent_scope: string; touches: unknown[]; click_ids: Record<string, string> };
type Failure = { property: string; detail: string; first?: Rows; second?: Rows; firstLabel?: string; secondLabel?: string };
type Property = (env: Env, c: Case) => Promise<Failure | undefined>;
const label = (name: string, p: Property): Property => async (env, c) => { const f = await p(env, c); stats.checks.set(name, (stats.checks.get(name) ?? 0) + 1); return f ? { ...f, property: name } : f; };
const indexes = (specs: Spec[], order: Spec[]) => order.map((s) => specs.indexOf(s));
const orderIds = (rows: Rows) => (JSON.parse(rows) as Row[]).map((r) => r.order_id);

const arrival: Property = async (env, c) => {
  const first = await run(env, c, c.specs);
  for (const order of otherOrders(c.specs)) {
    const second = await run(env, c, order);
    stats.orders++;
    if (second !== first) return { property: "arrival", detail: "two orders of arrival give other rows", first, second, firstLabel: `order ${indexes(c.specs, c.specs)}`, secondLabel: `order ${indexes(c.specs, order)}` };
  }
};
const prune: Property = async (env, c) => {
  const first = await run(env, c, c.specs);
  for (const pruneAt of ["each", ...c.specs.keys()] as const) {
    const second = await run(env, c, c.specs, { pruneAt });
    if (second !== first) return { property: "prune", detail: `a prune pass after ${pruneAt === "each" ? "each message" : `message ${pruneAt}`} gives other rows`, first, second, firstLabel: "no prune", secondLabel: "with prune" };
  }
};
const RANK: Record<string, number> = { analytics: 1, marketing: 2 };
const showsMore = (withIt: Row[], without: Row[]): string | undefined => {
  for (const r of withIt) {
    const b = without.find((x) => x.order_id === r.order_id);
    if (!b) return `a new order ${r.order_id}`;
    if (RANK[r.consent_scope]! > RANK[b.consent_scope]!) return `a higher scope for ${r.order_id}`;
    if (Object.entries(r.click_ids).some(([k, v]) => b.click_ids[k] !== v)) return `a new click id for ${r.order_id}`;
    if (r.touches.some((x) => !b.touches.some((y) => JSON.stringify(x) === JSON.stringify(y)))) return `a new touch for ${r.order_id}`;
    if (r.visitor_id !== null && r.visitor_id !== b.visitor_id) return `a new visitor for ${r.order_id}`;
  }
};
const refusal: Property = async (env, c) => {
  const without = c.specs.filter((s) => !s.rf);
  if (without.length === c.specs.length) return undefined;
  const first = await run(env, c, without), second = await run(env, c, c.specs);
  const more = showsMore(JSON.parse(second) as Row[], JSON.parse(first) as Row[]);
  return more ? { property: "refusal", detail: `the refusal shows more: ${more}`, first, second, firstLabel: "without the refusal", secondLabel: "with the refusal" } : undefined;
};

type Node = string;
/** What a message names, read from the spec alone: its order and checkout (anchors), and every other key, at whatever position of the body and whatever its consent. The visitor of a cart is the fact's own, not a link. The traits of a group are not a person's. */
function named(s: Spec): { anchors: Node[]; keys: Node[] } {
  if (s.k === "erase" || s.k === "junk") return { anchors: [], keys: [] };
  const own = (prefix: string, v: unknown): Node[] => (typeof v === "string" ? [`${prefix}:${v}`] : []);
  return {
    anchors: [...own("o", s.o), ...own("c", s.co)],
    keys: [...(s.ev === "group" ? [] : own("em", s.em)), ...own("ph", s.ph), ...own("cu", s.cu), ...own("cu", s.uid), ...own("v", s.acid), ...own("v", s.k === "br" ? s.v : undefined)],
  };
}
const subjectsOf = (s: Spec): Node[] => s.k === "erase" ? [`${{ email: "em", customer: "cu", phone: "ph", visitor: "v" }[s.by as string]}:${s.val}`] : named(s).anchors;
const timeOf = (o: string, copy: Spec) => minutes((copy.t === "alt" ? OTHER_AT : ORDER_AT)[o]!);
/** The orders that a refusal of `subject` must hide: those whose order or checkout leads to it through the messages (an anchor leads to everything that a message names with it). With `before`, only orders placed before that time. */
function mustHide(specs: Spec[], subject: Node, before?: number): Set<string> {
  const edges = new Map<Node, Set<Node>>();
  for (const s of specs) { const { anchors, keys } = named(s); for (const a of anchors) for (const n of [...anchors, ...keys]) if (n !== a) edges.set(a, (edges.get(a) ?? new Set()).add(n)); }
  const hidden = new Set<string>();
  for (const o of new Set(specs.filter((s) => s.k === "paid").map((s) => s.o as string))) {
    const copies = specs.filter((s) => s.k === "paid" && s.o === o && s.t !== "none" && !s.stale);
    if (copies.length === 0 || new Set(copies.map((s) => s.co)).size > 1) continue;
    const cart = copies[0]!;
    const seen = new Set<Node>([`o:${o}`, ...(cart.co ? [`c:${cart.co}`] : []), ...(cart.cv && ["marketing", "analytics"].includes(cart.cc as string) ? [`v:${cart.cv}`] : [])]);
    for (const n of seen) for (const m of edges.get(n) ?? []) seen.add(m);
    if (seen.has(subject) && (before === undefined || (new Set(copies.map((s) => timeOf(o, s))).size === 1 && timeOf(o, cart) < before))) hidden.add(o);
  }
  return hidden;
}
/** The set with one refusal that hits something a message of the set names: an erasure of a key, or a denial of an order or checkout. */
function withReach(c: Case, r: Rng): Case | undefined {
  const nodes = [...new Set(c.specs.flatMap((s) => { const n = named(s); return [...n.anchors, ...n.keys]; }))];
  if (nodes.length === 0) return undefined;
  const node = pick(r, nodes), [kind, id] = node.split(":") as [string, string];
  const how = { em: { by: "email", val: id }, cu: { by: "customer", val: id }, ph: { by: "phone", val: id }, v: { by: "visitor", val: id } }[kind];
  const refusal: Spec = how ? { k: "erase", ...how, rf: true }
    : { k: "br", ev: kind === "c" ? "checkout_started" : pick(r, ["purchase", "consent_updated"]), v: pick(r, V), own: "denied", [kind === "c" ? "co" : "o"]: id, rf: true, ...some(r, 0.2, { route: "batch" }), ...some(r, 0.1, { cap: true }), ...some(r, 0.1, { bad: true }) };
  return insertAt(c, r, refusal);
}
const reachOver = (n: number): Property => async (env, c) => {
  const rf = c.specs.find((s) => s.rf);
  if (!rf) return undefined;
  const hidden = new Set(subjectsOf(rf).flatMap((m) => [...mustHide(c.specs, m)]));
  if (hidden.size === 0) return undefined;
  for (const order of sampleOrders(c.specs, n)) {
    const rows = JSON.parse(await run(env, c, order)) as Row[];
    stats.orders++;
    const shown = rows.filter((x) => hidden.has(x.order_id));
    if (shown.length > 0) return { property: "reach", detail: `${shown.map((x) => x.order_id)} stays readable after a refusal of ${subjectsOf(rf)} that the messages lead to (order of arrival ${indexes(c.specs, order)})`, first: JSON.stringify(rows), firstLabel: "rows", second: JSON.stringify(rows.filter((x) => !hidden.has(x.order_id))), secondLabel: "rows that the messages call for" };
  }
};

const RANKS: Record<string, number> = { denied: 0, veto: 1, analytics: 2, marketing: 3 };
/** The strictest scope that a browser message states, or undefined when it states nothing. A consent that decided nothing states nothing, wherever it sits: an undecided own consent in a decided batch is the batch's. */
function statedScope(s: Spec): number | undefined {
  const batch = s.bc && s.bc !== "invalid" ? (s.bc === "gpc" ? 2 : RANKS[s.bc as string]) : undefined;
  const own = s.own === "undecided" ? batch : s.own ? RANKS[s.own as string] : undefined;
  const nested = s.nest && s.nest !== "undecided" ? RANKS[s.nest as string] : undefined;
  const all = [own, nested, batch].filter((x): x is number => x !== undefined);
  return all.length > 0 ? Math.min(...all) : undefined;
}
/** The time at which a browser message takes effect: its time, moved by the lag of the clock of its sender (the sent time against the clock of the test). */
const effectiveOf = (s: Spec): number => Date.parse(reconcileEffectiveAt({ occurredAt: at((s.at as string) ?? "10:59"), sentAt: s.sa ? at(s.sa === true ? "12:00" : (s.sa as string)) : null, receivedAt: at((s.clk as string) ?? "12:00") }).effectiveAt);
const withdraw: Property = async (env, c) => {
  const rf = c.specs.find((s) => s.rf);
  if (rf?.k === "br" && rf.own === "undecided" && statedScope(rf) === undefined) {
    // The message still names what it names (it can link an order to a visitor): only its consent is nothing.
    const bare = c.specs.map((s) => (s === rf ? (Object.fromEntries(Object.entries(rf).filter(([k]) => k !== "own")) as Spec) : s));
    const first = await run(env, { ...c, specs: bare }, bare), second = await run(env, c, c.specs);
    stats.orders += 2;
    return first === second ? undefined : { property: "withdraw", detail: `a consent of visitor ${rf.v} that decided nothing gives other rows than the same message with no consent`, first, second, firstLabel: "with no consent", secondLabel: "with the consent that decided nothing" };
  }
  if (!rf || rf.k !== "br" || (statedScope(rf) ?? 3) > 1) return undefined;
  const gone = mustHide(c.specs, `v:${rf.v}`, effectiveOf(rf));
  if (gone.size === 0) return undefined;
  for (const order of sampleOrders(c.specs, 2)) {
    const rows = JSON.parse(await run(env, c, order)) as Row[];
    stats.orders++;
    const shown = rows.filter((x) => gone.has(x.order_id));
    if (shown.length > 0) return { property: "withdraw", detail: `${shown.map((x) => x.order_id)} stays readable after a denial of visitor ${rf.v} at ${rf.at ?? "10:59"} (order of arrival ${indexes(c.specs, order)})`, first: JSON.stringify(rows), firstLabel: "rows", second: JSON.stringify(rows.filter((x) => !gone.has(x.order_id))), secondLabel: "rows that the denial calls for" };
  }
};
/** The set with one browser denial of a visitor, stated in the own consent, the nested consent or the batch consent. The visitor is one that the messages name (a cart, a body's Archway block or a browser event), or `visitor`. */
function withWithdrawal(c: Case, r: Rng, visitor?: string): Case {
  const known = c.specs.flatMap((s) => (s.k === "paid" ? [s.cv, s.acid] : s.k === "br" || s.k === "hook" ? [s.v, s.acid] : []).filter((v): v is string => typeof v === "string"));
  const how = pick(r, [{ own: "denied" }, { own: "undecided" }, { nest: "denied" }, { nest: "veto" }, { bc: "denied", own: "marketing" }, { bc: "denied", ...some(r, 0.5, { own: "analytics" }) }]);
  const denial: Spec = { k: "br", ev: pick(r, ["consent_updated", "page_view", "purchase", "checkout_started", "probe_sampled"]), v: visitor ?? (known.length ? pick(r, known) : pick(r, V)), at: pick(r, ["10:00", "10:59", "11:30", "12:15"]), ...how, ...some(r, 0.15, { route: "batch" }), ...some(r, 0.1, { cap: true }), ...some(r, 0.1, { bad: true }), ...some(r, 0.15, { sa: pick(r, ["10:00", "11:30"]) }), rf: true };
  return insertAt(c, r, denial);
}

/**
 * A padded body is read like the same body without the padding: the order is readable as before, and a refusal of one of its values hides it. One padding is not neutral: more different values of one
 * kind than the reader takes (50). Such a body is not read in full, so it refuses the order that it names, and the order must then be unreadable.
 */
const padded: Property = async (env, c) => {
  const found = await reachOver(3)(env, c);
  if (found) return found;
  const bare = { ...c, specs: c.specs.filter((s) => !s.rf).map(({ pad: _pad, ...s }) => s) }, shown = { ...c, specs: c.specs.filter((s) => !s.rf) };
  if (!shown.specs.some((s) => s.pad && !["items", "mixed"].includes(s.pad as string))) return undefined;
  const [first, second] = [await run(env, bare, bare.specs), await run(env, shown, shown.specs)];
  stats.orders += 2;
  const refused = shown.specs.filter((s) => ["emails", "phones", "mixed"].includes(s.pad as string)).map((s) => s.o as string);
  const kept = orderIds(second).filter((id) => refused.includes(id));
  if (kept.length > 0) return { property: "padding", detail: `a body with more values of one kind than the reader takes leaves ${kept} readable`, first, second, firstLabel: "without the padding", secondLabel: "with the padding" };
  const lost = orderIds(first).filter((id) => !orderIds(second).includes(id) && !refused.includes(id));
  return lost.length > 0 ? { property: "padding", detail: `padding ${shown.specs.map((s) => s.pad).filter(Boolean)} makes ${lost} unreadable although nothing is refused`, first, second, firstLabel: "without the padding", secondLabel: "with the padding" } : undefined;
};

/** One request with several events gives the rows of one request for each event, in every order of the events. */
const batch: Property = async (env, c) => {
  const group = c.specs.filter((s) => s.g);
  if (group.length < 2) return undefined;
  const slots = c.specs.flatMap((s, i) => (s.g ? [i] : []));
  for (const perm of permutations(group)) {
    const order = c.specs.map((s, i) => (slots.includes(i) ? perm[slots.indexOf(i)]! : s));
    const members = order.filter((s) => s.g);
    const [alone, together] = [await run(env, c, order, { batch: members, single: true }), await run(env, c, order, { batch: members })];
    stats.orders += 2;
    if (alone !== together) return { property: "batch", detail: `one request with ${members.length} events gives other rows than one request for each event (events in order ${indexes(c.specs, members)})`, first: alone, second: together, firstLabel: "one request for each event", secondLabel: "one request for all events" };
  }
};
/** A message with another spelling or a defect, against the same message as it is meant. A body that is not JSON is left out on the other side too. */
const variant: Property = async (env, c) => {
  if (!c.specs.some((s) => s.alias || s.dfc || s.k === "junk")) return undefined;
  const plain = c.specs.filter((s) => s.k !== "junk").map(({ alias: _alias, dfc: _defect, ...s }) => s);
  const first = await run(env, { ...c, specs: plain }, plain), second = await run(env, c, c.specs);
  stats.orders += 2;
  const which = c.specs.filter((s) => s.alias || s.dfc).map((s) => [s.alias && `alias ${s.alias}`, s.dfc && `defect ${s.dfc}`].filter(Boolean).join(" with ")).join(", ") || "a body that is not JSON";
  return first !== second ? { property: "variant", detail: `${which} gives other rows than the message as it is meant`, first, second, firstLabel: "as it is meant", secondLabel: "with the change" } : undefined;
};
/** A message that is sent again some days later gives the same rows with and without a prune pass before it. After 91 days the prune pass may show less (the facts are past their retention), never more. */
const replay: Property = async (env, c) => {
  if (c.redo === undefined) return undefined;
  const first = await run(env, c, c.specs, { replay: "keep" }), second = await run(env, c, c.specs, { replay: "prune" });
  stats.orders += 2;
  if (first === second) return undefined;
  if ((c.days ?? 8) > 8 && orderIds(second).every((id) => orderIds(first).includes(id))) { notes.set(`${c.days} days: ${orderIds(first)} against ${orderIds(second)}`, `after ${c.days} days a prune pass shows ${JSON.stringify(orderIds(second))} where no prune pass shows ${JSON.stringify(orderIds(first))}`); return undefined; }
  return { property: "replay", detail: `message ${c.redo} sent again ${c.days ?? 8} days later gives other rows after a prune pass`, first, second, firstLabel: "no prune before it", secondLabel: "prune before it" };
};
const guarded = (p: Property): Property => async (env, c) => { try { return await p(env, c); } catch (e) { return { property: "answer", detail: String((e as Error).message) }; } };

// ---- Families, the report and the reduction ----

type Family = { name: string; draw: (base: Case, r: Rng, i: number) => Case | undefined; check: Property };
const FAMILIES: Family[] = [
  { name: "batch", draw: (_, r) => drawBatchCase(r), check: label("batch", batch) },
  { name: "alias", draw: (_, r, i) => drawVariantCase(r, i, true), check: label("alias", variant) },
  { name: "defect", draw: (_, r, i) => drawVariantCase(r, i, false), check: label("defect", variant) },
  { name: "webhook", draw: (_, r, i) => drawHookCase(r, i), check: label("webhook", reachOver(5)) },
  { name: "link", draw: (_, r) => drawLinkCase(r), check: label("link", withdraw) },
  { name: "replay", draw: (_, r) => drawReplayCase(r), check: label("replay", replay) },
  { name: "padding", draw: (_, r, i) => drawPaddedCase(r, i), check: label("padding", padded) },
  { name: "reach", draw: (base, r) => withReach(base, r), check: label("reach", reachOver(3)) },
  { name: "withdraw", draw: (base, r) => withWithdrawal(base, r), check: label("withdraw", withdraw) },
  { name: "refusal", draw: (base, r) => withRefusal(base, r), check: label("refusal", refusal) },
  { name: "prune", draw: (base) => base, check: label("prune", prune) },
  { name: "arrival", draw: (base) => base, check: label("arrival", arrival) },
];

/** The rows of a run as one short line: order, scope, visitor and click ids of each. */
const brief = (rows: Rows): string => (JSON.parse(rows) as Row[]).map((r) => `${r.order_id}/${r.consent_scope}/${r.visitor_id}/${Object.values(r.click_ids).join("+") || "no click id"}`).join(" ; ") || "no rows";
/** The fields that make a message what it is: a message keeps them while a set is cut down, and a refusal keeps the fields that make it a refusal too. */
let timesMatter = false;
const essential = (s: Spec, field: string): boolean =>
  ["k", "rf", "ev", "v", "by", "val", "tp", "to"].includes(field) || (timesMatter && ["at", "sa", "clk"].includes(field)) || (field === "o" && (s.k !== "br" || s.ev === "purchase")) || (field === "co" && (s.k === "aband" || s.ev === "checkout_started" || (s.k === "hook" && s.tp !== undefined && (s.tp as string).startsWith("checkouts/"))))
  || (CLEAN && ["own", "ac"].includes(field)) || (!!s.rf && ["own", "nest", "bc", "at", "cc", "ac", "o", "co"].includes(field));
/** Cuts a failing set down: drop messages one at a time while the same property still fails, then drop fields, until nothing more goes. */
async function reduce(env: Env, c: Case, p: Property, found: Failure): Promise<{ c: Case; failure: Failure }> {
  let cur = c, failure = found;
  // Two refusals that take effect at the same time are kept or dropped by the order of their hashes, which differs from one start to the next: a set that sends a message again keeps its times, so that it fails the same way every time.
  timesMatter = c.redo !== undefined;
  const until = SETS ? Infinity : Date.now() + 4_000;
  const keep = async (next: Case): Promise<boolean> => {
    if (Date.now() > until) return false;
    const f = await guarded(p)(env, next);
    if (f?.property === found.property) { cur = next; failure = f; return true; }
    return false;
  };
  for (let again = true; again; ) {
    again = false;
    for (let i = cur.specs.length - 1; i >= 0; i--) {
      const redo = cur.redo === undefined ? undefined : i < cur.redo ? cur.redo - 1 : cur.redo;
      if (cur.specs.length > 1 && !cur.specs[i]!.rf && i !== cur.redo && await keep({ ...cur, specs: cur.specs.filter((_, j) => j !== i), ...(redo !== undefined ? { redo } : {}) })) again = true;
    }
    for (let i = 0; i < cur.specs.length; i++) for (const name of String(cur.specs[i]!.alias ?? "").split("+").filter((x) => x && String(cur.specs[i]!.alias).includes("+"))) {
      const left = String(cur.specs[i]!.alias).split("+").filter((x) => x !== name).join("+");
      if (await keep({ ...cur, specs: cur.specs.map((s, j) => (j === i ? { ...s, alias: left } : s)) })) again = true;
    }
    for (let i = 0; i < cur.specs.length; i++) for (const field of Object.keys(cur.specs[i]!)) {
      if (essential(cur.specs[i]!, field) || !(field in cur.specs[i]!)) continue;
      const { [field]: _dropped, ...rest } = cur.specs[i]!;
      if (await keep({ ...cur, specs: cur.specs.map((s, j) => (j === i ? rest : s)) })) again = true;
    }
  }
  return { c: cur, failure };
}
/** The shape of a reduced set with its ids renamed by first appearance, so that the same fault found twice counts once. */
function shapeOf(property: string, c: Case): string {
  const classOf = (s: Spec, f: string) => (f === "val" ? (s.by === "email" ? "em" : s.by === "customer" ? "cu" : "v") : ["cv", "acid"].includes(f) ? "v" : f);
  const rename = (specs: Spec[]) => {
    const seen = new Map<string, string>();
    return specs.map((s) => JSON.stringify(Object.fromEntries(Object.entries(s).sort().map(([f, v]) => {
      if (!["o", "co", "v", "cv", "acid", "em", "val", "cu", "rid"].includes(f) || typeof v !== "string") return [f, v];
      const id = `${classOf(s, f)}:${v}`;
      if (!seen.has(id)) seen.set(id, `${classOf(s, f)}${[...seen.keys()].filter((x) => x.startsWith(`${classOf(s, f)}:`)).length}`);
      return [f, seen.get(id)];
    })))).join(" ");
  };
  const best = c.specs.length <= 5 && c.redo === undefined ? [...permutations(c.specs)].map(rename).sort()[0]! : rename(c.specs);
  return `${property} ${c.def} ${best} ${c.redo ?? ""} ${c.days ?? ""}`;
}

const SEED = Number(process.env.ATTRIBUTION_SWEEP_SEED ?? 20261218);
const SETS = process.env.ATTRIBUTION_SWEEP_SETS ? Number(process.env.ATTRIBUTION_SWEEP_SETS) : undefined;
const SHORT_RUN_MS = 20_000;
const ONLY = process.env.ATTRIBUTION_SWEEP_ONLY?.split(",").map((x) => x.trim());
/** ATTRIBUTION_SWEEP_CLEAN=1 keeps out the shapes that the known faults share, to look for others: every message states its consent, ids sit only where the mapper reads them, no invalid events, no nested veto, no padding. */
const CLEAN = process.env.ATTRIBUTION_SWEEP_CLEAN === "1";
/** A purchase names its order and a checkout start names its checkout, or the event is invalid. Only the field `bad` makes an event invalid on purpose. */
const valid = (s: Spec): Spec => {
  const pickBy = (xs: readonly string[]) => xs[hashOf(sameMessage(s)) % xs.length]!;
  return s.k !== "br" ? s : s.ev === "purchase" && !s.o ? { ...s, o: pickBy(O) } : s.ev === "checkout_started" && !s.co ? { ...s, co: pickBy(CO) } : s;
};
const cleaned = (s: Spec): Spec => {
  if (!CLEAN || s.k === "erase" || s.k === "junk") return s;
  const where = { ...(s.emAt ? { emAt: s.emAt === "top" ? "top" : "customer" } : {}), ...(s.cuAt ? { cuAt: "customer" } : {}), ...(s.phAt ? { phAt: "top" } : {}), ...(s.acTop ? { acTop: undefined } : {}), pad: undefined };
  return s.k === "br" ? { ...s, own: s.own ?? "marketing", bad: undefined, bc: s.bc === "invalid" ? undefined : s.bc, nest: s.nest === "veto" ? undefined : s.nest } : { ...s, ac: s.ac ?? "marketing", ...where };
};
/** ATTRIBUTION_SWEEP_CASE holds one set as JSON ({"def": ..., "specs": [...]}, a spec with "rf": true is the refusal). The sweep then checks only that set, to show a printed failure again. */
const GIVEN = process.env.ATTRIBUTION_SWEEP_CASE ? (JSON.parse(process.env.ATTRIBUTION_SWEEP_CASE) as Case) : undefined;
let deadline = Infinity;

describe("order attribution sweep", () => {
  it(`random sets from seed ${SEED}: every order of arrival, a prune pass anywhere, a refusal that shows nothing new, and the same rows for the same message sent another way`, { timeout: 4 * 3600_000 }, async () => {
    const started = Date.now(), env = await startEnv();
    if (!SETS && !GIVEN) deadline = started + SHORT_RUN_MS;
    const families = FAMILIES.filter((f) => !ONLY || ONLY.includes(f.name));
    const distinct = new Map<string, { count: number; first: string }>();
    const tidy = (x: Case | undefined): Case | undefined => (x && !GIVEN ? { ...x, specs: x.specs.map((s) => cleaned(valid(s))) } : x);
    try {
      for (let i = 0; GIVEN ? i < 1 : SETS ? i < SETS : Date.now() < deadline; i++) {
        const base = tidy(drawCase(SEED, i))!;
        stats.sets++;
        for (const family of families) {
          if (Date.now() > deadline) break;
          const input = GIVEN ?? tidy(family.draw(base, mulberry32(SEED ^ Math.imul(i + 7, 0x85ebca6b) ^ hashOf(family.name)), i));
          if (!input) continue;
          const found = await guarded(family.check)(env, input);
          if (!found) continue;
          const { c: small, failure } = GIVEN ? { c: input, failure: found } : await reduce(env, input, family.check, found);
          const shape = shapeOf(failure.property, small);
          const known = distinct.get(shape);
          if (known) { known.count++; continue; }
          const names = small.specs.map((s, n) => `    [${n}] ${JSON.stringify(s)}`).join("\n");
          const text = [`FAIL ${failure.property}: ${failure.detail}`, `  seed ${SEED}, set ${i}, source default ${small.def}, reduced to ${small.specs.length} messages:`, names,
            ...(small.redo !== undefined ? [`  then, ${small.days ?? 8} days later, message ${small.redo} is sent again`] : []),
            ...(failure.first !== undefined ? [`  ${failure.firstLabel ?? "rows"}: ${brief(failure.first)}`] : []), ...(failure.second !== undefined ? [`  ${failure.secondLabel ?? "other rows"}: ${brief(failure.second)}`] : []),
            `  replay: ATTRIBUTION_SWEEP_ONLY=${family.name} ATTRIBUTION_SWEEP_CASE='${JSON.stringify(small)}' node --test packages/server/test/order-attribution-sweep.test.ts`].join("\n");
          distinct.set(shape, { count: 1, first: text });
        }
      }
    } finally { await env.h.t.drop(); }
    const report = [`order attribution sweep: seed ${SEED}, ${stats.sets} sets, ${stats.runs} runs, ${stats.orders} orders of arrival or variants compared, ${Date.now() - started} ms, ${distinct.size} distinct failures`,
      `checks by family: ${[...stats.checks].map(([k, v]) => `${k} ${v}`).join(", ")}`,
      ...[...notes.values()].slice(0, 5).map((n) => `note: ${n}`),
      ...[...distinct.values()].map((d) => `${d.first}\n  found ${d.count} time(s)`)].join("\n");
    console.log(report);
    if (process.env.ATTRIBUTION_SWEEP_OUT) writeFileSync(process.env.ATTRIBUTION_SWEEP_OUT, `${report}\n`);
    assert.equal(distinct.size, 0, report);
  });
});
