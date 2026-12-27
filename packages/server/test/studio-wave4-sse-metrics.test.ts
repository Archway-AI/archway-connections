import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signCrypto } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { formatEventStreamCursor, parseEventStreamCursor } from "../src/admin/inspect.ts";
import { createApp } from "../src/app.ts";
import { createConsoleOidcVerifier, createStaticOrgScopeAuthorizer, validateConsoleOidcConfig } from "../src/console-oidc.ts";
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

  it("enforces optimistic concurrency on PATCH /destinations/:id via expected_updated_at while preserving backwards compatibility", async () => {
    const createRes = await t.call("POST", `/admin/v1/workspaces/${w.workspaceId}/destinations`, {
      admin: true,
      body: {
        type: "test_sink",
        name: "OCC Guarded Sink",
        enabled: true,
        config: {},
        consent_category: "analytics",
      },
    });
    assert.equal(createRes.status, 201);
    const created = createRes.json as { id: string; updated_at: string; name: string };
    const t0 = created.updated_at;

    // Writer 1 succeeds with matching expected_updated_at and advances updated_at monotonically.
    const patch1 = await t.call("PATCH", `/admin/v1/workspaces/${w.workspaceId}/destinations/${created.id}`, {
      admin: true,
      body: { name: "OCC Writer 1", expected_updated_at: t0 },
    });
    assert.equal(patch1.status, 200);
    const after1 = patch1.json as { name: string; updated_at: string };
    assert.equal(after1.name, "OCC Writer 1");
    assert.ok(Date.parse(after1.updated_at) > Date.parse(t0), "updated_at must advance strictly on PATCH");

    // Writer 2 with stale t0 is rejected with 409 destination_conflict and does not overwrite Writer 1.
    const stalePatch = await t.call("PATCH", `/admin/v1/workspaces/${w.workspaceId}/destinations/${created.id}`, {
      admin: true,
      body: { name: "OCC Stale Overwrite", expected_updated_at: t0 },
    });
    assert.equal(stalePatch.status, 409);
    const conflictBody = stalePatch.json as { error: string; current_updated_at: string };
    assert.equal(conflictBody.error, "destination_conflict");
    assert.equal(conflictBody.current_updated_at, after1.updated_at);

    // Retrying with the latest updated_at succeeds.
    const retryPatch = await t.call("PATCH", `/admin/v1/workspaces/${w.workspaceId}/destinations/${created.id}`, {
      admin: true,
      body: { name: "OCC Writer 2 Reloaded", expected_updated_at: after1.updated_at },
    });
    assert.equal(retryPatch.status, 200);
    assert.equal((retryPatch.json as { name: string }).name, "OCC Writer 2 Reloaded");

    // Omitting expected_updated_at remains backwards-compatible for non-Studio API callers.
    const legacyPatch = await t.call("PATCH", `/admin/v1/workspaces/${w.workspaceId}/destinations/${created.id}`, {
      admin: true,
      body: { name: "OCC Legacy Caller" },
    });
    assert.equal(legacyPatch.status, 200);
    assert.equal((legacyPatch.json as { name: string }).name, "OCC Legacy Caller");
  });

  it("enforces real RS256 Console OIDC auth, RBAC, and RLS across PG18 metrics, SSE, and destination OCC mutations", async () => {
    const other = await seedWorkspace(t, { slug: "wave4-oidc-other-ws", scope: "analytics" });
    const storeId = "11111111-1111-4111-8111-111111111111";
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pubJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    const kid = "pg18-oidc-kid";
    const issuer = "https://console.example.com";
    const audience = "https://studio.example.com";

    const parsed = validateConsoleOidcConfig(
      {
        CONSOLE_OIDC_ISSUER: issuer,
        CONSOLE_OIDC_AUDIENCE: audience,
        CONSOLE_OIDC_CLIENT_ID: "connections-studio",
        CONSOLE_STORE_BINDINGS_JSON: JSON.stringify([{ orgId: "org_fieldwork", storeId, tenantId: w.workspaceId }]),
        CONSOLE_ORG_GRANTS_JSON: JSON.stringify({ org_fieldwork: [w.workspaceId] }),
      },
      { storeScope: "optional" },
    );
    assert.equal(parsed.ok, true);
    if (!parsed.ok) throw new Error("Failed to build PG18 OIDC config");

    const verifier = createConsoleOidcVerifier(parsed.config, {
      jwks: { keys: [{ ...pubJwk, kid, use: "sig", alg: "RS256" }] },
      authorizeOrgScope: createStaticOrgScopeAuthorizer(parsed.config.orgGrants!),
    });

    const oidcApp = createApp({
      ...t.deps,
      adminKey: undefined,
      reportKey: undefined,
      consoleOidcVerifier: verifier,
    });

    const signJwt = (claims: Record<string, unknown>) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
      const header = enc({ alg: "RS256", typ: "at+jwt", kid });
      const payload = enc({
        iss: issuer,
        aud: audience,
        sub: "usr_pg18_oidc",
        client_id: "connections-studio",
        actor_kind: "person",
        org_id: "org_fieldwork",
        org_role: "owner",
        store_id: storeId,
        iat: nowSec - 10,
        exp: nowSec + 300,
        ...claims,
      });
      const sig = signCrypto("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url");
      return `${header}.${payload}.${sig}`;
    };

    const operatorJwt = signJwt({ org_role: "owner" });
    const viewerJwt = signJwt({ org_role: "member" });
    const forgedJwt = `${operatorJwt.slice(0, -4)}AAAA`;

    // 1. Operator reads real PG18 24h source metrics (200)
    const mRes = await oidcApp.request(
      `/admin/v1/workspaces/${w.workspaceId}/sources/${w.httpSourceId}/metrics?hours=24`,
      { headers: { Authorization: `Bearer ${operatorJwt}` } },
    );
    assert.equal(mRes.status, 200);
    const mBody = (await mRes.json()) as { source_id: string; hourly_24h: unknown[] };
    assert.equal(mBody.source_id, w.httpSourceId);
    assert.equal(mBody.hourly_24h.length, 24);

    // 2. Operator streams real PG18 masked SSE events (200)
    const ac = new AbortController();
    const sseRes = await oidcApp.request(
      `/admin/v1/workspaces/${w.workspaceId}/events/stream?source_id=${w.httpSourceId}&poll_ms=250&max_seconds=5`,
      { headers: { Authorization: `Bearer ${operatorJwt}` }, signal: ac.signal },
    );
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    while (!sseBuf.includes("event: ready")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      sseBuf += decoder.decode(chunk.value, { stream: true });
    }
    const ingestRes = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: evt({ event_name: "pg18_oidc_sse_live", traits: { email: "oidc.secret@example.com" }, consent: { scope: "analytics" } }),
    });
    assert.equal(ingestRes.status, 202);
    while (!sseBuf.includes("pg18_oidc_sse_live")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      sseBuf += decoder.decode(chunk.value, { stream: true });
    }
    ac.abort();
    await reader.cancel().catch(() => {});
    assert.equal(sseBuf.includes("oidc.secret@example.com"), false);
    assert.ok(sseBuf.includes("o***@example.com"));

    // 3. Viewer can read metrics (200) but cannot PATCH destination (403)
    const viewerRead = await oidcApp.request(
      `/admin/v1/workspaces/${w.workspaceId}/sources/${w.httpSourceId}/metrics?hours=24`,
      { headers: { Authorization: `Bearer ${viewerJwt}` } },
    );
    assert.equal(viewerRead.status, 200);
    const viewerWrite = await oidcApp.request(
      `/admin/v1/workspaces/${w.workspaceId}/destinations/${destId}`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${viewerJwt}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Viewer Blocked" }),
      },
    );
    assert.equal(viewerWrite.status, 403);

    // 4. Cross-workspace access rejected with 403 on metrics and SSE, forged token rejected with 401
    const crossMetrics = await oidcApp.request(
      `/admin/v1/workspaces/${other.workspaceId}/sources/${other.httpSourceId}/metrics`,
      { headers: { Authorization: `Bearer ${operatorJwt}` } },
    );
    assert.equal(crossMetrics.status, 403);
    const crossSse = await oidcApp.request(
      `/admin/v1/workspaces/${other.workspaceId}/events/stream`,
      { headers: { Authorization: `Bearer ${operatorJwt}` } },
    );
    assert.equal(crossSse.status, 403);
    const forgedRes = await oidcApp.request(
      `/admin/v1/workspaces/${w.workspaceId}/sources/${w.httpSourceId}/metrics`,
      { headers: { Authorization: `Bearer ${forgedJwt}` } },
    );
    assert.equal(forgedRes.status, 401);
  });
});

