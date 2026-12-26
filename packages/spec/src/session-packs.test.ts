import { strict as assert } from "node:assert";
import { test } from "node:test";
import { qualifyEventSession } from "./session-packs.ts";
import type { SessionPack } from "./session-packs.ts";

const fixtures: [SessionPack, string[], Record<string, unknown>][] = [
  ["commerce", ["checkout_started", "purchase"], { checkout_id: "c1", order_id: "o1", currency: "USD", value_minor: 2500 }],
  ["saas", ["sign_up", "subscription_created"], { account_id: "a1", subscription_id: "s1" }],
  ["mobile", ["application_opened", "screen_view"], { app_id: "app1", name: "Home" }],
  ["video", ["video_started", "video_progress", "video_completed"], { video_id: "v1", percent: 75 }],
  ["messaging", ["message_sent", "message_delivered", "message_opened"], { channel: "email", message_id: "m1" }],
  ["ai", ["ai_generation_started", "ai_generation_completed"], {
    request_id: "req-1", model: "test-v1", input_tokens: 67, output_tokens: 12, currency: "USD", cost_micros: 800,
    prompt: "PRIVATE", response: { text: "PRIVATE" },
  }],
];

for (const [pack, names, fields] of fixtures) {
  test(pack + " session v1 qualifies only a single ordered, consented object lifecycle", () => {
    const rows = names.map((event_name, index) => ({
      event_name, event_id: "replay_000" + index, source: pack === "mobile" ? "ios" : "server",
      occurred_at: new Date(1000 * index).toISOString(), identity: { session_id: "session-1" },
      consent: { scope: "analytics" }, properties: fields,
    }));
    const report = qualifyEventSession(pack, rows);
    assert.equal(report.count, names.length);
    assert.equal(report.duration_ms, 1000 * (names.length - 1));
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE|session-1/);
    assert.throws(() => qualifyEventSession(pack, rows.toReversed()));
    const replace = (values: object) => qualifyEventSession(pack, [...rows.slice(0,-1), { ...rows.at(-1), ...values }]);
    assert.throws(() => replace({ event_id: rows[0]!.event_id }));
    assert.throws(() => replace({ consent: { scope: "denied" } }));
    assert.throws(() => replace({ identity: { session_id: "another" } }));
    assert.throws(() => replace({ properties: Object.fromEntries(Object.entries(fields).map(([k,v]) => [k, k.endsWith("_id") ? "unrelated" : v])) }));
    if (pack === "ai") {
      assert.deepEqual("usage" in report && report.usage, { input_tokens: 67, output_tokens: 12, total_tokens: 79, currency: "USD", cost_micros: 800 });
      for (const bad of [{ model: "other" }, { input_tokens: -1 }, { output_tokens: 0.3 }, { cost_micros: -1 }, { input_tokens: Number.MAX_SAFE_INTEGER }]) {
        assert.throws(() => replace({ properties: { ...fields, ...bad } }));
      }
    }
  });
}
