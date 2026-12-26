// Two or three requests at the same time, with explicit pauses, and every order of start: no deadlock, no retry after a deadlock, and the same readable rows.
// The step takes no lock. Its rows are added with ON CONFLICT DO NOTHING, refusals, then links, then facts, each statement in key order.
// What removes rows writes its refusals, then changes facts, then links, each statement in key order.
// A pause is a trigger that sleeps after a row is written, so the transaction that wrote it stays open while the other one starts.
// The last test puts a lock into the step on purpose and shows that these tests notice it.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { acquireErasureLocks, eraseOrders, erasePerson, eraseWorkspace, erasureGuardsForKeys, erasureHashOf, pruneOnce } from "../src/lifecycle.ts";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";
import { ANALYTICS, api, attrs, DENIED, reset, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

const at = (hhmm: string) => `2026-12-06T${hhmm}:00Z`;
const run = (text: string) => h.t.db.execute(sql.raw(text));
const PAUSE_MS = 700;
/** After each row written to `table`, the writing transaction sleeps. */
async function pauseAfterWrite(tables: string | string[], on: boolean): Promise<void> {
  for (const table of [tables].flat()) {
    await run(`drop trigger if exists pause_write on ${table}`);
    if (!on) continue;
    await run(`create or replace function pause_write() returns trigger language plpgsql as $$ begin perform pg_sleep(${PAUSE_MS / 1000}); return new; end $$`);
    await run(`create trigger pause_write after insert on ${table} for each row execute function pause_write()`);
  }
}
type Outcome = { status?: number; error?: string };
const outcome = async (p: Promise<{ status?: number; text?: string } | unknown>): Promise<Outcome> => {
  try { const r = (await p) as { status?: number | string }; return { status: typeof r?.status === "number" ? r.status : 202 }; } catch (error) { const code = (error as { cause?: { code?: string } }).cause?.code; return { error: `${code ?? "no code"}: ${String(error).slice(0, 60)}` }; }
};
const retries = (logs: { msg?: unknown }[]) => logs.filter((l) => /retried|deadlock/i.test(String(l.msg)));

/** Starts `first`, waits for it to be inside its pause, starts `second`, and returns both outcomes and what was logged. */
async function overlap(table: string | string[], first: () => Promise<unknown>, second: () => Promise<unknown>) {
  const logs: { msg?: unknown }[] = [];
  h.t.deps.log = (line) => { logs.push(line); };
  await pauseAfterWrite(table, true);
  try {
    const one = outcome(first());
    await sleep(PAUSE_MS / 3);
    const two = outcome(second());
    return { one: await one, two: await two, logs };
  } finally {
    await pauseAfterWrite(table, false);
    h.t.deps.log = undefined;
  }
}
const settled = (r: { one: Outcome; two: Outcome; logs: { msg?: unknown }[] }) => {
  assert.deepEqual([r.one.error, r.two.error], [undefined, undefined]);
  assert.deepEqual(retries(r.logs), [], "no write was retried after a deadlock");
};

const order = (id: string, cart: unknown, o: Record<string, unknown> = {}) => () => a.post("orders/paid", a.order(id, cart as never, { processed_at: at("11:00"), archway: { client_id: "v_lk", consent_scope: "marketing" }, ...o }));
const withdrawal = () => a.track(a.consentEvent("denied", at("11:30"), "v_lk"));
const erase = (subject: Parameters<typeof erasePerson>[2]) => () => erasePerson(h.t.deps, h.w.workspaceId, subject);

describe("an order against a withdrawal", () => {
  // A: the withdrawal writes its refusal and stays open, then the order arrives. B: the order writes its fact and stays open, then the withdrawal arrives.
  for (const [name, table, first, second] of [["the withdrawal holds its transaction open", "attribution_refusals", withdrawal, order("lk1", attrs("marketing", { cid: "v_lk" }))],
    ["the order holds its transaction open", "order_attribution", order("lk1", attrs("marketing", { cid: "v_lk" })), withdrawal]] as const) {
    it(`${name}: no deadlock, and the order of 11:00 is hidden by the withdrawal of 11:30`, async () => {
      settled(await overlap(table, first, second));
      assert.deepEqual(await a.read(), []);
    });
  }
});

describe("two refusals of one chain", () => {
  it("a denied copy of the order and a denial of its checkout, each naming one of the two: no deadlock, and the order and its links are gone", async () => {
    await order("lk9", attrs("marketing", { cid: "v_lk" }), { checkout_token: "co_lk9" })();
    const checkout = () => a.track({ event_name: "checkout_started", occurred_at: at("11:10"), identity: { instance_id: "v_lk_d" }, consent: DENIED, properties: { checkout_id: "co_lk9", currency: "USD" } });
    settled(await overlap("attribution_refusals", order("lk9", attrs("denied", { cid: "v_lk" })), checkout));
    const { rows } = await h.t.db.execute(sql`select (select count(*)::int from order_attribution) as facts, (select count(*)::int from attribution_links) as links`);
    assert.deepEqual([await a.read(), rows], [[], [{ facts: 0, links: 0 }]]);
  });
});

describe("a copy that loses the insert of the fact", () => {
  // Three requests at the same time. A marketing copy of an order holds its fact open for a long time. An analytics copy of the order, for another visitor, writes a refusal and then waits for that fact.
  // A browser batch denies the order in one message and states analytics in another. When the marketing copy commits, the analytics copy has lost the insert and refuses the order for good, which is a row the batch already holds
  // while it waits for the row of the analytics copy. A step that writes a second refusal statement after the lost insert deadlocks here. A step that starts again from the beginning does not.
  const copyOf = (cid: string, consent: string) => order("lk6", attrs(consent, { cid }));
  const batchDenying = () => a.batch([{ event_id: "lk6_denied_message", event_name: "purchase", occurred_at: at("11:00"), identity: { instance_id: "v_lk_b" }, consent: DENIED, properties: { order_id: "lk6", currency: "USD", value_minor: 4250 } },
    { event_id: "lk6_analytics_message", event_name: "purchase", occurred_at: at("11:00"), identity: { instance_id: "v_lk_c" }, consent: ANALYTICS, properties: { order_id: "lk6", currency: "USD", value_minor: 4250 } }]);
  /** Pauses after every row of a table, for a time of its own. */
  async function pauses(ms: Record<string, number>, on: boolean): Promise<void> {
    for (const [table, time] of Object.entries(ms)) {
      await run(`drop trigger if exists pause_write on ${table}`);
      if (!on) continue;
      await run(`create or replace function pause_write_${table}() returns trigger language plpgsql as $$ begin perform pg_sleep(${time / 1000}); return new; end $$`);
      await run(`create trigger pause_write after insert on ${table} for each row execute function pause_write_${table}()`);
    }
  }
  async function three(starts: [() => Promise<unknown>, () => Promise<unknown>, () => Promise<unknown>]) {
    const logs: { msg?: unknown }[] = [];
    h.t.deps.log = (line) => { logs.push(line); };
    const times = { attribution_refusals: 300, order_attribution: 1500 };
    await pauses(times, true);
    try {
      const one = outcome(starts[0]());
      await sleep(200);
      const two = outcome(starts[1]());
      await sleep(500);
      const three = outcome(starts[2]());
      return { one: await one, two: await two, three: await three, logs };
    } finally {
      await pauses(times, false);
      h.t.deps.log = undefined;
    }
  }
  for (const [name, starts] of [
    ["the marketing copy first, then the analytics copy, then the batch", [copyOf("v_lk1", "marketing"), copyOf("v_lk2", "analytics"), batchDenying]],
    ["the analytics copy first, then the marketing copy, then the batch", [copyOf("v_lk2", "analytics"), copyOf("v_lk1", "marketing"), batchDenying]],
  ] as const) {
    it(`${name}: no deadlock, no retry after a deadlock, and the order is not readable`, async () => {
      const r = await three([...starts]);
      assert.deepEqual([r.one.error, r.two.error, r.three.error], [undefined, undefined, undefined]);
      assert.deepEqual(retries(r.logs), [], "no write was retried after a deadlock");
      assert.ok(r.logs.some((l) => l.msg === "order attribution step started again"), "the copy that lost the insert started the step again");
      assert.deepEqual(await a.read(), []);
    });
  }
});

describe("an order against an erasure", () => {
  for (const [name, table, first, second] of [["the erasure holds its transaction open", "privacy_erasure_tombstones", erase({ email: "lk@example.test" }), order("lk2", attrs("marketing", { cid: "v_lk" }), { email: "lk@example.test" })],
    ["the order holds its transaction open", "order_attribution", order("lk2", attrs("marketing", { cid: "v_lk" }), { email: "lk@example.test" }), erase({ email: "lk@example.test" })]] as const) {
    it(`${name}: no deadlock, and no row is readable`, async () => {
      settled(await overlap(table, first, second));
      assert.deepEqual(await a.read(), []);
    });
  }
});

describe("two copies of one order", () => {
  // The copies name different visitors, so the order is refused for good (copies must agree) whichever copy holds the fact first.
  for (const [name, first, second] of [["the first copy holds its transaction open", order("lk3", attrs("marketing", { cid: "v_lk" })), order("lk3", attrs("marketing", { cid: "v_lk_other" }))],
    ["the other copy holds its transaction open", order("lk3", attrs("marketing", { cid: "v_lk_other" })), order("lk3", attrs("marketing", { cid: "v_lk" }))]] as const) {
    it(`${name}: no deadlock, one fact, and the order is refused once`, async () => {
      settled(await overlap("order_attribution", first, second));
      assert.deepEqual(await a.read(), []);
      assert.equal((await h.t.db.execute(sql`select count(*)::int as n from order_attribution`)).rows[0]!.n, 1);
      assert.equal((await h.t.db.execute(sql`select count(*)::int as n from attribution_refusals where kind = 'closed' and covers_until = 'infinity'`)).rows[0]!.n, 1);
    });
  }
});

describe("an erasure against a resend of a stored order with a replacement email", () => {
  for (const [name, first, second] of [["the erasure holds its transaction open", erase({ email: "lk.e@example.test" }), order("lk4", attrs("marketing", { cid: "v_lk" }), { email: "lk.f@example.test" })],
    ["the resend holds its transaction open", order("lk4", attrs("marketing", { cid: "v_lk" }), { email: "lk.f@example.test" }), erase({ email: "lk.e@example.test" })]] as const) {
    it(`${name}: no deadlock, and the order stays hidden`, async () => {
      await order("lk4", attrs("marketing", { cid: "v_lk" }), { email: "lk.e@example.test" })();
      settled(await overlap(name.startsWith("the erasure") ? "privacy_erasure_tombstones" : "attribution_refusals", first, second));
      assert.deepEqual(await a.read(), []);
    });
  }
});

describe("group events with a stripped property, in two requests at the same time, with the CDP enabled", () => {
  for (const [first, second] of [["A", "B"], ["B", "A"]] as const) {
    it(`${first} then ${second}: no deadlock`, async (ctx) => {
      const t = await createTestApp({ cdpEnabled: true });
      ctx.after(() => t.drop());
      const w = await seedWorkspace(t, { scope: "analytics" });
      const plan = await t.call("PUT", `/admin/v1/workspaces/${w.slug}/tracking-plans`, { admin: true, body: { name: "strip", enforcement_mode: "drop", rules: { allow_unlisted_events: true, events: { group: { strip_unknown_properties: true, properties: { group_id: { type: "string" } } } } } } });
      assert.equal(plan.status, 200, plan.text);
      const logs: { msg?: unknown }[] = [];
      t.deps.log = (line) => { logs.push(line); };
      const pool = t.db.$client;
      await pool.query(`create function pause_events() returns trigger language plpgsql as $$ begin perform pg_sleep(${PAUSE_MS / 1000}); return new; end $$`);
      await pool.query("create trigger pause_events after insert on events for each row execute function pause_events()");
      const group = (id: string, props: Record<string, unknown>) => () => t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ type: "group", event_name: "group", identity: { instance_id: "v_group" }, consent: { scope: "analytics" }, properties: { group_id: id, ...props } }) });
      const sends = { A: group("grp_A", { account_id: "" }), B: group("grp_B", {}) };
      const one = outcome(sends[first]());
      await sleep(PAUSE_MS / 3);
      const two = outcome(sends[second]());
      const [x, y] = [await one, await two];
      assert.deepEqual([x.status, y.status, x.error, y.error], [202, 202, undefined, undefined]);
      assert.deepEqual(retries(logs), []);
    });
  }
});

