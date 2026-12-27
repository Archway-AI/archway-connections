// The attribution app's read runs with PostgreSQL's just-in-time compiler off, in a transaction of its own, on one connection that it gives back in every case.
// Why the setting: in the measured workload the planner priced a page of 500 facts above its compile thresholds, and compiling took about ten times as long as the read (docs/engine-source.md).
// Each test uses a pool of one connection, so the statements of the read, their order and the state of that connection afterwards can be checked exactly.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { createDb } from "../src/db/client.ts";
import { inTransaction } from "../src/deps.ts";
import type { Deps } from "../src/deps.ts";
import { listOrderAttribution } from "../src/order-attribution.ts";
import { api, attrs, startAttribution } from "./attribution-harness.ts";

/**
 * Records every statement of the pool in order, with the number of the connection that ran it. `fail` makes a matching statement fail before it is sent, as a statement fails when the server
 * has dropped the connection.
 */
function recordStatements(pool: pg.Pool) {
  const seen: { connection: number; text: string }[] = [];
  const numbers = new Map<object, number>();
  let failOn: RegExp | undefined;
  const wrap = (client: pg.PoolClient | undefined): void => {
    if (!client || numbers.has(client)) return;
    numbers.set(client, numbers.size + 1);
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      const text = (typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "").replace(/\s+/g, " ").trim();
      seen.push({ connection: numbers.get(client)!, text });
      return failOn?.test(text) ? Promise.reject(new Error("the connection was lost")) : query(...args);
    };
  };
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
    if (typeof args[0] !== "function") return (connect() as Promise<pg.PoolClient>).then((client) => { wrap(client); return client; });
    const done = args[0] as (error: Error | undefined, client: pg.PoolClient | undefined, release: unknown) => void;
    return connect((error: Error | undefined, client: pg.PoolClient | undefined, release: unknown) => { wrap(client); done(error, client, release); });
  };
  return { seen, fail: (on?: RegExp) => { failOn = on; } };
}

/** The promise, or a failure after two seconds: a read that waits for a connection that never comes back must fail the test, not hang it. */
/** The failure that `fail` makes, also when the query layer wraps it. */
const lost = (error: unknown): boolean => /the connection was lost/.test(`${String(error)} ${String((error as { cause?: unknown }).cause ?? "")}`);

const soon = <T>(promise: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout;
  return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("no answer in two seconds: the pool has no free connection")), 2000); })]).finally(() => clearTimeout(timer));
};

