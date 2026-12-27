import assert from "node:assert/strict";
import { it } from "node:test";
import { BatchBody, parseEvent } from "@archwayai/connections-spec";
import { createPixelCollector } from "./index.ts";
import type { ConsentScope } from "./index.ts";

const identity = { instance_id: "shop-instance", session_id: "session-111", user_id: "shopper-01" };
const consent = (consent_scope: ConsentScope) => ({ consent_scope });
const sent_at = "2026-12-11T00:00:00.000Z";
const event = (scope: ConsentScope) => ({ identity, event_id: "example-event", consent: consent(scope) });

it("requires a first-party path and respects capture and dispatch consent without promoting held events", () => {
  const writeKey = "test-key";
  assert.throws(() => createPixelCollector({ writeKey, collector: "//elsewhere.example/v1/batch" }));
  const { encode } = createPixelCollector({ writeKey });
  const events = [event("unknown"), event("denied"), event("analytics"), event("marketing")];
  assert.equal(encode({ consent: consent("denied"), events, sent_at }), null);
  assert.equal(encode({ consent: consent("unknown"), events, sent_at }), null);
  const analytics = encode({ consent: consent("analytics"), events, sent_at });
  assert.deepEqual(analytics?.events, [event("analytics")]);
  const marketing = encode({ consent: consent("marketing"), events, sent_at });
  assert.equal(marketing?.writeKey, writeKey);
  assert.deepEqual(BatchBody.parse(marketing).events, events.slice(2));
});

it("withdraws only a previous subject, retries an unconfirmed update and omits the session and traits", async () => {
  const calls: RequestInit[] = [];
  const bridge = createPixelCollector({
    writeKey: "test-key",
    fetch: async (path, init) => {
      assert.equal(path, "/collect/v1/batch");
      calls.push(init!);
      return Response.json({ results: [{ status: calls.length === 1 ? "rejected" : "duplicate" }] }, { status: 202 });
    },
  });
  await bridge.withdraw();
  assert.equal(calls.length, 0);
  bridge.encode({ consent: consent("marketing"), events: [event("marketing")], sent_at });
  await assert.rejects(bridge.withdraw(), /did not confirm/);
  await bridge.withdraw();
  await bridge.withdraw();
  assert.equal(calls.length, 2);
  const request = calls.at(-1)!;
  assert.equal(request.credentials, "omit");
  assert.equal(request.body, calls[0]?.body);
  const raw = BatchBody.parse(JSON.parse(String(request.body))).events[0];
  const result = parseEvent(raw);
  assert.ok(result.ok);
  assert.equal(result.event.consent.scope, "denied");
  assert.equal(result.event.event_name, "consent_updated");
  assert.equal(result.event.identity.user_id, identity.user_id);
  assert.equal(result.event.identity.session_id, null);
  assert.deepEqual(result.event.traits, {});
});

function store() {
  const rows = new Map<string, string>();
  return {
    rows,
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => rows.set(key, value),
    removeItem: (key: string) => rows.delete(key),
  };
}

const batch = { consent: consent("marketing"), events: [event("marketing")], sent_at };
const accepted = () => Response.json({ results: [{ status: "accepted" }] }, { status: 202 });

it("restores only the permitted subject for this source and retries a lost withdrawal receipt across navigation", async () => {
  const withdrawalStore = store();
  const calls: string[] = [];
  const options = {
    writeKey: "test-key", withdrawalStore,
    fetch: async (_: unknown, init?: RequestInit) => {
      calls.push(String(init?.body));
      if (calls.length === 1) throw new Error("offline");
      return Response.json({ results: [{ status: "duplicate" }] }, { status: 202 });
    },
  };
  const encoded = createPixelCollector(options);
  encoded.encode({ ...batch, consent: consent("unknown") });
  assert.equal(withdrawalStore.rows.size, 0);
  encoded.encode(batch);
  assert.equal(withdrawalStore.rows.size, 1);
  await createPixelCollector(options).retryWithdrawal();
  await createPixelCollector({ ...options, writeKey: "other" }).withdraw();
  await createPixelCollector({ ...options, collector: "/other/v1/batch" }).withdraw();
  assert.equal(calls.length, 0);
  await assert.rejects(createPixelCollector(options).withdraw(), /offline/);
  const saved = [...withdrawalStore.rows.values()][0]!;
  assert.doesNotMatch(saved, /session-111|example-event|test-key|collect|traits|consent_updated/);
  const reloaded = createPixelCollector(options);
  assert.equal(reloaded.encode(batch), null);
  await reloaded.retryWithdrawal();
  assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1]);
  assert.deepEqual(JSON.parse(calls[0]!).events[0].identity, { instance_id: "shop-instance", user_id: "shopper-01" });
  assert.equal(withdrawalStore.rows.size, 0);
  await reloaded.retryWithdrawal();
  await createPixelCollector(options).withdraw();
  assert.equal(calls.length, 2);
  assert.ok(reloaded.encode(batch));
});

