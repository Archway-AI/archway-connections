// Every refusal gives the same readable rows on every path an event can take, and an erasure and an order of the same person that overlap in time leave no readable fact.
// The paths are the ones ingest has: a single event, a batch, a duplicate, a duplicate in a batch, a tracking plan that blocks the event, a rate cap, a tombstone that rejects it, and a byte-for-byte replay later.
// This file has its own app, because the engine limits the posts of a shop per minute and these tests send many.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { erasePerson, pruneOnce } from "../src/lifecycle.ts";
import { evt } from "./helpers.ts";
import { ANALYTICS, api, attrs, CLOCK, DENIED, MARKETING, reset, setClock, startAttribution } from "./attribution-harness.ts";
import type { Workspace } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let w: Workspace;
let mk: Workspace;
let a: ReturnType<typeof api>;
let amk: ReturnType<typeof api>;
before(async () => {
  h = await startAttribution();
  ({ w, mk } = h);
  a = api(h.t, w);
  amk = api(h.t, mk);
});
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

const ids = async (ws: Workspace = w, from = a) => (await from.read(ws)).map((r) => r.order_id);

describe("every refusal gives the same readable rows on every path", () => {
  const at = (hhmm: string) => `2026-12-06T${hhmm}:00Z`;
  const V = "v_tbl";
  const NOISE = (n: number) => ({ event_name: "page_view", occurred_at: at("11:00"), identity: { instance_id: `v_noise_${n}` }, consent: MARKETING });
  const put = async (ws: Workspace, rules: unknown) => assert.equal((await h.t.call("PUT", `/admin/v1/workspaces/${ws.slug}/tracking-plans`, { admin: true, body: { name: "table", enforcement_mode: "drop", rules } })).status, 200);
  const dropPlan = () => h.t.db.execute(sql`delete from tracking_plans`);
  const ERASED = "table.erased@example.test";
  const gold = { gclid: "g1" };

  // Browser carriers: a purchase of order t_t1 that states a consent. Marketing workspace, so only a stated consent refuses.
  const carrier = (statement: Record<string, unknown>) => ({ event_id: "tbl_carrier", event_name: "purchase", occurred_at: at("11:00"), sent_at: at("11:00"), identity: { instance_id: V },
    properties: { order_id: "t_t1", currency: "USD", value_minor: 4250 }, ...statement });
  const REDUCED = [["t_o1", "analytics", {}], ["t_o2", "marketing", gold], ["t_t1", "analytics", {}]];
  const HIDDEN = [["t_o2", "marketing", gold]];
  // `rejected` says whether the tombstone path really ends in a rejection. A signed denial hides the email before the tombstone is looked up, so the event is stored and the path is not reached. A consent that the stored
  // event does not read as a denial (a Pixel's nested one, an event's own marketing consent inside a denied batch) keeps the email, so the event is rejected, and attribution still reads the denial.
  // `batch` is the consent of the batch the carrier travels in: an event's own or nested marketing consent does not override a denied batch for attribution, and a batch with Global Privacy Control caps it.
  const BROWSER_CASES: { name: string; statement: Record<string, unknown>; expected: unknown[]; rejected: boolean; batch?: Record<string, unknown> }[] = [
    { name: "signed denial", statement: { consent: DENIED }, expected: HIDDEN, rejected: false },
    { name: "nested denial", statement: { context: { archway: { consent: { scope: "denied" } } } }, expected: HIDDEN, rejected: true },
    { name: "Global Privacy Control with an unknown scope", statement: { context: { archway: { consent: { scope: "unknown", gpc: true } } } }, expected: REDUCED, rejected: true },
    { name: "stated analytics", statement: { consent: ANALYTICS }, expected: REDUCED, rejected: true },
    { name: "denied batch with an event's own marketing consent", statement: { consent: MARKETING }, expected: HIDDEN, rejected: true, batch: DENIED },
    { name: "batch with Global Privacy Control and nested marketing", statement: { consent: MARKETING }, expected: REDUCED, rejected: true, batch: { scope: "marketing", gpc: true } },
  ];
  const BROWSER_PATHS = ["single", "batch", "duplicate", "duplicate in a batch", "blocked by a plan", "rate-capped", "rejected by a tombstone", "sampled out", "replayed byte for byte 45 minutes later", "replayed after prune"] as const;

  async function deliver(path: (typeof BROWSER_PATHS)[number], c: (typeof BROWSER_CASES)[number]): Promise<void> {
    const event = carrier(c.statement);
    const clean = { ...event, consent: MARKETING, context: undefined };
    // A case with a batch consent travels in a batch of its own, whatever the path.
    const sendBatch = async (events: Record<string, unknown>[]) => h.t.call("POST", "/v1/b", { key: mk.writeKey, body: { events: events.map((e) => evt(e)), ...(c.batch ? { consent: c.batch } : {}) } });
    const one = async (e: Record<string, unknown>) => { if (!c.batch) return amk.track(e); const r = await sendBatch([e]); assert.equal(r.status, 202, r.text); return r; };
    const many = async (events: Record<string, unknown>[]) => { if (!c.batch) return amk.batch(events); const r = await sendBatch(events); assert.equal(r.status, 202, r.text); return r; };
    setClock(at("11:00"));
    switch (path) {
      case "single": case "replayed after prune": await one(event); break;
      case "batch": await many([NOISE(1), event, NOISE(2)]); break;
      case "duplicate": await amk.track(clean); await one(event); break;
      case "duplicate in a batch": await amk.track(clean); await many([NOISE(1), event, NOISE(2)]); break;
      case "blocked by a plan": await put(mk, { allow_unlisted_events: false, events: {} }); await one(event); await dropPlan(); break;
      case "rate-capped":
        await put(mk, { allow_unlisted_events: true, events: { purchase: { max_per_minute: 1 } } });
        await amk.track({ ...clean, event_id: "tbl_first", properties: { order_id: "t_other", currency: "USD", value_minor: 100 } });
        await one(event); await dropPlan(); break;
      case "rejected by a tombstone": { // A denial hides the email before the tombstone is looked up; an analytics statement keeps it and is rejected. Either way its refusal is recorded.
        await erasePerson(h.t.deps, mk.workspaceId, { email: ERASED });
        const withEmail = evt({ ...event, traits: { email: ERASED } });
        const sent = c.batch ? await sendBatch([withEmail]) : await h.t.call("POST", "/v1/track", { key: mk.writeKey, body: withEmail });
        assert.equal(sent.status, c.rejected ? 400 : 202, sent.text);
        if (c.rejected) assert.match(sent.text, /person_erased/);
        break;
      }
      // The guard drops the event before it is stored: it is not in the table, but what it states is recorded all the same.
      case "sampled out": { const r = await one({ ...event, event_name: "probe_sampled" }); assert.equal(r.json.dropped, 1); break; }
      case "replayed byte for byte 45 minutes later": await one(event); setClock(at("11:45")); await one(event); break;
    }
    setClock(CLOCK);
  }
  /** The three orders of the visitor. A copy sent after a prune leaves out the visitor, as a copy that cannot name it may: it must find the key of a hidden fact taken. */
  const fixture = async (copy = false) => {
    const cart = copy ? attrs("marketing").filter((x) => x.name !== "__archway_cid") : attrs("marketing", { cid: V });
    await amk.postOrder("t_o1", cart, { processed_at: at("10:30") });
    await amk.postOrder("t_t1", cart, { processed_at: at("11:30") });
    await amk.postOrder("t_o2", cart, { processed_at: at("11:35") });
  };

  for (const c of BROWSER_CASES) {
    for (const path of BROWSER_PATHS) {
      for (const order of ["orders first", "refusal first"] as const) {
        it(`${c.name}, ${path}, ${order}`, async () => {
          const run = async (copy = false) => { if (order === "orders first") { await fixture(copy); await deliver(path, c); } else { await deliver(path, c); await fixture(copy); } };
          await run();
          // After a prune the hidden facts are emptied, and a copy of each order and of the event, sent again, finds the same rows.
          if (path === "replayed after prune") { await pruneOnce(h.t.deps); await run(true); }
          // An event of an erased person that names an order denies that order for good, so the tombstone path loses the carrier's own order, and only that.
          // a copy that leaves out the visitor names less than the stored fact, so its order is refused for good (copies must agree), and no order of the fixture stays readable.
          const expected = path === "replayed after prune" ? [] : path === "rejected by a tombstone" ? c.expected.filter((row) => (row as string[])[0] !== "t_t1") : c.expected;
          assert.deepEqual(await amk.shape(mk), expected);
        });
      }
    }
  }

  // Engine carriers: an order whose cart denies or lowers consent, or whose email was erased. The first copy is a plain order, so that a fact exists for the refusing copy to hide.
  const ORDER_CASES = [
    { name: "cart denial", carrier: (id: string) => a.order(id, attrs("denied", { cid: V }), { processed_at: at("11:00") }), expected: [["t_c1", "marketing", gold]].slice(0, 0) },
    { name: "cart analytics", carrier: (id: string) => a.order(id, attrs("analytics", { cid: V }), { processed_at: at("11:00") }), expected: [] },
    { name: "an order naming an erased person", carrier: (id: string) => a.order(id, attrs("marketing", { cid: V }), { processed_at: at("11:00"), email: ERASED, archway: SIGNED }), expected: [] },
  ];
  /** A signed consent keeps the email through the gate, so the tombstone rejects the order. Without it the order is stored without the email, and only its facts are refused. */
  const SIGNED = { client_id: V, consent_scope: "marketing" };
  const ORDER_PATHS = ["single", "duplicate", "blocked by a plan", "rate-capped", "rejected by a tombstone", "replayed byte for byte 45 minutes later", "replayed after prune"] as const;
  for (const c of ORDER_CASES) {
    // An order that names an erased person is hidden whatever its cart says, so its other expectation has no tombstone path.
    for (const path of ORDER_PATHS.filter((p) => c.name !== "cart analytics" || p !== "rejected by a tombstone")) {
      it(`${c.name}, ${path}`, async () => {
        await a.postOrder("t_c0", attrs("marketing", { cid: V }), { processed_at: at("10:30") });
        const first = a.order("t_c1", attrs("marketing", { cid: V }), { processed_at: at("11:00") });
        const refusing = c.carrier("t_c1");
        if (c.name === "an order naming an erased person" || path === "rejected by a tombstone") await erasePerson(h.t.deps, w.workspaceId, { email: ERASED });
        const withEmail = path === "rejected by a tombstone" ? { ...refusing, email: ERASED, archway: SIGNED } : refusing;
        if (path !== "single" && path !== "replayed byte for byte 45 minutes later") assert.equal((await a.post("orders/paid", first)).status, 202);
        setClock(at("11:00"));
        if (path === "blocked by a plan") await put(w, { allow_unlisted_events: false, events: {} });
        if (path === "rate-capped") await put(w, { allow_unlisted_events: true, events: { purchase: { max_per_minute: 1 } } });
        const sent = await a.post("orders/paid", withEmail);
        assert.equal(sent.status, 202, sent.text);
        const reaches = path === "rejected by a tombstone" || (c.name === "an order naming an erased person" && ["single", "replayed byte for byte 45 minutes later"].includes(path));
        if (reaches) assert.match(sent.text, /person_erased/, "the order is rejected as erased");
        if (path === "replayed byte for byte 45 minutes later") { setClock(at("11:45")); assert.equal((await a.post("orders/paid", withEmail)).status, 202); }
        if (path === "replayed after prune") { await pruneOnce(h.t.deps); assert.equal((await a.post("orders/paid", withEmail)).status, 202); }
        await dropPlan();
        setClock(CLOCK);
        await a.postOrder("t_c1", attrs("marketing", { cid: V }), {});
        assert.deepEqual((await a.shape()).filter(([id]) => id === "t_c1"), c.expected);
        assert.deepEqual((await a.shape()).filter(([id]) => id === "t_c0"), [["t_c0", "marketing", gold]], "an unrelated order of the visitor is untouched");
      });
    }
  }
});

