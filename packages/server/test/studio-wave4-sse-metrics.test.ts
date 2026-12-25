import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { formatEventStreamCursor, parseEventStreamCursor } from "../src/admin/inspect.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, purchaseEvt, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("Event stream cursor parsing and formatting", () => {
  it("round-trips valid ISO|UUID cursors and rejects malformed input", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const ts = new Date("2026-12-24T22:00:00.123Z");
    const encoded = formatEventStreamCursor(ts, id.toUpperCase());
    assert.equal(encoded, `2026-12-24T22:00:00.123Z|${id}`);
    const decoded = parseEventStreamCursor(encoded);
    assert.ok(decoded);
    assert.equal(decoded.id, id);
    assert.equal(decoded.receivedAt.toISOString(), ts.toISOString());

    for (const bad of ["", "not-a-cursor", "2026-12-24T22:00:00Z|not-a-uuid", `bad-date|${id}`, `${encoded}|extra`]) {
      assert.equal(parseEventStreamCursor(bad), null, `Expected cursor to fail: ${bad}`);
    }
  });
});

describe("Wave 4 real-time SSE event stream and 24h hourly metrics", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let destId: string;

  before(async () => {
    t = await createTestApp({
      adapters: { test_sink: fakeAdapter("test_sink", "analytics") },
    });
    w = await seedWorkspace(t, { slug: "wave4-sse-ws", scope: "marketing" });
    const dRes = await t.call("POST", `/admin/v1/workspaces/${w.workspaceId}/destinations`, {
      admin: true,
      body: {
        type: "test_sink",
        name: "Wave4 Sink",
        enabled: true,
        config: {},
        consent_category: "analytics",
      },
    });
    assert.equal(dRes.status, 201);
    destId = (dRes.json as { id: string }).id;
  });

  after(async () => {
    await t.drop();
  });

  it("returns 24 hourly buckets for source metrics and destination health", async () => {
    const r1 = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: evt({ type: "page", event_name: "page_viewed", consent: { scope: "analytics" } }),
    });
    assert.equal(r1.status, 202);
    const r2 = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: purchaseEvt("ord_w4_1", { consent: { scope: "marketing" } }),
    });
    assert.equal(r2.status, 202);
    await runWorkerOnce(t.deps);

    const srcMetricsRes = await t.call(
      "GET",
      `/admin/v1/workspaces/${w.workspaceId}/sources/${w.httpSourceId}/metrics?hours=24`,
      { admin: true },
    );
    assert.equal(srcMetricsRes.status, 200);
    assert.equal(srcMetricsRes.headers.get("cache-control"), "private, no-store");
    const srcBody = srcMetricsRes.json as {
      source_id: string;
      window_hours: number;
      total_24h: number;
      hourly_24h: Array<{ hour: string; received: number; page: number; order: number }>;
    };
    assert.equal(srcBody.source_id, w.httpSourceId);
    assert.equal(srcBody.window_hours, 24);
    assert.equal(srcBody.hourly_24h.length, 24);
    assert.ok(srcBody.total_24h >= 2);
    const sumReceived = srcBody.hourly_24h.reduce((acc, b) => acc + b.received, 0);
    assert.equal(sumReceived, srcBody.total_24h);

    const missingSrc = await t.call(
      "GET",
      `/admin/v1/workspaces/${w.workspaceId}/sources/not-a-uuid/metrics`,
      { admin: true },
    );
    assert.equal(missingSrc.status, 404);

    const healthRes = await t.call(
      "GET",
      `/admin/v1/workspaces/${w.workspaceId}/destinations/${destId}/health?hours=24`,
      { admin: true },
    );
    assert.equal(healthRes.status, 200);
    const healthBody = healthRes.json as {
      counts: Record<string, number>;
      hourly_24h: Array<{ hour: string; delivered: number; failed: number; blocked_consent: number; skipped: number }>;
    };
    assert.equal(healthBody.hourly_24h.length, 24);
    const sumDelivered = healthBody.hourly_24h.reduce((acc, b) => acc + b.delivered, 0);
    assert.equal(sumDelivered, healthBody.counts.delivered ?? 0);
  });

  it("streams real-time masked events over SSE, supports cursor validation, and rejects unauthenticated requests", async () => {
    const badCursor = await t.call(
      "GET",
      `/admin/v1/workspaces/${w.workspaceId}/events/stream?after=bogus`,
      { admin: true },
    );
    assert.equal(badCursor.status, 400);

    const badSource = await t.call(
      "GET",
      `/admin/v1/workspaces/${w.workspaceId}/events/stream?source_id=not-a-uuid`,
      { admin: true },
    );
    assert.equal(badSource.status, 400);

    const unauth = await t.app.request(`/admin/v1/workspaces/${w.workspaceId}/events/stream`);
    assert.equal(unauth.status, 401);

    const ac = new AbortController();
    const res = await t.app.request(
      `/admin/v1/workspaces/${w.workspaceId}/events/stream?source_id=${w.httpSourceId}&poll_ms=250&max_seconds=5`,
      {
        headers: { Authorization: `Bearer ${t.deps.adminKey}` },
        signal: ac.signal,
      },
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.ok(res.body);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (!buffer.includes("event: ready")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    assert.ok(buffer.includes("event: ready"));

    const liveRes = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: evt({
        event_name: "live_sse_check",
        traits: { email: "stream.secret@example.com" },
        consent: { scope: "analytics" },
      }),
    });
    assert.equal(liveRes.status, 202);

    while (!buffer.includes("live_sse_check")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    ac.abort();
    await reader.cancel().catch(() => {});

    assert.ok(buffer.includes("event: event"));
    assert.ok(buffer.includes("live_sse_check"));
    assert.equal(buffer.includes("stream.secret@example.com"), false, "SSE payload must mask raw email PII");
    assert.ok(buffer.includes("s***@example.com"));
  });

  it("isolates SSE streams across workspaces and enforces per-workspace concurrent stream caps", async () => {
    const other = await seedWorkspace(t, { slug: "wave4-sse-other-ws", scope: "analytics" });

    // Start SSE stream on workspace A
    const ac = new AbortController();
    const res = await t.app.request(
      `/admin/v1/workspaces/${w.workspaceId}/events/stream?poll_ms=250&max_seconds=5`,
      {
        headers: { Authorization: `Bearer ${t.deps.adminKey}` },
        signal: ac.signal,
      },
    );
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    while (!buf.includes("event: ready")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
    }

    // Ingest an event in workspace B, then an event in workspace A
    const otherRes = await t.call("POST", "/v1/track", {
      key: other.writeKey,
      body: evt({ event_name: "cross_ws_leaked_event", consent: { scope: "analytics" } }),
    });
    assert.equal(otherRes.status, 202);

    const ownRes = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: evt({ event_name: "own_ws_marker_event", consent: { scope: "analytics" } }),
    });
    assert.equal(ownRes.status, 202);

    while (!buf.includes("own_ws_marker_event")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
    }
    ac.abort();
    await reader.cancel().catch(() => {});

    assert.ok(buf.includes("own_ws_marker_event"));
    assert.equal(buf.includes("cross_ws_leaked_event"), false, "Workspace B event must never leak into Workspace A stream");

    // Verify per-workspace concurrent stream cap (8 allowed, 9th returns 429, releasing one allows a new stream).
    const openControllers: AbortController[] = [];
    const openReaders: ReadableStreamDefaultReader<Uint8Array>[] = [];
    try {
      for (let i = 0; i < 8; i += 1) {
        const ctrl = new AbortController();
        const streamRes = await t.app.request(
          `/admin/v1/workspaces/${w.workspaceId}/events/stream?poll_ms=2000&max_seconds=30`,
          { headers: { Authorization: `Bearer ${t.deps.adminKey}` }, signal: ctrl.signal },
        );
        assert.equal(streamRes.status, 200, `Expected stream #${i + 1} to open`);
        openControllers.push(ctrl);
        const r = streamRes.body!.getReader();
        openReaders.push(r);
        await r.read(); // consume initial ready frame
      }

      const ninth = await t.app.request(
        `/admin/v1/workspaces/${w.workspaceId}/events/stream?poll_ms=2000&max_seconds=30`,
        { headers: { Authorization: `Bearer ${t.deps.adminKey}` } },
      );
      assert.equal(ninth.status, 429);
      const ninthBody = (await ninth.json()) as { error?: string };
      assert.equal(ninthBody.error, "too_many_streams");

      // Closing one stream frees a slot immediately.
      openControllers[0]!.abort();
      await openReaders[0]!.cancel().catch(() => {});

      const tenthCtrl = new AbortController();
      const tenth = await t.app.request(
        `/admin/v1/workspaces/${w.workspaceId}/events/stream?poll_ms=2000&max_seconds=30`,
        { headers: { Authorization: `Bearer ${t.deps.adminKey}` }, signal: tenthCtrl.signal },
      );
      assert.equal(tenth.status, 200);
      openControllers.push(tenthCtrl);
      openReaders.push(tenth.body!.getReader());
    } finally {
      for (const ctrl of openControllers) ctrl.abort();
      await Promise.all(openReaders.map((r) => r.cancel().catch(() => {})));
    }
  });
});
