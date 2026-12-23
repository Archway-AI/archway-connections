// The backfill of migration 0023 dates the withdrawal of an old stored event with the time that the live step gives it: the time of the event, corrected by the difference between the time of receipt and the time
// that it was sent, and the time of receipt itself when that corrected time is before 0001-01-01T00:00:00Z or from 10000-01-01T00:00:00Z on (a time that PostgreSQL cannot read as text). It must never fail on a
// stored event: before this fix, the sum `occurred_at + (received_at - sent)` raised `22008 timestamp out of range` and the server did not start. The clock of the tests is 2026-12-06T12:00:00Z.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { api, CLOCK, DENIED, reset, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

const FIRST_MIN = new Date("0001-01-01T00:00:00.000Z").getTime();
const FIRST_MAX = new Date("+010000-01-01T00:00:00.000Z").getTime();
const RECEIPT = "2026-12-06T12:00:00.000Z";
const LOW = "2026-12-06T10:00:00.000Z";
const HIGH = "9999-01-01T00:00:00.000Z";
/** The sent time that makes the corrected time of an event exactly `target` (corrected = occurred + (received - sent)). */
const sentFor = (occurred: string, target: number): string => new Date(CLOCK.getTime() - (target - Date.parse(occurred))).toISOString();

const rows = async (text: string): Promise<Record<string, unknown>[]> => ((await h.t.deps.db.execute(sql.raw(text))) as unknown as { rows: Record<string, unknown>[] }).rows;
const AT = `to_char(covers_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const refusalTimes = async () => (await rows(`select ${AT} as at, scope from attribution_refusals where kind = 'visitor' order by scope, at`)).map((r) => `${String(r.scope)} ${String(r.at)}`);
const denial = (over: Record<string, unknown>) => a.track({ event_id: "denial_03", event_name: "consent_updated", identity: { instance_id: "v1" }, consent: DENIED, occurred_at: "2026-12-06T10:00:00Z", ...over });

class Rollback extends Error {}
/**
 * Applies migration 0023 again over the rows that exist now, as an upgrade of a database that already holds privacy records, and reads the dated refusals that its backfill wrote. All of it runs in one transaction that is
 * rolled back at the end (a migration that fails leaves the tables as they were), so a case that fails does not break the next one. It reports the failure of the migration instead of throwing it.
 */
async function migrated(): Promise<{ failure?: string; times: string[] }> {
  let outcome: { failure?: string; times: string[] } = { times: [] };
  try {
    await h.t.deps.db.transaction(async (tx) => {
      const run = (text: string) => tx.execute(sql.raw(text));
      await run("drop view order_attribution_readable");
      await run("drop function attribution_reach(uuid, text[])");
      await run("drop table attribution_links");
      await run("drop table attribution_refusals");
      await run("drop table order_attribution");
      try {
        for (const statement of readFileSync(new URL("../migrations/0023_order_attribution.sql", import.meta.url), "utf8").split("--> statement-breakpoint")) await run(statement);
      } catch (e) {
        const x = e as { message?: string; cause?: { message?: string; code?: string } };
        outcome = { failure: `migration failed: ${x.cause?.code ?? ""} ${String(x.cause?.message ?? x.message).slice(0, 200)}`, times: [] };
        throw new Rollback();
      }
      const found = ((await run(`select ${AT} as at, scope from attribution_refusals where kind = 'visitor' order by scope, at`)) as unknown as { rows: Record<string, unknown>[] }).rows;
      outcome = { times: found.map((r) => `${String(r.scope)} ${String(r.at)}`) };
      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  return outcome;
}

/**
 * An old stored denial of visitor v1: the event is stored as `main` stores it, and its sent time is then set to `sent` as the old row held it. The migration runs over it. The backfill dates a withdrawal with the
 * latest of three times (the recorded one, the time of the last write of the record, and the time that the live step computes from each retained event). Unless `keepRecord`, the record of `main` is removed first,
 * so that the time that the test reads is the one of the retained event alone.
 */
async function backfillOf(occurred: string, sent: string, keepRecord = false): Promise<string[]> {
  await denial({ occurred_at: occurred, sent_at: RECEIPT });
  await rows(`update events set payload = jsonb_set(payload, '{sent_at}', to_jsonb('${sent}'::text)) where event_id = 'denial_03'`);
  if (!keepRecord) await rows("delete from consent_withdrawals");
  const { failure, times } = await migrated();
  assert.equal(failure, undefined);
  return times;
}

describe("the backfill never fails on the sent time of a stored event", () => {
  it("an old denial sent in the year 9999, with the record that main made of it: the migration runs, and the withdrawal is dated at the time of receipt", async () => {
    assert.deepEqual(await backfillOf("2026-12-06T10:00:00.000Z", "9999-12-06T10:00:00Z", true), [`analytics ${RECEIPT}`]);
  });
  it("an old denial sent in the year 9999, with no record: the migration runs, and the withdrawal is dated at the time of receipt", async () => {
    assert.deepEqual(await backfillOf("2026-12-06T10:00:00.000Z", "9999-12-06T10:00:00Z"), [`analytics ${RECEIPT}`]);
  });
  it("an old denial sent in the year 4052: the corrected time is before 0001-01-01, so the time of receipt", async () => {
    assert.deepEqual(await backfillOf("2026-12-06T12:00:00.000Z", "4052-12-06T12:00:00Z"), [`analytics ${RECEIPT}`]);
  });
  it("a sent time that no date holds, one that only PostgreSQL holds, and one that is no time: the migration runs and the withdrawal is never earlier than the time of the event", async () => {
    // The live step reads no time in the year 294276 (`Date.parse` gives NaN) and dates the withdrawal at the time of the event, 10:00. The backfill errs on the side of refusal: the time of receipt.
    assert.deepEqual(await backfillOf("2026-12-06T10:00:00.000Z", "294276-01-01T00:00:00Z"), [`analytics ${RECEIPT}`]);
    await reset(h.t);
    assert.deepEqual(await backfillOf("2026-12-06T10:00:00.000Z", "not a time"), ["analytics 2026-12-06T10:00:00.000Z"]);
  });
  it("lower bound, just inside: a corrected time of 0001-01-01T00:00:00.000Z is kept", async () => {
    assert.deepEqual(await backfillOf(LOW, sentFor(LOW, FIRST_MIN)), ["analytics 0001-01-01T00:00:00.000Z"]);
  });
  it("lower bound, just outside: a corrected time one millisecond earlier (a time that PostgreSQL holds and its text does not) is the time of receipt", async () => {
    assert.deepEqual(await backfillOf(LOW, sentFor(LOW, FIRST_MIN - 1)), [`analytics ${RECEIPT}`]);
  });
  it("upper bound, just inside: a corrected time of 9999-12-31T23:59:59.999Z is kept", async () => {
    assert.deepEqual(await backfillOf(HIGH, sentFor(HIGH, FIRST_MAX - 1)), ["analytics 9999-12-31T23:59:59.999Z"]);
  });
  it("upper bound, just outside: a corrected time of 10000-01-01T00:00:00.000Z is the time of receipt", async () => {
    assert.deepEqual(await backfillOf(HIGH, sentFor(HIGH, FIRST_MAX)), [`analytics ${RECEIPT}`]);
  });
});

describe("the backfill gives the time that the live step gives", () => {
  const cases: [string, string, string][] = [
    ["sent in the year 9999", "2026-12-06T10:00:00.000Z", "9999-12-06T10:00:00.000Z"],
    ["sent in the year 4052", "2026-12-06T12:00:00.000Z", "4052-12-06T12:00:00.000Z"],
    ["a corrected time on the first moment", LOW, sentFor(LOW, FIRST_MIN)],
    ["a corrected time one millisecond before the first moment", LOW, sentFor(LOW, FIRST_MIN - 1)],
    ["a corrected time on the last moment", HIGH, sentFor(HIGH, FIRST_MAX - 1)],
    ["a corrected time on the first moment past the last", HIGH, sentFor(HIGH, FIRST_MAX)],
    ["a time that is in range and corrected by two hours", "2026-12-06T10:00:00.000Z", "2026-12-06T10:00:00.000Z"],
  ];
  for (const [name, occurred, sent] of cases) {
    it(name, async () => {
      await denial({ occurred_at: occurred, sent_at: sent });
      const live = await refusalTimes();
      await reset(h.t);
      assert.deepEqual(await backfillOf(occurred, sent), live);
    });
  }
});
