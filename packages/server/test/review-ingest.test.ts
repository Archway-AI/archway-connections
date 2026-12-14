// Review 6 Dec 2026, H1: a value Postgres refuses (a NUL, a lone surrogate) fails ONE event, never the batch, and nothing personal reaches the logs.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
before(async () => {
  t = await createTestApp({ adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") } });
  w = await seedWorkspace(t, { scope: "marketing", destinations: [{ type: "fake_marketing", name: "ads" }] });
  // A real insert failure, the kind validation cannot foresee: Postgres raises while storing an event whose properties say POISON.
  await t.deps.db.execute(sql`create function poison_guard() returns trigger language plpgsql as $$ begin if new.payload::text like '%POISON%' then raise exception 'poisoned'; end if; return new; end $$`);
  await t.deps.db.execute(sql`create trigger poison_guard before insert on events for each row execute function poison_guard()`);
});
after(async () => { await t.drop(); });
beforeEach(async () => { await t.deps.db.execute(sql`truncate delivery_log, deliveries, events restart identity cascade`); });

/** Everything written to stdout and stderr while `fn` runs, however it is written (console or a stream). */
async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; output: string }> {
  const chunks: string[] = [];
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const grab = (c: unknown) => { chunks.push(typeof c === "string" ? c : Buffer.from(c as Uint8Array).toString("utf8")); return true; };
  process.stdout.write = grab as typeof process.stdout.write;
  process.stderr.write = grab as typeof process.stderr.write;
  try { return { result: await fn(), output: chunks.join("") }; } finally { process.stdout.write = out; process.stderr.write = err; }
}
const stored = async (...ids: string[]) => (await t.deps.db.execute<{ event_id: string }>(sql`select event_id from events where event_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) order by event_id`)).rows.map((r) => r.event_id);

describe("H1: a value the database refuses fails one event, not the batch", () => {
  const BAD: [string, Record<string, unknown>, string][] = [
    ["NUL in a property value", { properties: { note: "a\u0000b" } }, "properties"],
    ["NUL in a property key", { properties: { "k\u0000": 1 } }, "properties"],
    ["NUL in a nested array", { properties: { list: [{ deep: "x\u0000" }] } }, "properties"],
    ["a lone surrogate in a value", { properties: { note: "a\ud800b" } }, "properties"],
    ["a lone surrogate in a key", { properties: { "k\udc00": 1 } }, "properties"],
    ["NUL in the user id (it also goes into person_keys)", { identity: { instance_id: "cid_1", user_id: "u\u0000" } }, "identity"],
    ["NUL in the email", { traits: { email: "a\u0000@example.com" } }, "traits"],
    ["NUL in a trait extra", { traits: { extra: { plan: "x\u0000" } } }, "traits"],
  ];
  for (const [name, patch, where] of BAD) {
    it(`rejects ${name} for that event and keeps its neighbours`, async () => {
      const good1 = evt({ event_id: "good_000001", traits: { email: "good.one@example.com" } });
      const bad = evt({ event_id: "bad_0000001", ...patch });
      const good2 = evt({ event_id: "good_000002" });
      const r = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [good1, bad, good2] } });
      assert.equal(r.status, 202, r.text);
      assert.equal(r.json.accepted, 2);
      assert.equal(r.json.rejected, 1);
      assert.deepEqual(r.json.results.map((x: { status: string }) => x.status), ["accepted", "rejected", "accepted"]);
      assert.ok(r.json.results[1].issues.some((i: { path: string }) => i.path.startsWith(where)), JSON.stringify(r.json.results[1]));
      assert.deepEqual(await stored("good_000001", "bad_0000001", "good_000002"), ["good_000001", "good_000002"]);
    });
  }
  it("answers a single bad /track event 400 with its issue (not 500)", async () => {
    const r = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: "bad_0000002", properties: { note: "x\u0000y" } }) });
    assert.equal(r.status, 400);
    assert.equal(r.json.results[0].status, "rejected");
  });
  it("still accepts emoji, control characters and other valid text", async () => {
    const r = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: "fine_000001", properties: { note: "😀 \u0001 é ﻿", "ключ": "значение" } }) });
    assert.equal(r.status, 202, r.text);
  });
});

