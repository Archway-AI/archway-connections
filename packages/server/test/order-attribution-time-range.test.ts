// A time that PostgreSQL cannot hold (before 0001-01-01T00:00:00Z or from 10000-01-01T00:00:00Z on) must never fail the step. The time that a message took effect is the sender's time of the event, corrected by the
// time it was sent and the time of receipt; when that time is a date that JavaScript holds but PostgreSQL does not, the message took effect at the time of receipt, with no correction (the rule for a time that
// cannot be read). `main` accepts every request below, so the step must too. The clock of the tests is 2026-12-06T12:00:00Z.
import assert from "node:assert/strict";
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

const rows = async (text: string): Promise<Record<string, unknown>[]> => ((await h.t.deps.db.execute(sql.raw(text))) as unknown as { rows: Record<string, unknown>[] }).rows;
const count = async (table: string) => Number((await rows(`select count(*)::int as n from ${table}`))[0]!.n);
const AT = `to_char(covers_until at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
/** What the step wrote for the visitor v1: the time that each refusal covers until. */
const refusalTimes = async () => (await rows(`select ${AT} as at, scope from attribution_refusals where kind = 'visitor' order by scope, at`)).map((r) => `${String(r.scope)} ${String(r.at)}`);
const denial = (over: Record<string, unknown>) => a.track({ event_id: "denial_03", event_name: "consent_updated", identity: { instance_id: "v1" }, consent: DENIED, occurred_at: "2026-12-06T10:00:00Z", ...over });
/** The sent time that makes the corrected time of an event exactly `target` (corrected = occurred + (received - sent)). */
const sentFor = (occurred: string, target: number): string => new Date(CLOCK.getTime() - (target - Date.parse(occurred))).toISOString();

describe("the bounds that the tests below are built on", () => {
  it("are the first time PostgreSQL holds and the first it does not", () => {
    assert.equal(new Date(FIRST_MIN).toISOString(), "0001-01-01T00:00:00.000Z");
    assert.equal(new Date(FIRST_MAX).toISOString(), "+010000-01-01T00:00:00.000Z");
  });
});

describe("a corrected time that PostgreSQL cannot hold is the time of receipt", () => {
  it("a denial sent in the year 9999 is accepted and withdraws the visitor from the time of receipt", async () => {
    await denial({ sent_at: "9999-12-06T10:00:00Z" });
    assert.equal(await count("events"), 1);
    assert.equal(await count("consent_withdrawals"), 1);
    assert.deepEqual(await refusalTimes(), [`analytics ${RECEIPT}`]);
  });
  it("a denial sent in the year 4052 is accepted and withdraws the visitor from the time of receipt", async () => {
    await denial({ sent_at: "4052-12-06T12:00:00Z", occurred_at: "2026-12-06T12:00:00Z" });
    assert.equal(await count("events"), 1);
    assert.equal(await count("consent_withdrawals"), 1);
    assert.deepEqual(await refusalTimes(), [`analytics ${RECEIPT}`]);
  });
  it("a batch of a denial dated in the year 0000 and a valid page view answers as main answers it, and the step records the refusal at the time of receipt", async () => {
    const r = await h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { batch: [
      { event_id: "bad_date_01", event_name: "consent_updated", identity: { instance_id: "v1" }, consent: DENIED, occurred_at: "0000-01-01T00:00:00Z" },
      { event_id: "valid_page_01", event_name: "page_view", identity: { instance_id: "v2" }, occurred_at: "2026-12-06T10:00:00Z" },
    ] } });
    // What main does with it: the event that cannot be stored is rejected one by one ("the event could not be stored"), the other is stored, and the answer is 202.
    assert.equal(r.status, 202, r.text);
    assert.equal(r.json.accepted, 1);
    assert.equal(r.json.rejected, 1);
    assert.deepEqual((await rows("select event_id from events")).map((x) => x.event_id), ["valid_page_01"]);
    assert.deepEqual(await refusalTimes(), [`analytics ${RECEIPT}`]);
  });
  it("a message whose consent cannot be read, sent so that its corrected time is past the last time, covers until the time of receipt", async () => {
    const occurred = "9999-01-01T00:00:00.000Z";
    await denial({ consent: { a: 1 }, occurred_at: occurred, sent_at: sentFor(occurred, FIRST_MAX) });
    assert.deepEqual(await refusalTimes(), [`analytics ${RECEIPT}`]);
  });

  // The two bounds: a corrected time on the last moment that PostgreSQL holds is kept, one millisecond further is the time of receipt.
  const low = "2026-12-06T10:00:00.000Z";
  const high = "9999-01-01T00:00:00.000Z";
  it("lower bound, just inside: a corrected time of 0001-01-01T00:00:00.000Z is kept", async () => {
    await denial({ occurred_at: low, sent_at: sentFor(low, FIRST_MIN) });
    assert.deepEqual(await refusalTimes(), ["analytics 0001-01-01T00:00:00.000Z"]);
  });
  it("lower bound, just outside: a corrected time one millisecond earlier is the time of receipt", async () => {
    await denial({ occurred_at: low, sent_at: sentFor(low, FIRST_MIN - 1) });
    assert.deepEqual(await refusalTimes(), [`analytics ${RECEIPT}`]);
  });
  it("upper bound, just inside: a corrected time of 9999-12-31T23:59:59.999Z is kept", async () => {
    await denial({ occurred_at: high, sent_at: sentFor(high, FIRST_MAX - 1) });
    assert.deepEqual(await refusalTimes(), ["analytics 9999-12-31T23:59:59.999Z"]);
  });
  it("upper bound, just outside: a corrected time of 10000-01-01T00:00:00.000Z is the time of receipt", async () => {
    await denial({ occurred_at: high, sent_at: sentFor(high, FIRST_MAX) });
    assert.deepEqual(await refusalTimes(), [`analytics ${RECEIPT}`]);
  });
});