it("the debugger ties an attempt to its exact source row when message IDs repeat", async ctx => {
  const t = await createTestApp({ adapters: { fake_analytics: fakeAdapter("fake_analytics", "analytics") } });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "trace-shop", scope: "analytics",
    destinations: [{ name: "orders", type: "fake_analytics" }] });
  const other = await seedWorkspace(t, { slug: "separate-shop" });
  const base = "/admin/v1/workspaces/" + w.slug;
  const source = await t.call("POST", base + "/sources", { admin: true, body: { kind: "http", name: "Second" } });
  assert.equal(source.status, 201);
  const eventId = "same_message_9000";
  for (const key of [w.writeKey, source.json.write_key]) {
    const response = await t.call("POST", "/v1/track", { key, body: evt({ event_id: eventId, consent: { scope: "analytics" } }) });
    assert.equal(response.status, 202);
  }
  await runWorkerOnce(t.deps);
  const inspect = async (id: string, ws = w.slug) =>
    t.call("GET", "/admin/v1/workspaces/" + ws + "/log?event_id=" + eventId + "&event_row_id=" + id, { admin: true });
  const records = await t.call("GET", base + "/events", { admin: true });
  assert.equal(records.json.length, 2);
  const routed = records.json.find((r: { source_id: string }) => r.source_id === w.httpSourceId);
  const second = records.json.find((r: { source_id: string }) => r.source_id === source.json.id);
  const log = (await inspect(routed.id)).json;
  assert.equal(log.entries.length, 1);
  assert.deepEqual(log.deliveries, routed.deliveries);
  assert.deepEqual((await inspect(routed.id, other.slug)).json.deliveries, []);
  assert.deepEqual((await inspect(second.id)).json.entries, []);
  assert.deepEqual((await inspect(routed.id, other.slug)).json.entries, []);
  assert.equal((await inspect("bad")).status, 400);
  assert.equal((await inspect("")).status, 400);
  assert.equal(routed.consent_stated, true);
  assert.equal(routed.payload.protocol_version, "archway.event.v1");
});
