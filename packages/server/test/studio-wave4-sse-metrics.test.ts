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

  it("drains >100-event bursts without stalling and never replays events older than Last-Event-ID on reconnect", async () => {
    const burstWs = await seedWorkspace(t, { slug: "wave4-sse-burst-ws", scope: "analytics" });

    // Start SSE stream before burst
    const ac = new AbortController();
    const res = await t.app.request(
      `/admin/v1/workspaces/${burstWs.workspaceId}/events/stream?poll_ms=250&max_seconds=10`,
      { headers: { Authorization: `Bearer ${t.deps.adminKey}` }, signal: ac.signal },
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

    // Ingest 125 events inside one 2-second burst (>100 page size!) via /v1/batch
    const batch1 = Array.from({ length: 65 }, (_, idx) =>
      evt({ event_id: `burst_ev_${String(idx).padStart(3, "0")}`, event_name: `burst_item_${idx}`, consent: { scope: "analytics" } }),
    );
    const batch2 = Array.from({ length: 60 }, (_, idx) =>
      evt({ event_id: `burst_ev_${String(idx + 65).padStart(3, "0")}`, event_name: `burst_item_${idx + 65}`, consent: { scope: "analytics" } }),
    );
    const b1 = await t.call("POST", "/v1/batch", { key: burstWs.writeKey, body: { events: batch1 } });
    assert.equal(b1.status, 202);
    const b2 = await t.call("POST", "/v1/batch", { key: burstWs.writeKey, body: { events: batch2 } });
    assert.equal(b2.status, 202);

    // Stream must drain all 125 events without stalling at 100
    while (!buf.includes("burst_ev_124")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
    }
    ac.abort();
    await reader.cancel().catch(() => {});

    const receivedIds = buf
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => (JSON.parse(line.slice(6)) as { event_id?: string }).event_id)
      .filter((id): id is string => typeof id === "string" && id.startsWith("burst_ev_"));
    assert.equal(receivedIds.length, 125, "Expected all 125 burst events delivered with zero duplicates");
    assert.equal(new Set(receivedIds).size, 125);

    // Capture Last-Event-ID of the 125th event and reconnect with Last-Event-ID
    const idLines = [...buf.matchAll(/^id: (.+)$/gm)].map((m) => m[1]!);
    const lastCursor = idLines.at(-1);
    assert.ok(lastCursor, "Expected Last-Event-ID cursor from burst stream");

    const reconnectAc = new AbortController();
    const reconnectRes = await t.app.request(
      `/admin/v1/workspaces/${burstWs.workspaceId}/events/stream?poll_ms=250&max_seconds=5`,
      {
        headers: {
          Authorization: `Bearer ${t.deps.adminKey}`,
          "Last-Event-ID": lastCursor,
        },
        signal: reconnectAc.signal,
      },
    );
    assert.equal(reconnectRes.status, 200);
    const r2 = reconnectRes.body!.getReader();
    let buf2 = "";
    while (!buf2.includes("event: ready")) {
      const chunk = await r2.read();
      if (chunk.done) break;
      buf2 += decoder.decode(chunk.value, { stream: true });
    }

    const postRes = await t.call("POST", "/v1/track", {
      key: burstWs.writeKey,
      body: evt({ event_id: "post_reconnect_ev", event_name: "post_reconnect", consent: { scope: "analytics" } }),
    });
    assert.equal(postRes.status, 202);

    while (!buf2.includes("post_reconnect_ev")) {
      const chunk = await r2.read();
      if (chunk.done) break;
      buf2 += decoder.decode(chunk.value, { stream: true });
    }
    reconnectAc.abort();
    await r2.cancel().catch(() => {});

    assert.ok(buf2.includes("post_reconnect_ev"));
    assert.equal(buf2.includes("burst_ev_"), false, "Reconnect with Last-Event-ID must never replay earlier burst events");
  });
});