describe("order attribution: the read, the just-in-time compiler and the connection", () => {
  let s: Awaited<ReturnType<typeof startAttribution>>;
  let one: ReturnType<typeof createDb>;
  let deps: Deps;
  let rec: ReturnType<typeof recordStatements>;
  const ordersOf = (page: Awaited<ReturnType<typeof listOrderAttribution>>) => page?.rows.map((r) => r.order_id);
  const named = () =>
    rec.seen.map((x) => {
      if (x.text.startsWith("SELECT order_id")) return "the read";
      if (/^BEGIN; SELECT set_config\([^;]+\); SET LOCAL jit = off$/i.test(x.text)) return "BEGIN+RLS+SET_LOCAL_JIT_OFF";
      return x.text;
    });

  before(async () => {
    s = await startAttribution();
    const a = api(s.t, s.w);
    await a.postOrder("j1", attrs("marketing", { cid: "v_j1" }));
    await a.postOrder("j2", attrs("analytics", { cid: "v_j2" }));
    one = createDb(s.t.runtimeUrl, { max: 1 });
    deps = { ...s.t.deps, db: one.db };
    rec = recordStatements(one.pool);
  });
  // Closing a pool waits for every connection that is out. A connection that never came back must fail the run, not hang it: dropping the database then ends that connection.
  after(async () => { await soon(one.pool.end()).catch(() => {}); await s.t.drop(); });

  // Every call that needs the one connection is bounded: when a connection does not come back, the call fails after two seconds and the run goes on.
  const read = (q: Parameters<typeof listOrderAttribution>[2] = {}) => soon(listOrderAttribution(deps, s.w.workspaceId, q));
  const last = () => rec.seen.at(-1)!;

  it("sends BEGIN, the setting, the read and COMMIT in that order on one connection, and that connection keeps its own setting", async () => {
    // The compiler is on for the session, whatever the server's default is: a setting that stayed off after the read would show.
    await soon(one.pool.query("SET jit = on"));
    rec.seen.length = 0;
    const page = await read({ limit: 500 });
    assert.deepEqual(page?.rows.map((r) => [r.order_id, r.consent_scope]), [["j1", "marketing"], ["j2", "analytics"]]);
    assert.deepEqual(named(), ["BEGIN+RLS+SET_LOCAL_JIT_OFF", "the read", "COMMIT"]);
    assert.deepEqual(rec.seen.map((x) => x.connection), [1, 1, 1]);
    assert.equal((await soon(one.pool.query<{ jit: string }>("SHOW jit"))).rows[0]!.jit, "on", "SET LOCAL ended with the transaction");
    assert.deepEqual(last(), { connection: 1, text: "SHOW jit" }, "asked on the connection of the read, which was given back and not replaced");
    const first = await read({ limit: 1 });
    assert.deepEqual(ordersOf(first), ["j1"]);
    assert.deepEqual(ordersOf(await read({ limit: 1, cursor: first!.next_cursor! })), ["j2"], "a cursor still pages");
  });

  it("a read that fails closes its connection: the next read gets a new one", async () => {
    const main = s.t.db.$client;
    await main.query("ALTER VIEW order_attribution_readable RENAME TO order_attribution_readable_away");
    try {
      await assert.rejects(read(), /order_attribution_readable/);
    } finally {
      await main.query("ALTER VIEW order_attribution_readable_away RENAME TO order_attribution_readable");
    }
    const failed = last().connection;
    rec.seen.length = 0;
    assert.deepEqual(ordersOf(await read({ limit: 500 })), ["j1", "j2"]);
    assert.ok(rec.seen.every((x) => x.connection !== failed), "the connection of the failed read is not used again");
    assert.deepEqual(named(), ["BEGIN+RLS+SET_LOCAL_JIT_OFF", "the read", "COMMIT"]);
  });

  it("a BEGIN that fails closes the connection and frees its place: the pool of one connection still answers, on a new connection", async () => {
    rec.fail(/^begin\b/i);
    try {
      await assert.rejects(read(), lost);
    } finally {
      rec.fail();
    }
    const failed = last().connection;
    rec.seen.length = 0;
    assert.deepEqual(ordersOf(await read({ limit: 500 })), ["j1", "j2"], "a connection that never came back would leave this read waiting");
    assert.ok(rec.seen.every((x) => x.connection !== failed), "the connection of the failed BEGIN is not used again");
    assert.equal(one.pool.waitingCount, 0);
  });

  it("a COMMIT that fails closes the connection too", async () => {
    rec.fail(/^commit$/i);
    try {
      await assert.rejects(read(), lost);
    } finally {
      rec.fail();
    }
    const failed = last().connection;
    rec.seen.length = 0;
    assert.deepEqual(ordersOf(await read({ limit: 500 })), ["j1", "j2"]);
    assert.ok(rec.seen.every((x) => x.connection !== failed), "a connection with a transaction that may still be open is not used again");
  });

  it("inside a transaction of the caller, the read runs in that transaction, and its setting lasts until that transaction ends", async () => {
    const [page, during] = await inTransaction(s.t.deps, async (tx) => {
      await tx.db.execute(sql`SET LOCAL jit = on`);
      const rows = await listOrderAttribution(tx, s.w.workspaceId, { limit: 500 });
      // A read on a connection of its own would leave the setting of this transaction as it was.
      return [rows, (await tx.db.execute<{ jit: string }>(sql`SHOW jit`)).rows[0]!.jit] as const;
    });
    assert.deepEqual(ordersOf(page), ["j1", "j2"]);
    assert.equal(during, "off");
  });
});