it("keeps the user only for withdrawal on the same identified instance, never on anonymous tracking", async () => {
  const current = identity.instance_id;
  for (const [instance_id, user_id, expected] of [
    [current, null, identity.user_id],
    ["changed-instance", null, null],
    [current, "other-user", "other-user"],
    [current, "x".repeat(129), null],
    [null, null, null],
  ] as const) {
    const withdrawals: unknown[] = [];
    const options = {
      writeKey: "test-key", withdrawalStore: store(),
      fetch: async (_: unknown, init?: RequestInit) => {
        withdrawals.push(JSON.parse(String(init?.body)).events[0].identity);
        return accepted();
      },
    };
    const first = createPixelCollector(options);
    first.encode(batch);
    await first.withdraw("analytics");
    const onReload = createPixelCollector(options);
    const changed = { ...event("analytics"), identity: { instance_id, user_id } };
    const before = structuredClone(changed);
    const out = onReload.encode({ ...batch, consent: consent("analytics"), events: [changed] });
    assert.deepEqual(out?.events, [before]);
    await createPixelCollector(options).withdraw();
    assert.deepEqual(withdrawals.slice(1), instance_id ? [{ instance_id, user_id: expected }] : []);
  }
});

it("retries only the original pending downgrade before a fresh grant", async () => {
  const updates: string[] = [];
  const options = {
    writeKey: "test-key", withdrawalStore: store(),
    fetch: async (_: unknown, init?: RequestInit) => {
      updates.push(String(init?.body));
      return updates.length === 1 ? new Response(null, { status: 503 }) : accepted();
    },
  };
  const initial = createPixelCollector(options);
  initial.encode(batch);
  await assert.rejects(initial.withdraw("analytics"), /declined/);
  const reloaded = createPixelCollector(options);
  assert.equal(reloaded.encode(batch), null);
  await reloaded.retryWithdrawal();
  await reloaded.retryWithdrawal();
  assert.equal(updates.length, 2);
  assert.equal(updates[0], updates[1]);
  assert.ok(reloaded.encode(batch));
});

it("keeps an analytics subject for a subsequent full opt-out and ignores stale acknowledgements", async () => {
  const withdrawalStore = store();
  const late = Promise.withResolvers<Response>();
  const scopes: string[] = [];
  const options = {
    writeKey: "test-key", withdrawalStore,
    fetch: async (_: unknown, init?: RequestInit) => {
      scopes.push(JSON.parse(String(init?.body)).events[0].consent.scope);
      if (scopes.length === 2) return late.promise;
      if (scopes.length === 3) return new Response(null, { status: 503 });
      return accepted();
    },
  };
  const first = createPixelCollector(options);
  first.encode(batch);
  await first.withdraw("analytics");
  assert.equal(withdrawalStore.rows.size, 1);
  const pending = createPixelCollector(options).withdraw("analytics");
  await assert.rejects(createPixelCollector(options).withdraw("denied"), /declined/);
  late.resolve(accepted());
  await pending;
  await createPixelCollector(options).withdraw("unknown");
  assert.deepEqual(scopes, ["analytics", "analytics", "denied", "denied"]);
  assert.equal(withdrawalStore.rows.size, 0);
});

it("does not forward malformed persisted data or trust a mismatched receipt", async () => {
  const withdrawalStore = store();
  let calls = 0;
  const options = {
    writeKey: "test-key", withdrawalStore,
    fetch: async () => {
      calls++;
      return Response.json({ results: [{ status: "accepted", event_id: "another-event" }] }, { status: 202 });
    },
  };
  const bridge = createPixelCollector(options);
  bridge.encode(batch);
  await assert.rejects(bridge.withdraw(), /did not confirm/);
  const [key, value] = [...withdrawalStore.rows.entries()][0]!;
  for (const bad of ["{", "{}", value.replace('"denied"', '"marketing"'), value.replace('"shopper-01"', '[]')]) {
    withdrawalStore.setItem(key, bad);
    await createPixelCollector(options).withdraw();
  }
  assert.equal(calls, 1);
});

it("can still withdraw on the same page when the browser denies storage", async () => {
  const blocked = () => { throw new Error("Storage blocked"); };
  let calls = 0;
  const bridge = createPixelCollector({
    writeKey: "test-key", withdrawalStore: { getItem: blocked, setItem: blocked, removeItem: blocked },
    fetch: async () => { calls++; return accepted(); },
  });
  bridge.encode(batch);
  await bridge.withdraw("unknown");
  await bridge.withdraw();
  assert.equal(calls, 1);
});
