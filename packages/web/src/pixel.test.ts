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