describe("an order and a browser event of the same checkout and visitor in two open transactions", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = (text: string) => h.t.db.execute(sql.raw(text));
  for (const [slowName, first] of [["purchase", "the order"], ["checkout_started", "the browser event"]] as const) {
    it(`${first} holds its transaction open while the other starts: both are stored, no deadlock, and the denial wins`, async () => {
      try {
        await run("create or replace function slow_write() returns trigger language plpgsql as $$ begin if new.event_name = tg_argv[0] then perform pg_sleep(0.6); end if; return new; end $$");
        await run(`create trigger slow_write before insert on events for each row execute function slow_write('${slowName}')`);
        const browser = () => amk.track({ event_name: "checkout_started", occurred_at: "2026-12-06T11:00:00Z", identity: { instance_id: "v_overlap" }, consent: DENIED, properties: { checkout_id: "co_overlap", currency: "USD" } });
        const order = () => amk.post("orders/paid", amk.order("ov1", attrs("marketing", { cid: "v_overlap" }), { checkout_token: "co_overlap" }));
        const [x, y] = await (slowName === "purchase"
          ? (async () => { const o = order(); await sleep(250); return Promise.all([o, browser()]); })()
          : (async () => { const b = browser(); await sleep(250); return Promise.all([order(), b]); })());
        assert.deepEqual([x.status, y.status], [202, 202], `${x.text} ${y.text}`);
        assert.deepEqual(await ids(mk, amk), []);
      } finally {
        await run("drop trigger if exists slow_write on events");
      }
    });
  }
});