describe("requests that remove facts and links of the same orders", () => {
  /** Runs `sends` at the same time. After each statement that changes one of these tables its transaction stays open for a while, so each has changed one table when it comes to the next one. */
  async function together(...sends: (() => Promise<unknown>)[]) {
    const logs: { msg?: unknown }[] = [];
    h.t.deps.log = (line) => { logs.push(line); };
    await run(`create or replace function pause_change() returns trigger language plpgsql as $$ begin perform pg_sleep(${PAUSE_MS / 1000}); return null; end $$`);
    for (const table of ["order_attribution", "attribution_links"]) await run(`create trigger pause_change after update or delete on ${table} for each statement execute function pause_change()`);
    try {
      const all = await Promise.all(sends.map((send) => outcome(send())));
      assert.deepEqual(all.map((r) => r.error), sends.map(() => undefined));
    } finally {
      h.t.deps.log = undefined;
      for (const table of ["order_attribution", "attribution_links"]) await run(`drop trigger pause_change on ${table}`);
    }
    assert.deepEqual(retries(logs), [], "nothing was retried after a deadlock");
  }
  const two = async () => { for (const id of ["lk7", "lk8"]) await order(id, attrs("marketing", { cid: "v_lk" }), { email: "lk@example.test", checkout_token: `co_${id}` })(); };
  const left = async () => (await h.t.db.execute(sql`select (select count(*)::int from order_attribution where order_hash is not null) as facts, (select count(*)::int from attribution_links where key_hash = ${erasureHashOf("em:lk@example.test")}) as links`)).rows[0];
  for (const [name, second] of [["a withdrawal", withdrawal], ["a second erasure", erase({ instance_id: "v_lk" })], ["the prune", () => pruneOnce(h.t.deps)], ["an erasure of the orders", () => eraseOrders(h.t.deps, h.w.workspaceId, ["lk8", "lk7"])]] as const) {
    it(`an erasure by email and ${name}: no deadlock, and no value or link of the shopper is left`, async () => {
      await two();
      await together(erase({ email: "lk@example.test" }), second);
      assert.deepEqual([await a.read(), await left()], [[], { facts: 0, links: 0 }]);
    });
  }

  /** The first `times` changes of a stored fact end as the victim of a deadlock does. A sequence keeps its value when the transaction rolls back. */
  async function deadlockFirst(times: number, send: () => Promise<unknown>): Promise<Outcome> {
    await run("create sequence deadlock_count");
    await run("grant usage on sequence deadlock_count to public");
    await run(`create or replace function deadlock_first() returns trigger language plpgsql as $$ begin if nextval('deadlock_count') <= ${times} then raise exception 'deadlock detected' using errcode = '40P01'; end if; return null; end $$`);
    await run("create trigger deadlock_first after update or delete on order_attribution for each row execute function deadlock_first()");
    try { return await outcome(send()); } finally { await run("drop trigger deadlock_first on order_attribution"); await run("drop function deadlock_first"); await run("drop sequence deadlock_count"); }
  }
  for (const [name, send] of [["an erasure of a person", erase({ email: "lk@example.test" })], ["an erasure of orders", () => eraseOrders(h.t.deps, h.w.workspaceId, ["lk7", "lk8"])]] as const) {
    it(`${name} that is the victim of a deadlock twice runs again and takes effect; a third time it fails and says so`, async () => {
      await two();
      assert.deepEqual(await deadlockFirst(2, send), { status: 202 });
      assert.deepEqual(await left(), { facts: 0, links: 0 });
      await reset(h.t);
      await two();
      assert.match((await deadlockFirst(3, send)).error ?? "", /^40P01/);
      assert.deepEqual((await left())!.facts, 2, "nothing of it was kept");
    });
  }
  it("an erasure of a workspace that is the victim of a deadlock twice runs again and takes effect; a third time it fails and says so", async () => {
    const w = await seedWorkspace(h.t, { slug: "erased-shop" });
    await run(`insert into order_attribution (workspace_id, order_id, scope, order_hash, ordered_at, received_at) values ('${w.workspaceId}', 'lk9', 'none', 'hash_lk9', now(), now())`);
    const kept = async () => (await run(`select (select count(*)::int from workspaces where id = '${w.workspaceId}') as workspaces, (select count(*)::int from order_attribution where workspace_id = '${w.workspaceId}') as facts`)).rows[0];
    const erased = () => eraseWorkspace(h.t.deps, w.workspaceId);
    assert.match((await deadlockFirst(3, erased)).error ?? "", /^40P01/);
    assert.deepEqual(await kept(), { workspaces: 1, facts: 1 }, "nothing of it was kept");
    assert.deepEqual(await deadlockFirst(2, erased), { status: 202 });
    assert.deepEqual(await kept(), { workspaces: 0, facts: 0 });
  });
  it("a prune that is the victim of a deadlock twice runs the statement again", async () => {
    await two();
    h.t.deps.attributionVariant = "later";
    try { await withdrawal(); } finally { h.t.deps.attributionVariant = undefined; }
    let result: Awaited<ReturnType<typeof pruneOnce>> | undefined;
    await deadlockFirst(2, async () => { result = await pruneOnce(h.t.deps); });
    assert.deepEqual([result?.attributionFailed, await left()], [undefined, { facts: 0, links: 0 }]);
  });
});

