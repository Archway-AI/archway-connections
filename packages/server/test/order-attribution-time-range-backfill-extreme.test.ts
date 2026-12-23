// The backfill of migration 0023 builds no interval before the numeric test of its bounds. An interval cannot hold the difference between the two ends of the range of timestamps, and a subtraction of two
// infinite times has no value, so a stored row with such a time of receipt and sent time made the migration fail (`22003 interval out of range`, `22008 cannot subtract infinite timestamps`) and the server did not
// start. No request can make such a row (the server sets the time of receipt from its own clock, and the parser of `main` refuses these two texts as a sent time), but the schema of `main` permits it, so no stored
// event may make the migration fail. The time of receipt is the answer for every time that is out of range or not finite, as for every other time outside the two bounds of the live step. The clock of the tests is
// 2026-12-06T12:00:00Z.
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

const RECEIPT = "2026-12-06T12:00:00.000Z";
const rows = async (text: string): Promise<Record<string, unknown>[]> => ((await h.t.deps.db.execute(sql.raw(text))) as unknown as { rows: Record<string, unknown>[] }).rows;
/** The time of a refusal as text; an infinite time is written as `infinity`. */
const AT = `case when isfinite(covers_until) then to_char(covers_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') else covers_until::text end`;

class Rollback extends Error {}
/** The same run of migration 0023 as `order-attribution-time-range-backfill.test.ts`: in one transaction that is rolled back, reporting the failure of the migration instead of throwing it. */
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
 * An old stored denial of visitor v1 as `main` stores it, then set to hold the given times with SQL, as an old row could hold them (a time of the event, a time of receipt and a sent time, each as the text that
 * PostgreSQL reads). The record of `main` is removed, so that the time that the test reads is the one of the retained event alone. The migration runs over it.
 */
async function backfillOf(o: { occurred: string; received: string; sent: string }): Promise<{ failure?: string; times: string[] }> {
  await a.track({ event_id: "denial_extreme", event_name: "consent_updated", identity: { instance_id: "v1" }, consent: DENIED, occurred_at: "2026-12-06T10:00:00Z", sent_at: CLOCK.toISOString() });
  await rows(`update events set occurred_at = '${o.occurred}'::timestamptz, received_at = '${o.received}'::timestamptz, payload = jsonb_set(payload, '{sent_at}', to_jsonb('${o.sent}'::text)) where event_id = 'denial_extreme'`);
  await rows("delete from consent_withdrawals");
  return migrated();
}

describe("the backfill never fails on a time of receipt and a sent time that no interval can hold", () => {
  it("received on 0001-01-01 and sent in the year 294276 (the two ends of the range of timestamps): the migration runs, and the withdrawal is dated at the time of receipt", async () => {
    assert.deepEqual(await backfillOf({ occurred: "2026-12-06T10:00:00Z", received: "0001-01-01T00:00:00Z", sent: "294276-01-01T00:00:00Z" }), { times: ["analytics 0001-01-01T00:00:00.000Z"] });
  });
  it("received in the year 294276 and sent on 0001-01-01: the migration runs, and the withdrawal is dated at the time of receipt", async () => {
    assert.deepEqual(await backfillOf({ occurred: "2026-12-06T10:00:00Z", received: "294276-01-01T00:00:00Z", sent: "0001-01-01T00:00:00Z" }), { times: ["analytics 294276-01-01T00:00:00.000Z"] });
  });
  it("a time of receipt and a sent time that are both `infinity`: the migration runs, and the withdrawal is dated at the time of receipt, which is `infinity`", async () => {
    assert.deepEqual(await backfillOf({ occurred: "2026-12-06T10:00:00Z", received: "infinity", sent: "infinity" }), { times: ["analytics infinity"] });
  });
  it("both `-infinity`: the same, at the time of receipt", async () => {
    assert.deepEqual(await backfillOf({ occurred: "2026-12-06T10:00:00Z", received: "-infinity", sent: "-infinity" }), { times: ["analytics -infinity"] });
  });
  it("a time of receipt that is not finite and a sent time that is: the time of receipt (as before this change)", async () => {
    assert.deepEqual(await backfillOf({ occurred: "2026-12-06T10:00:00Z", received: "infinity", sent: "2026-12-06T10:00:00Z" }), { times: ["analytics infinity"] });
  });
  it("a sent time that is not finite and a time of receipt that is: the time of receipt (as before this change)", async () => {
    assert.deepEqual(await backfillOf({ occurred: "2026-12-06T10:00:00Z", received: RECEIPT, sent: "infinity" }), { times: [`analytics ${RECEIPT}`] });
  });
  it("a time of the event that is not finite, with a sent time more than a minute from the time of receipt: the time of receipt (as before this change)", async () => {
    assert.deepEqual(await backfillOf({ occurred: "infinity", received: RECEIPT, sent: "2026-12-06T10:00:00Z" }), { times: [`analytics ${RECEIPT}`] });
  });
  it("a time of the event that is not finite, with a sent time within a minute of the time of receipt: the time of the event, which is not shifted (as before this change)", async () => {
    assert.deepEqual(await backfillOf({ occurred: "infinity", received: RECEIPT, sent: "2026-12-06T11:59:30Z" }), { times: ["analytics infinity"] });
  });
  it("a sum that is in range but a difference that no interval holds (the time of the event in the year 294276, received on 0001-01-01): the migration runs, and the time is the time of receipt", async () => {
    assert.deepEqual(await backfillOf({ occurred: "294276-01-01T00:00:00Z", received: "0001-01-01T00:00:00Z", sent: "294276-01-01T00:00:00Z" }), { times: ["analytics 0001-01-01T00:00:00.000Z"] });
  });
});

describe("the times that the migration could already read give the same result", () => {
  it("a sent time two hours before the time of receipt shifts the time of the event by two hours", async () => {
    assert.deepEqual(await backfillOf({ occurred: "2026-12-06T10:00:00Z", received: RECEIPT, sent: "2026-12-06T10:00:00Z" }), { times: ["analytics 2026-12-06T12:00:00.000Z"] });
  });
  it("a sent time exactly 60 seconds before the time of receipt shifts nothing; 61 seconds shifts the time of the event by 61 seconds", async () => {
    assert.deepEqual(await backfillOf({ occurred: "2026-12-06T10:00:00Z", received: RECEIPT, sent: "2026-12-06T11:59:00Z" }), { times: ["analytics 2026-12-06T10:00:00.000Z"] });
    await reset(h.t);
    assert.deepEqual(await backfillOf({ occurred: "2026-12-06T10:00:00Z", received: RECEIPT, sent: "2026-12-06T11:58:59Z" }), { times: ["analytics 2026-12-06T10:01:01.000Z"] });
  });
});