describe("an erasure and an order of the same person in two open transactions", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = (text: string) => h.t.db.execute(sql.raw(text));
  /** Makes one table slow to write, so that the transaction that writes it stays open while the other one starts. */
  async function slow(table: "events" | "privacy_erasure_tombstones", on: boolean): Promise<void> {
    await run("drop trigger if exists slow_write on events"); await run("drop trigger if exists slow_write on privacy_erasure_tombstones");
    if (!on) return;
    await run("create or replace function slow_write() returns trigger language plpgsql as $$ begin perform pg_sleep(0.6); return new; end $$");
    await run(`create trigger slow_write before insert on ${table} for each row execute function slow_write()`);
  }

  for (const [slowTable, first] of [["events", "the order"], ["privacy_erasure_tombstones", "the erasure"]] as const) {
    it(`${first} holds its transaction open while the other starts: no deadlock, and no fact is readable afterwards`, async () => {
      try {
        for (const n of [1, 2]) {
          const email = `overlap${slowTable.length}${n}@example.test`;
          await slow(slowTable, true);
          const order = () => a.post("orders/paid", a.order(`cc${slowTable.length}${n}`, attrs("marketing", { cid: `v_cc${slowTable.length}${n}` }), { email }));
          const erase = () => erasePerson(h.t.deps, w.workspaceId, { email });
          const [orderOutcome, erasure] = await (slowTable === "events"
            ? (async () => { const o = order(); await sleep(250); return Promise.all([o, erase()]); })()
            : (async () => { const e = erase(); await sleep(250); const o = order(); return Promise.all([o, e]); })());
          assert.equal(orderOutcome.status, 202, orderOutcome.text);
          assert.equal(erasure.status, "completed");
          await slow(slowTable, false);
          assert.deepEqual(await ids(), [], "the fact is gone or never readable");
          await a.postOrder(`cc${slowTable.length}${n}`, attrs("marketing", { cid: "v_without_email" }));
          assert.deepEqual(await ids(), [], "and a duplicate without the email does not bring it back");
        }
      } finally {
        await slow(slowTable, false);
      }
    });
  }
});