describe("a lock in the step, added on purpose", () => {
  it("a step that takes the visitor's erasure lock after it wrote a refusal deadlocks with an erasure, and the same pair runs clean without the lock", async () => {
    const pair = async (broken: boolean) => {
      await reset(h.t);
      h.t.deps.attributionAfterRefusals = broken ? (tx) => acquireErasureLocks(tx.db, erasureGuardsForKeys(h.w.workspaceId, ["iid:v_lk"]).lockKeys) : undefined;
      try {
        await order("lk5", attrs("marketing", { cid: "v_lk" }))();
        // The second copy of the order has a denied cart: its step writes the refusal of the order, and the erasure of the visitor writes the same refusal row for the order of the event it deletes.
        return await overlap("attribution_refusals", order("lk5", attrs("denied", { cid: "v_lk" })), erase({ instance_id: "v_lk" }));
      } finally { h.t.deps.attributionAfterRefusals = undefined; }
    };
    const clean = await pair(false);
    settled(clean);
    const broken = await pair(true);
    const noticed = broken.one.error !== undefined || broken.two.error !== undefined || retries(broken.logs).length > 0;
    console.log(`lock added: ${JSON.stringify({ one: broken.one, two: broken.two, retries: retries(broken.logs).length })}`);
    assert.ok(noticed, "a lock in the step must show as a deadlock");
    // The deadlock victim is the erasure or the step. Each runs again, and its line in the log names the deadlock.
    const deadlocked = [broken.one.error, broken.two.error].some((e) => e?.startsWith("40P01")) || broken.logs.some((l) => l.msg === "transaction retried after a deadlock" || (/retried/i.test(String(l.msg)) && (l as { cause_code?: unknown }).cause_code === "40P01"));
    assert.ok(deadlocked, "the failure is a PostgreSQL deadlock (40P01)");
  });
});
