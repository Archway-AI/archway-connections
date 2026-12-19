// A transaction of the database client and the pool connection it runs on.
// Each test has a pool of its own with one connection, so a connection that does not come back shows at once: the next transaction never starts.
// The failures are real answers of PostgreSQL, with two exceptions that say so: the BEGIN of a migration and a ROLLBACK that fails.
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { createDb, runMigrations } from "../src/db/client.ts";
import type { Db } from "../src/db/client.ts";
import { inTransaction } from "../src/deps.ts";
import type { Deps } from "../src/deps.ts";
import { createTestDb } from "./helpers.ts";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Settings = Parameters<Db["transaction"]>[1];

/** Fails after five seconds. A call that waits for a connection which never comes back must fail the run, not hang it. */
const soon = <T>(promise: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("no answer in five seconds: the pool has no free connection")), 5000); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

/** The SQLSTATE of a failure, also when the query layer wraps it. */
const sqlState = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
};
const refusedWith = (code: string) => (error: unknown): boolean => sqlState(error) === code;

/** The server process of the connection that answers: two calls with the same number ran on the same connection. */
const backend = async (db: Pick<Db, "execute">): Promise<number> => Number((await db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)).rows[0]!.pid);

describe("a transaction and its pool connection", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let one: ReturnType<typeof createDb>;

  before(async () => {
    t = await createTestDb();
    await t.db.execute(sql`CREATE TABLE tx_probe (id int PRIMARY KEY)`);
    // The foreign key is checked at COMMIT, so a row without a parent makes COMMIT itself fail.
    await t.db.execute(sql`CREATE TABLE tx_probe_child (parent int NOT NULL REFERENCES tx_probe (id) DEFERRABLE INITIALLY DEFERRED)`);
  });
  beforeEach(() => { one = createDb(t.url, { max: 1 }); });
  // Closing a pool waits for every connection that is out. A connection that never came back must not hang the run: dropping the database closes it.
  afterEach(async () => { await soon(one.pool.end()).catch(() => {}); });
  after(async () => { await t.drop(); });

  const within = <T>(run: (tx: Tx) => Promise<T>, settings?: Settings): Promise<T> => soon(one.db.transaction(run, settings));
  const write = (id: number) => within(async (tx) => { await tx.execute(sql`INSERT INTO tx_probe VALUES (${id})`); });
  /** Which of these rows are stored. Read on another connection: only what was committed shows. Each test uses rows of its own. */
  const stored = async (...ids: number[]): Promise<number[]> => (await t.db.execute<{ id: number }>(sql`SELECT id FROM tx_probe WHERE id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}) ORDER BY id`)).rows.map((r) => r.id);
  const pool = () => ({ open: one.pool.totalCount, free: one.pool.idleCount, waiting: one.pool.waitingCount });
  /** Leaves the one connection in the pool with a failed transaction open. PostgreSQL then refuses every statement on it but ROLLBACK: BEGIN too. */
  const spoil = async (): Promise<number> => {
    const client = await soon(one.pool.connect());
    try {
      const pid = Number((await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
      await client.query("BEGIN");
      await assert.rejects(client.query("SELECT 1/0"), refusedWith("22012"));
      return pid;
    } finally {
      client.release();
    }
  };
  /**
   * Makes the next statement of this kind on the one connection fail, with the error PostgreSQL gives for a cancelled statement, and leaves the connection open. These failures are made here
   * and not by the server: a migration sends three statements before its BEGIN and nothing on the server refuses the fourth only, and the server does not refuse a ROLLBACK.
   * `refused` counts them, so a test can see that its failure was this one. `restore` takes the change away, also when the statement was never sent.
   */
  const refuseNext = async (statement: RegExp) => {
    const client = await soon(one.pool.connect());
    const patched = client as unknown as { query?: (...args: unknown[]) => unknown };
    const send = client.query.bind(client) as (...args: unknown[]) => unknown;
    const state = { refused: 0, restore: () => { delete patched.query; } };
    patched.query = (...args) => {
      const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text;
      if (!statement.test(text ?? "")) return send(...args);
      state.refused++;
      state.restore();
      return Promise.reject(Object.assign(new Error("canceling statement due to user request"), { code: "57014" }));
    };
    client.release();
    return state;
  };

  it("commits what the function wrote and uses the same connection for the next transaction", async () => {
    const first = await within(async (tx) => {
      await tx.execute(sql`INSERT INTO tx_probe VALUES (10)`);
      return backend(tx);
    });
    assert.deepEqual(await stored(10), [10]);
    assert.equal(await within(backend), first);
    assert.deepEqual(pool(), { open: 1, free: 1, waiting: 0 });
  });

  it("rolls back when the function throws, gives that same error back, and uses the connection again", async () => {
    const boom = new Error("boom");
    let pid = 0;
    await assert.rejects(within(async (tx) => {
      pid = await backend(tx);
      await tx.execute(sql`INSERT INTO tx_probe VALUES (20)`);
      throw boom;
    }), (error) => error === boom);
    assert.equal(await within(backend), pid, "a connection that was rolled back is clean, so it is not closed");
    // Read after the next transaction committed: a ROLLBACK that was never sent would have left the row for that COMMIT to store.
    assert.deepEqual(await stored(20), []);
  });

  it("passes the transaction settings to BEGIN", async () => {
    const seen = await within(async (tx) => (await tx.execute<{ isolation: string; read_only: string }>(sql`SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only`)).rows[0], { isolationLevel: "repeatable read", accessMode: "read only" });
    assert.deepEqual(seen, { isolation: "repeatable read", read_only: "on" });
  });

  it("a BEGIN that the server refuses gives the place of the connection back: the next transaction runs, on a new connection", async () => {
    const spoiled = await spoil();
    let ran = false;
    await assert.rejects(within(async () => { ran = true; }), refusedWith("25P02"));
    assert.equal(ran, false, "the function does not run without a transaction");
    const next = await within(backend);
    assert.notEqual(next, spoiled, "the refused connection is closed, and its open transaction with it");
    assert.deepEqual(pool(), { open: 1, free: 1, waiting: 0 });
  });

  it("transactions that wait behind a refused BEGIN still run", async () => {
    await spoil();
    const done = await Promise.allSettled([write(30), write(31), write(32)]);
    assert.deepEqual(done.map((d) => d.status), ["rejected", "fulfilled", "fulfilled"], "the first one gets the refused connection, the two behind it get a new one");
    assert.deepEqual(await stored(30, 31, 32), [31, 32]);
  });

  it("a migration whose BEGIN fails gives its connection back", async () => {
    const begin = await refuseNext(/^begin\b/i);
    try {
      await assert.rejects(soon(runMigrations(one.db)), refusedWith("57014"));
      assert.equal(begin.refused, 1, "the statement that failed was the BEGIN of the migration");
    } finally {
      begin.restore();
    }
    await write(40);
    assert.deepEqual(await stored(40), [40]);
    assert.deepEqual(pool(), { open: 1, free: 1, waiting: 0 });
  });

  it("a connection that the server closes inside the function is not used again", async () => {
    let pid = 0;
    await assert.rejects(within(async (tx) => {
      pid = await backend(tx);
      await tx.execute(sql`SELECT pg_terminate_backend(pg_backend_pid())`);
    }));
    assert.ok(pid > 0, "the function ran, on a connection");
    assert.notEqual(await within(backend), pid);
    assert.deepEqual(pool(), { open: 1, free: 1, waiting: 0 });
  });

  it("a ROLLBACK that fails closes the connection, though it still answers: what the function wrote is not stored", async () => {
    const rollback = await refuseNext(/^rollback\b/i);
    let pid = 0;
    try {
      await assert.rejects(within(async (tx) => {
        pid = await backend(tx);
        await tx.execute(sql`INSERT INTO tx_probe VALUES (70)`);
        throw new Error("boom");
      }), refusedWith("57014"));
      assert.equal(rollback.refused, 1);
    } finally {
      rollback.restore();
    }
    assert.ok(pid > 0);
    assert.notEqual(await within(backend), pid, "its transaction is still open, so the connection must not serve the next one");
    assert.deepEqual(await stored(70), []);
    assert.deepEqual(pool(), { open: 1, free: 1, waiting: 0 });
  });

  it("a COMMIT that the server refuses writes nothing and closes the connection, and the next transaction runs on a new one", async () => {
    let pid = 0;
    await assert.rejects(within(async (tx) => {
      pid = await backend(tx);
      await tx.execute(sql`INSERT INTO tx_probe_child VALUES (50)`);
    }), refusedWith("23503"));
    assert.deepEqual((await t.db.execute(sql`SELECT parent FROM tx_probe_child WHERE parent = 50`)).rows, []);
    assert.ok(pid > 0);
    assert.notEqual(await within(backend), pid);
    await write(51);
    assert.deepEqual(await stored(51), [51]);
    assert.deepEqual(pool(), { open: 1, free: 1, waiting: 0 });
  });

  it("inTransaction inside inTransaction is a savepoint on the same connection: the inner one rolls back alone", async () => {
    const deps = { db: one.db } as Deps;
    const [outer, inner] = await soon(inTransaction(deps, async (a) => {
      await a.db.execute(sql`INSERT INTO tx_probe VALUES (60)`);
      let pid = 0;
      await assert.rejects(inTransaction(a, async (b) => {
        pid = await backend(b.db);
        await b.db.execute(sql`INSERT INTO tx_probe VALUES (61)`);
        throw new Error("inner");
      }), /inner/);
      return [await backend(a.db), pid];
    }));
    assert.equal(inner, outer);
    assert.deepEqual(await stored(60, 61), [60]);
    assert.deepEqual(pool(), { open: 1, free: 1, waiting: 0 });
  });
});
