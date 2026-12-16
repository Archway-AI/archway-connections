import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { effectiveScope, parseEvent } from "@archwayai/connections-spec";
import { ConnectionsClient, signWebhookBody, verifyWebhookSignature } from "./index.ts";
import type { ConnectionsClientError } from "./index.ts";

const FIXED_NOW = new Date("2026-12-11T16:00:00Z");

type RecordedReq = { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> };

function mockFetch(responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> } | Error>) {
  const requests: RecordedReq[] = [];
  let idx = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k.toLowerCase()] = v; });
    const raw = typeof init?.body === "string" ? init.body : "{}";
    requests.push({ url: String(input), method: init?.method ?? "GET", headers, body: JSON.parse(raw) as Record<string, unknown> });
    const next = responses[Math.min(idx++, responses.length - 1)] ?? { status: 202, body: { accepted: 1, results: [{ status: "accepted" }] } };
    if (next instanceof Error) throw next;
    return new Response(next.body !== undefined ? JSON.stringify(next.body) : "", {
      status: next.status,
      headers: { "content-type": "application/json", ...(next.headers ?? {}) },
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, requests };
}

describe("@archwayai/connections-node ConnectionsClient", () => {
  it("rejects invalid hosts, embedded credentials, and missing writeKey", () => {
    assert.throws(() => new ConnectionsClient({ host: "ftp://collect.example.com", writeKey: "wk_1" }));
    assert.throws(() => new ConnectionsClient({ host: "https://user:pass@collect.example.com", writeKey: "wk_1" }));
    assert.throws(() => new ConnectionsClient({ host: "https://collect.example.com", writeKey: "   " }));
  });

  it("batches Segment-ergonomic and Archway-native events in FIFO order with Bearer auth and trackOrder deduplication", async () => {
    const { fetch, requests } = mockFetch([
      {
        status: 202,
        body: {
          accepted: 6,
          rejected: 0,
          results: Array.from({ length: 6 }, () => ({ status: "accepted" })),
        },
      },
    ]);

    const client = new ConnectionsClient({
      host: "https://collect.example.com/",
      writeKey: "wk_secret_live_12345",
      environment: "production",
      flushAt: 20,
      flushIntervalMs: 0,
      fetch,
      now: () => FIXED_NOW,
    });

    assert.equal(client.identify({ userId: "u_1", traits: { email: "ada@example.com" }, consent: { scope: "marketing" } }).queued, true);
    assert.equal(client.track({ event: "Order Viewed", anonymous_id: "anon1", userId: "u_1", properties: { sku: "mug_1" } }).queued, true);
    assert.equal(client.page({ name: "Pricing", anonymousId: "cid_1", properties: { path: "/pricing" } }).queued, true);
    assert.equal(client.group({ groupId: "org_acme", userId: "u_1", traits: { plan: "pro" } }).queued, true);
    assert.equal(client.alias({ userId: "u_1", previousId: "cid_1" }).queued, true);
    const orderRes = client.trackOrder({
      orderId: "ord_9001",
      currency: "usd",
      total: 49.95,
      userId: "u_1",
      consent: { scope: "marketing" },
      items: [{ item_id: "mug_1", quantity: 1, price_minor: 4995 }],
    });
    assert.equal(orderRes.queued, true);
    assert.equal(orderRes.eventId, "purchase_ord_9001");

    const flushed = await client.close();
    assert.equal(flushed.batches, 1);
    assert.equal(flushed.accepted, 6);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.url, "https://collect.example.com/v1/batch");
    assert.equal(requests[0]!.headers.authorization, "Bearer wk_secret_live_12345");
    assert.equal(requests[0]!.url.includes("wk_secret"), false);

    const events = requests[0]!.body.events as Record<string, unknown>[];
    assert.equal(events.length, 6);
    assert.equal(events[0]!.type, "identify");
    assert.equal("consent" in events[1]!, false, "omitted consent must stay omitted so server source default applies");
    assert.equal(events[5]!.event_id, "purchase_ord_9001");
    assert.deepEqual((events[5]!.properties as Record<string, unknown>).value_minor, 4995);
    assert.deepEqual((events[5]!.properties as Record<string, unknown>).currency, "USD");

    assert.equal((events[1]!.identity as Record<string, unknown>).instance_id, "anon1");
    assert.equal((events[5]!.properties as Record<string, unknown>).order_total_minor, 4995);
    assert.equal((events[5]!.properties as Record<string, unknown>).revenue_minor, undefined);

    // Post-close calls refuse cleanly
    const afterClose = client.track({ event: "after_close", userId: "u_1" });
    assert.equal(afterClose.queued, false);
    if (!afterClose.queued) assert.equal(afterClose.reason, "closed");
  });

  it("snapshots per-event destination restrictions across methods and retries", async () => {
    const { fetch, requests } = mockFetch([{ status: 503 }, { status: 202, body: { accepted: 9 } }]);
    const client = new ConnectionsClient({
      host: "https://collect.example.com", writeKey: "fixture", fetch, flushIntervalMs: 0, retryBaseMs: 10,
    });
    const integrations = { All: false, Klaviyo: true };
    client.identify({ userId: "u_1", integrations });
    integrations.Klaviyo = false;
    client.track({ event: "Product Viewed", integrations: { All: false } });
    client.page({ integrations: { GA4: false } });
    client.screen({ integrations: { Meta: false } });
    client.group({ groupId: "team_1", integrations: { All: false } });
    client.alias({ previousId: "anon_1", userId: "u_1", integrations: { All: false } });
    client.consent({ scope: "denied", integrations: { All: false } });
    client.trackOrder({ orderId: "123", currency: "USD", total: 10, integrations: { "Google Ads": false } });
    client.page({});

    await client.close();
    assert.equal(requests.length, 2);
    for (const request of requests) {
      const events = request.body.events as Record<string, unknown>[];
      assert.deepEqual(events.map((event) => event.integrations), [
        { All: false, klaviyo: true }, { All: false }, { ga4: false }, { meta: false },
        { All: false }, { All: false }, { All: false }, { google_ads: false, google_ads_data_manager: false }, undefined,
      ]);
    }
  });

  it("suppresses delivery without forwarding unsupported settings even with local validation off", async () => {
    const { fetch, requests } = mockFetch([{ status: 202, body: { accepted: 1 } }]);
    const client = new ConnectionsClient({
      host: "https://collect.example.com", writeKey: "fixture", fetch, flushIntervalMs: 0, validateLocally: false,
    });
    // @ts-expect-error JavaScript callers can supply non-boolean settings.
    client.page({ integrations: { Klaviyo: { option: "private-value" } } });
    await client.close();
    const events = requests[0]!.body.events as Record<string, unknown>[];
    assert.deepEqual(events[0]!.integrations, { All: false });
    assert.doesNotMatch(JSON.stringify(requests), /private-value/);
  });

  it("retries 429/503/network faults honoring Retry-After and refuses 302 redirects without leaking writeKey", async () => {
    const errors: ConnectionsClientError[] = [];
    const { fetch, requests } = mockFetch([
      { status: 429, headers: { "retry-after": "0" }, body: { error: "rate_limited" } },
      { status: 503, body: { error: "overloaded" } },
      { status: 202, body: { accepted: 1, results: [{ status: "accepted" }] } },
    ]);

    const client = new ConnectionsClient({
      host: "https://collect.example.com",
      writeKey: "wk_retry_secret_999",
      flushAt: 10,
      flushIntervalMs: 0,
      maxRetries: 3,
      retryBaseMs: 10,
      retryMaxMs: 50,
      fetch,
      now: () => FIXED_NOW,
      random: () => 0,
      onError: (e) => errors.push(e),
    });

    client.track({ event: "checkout_started", userId: "u_1" });
    const res = await client.flush();
    assert.equal(res.accepted, 1);
    assert.equal(requests.length, 3);
    assert.equal(errors.length, 0);

    // 302 redirect must NOT retry and must report redirect_refused without leaking writeKey
    const redir = mockFetch([{ status: 302, headers: { location: "https://evil.example.com/steal" } }]);
    const redirErrors: ConnectionsClientError[] = [];
    const c2 = new ConnectionsClient({
      host: "https://collect.example.com",
      writeKey: "wk_never_leak_token",
      flushIntervalMs: 0,
      maxRetries: 3,
      fetch: redir.fetch,
      onError: (e) => redirErrors.push(e),
    });
    c2.track({ event: "signup", userId: "u_2" });
    const r2 = await c2.flush();
    assert.equal(r2.failed, 1);
    assert.equal(redir.requests.length, 1);
    assert.equal(redirErrors[0]?.code, "redirect_refused");
    assert.equal(redirErrors[0]?.message.includes("wk_never_leak_token"), false);
  });

  it("enforces bounded queue cap, local validation, chunking >100 events, and dryRun mode", async () => {
    const errors: ConnectionsClientError[] = [];
    const dryClient = new ConnectionsClient({
      host: "https://collect.example.com",
      writeKey: "",
      dryRun: true,
      maxQueueSize: 5,
      flushAt: 5,
      flushIntervalMs: 0,
      onError: (e) => errors.push(e),
    });

    // Invalid purchase (missing order_id) is rejected locally before queueing
    const bad = dryClient.track({ event: "purchase", properties: { currency: "USD" } });
    assert.equal(bad.queued, false);
    if (!bad.queued) assert.equal(bad.reason, "invalid");
    assert.equal(errors[0]?.code, "invalid_event");

    // Chunking > 100 events into <= 100-event batches
    const { fetch, requests } = mockFetch([{ status: 202, body: { accepted: 100 } }]);
    const bulkClient = new ConnectionsClient({
      host: "https://collect.example.com",
      writeKey: "wk_bulk_12345",
      flushAt: 100,
      flushIntervalMs: 0,
      maxQueueSize: 500,
      fetch,
      now: () => FIXED_NOW,
    });
    for (let i = 0; i < 125; i++) {
      bulkClient.track({ event: "ping", eventId: `evt_bulk_${String(i).padStart(4, "0")}`, userId: `u_${i}` });
    }
    const res = await bulkClient.flush();
    assert.equal(res.batches, 2);
    assert.equal(requests.length, 2);
    assert.equal((requests[0]!.body.events as unknown[]).length, 100);
    assert.equal((requests[1]!.body.events as unknown[]).length, 25);
  });

  it("re-exports signWebhookBody and verifyWebhookSignature for webhook receivers", () => {
    const body = JSON.stringify({ delivery_id: "whd_1", events: [] });
    const ts = 1797000000;
    const sig = signWebhookBody(body, "whsec_node_test_secret", ts);
    assert.deepEqual(verifyWebhookSignature(body, sig, "whsec_node_test_secret", { nowSec: ts + 5 }), { ok: true, timestampSec: ts });
    assert.equal(verifyWebhookSignature(body, sig, "whsec_wrong", { nowSec: ts + 5 }).ok, false);
  });

  it("flattens consent.purposes into canonical ConsentBlock fields across track, consent(), and defaultConsent", async () => {
    const { fetch, requests } = mockFetch([{ status: 202, body: { accepted: 3 } }]);
    const client = new ConnectionsClient({
      host: "https://collect.example.com",
      writeKey: "wk_consent_12345",
      defaultConsent: { scope: "marketing", purposes: { ad_storage: "denied", analytics_storage: "granted" } },
      flushIntervalMs: 0,
      fetch,
      now: () => FIXED_NOW,
    });

    assert.equal(client.track({ event: "page_view", userId: "u_1" }).queued, true);
    assert.equal(
      client.track({
        event: "checkout_started",
        userId: "u_1",
        consent: { scope: "marketing", purposes: { ad_storage: "denied", ad_user_data: "denied", analytics_storage: "granted" } },
      }).queued,
      true,
    );
    assert.equal(
      client.consent({
        userId: "u_1",
        scope: "marketing",
        purposes: { ad_storage: "denied", analytics_storage: "denied" },
      }).queued,
      true,
    );

    await client.flush();
    const events = requests[0]!.body.events as Record<string, unknown>[];
    assert.equal(events.length, 3);
    for (const [idx, expectedScope] of (["analytics", "analytics", "denied"] as const).entries()) {
      const parsed = parseEvent(events[idx]!);
      assert.equal(parsed.ok, true);
      if (parsed.ok) assert.equal(effectiveScope(parsed.event.consent), expectedScope);
    }
  });

  it("rejects non-serializable events (BigInt/circular) individually without dropping neighboring batch events", async () => {
    const errors: ConnectionsClientError[] = [];
    const { fetch, requests } = mockFetch([{ status: 202, body: { accepted: 2 } }]);
    const client = new ConnectionsClient({
      host: "https://collect.example.com",
      writeKey: "wk_serial_12345",
      flushAt: 10,
      flushIntervalMs: 0,
      fetch,
      now: () => FIXED_NOW,
      onError: (e) => errors.push(e),
    });

    assert.equal(client.track({ event: "good_one", userId: "u_1" }).queued, true);
    const badBigInt = client.track({ event: "bad_bigint", userId: "u_2", properties: { big: 42n } });
    assert.equal(badBigInt.queued, false);
    if (!badBigInt.queued) assert.equal(badBigInt.reason, "invalid");
    assert.equal(client.track({ event: "good_two", userId: "u_3" }).queued, true);

    const flushed = await client.flush();
    assert.equal(flushed.accepted, 2);
    assert.equal((requests[0]!.body.events as unknown[]).length, 2);
    assert.equal(errors[0]?.code, "invalid_event");
  });

  it("scrubs writeKey before truncating server error strings straddling the 64-char boundary", async () => {
    const secret = "wk_boundary_super_secret_token_999999";
    const paddedError = `${"x".repeat(52)}${secret}_tail`;
    const { fetch } = mockFetch([{ status: 400, body: { error: paddedError } }]);
    const errors: ConnectionsClientError[] = [];
    const client = new ConnectionsClient({
      host: "https://collect.example.com",
      writeKey: secret,
      flushIntervalMs: 0,
      maxRetries: 0,
      fetch,
      onError: (e) => errors.push(e),
    });
    client.track({ event: "ping", userId: "u_1" });
    await client.flush();
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.message.includes("wk_boundary"), false);
    assert.ok(errors[0]!.message.includes("[redacted]"));
  });

  it("close({ timeoutMs }) cancels an already-running background drain within its deadline", async () => {
    let aborted = false;
    const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      })) as typeof fetch;

    const client = new ConnectionsClient({
      host: "https://collect.example.com",
      writeKey: "wk_close_abort_123",
      flushAt: 1,
      flushIntervalMs: 0,
      timeoutMs: 30_000,
      maxRetries: 3,
      fetch: hangingFetch,
    });

    // Triggers background flush immediately because flushAt=1
    client.track({ event: "slow_evt", userId: "u_1" });
    const started = performance.now();
    const res = await client.close({ timeoutMs: 40 });
    const elapsed = performance.now() - started;

    assert.equal(aborted, true);
    assert.equal(res.failed, 1);
    assert.ok(elapsed < 1000, `close should abort background drain near 40ms, took ${elapsed}ms`);
  });
});

it("keeps trackOrder revenue, inclusive total and explicit compatibility value independent", async () => {
  const { fetch, requests } = mockFetch([{ status: 202, body: { accepted: 2 } }]);
  const client = new ConnectionsClient({ host: "https://collect.example.com", writeKey: "fixture", fetch, flushIntervalMs: 0 });
  const order = { orderId: "price-1", currency: "KWD", revenue: "11.252" };
  assert.equal(client.trackOrder({ ...order, total: "12.345", valueMinor: 13000 }).queued, true);
  assert.equal(client.trackOrder({ ...order, orderId: "price-2" }).queued, true);
  assert.equal(client.trackOrder({ ...order, total: "12", properties: { order_total_minor: 99 } }).queued, false);
  assert.equal(client.trackOrder({ ...order, properties: { revenue_minor: 99 } }).queued, false);
  const flushed = await client.close();
  assert.equal(flushed.accepted, 2);
  const events = requests[0]!.body.events as { properties: Record<string, unknown> }[];
  assert.deepEqual(events.map(({ properties: p }) => [p.revenue_minor, p.order_total_minor, p.value_minor]),
    [[11252, 12345, 13000], [11252, undefined, 11252]]);
});