describe("H1: a storage failure the validator cannot foresee", () => {
  it("one poisoned event in a batch is rejected per event and the rest are stored", async () => {
    const { result: r } = await captureOutput(() => t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [evt({ event_id: "good_000011" }), evt({ event_id: "bad_0000011", properties: { note: "POISON" } }), evt({ event_id: "good_000012" })] } }));
    assert.equal(r.status, 202, r.text);
    assert.deepEqual(r.json.results.map((x: { status: string }) => x.status), ["accepted", "rejected", "accepted"]);
    assert.deepEqual(await stored("good_000011", "bad_0000011", "good_000012"), ["good_000011", "good_000012"]);
  });
  it("a batch where every event fails answers 5xx so the producer retries, never a final 400", async () => {
    const r = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [evt({ event_id: "bad_0000021", properties: { note: "POISON" } }), evt({ event_id: "bad_0000022", properties: { note: "POISON" } })] } });
    assert.equal(r.status, 500);
  });
});

describe("H1: no personal data reaches stdout or stderr when a request fails", () => {
  const EMAIL = "leak.me@example.com";
  const PHONE = "+442079460958";
  const person = { email: EMAIL, phone: PHONE, first_name: "Leakyname" };
  const forbidden = (output: string) => [EMAIL, PHONE, "Leakyname", "POISON", "insert into", w.writeKey].filter((s) => output.includes(s));

  it("track: the failing insert's parameters are not logged, and the answer carries none", async () => {
    const { result: r, output } = await captureOutput(() => t.call("POST", `/v1/track?email=${EMAIL}`, { key: w.writeKey, body: evt({ event_id: "bad_0000031", traits: person, properties: { note: "POISON" } }) }));
    assert.equal(r.status, 500);
    assert.ok(!r.text.includes(EMAIL), r.text);
    assert.deepEqual(forbidden(output), [], output);
    assert.match(output, /request failed|internal_error/, "the failure is still logged, without the payload");
  });
  it("identify and batch behave the same", async () => {
    const a = await captureOutput(() => t.call("POST", "/v1/identify", { key: w.writeKey, body: { event_id: "bad_0000032", traits: person, properties: { note: "POISON" } } }));
    assert.equal(a.result.status, 500);
    assert.deepEqual(forbidden(a.output), [], a.output);
    const b = await captureOutput(() => t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [evt({ event_id: "bad_0000033", traits: person, properties: { note: "POISON" } })] } }));
    assert.equal(b.result.status, 500);
    assert.deepEqual(forbidden(b.output), [], b.output);
  });
  it("an admin route that fails logs no query string and no parameters", async () => {
    const origSelect = t.deps.db.select.bind(t.deps.db);
    (t.deps.db as unknown as { select: unknown }).select = () => {
      throw new Error(`simulated db failure email=${EMAIL} secret=1e400`);
    };
    try {
      const { result: r, output } = await captureOutput(() => t.call("GET", `/admin/v1/workspaces/${w.slug}/log?email=${EMAIL}`, { admin: true }));
      assert.equal(r.status, 500);
      assert.deepEqual(forbidden(output), [], output);
      assert.ok(!output.includes("1e400"), "the error message is not logged");
    } finally {
      (t.deps.db as unknown as { select: unknown }).select = origSelect;
    }
  });
  it("the batch fallback does not log what it could not store", async () => {
    const { output } = await captureOutput(() => t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [evt({ event_id: "good_000041" }), evt({ event_id: "bad_0000041", traits: person, properties: { note: "POISON" } })] } }));
    assert.deepEqual(forbidden(output), [], output);
  });
});
