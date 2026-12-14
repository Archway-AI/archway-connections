import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConnectionsClient } from "./index.ts";

describe("Node SDK adversarial security hardening", () => {
  it("P2-5: guards NaN numeric options, rejects oversized single events, and splits large batches under 480 KiB", async () => {
    const bodies: string[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      bodies.push(body);
      const parsed = JSON.parse(body) as { events: unknown[] };
      return new Response(JSON.stringify({ accepted: parsed.events.length, rejected: 0 }), { status: 202 });
    }) as typeof fetch;

    const client = new ConnectionsClient({
      host: "https://collect.example.com",
      writeKey: "wk_test_key_1234567890",
      flushAt: Number.NaN,
      flushIntervalMs: Number.NaN,
      timeoutMs: Number.NaN,
      maxRetries: Number.NaN,
      fetch: fetchImpl,
      validateLocally: false,
    });

    // Oversized single event (>480 KiB) rejected cleanly at enqueue
    const tooBig = client.track({
      event: "custom_big",
      userId: "u1",
      properties: { blob: "x".repeat(490 * 1024) },
    });
    assert.equal(tooBig.queued, false);
    assert.equal(tooBig.reason, "invalid");

    // Three 200 KiB events split into 2 batches (each <= 480 KiB) instead of triggering HTTP 413
    for (let i = 0; i < 3; i++) {
      const r = client.track({
        event: "custom_medium",
        userId: `u_${i}`,
        properties: { blob: "a".repeat(200 * 1024) },
      });
      assert.equal(r.queued, true);
    }

    const res = await client.close();
    assert.equal(res.accepted, 3);
    assert.equal(bodies.length, 2, `expected 2 byte-bounded batches, got ${bodies.length}`);
    for (const b of bodies) {
      assert.ok(Buffer.byteLength(b, "utf8") <= 480 * 1024);
    }
  });
});