describe("a standalone withdrawal and a batch that holds the same withdrawal and an order, in two open transactions", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = (text: string) => h.t.db.execute(sql.raw(text));
  const WITHDRAWAL = { event_id: "wd_same_event", event_name: "consent_updated", occurred_at: "2026-12-06T11:00:00Z", sent_at: "2026-12-06T11:00:00Z", identity: { instance_id: "v_wd" }, consent: DENIED };
  const standalone = () => h.t.call("POST", "/v1/track", { key: mk.writeKey, body: evt(WITHDRAWAL) });
  const withOrder = () => h.t.call("POST", "/v1/b", { key: mk.writeKey, body: { events: [evt(amk.browserPurchase("wd_order", MARKETING, { identity: { instance_id: "v_wd" } })), evt(WITHDRAWAL)] } });

  for (const [first, slowStart, otherStart] of [["the standalone withdrawal", standalone, withOrder], ["the batch", withOrder, standalone]] as const) {
    it(`${first} holds its transaction open after it wrote the row: no deadlock, no retry, and one row`, async () => {
      const logs: { msg?: string }[] = [];
      try {
        // The row of the withdrawal is written and the transaction stays open for a while, so the other request meets it half way.
        await run("create or replace function slow_refusal() returns trigger language plpgsql as $$ begin perform pg_sleep(0.6); return new; end $$");
        await run("create trigger slow_refusal after insert on attribution_refusals for each row execute function slow_refusal()");
        h.t.deps.log = (entry: { msg?: string }) => { logs.push(entry); };
        const started = slowStart();
        await sleep(250);
        const [x, y] = await Promise.all([started, otherStart()]);
        assert.deepEqual([x.status, y.status], [202, 202], `${x.text} ${y.text}`);
        assert.deepEqual(logs.filter((entry) => /retried/.test(entry.msg ?? "")), [], "no write was retried after a deadlock");
        assert.equal((await h.t.db.execute(sql`select count(*)::int as n from attribution_refusals where kind = 'visitor'`)).rows[0]!.n, 1);
      } finally {
        h.t.deps.log = undefined;
        await run("drop trigger if exists slow_refusal on attribution_refusals");
      }
    });
  }
});

