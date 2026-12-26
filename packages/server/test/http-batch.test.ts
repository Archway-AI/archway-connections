import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { createApp } from "../src/app.ts";
import { api, attrs, DENIED, startAttribution } from "./attribution-harness.ts";
import { startConnectionsServer } from "../src/http-server.ts";
import { drain } from "../src/worker.ts";
import { createTestApp, fakeAdapter, seedWorkspace } from "./helpers.ts";

const clock = new Date("2026-12-11T12:00:00.000Z");
const track = (id: string | number) => ({
  type: "track", messageId: "sdk_track_" + id, event: "Button Clicked", anonymousId: "local_fixture",
  timestamp: "2026-12-11T11:59:30.000Z", properties: { label: 'café,["]\\' },
});
const encode = (batch: unknown[]) => JSON.stringify({ sentAt: clock.toISOString(), batch });
const pad = (json: string, bytes: number) => json + " ".repeat(bytes - Buffer.byteLength(json));

for (const [profile, bytes] of [["segment", 500_000], ["rudderstack", 4_000_000]] as const) {
  test(profile + " records bounded withdrawals before rejecting an envelope or refusing its slot", async ctx => {
    const { t, w } = await startAttribution();
    ctx.after(() => t.drop());
    const a = api(t, w);
    const limited = await t.call("POST", "/admin/v1/workspaces/shop/sources", {
      admin: true, body: { kind: "http", name: "limited", rate_limit_per_minute: 1 },
    });
    assert.equal(limited.status, 201);
    const app = createApp({ ...t.deps, httpBatchProfiles: new Map([[w.httpSourceId, profile], [limited.json.id, profile]]) });
    const send = async (body: unknown, key = w.writeKey) => (await app.request("/v1/b", {
      method: "POST", headers: { authorization: "Bearer " + key }, body: JSON.stringify(body),
    })).status;
    const denial = (id: string) => ({
      event_id: "denial_time_" + id, event_name: "consent_updated", identity: { instance_id: id },
      consent: DENIED, occurred_at: "2026-12-06T10:00:00Z",
    });
    const cases = [
      { sentAt: 7, batch: [denial("v1")] },
      { sentAt: 7, batch: [...Array(100).fill(null), denial("v2")] },
      { sentAt: 7, events: [denial("v3")], batch: [denial("ignored")] },
      { sentAt: 7, batch: [...Array(2499).fill(null), denial("v4"), denial("ignored")] },
      { sentAt: 7, batch: [{ ...denial("v5"), messageId: "other_id" }] },
    ];
    await a.postOrder("ignored", attrs("marketing", { cid: "ignored" }));
    for (const [i, body] of cases.entries()) {
      const id = "v" + (i + 1);
      await a.postOrder(id, attrs("marketing", { cid: id }));
      assert.equal((await a.shape()).length, 2);
      assert.equal(await send(body), 400);
      assert.deepEqual(await a.shape(), [["ignored", "marketing", { gclid: "g1" }]]);
    }
    await a.postOrder("capped", attrs("marketing", { cid: "capped" }));
    assert.equal(await send({ batch: [null] }, limited.json.write_key), 400);
    assert.equal(await send({ sentAt: 7, batch: [denial("capped")] }, limited.json.write_key), 429);
    assert.deepEqual(await a.shape(), [["ignored", "marketing", { gclid: "g1" }]]);
  });

  test(profile + " HTTP batch receipts match ordered input, stored events and worker effects", async ctx => {
    const t = await createTestApp({
      now: () => clock, adapters: { fake_analytics: fakeAdapter("fake_analytics", "analytics") },
      ingressGuard: { dropEventNames: new Set(["Skip Me"]), dropBotUserAgents: false, sampleRates: {} },
    });
    ctx.after(() => t.drop());
    const selected = await seedWorkspace(t, { scope: "analytics", destinations: [{ type: "fake_analytics", name: "test" }] });
    const native = await seedWorkspace(t, { slug: "native" });
    const capped = await t.call("POST", "/admin/v1/workspaces/shop/sources", {
      admin: true, body: { kind: "http", name: "small", rate_limit_per_minute: 1 },
    });
    assert.equal(capped.status, 201);
    const pixel = await t.call("POST", "/admin/v1/workspaces/shop/sources", {
      admin: true, body: { kind: "pixel", name: "mobile" },
    });
    assert.equal(pixel.status, 201);
    await t.pool.query("UPDATE sources SET name = '__archway_shopify_pixel' WHERE id = $1", [pixel.json.id]);
    const server = await startConnectionsServer({ env: {}, host: "127.0.0.1", port: 0, deps: {
      ...t.deps, collectorOrigins: ["https://allowed.example"],
      httpBatchProfiles: new Map([[selected.httpSourceId, profile], [capped.json.id, profile], [pixel.json.id, profile]]),
    } });
    ctx.after(() => server.close());
    const send = async (json: string, status: number, options: { gzip?: boolean; encoded?: Buffer<ArrayBuffer>; key?: string; path?: string; origin?: string } = {}) => {
      const payload = options.encoded ?? (options.gzip ? gzipSync(json) : Buffer.from(json));
      const res = await fetch("http://127.0.0.1:" + server.port + (options.path ?? "/v1/batch"), {
        method: "POST", redirect: "error", body: payload,
        headers: {
          "content-type": "application/json",
          authorization: "Basic " + Buffer.from((options.key ?? selected.writeKey) + ":").toString("base64"),
          ...(options.gzip ? { "content-encoding": "gzip" } : {}),
          ...(options.origin ? { origin: options.origin } : {}),
        },
      });
      const answer = await res.json() as { results: Array<{ status: string; event_id: string }>; error?: string; index?: number };
      assert.equal(res.status, status, JSON.stringify(answer).slice(0, 160));
      return answer;
    };

    const events = Array.from({ length: 101 }, (_, i) => track(i));
    const all = encode(events);
    await send(all, 401, { key: "wrong" });
    await send(all, 403, { origin: "https://other.example" });
    await send(all, 400, { key: native.writeKey, gzip: true });
    await send(encode(events.slice(0, 11)), 400, { key: pixel.json.write_key });
    await send(all, 401, { key: pixel.json.write_key, path: "/v1/b" });
    await send(JSON.stringify({ events }), 400);
    await send(encode([{ ...track("ambiguous"), event_id: "other_id" }]), 400);
    await send(all, 400, { gzip: true, encoded: Buffer.from("invalid") });
    await send(pad(all, 524_289), 413, { key: native.writeKey });
    await send(pad(all, 524_289), 413, { path: "/v1/t" });
    await send(JSON.stringify({ events, batch: [] }), 400);
    await send('{"batch":[],"b\\u0061tch":[' + JSON.stringify(track("shadow")) + ']}', 400);
    await send(encode(Array(2501).fill(null)), 400);
    assert.equal((await send(encode(Array(2500).fill(null)), 400)).results.length, 2500);
    const first = await send(encode(events.slice(0, 100)), 202);
    assert.equal(first.results.length, 100);
    assert.ok(first.results.every(r => r.status === "accepted"));
    const reply = await send(all, 202, { path: "/v1/b", gzip: true, origin: "https://allowed.example" });
    assert.deepEqual(reply.results.map(r => r.event_id), events.map(e => e.messageId));
    assert.ok(reply.results.slice(0, 100).every(r => r.status === "duplicate"));
    assert.equal(reply.results[100]!.status, "accepted");
    const mixed = await send(encode([...events.slice(0, 99), { ...track("drop"), event: "Skip Me" }, { type: "track" }, track("ok")]), 202);
    assert.deepEqual(mixed.results.slice(99).map(r => r.status), ["dropped_guardrail", "rejected", "accepted"]);
    assert.ok((await send(all, 202)).results.every(r => r.status === "duplicate"));

    for (const gzip of [false, true]) {
      const json = encode([track(String(gzip))]);
      await send(pad(json, bytes + 1), 413, { gzip });
      assert.equal((await send(pad(json, bytes), 202, { gzip })).results[0]!.status, "accepted");
    }
    const encoded = gzipSync(pad(encode([track("encoded")]), bytes), { level: 0 });
    assert.ok(encoded.length > bytes);
    await send("", 413, { gzip: true, encoded });
    const event = JSON.stringify(track("long")).replace("café", "caf\\u00e9");
    const sized = (n: number) => event.replace("label", "label" + "é".repeat(Math.floor((n - Buffer.byteLength(event)) / 2))
      + "x".repeat((n - Buffer.byteLength(event)) % 2));
    const oversized = await send('{"batch":[' + [...events.map(e => JSON.stringify(e)), JSON.stringify(track("early")), sized(32_001)].join(",") + ']}', 413);
    assert.deepEqual([oversized.error, oversized.index], ["event_too_large", 102]);
    await send('{"batch":[' + sized(32_000) + ']}', 202, { gzip: true });
    for (const first of ["alias", "identify"]) {
      const userId = "user_" + first;
      const alias = { type: "alias", userId, previousId: "prev_" + first, messageId: first + "_alias_01", timestamp: "2026-12-11T11:59:30.000Z" };
      const identify = { type: "identify", userId, messageId: first + "_identify_01", timestamp: "2026-12-11T12:00:30.000Z" };
      const pair = first === "alias" ? [alias, identify] : [identify, alias];
      const receipts = await send(encode([...events.slice(0, 99), ...pair]), 202);
      assert.deepEqual(receipts.results.slice(-2).map(r => r.event_id), pair.map(e => e.messageId));
      assert.ok((await send(encode(pair.toReversed()), 202)).results.every(r => r.status === "duplicate"));
    }
    await send(encode([track("capped")]), 202, { key: capped.json.write_key });
    await send(encode([track("refused")]), 429, { key: capped.json.write_key });
    await send(JSON.stringify({ consent: { scope: "denied" }, batch: [{ ...track("denied"), anonymousId: "opt_out" }] }), 202);
    await drain(t.deps);
    const rows = (await t.pool.query("SELECT event_id, event_name, occurred_at FROM events")).rows;
    const aliases = rows.filter(row => ["alias", "identify"].includes(row.event_name));
    assert.equal(aliases.length, 4);
    for (const row of aliases) assert.equal(row.occurred_at.getTime() - clock.getTime(), row.event_name === "alias" ? -30_000 : 30_000);
    assert.equal(rows.length, 111);
    const delivered = rows.map(r => r.event_id).filter(id => !["sdk_track_denied", "sdk_track_capped"].includes(id));
    assert.equal(delivered.length, 109);
    assert.deepEqual([...t.vendor.received.keys()].sort(), delivered.sort());
    assert.ok([...t.vendor.received.values()].every(n => n === 1));
    ctx.diagnostic(profile + " • 111 stored, 109 distinct worker effects, one withheld, one unknown consent. Retries delivered no duplicate.");
  });
}


test("native uploads on a mixed host spend no rate slot on invalid gzip or a size rejection", async ctx => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const selected = await seedWorkspace(t);
  const app = createApp({ ...t.deps, httpBatchProfiles: new Map([[selected.httpSourceId, "segment"]]) });
  for (const kind of ["http", "pixel"]) {
    const native = await t.call("POST", "/admin/v1/workspaces/shop/sources", {
      admin: true, body: { kind, name: "native-" + kind, rate_limit_per_minute: 1 },
    });
    assert.equal(native.status, 201);
    const send = async (body: string, gzip = false) => (await app.request("/v1/batch", {
      method: "POST", headers: { "x-write-key": native.json.write_key, ...(gzip ? { "content-encoding": "gzip" } : {}) }, body,
    })).status;
    assert.equal(await send("broken", true), 400);
    assert.equal(await send(pad("{}", 524_289)), 413);
    assert.equal(await send(encode([track(kind)])), 202);
    assert.equal(await send(encode([track(kind)])), 429);
  }
});