describe("an order whose copy carries no signed time, and an order that the prune removes", () => {
  const V = "v_unsigned";
  const day = (n: number) => new Date(CLOCK.getTime() + n * 86_400_000);
  const unsigned = (id: string) => ({ id, currency: "USD", totalMinor: "4250", note_attributes: attrs("marketing", { cid: V }) });
  const withdrawal = (when: string) => a.track({ event_name: "consent_updated", occurred_at: when, identity: { instance_id: V }, consent: DENIED });

  for (const prune of [false, true]) {
    it(`a copy without a signed time, a withdrawal an hour later, ${prune ? "a prune after 91 days, " : ""}and the same body again: no row is readable`, async () => {
      assert.equal((await a.post("orders/paid", unsigned("us1"))).status, 202);
      setClock("2026-12-06T13:00:00Z");
      await withdrawal("2026-12-06T13:00:00Z");
      assert.deepEqual(await ids(), []);
      if (prune) { setClock(day(91)); await pruneOnce(h.t.deps); }
      assert.equal((await a.post("orders/paid", unsigned("us1"))).status, 202);
      assert.deepEqual(await ids(), []);
    });
  }

  it("a hidden fact that the prune emptied and removed: a copy with a newer signed time does not make the order readable", async () => {
    await a.postOrder("us2", attrs("marketing", { cid: V }), { processed_at: "2026-12-06T11:00:00Z" });
    await withdrawal("2026-12-06T11:30:00Z");
    assert.deepEqual(await ids(), []);
    setClock(day(91));
    await pruneOnce(h.t.deps);
    assert.equal((await h.t.db.execute(sql`select count(*)::int as n from order_attribution`)).rows[0]!.n, 0, "the prune removed the fact");
    await a.postOrder("us2", attrs("marketing", { cid: V }), { processed_at: day(91).toISOString() });
    assert.deepEqual(await ids(), []);
  });
});

describe("prune in small batches, and two bodies of the engine that share a visitor", () => {
  it("a hidden fact that is old, and another that sorts before it and is recent: no pass of a batch of one removes a fact before it refuses its order", async () => {
    // The step empties what a refusal hides. With the switch "later" it leaves that to the prune, as a refusal that overlaps the order does.
    h.t.deps.attributionVariant = "later";
    setClock("2026-09-01T12:00:00Z");
    await a.postOrder("pb2", attrs("marketing", { cid: "v_pb2" }), { processed_at: "2026-09-01T11:00:00Z" });
    await a.track(a.consentEvent("denied", "2026-09-01T11:30:00Z", "v_pb2"));
    setClock("2026-12-06T12:00:00Z");
    await a.postOrder("pb1", attrs("marketing", { cid: "v_pb1" }), { processed_at: "2026-12-06T11:00:00Z" });
    await a.track(a.consentEvent("denied", "2026-12-06T11:30:00Z", "v_pb1"));
    h.t.deps.attributionVariant = undefined;
    assert.deepEqual(await ids(), []);
    await pruneOnce(h.t.deps, undefined, { batch: 1, maxBatches: 1 });
    assert.equal((await h.t.db.execute(sql`select count(*)::int as n from order_attribution where order_id = 'pb2'`)).rows[0]!.n, 0, "the old hidden fact is emptied, and then it goes");
    assert.equal((await h.t.db.execute(sql`select count(*)::int as n from order_attribution where order_id = 'pb1' and order_hash is null`)).rows[0]!.n, 1, "the recent one is emptied");
    await a.postOrder("pb2", attrs("marketing", { cid: "v_pb2" }), { processed_at: "2026-12-06T11:45:00Z" });
    assert.deepEqual(await ids(), [], "a copy with a newer signed time finds the order refused");
  });

  it("two bodies of customers/create for one visitor, the later one dated later: the later withdrawal is not dropped for sharing a message id", async () => {
    const customer = (id: string, at: string) => a.post("customers/create", { id, created_at: at, archway: { client_id: "v_cu", consent_scope: "analytics" } });
    assert.equal((await customer("cu_a", "2026-12-06T10:00:00Z")).status, 202);
    assert.equal((await customer("cu_b", "2026-12-06T11:30:00Z")).status, 202);
    await a.postOrder("pc1", attrs("marketing", { cid: "v_cu" }), { processed_at: "2026-12-06T11:00:00Z" });
    assert.deepEqual(await a.shape(), [["pc1", "analytics", {}]]);
  });
});
