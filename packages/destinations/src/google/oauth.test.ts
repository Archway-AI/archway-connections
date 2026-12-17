import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EventEnvelope } from "@archwayai/connections-spec";
import type { MappedItem } from "@archwayai/connections-sdk";
import { accessToken, invalidateAccessToken } from "./oauth.ts";
import { googleAdsAdapter } from "../google-ads/index.ts";
import { googleAdsDataManagerAdapter } from "../google-ads-data-manager/index.ts";

const CREDS_A = { client_id: "cid-a", client_secret: "csec-a-secret", refresh_token: "1//ref-a-secret" };
const CREDS_B = { client_id: "cid-b", client_secret: "csec-b-secret", refresh_token: "1//ref-b-secret" };

describe("Google OAuth accessToken cache", () => {
  it("reuses a valid token for the same credentials on a shared fetch, isolates separate credentials and fetch instances, and refreshes on expiry", async () => {
    let calls = 0;
    const sharedFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls++;
      const form = new URLSearchParams(String(init?.body ?? ""));
      return new Response(
        JSON.stringify({ access_token: `ya29.tok-${form.get("client_id")}-${calls}`, expires_in: 3600, token_type: "Bearer" }),
        { status: 200 },
      );
    }) as typeof fetch;

    const t0 = new Date("2026-12-17T12:00:00Z");
    const first = await accessToken({ credentials: CREDS_A, fetch: sharedFetch, now: t0 });
    assert.equal(first.token, "ya29.tok-cid-a-1");
    assert.equal(first.cached, false);
    assert.equal(calls, 1);

    // 10 subsequent calls within TTL hit cache without calling OAuth endpoint.
    for (let i = 0; i < 10; i++) {
      const hit = await accessToken({ credentials: CREDS_A, fetch: sharedFetch, now: new Date(t0.getTime() + 1_000_000) });
      assert.equal(hit.token, "ya29.tok-cid-a-1");
      assert.equal(hit.cached, true);
      assert.equal(hit.record.request.cached, true);
      assert.ok(!JSON.stringify(hit.record).includes("ya29.tok-cid-a-1"));
    }
    assert.equal(calls, 1);

    // Different credentials on the same fetch never share cached tokens.
    const otherCreds = await accessToken({ credentials: CREDS_B, fetch: sharedFetch, now: t0 });
    assert.equal(otherCreds.token, "ya29.tok-cid-b-2");
    assert.equal(otherCreds.cached, false);
    assert.equal(calls, 2);

    // Different fetch instance gets its own isolated cache.
    let otherFetchCalls = 0;
    const otherFetch = (async () => {
      otherFetchCalls++;
      return new Response(JSON.stringify({ access_token: "ya29.other-fetch", expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;
    const isolated = await accessToken({ credentials: CREDS_A, fetch: otherFetch, now: t0 });
    assert.equal(isolated.token, "ya29.other-fetch");
    assert.equal(otherFetchCalls, 1);

    // Advancing clock past expires_in - 60s skew triggers a fresh grant.
    const afterExpiry = await accessToken({ credentials: CREDS_A, fetch: sharedFetch, now: new Date(t0.getTime() + 3_541_000) });
    assert.equal(afterExpiry.token, "ya29.tok-cid-a-3");
    assert.equal(afterExpiry.cached, false);
    assert.equal(calls, 3);

    // Short-lived tokens (<= 60s) are never cached.
    let shortCalls = 0;
    const shortFetch = (async () => {
      shortCalls++;
      return new Response(JSON.stringify({ access_token: `ya29.short-${shortCalls}`, expires_in: 60 }), { status: 200 });
    }) as typeof fetch;
    const s1 = await accessToken({ credentials: CREDS_A, fetch: shortFetch, now: t0 });
    const s2 = await accessToken({ credentials: CREDS_A, fetch: shortFetch, now: t0 });
    assert.equal(s1.token, "ya29.short-1");
    assert.equal(s2.token, "ya29.short-2");
    assert.equal(shortCalls, 2);
  });

  it("coalesces concurrent cold refreshes into one request and isolates per-caller AbortSignal", async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slowFetch = (async () => {
      calls++;
      await gate;
      return new Response(JSON.stringify({ access_token: "ya29.coalesced", expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;

    const ac = new AbortController();
    const t0 = new Date("2026-12-17T12:00:00Z");
    const p1 = accessToken({ credentials: CREDS_A, fetch: slowFetch, now: t0, signal: ac.signal });
    const p2 = accessToken({ credentials: CREDS_A, fetch: slowFetch, now: t0 });
    const p3 = accessToken({ credentials: CREDS_A, fetch: slowFetch, now: t0 });

    ac.abort();
    const r1 = await p1;
    assert.equal(r1.token, undefined);
    assert.equal(r1.error?.network, true);

    release();
    const [r2, r3] = await Promise.all([p2, p3]);
    assert.equal(calls, 1, "concurrent cold refreshes must coalesce into a single OAuth request");
    assert.equal(r2.token, "ya29.coalesced");
    assert.equal(r3.token, "ya29.coalesced");

    invalidateAccessToken({ credentials: CREDS_A, fetch: slowFetch });
  });

  it("never calls fetch for a pre-aborted signal, refuses unparseable or short string expires_in, and CAS-guards 401 invalidation", async () => {
    let calls = 0;
    const mockFetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ access_token: `ya29.cas-${calls}`, expires_in: calls === 1 ? "30" : calls === 2 ? "invalid" : 3600 }), { status: 200 });
    }) as typeof fetch;

    const ac = new AbortController();
    ac.abort();
    const aborted = await accessToken({ credentials: CREDS_A, fetch: mockFetch, signal: ac.signal });
    assert.equal(aborted.token, undefined);
    assert.equal(calls, 0, "pre-aborted signal must not issue an OAuth HTTP request");

    const t0 = new Date("2026-12-17T12:00:00Z");
    const shortStr = await accessToken({ credentials: CREDS_A, fetch: mockFetch, now: t0 });
    assert.equal(shortStr.token, "ya29.cas-1");
    const badStr = await accessToken({ credentials: CREDS_A, fetch: mockFetch, now: t0 });
    assert.equal(badStr.token, "ya29.cas-2");
    const good = await accessToken({ credentials: CREDS_A, fetch: mockFetch, now: t0 });
    assert.equal(good.token, "ya29.cas-3");
    assert.equal(calls, 3);

    // CAS invalidation with a stale token must NOT evict the freshly rotated token.
    invalidateAccessToken({ credentials: CREDS_A, fetch: mockFetch }, "ya29.stale-old");
    const reused = await accessToken({ credentials: CREDS_A, fetch: mockFetch, now: t0, forceRefresh: true, staleToken: "ya29.stale-old" });
    assert.equal(reused.token, "ya29.cas-3");
    assert.equal(reused.cached, true);
    assert.equal(calls, 3);
  });

  it("evicts a stale cached token on HTTP 401 and retries once in both Google Ads adapters without leaking either token", async () => {
    const now = new Date("2026-12-17T12:00:00Z");
    const event = EventEnvelope.parse({
      event_id: "evt_401_retry",
      event_name: "purchase",
      occurred_at: "2026-12-17T11:00:00Z",
      consent: { scope: "marketing" },
      context: { click_ids: { gclid: "gclid_401_test" } },
      properties: { order_id: "ord_401", currency: "USD", value_minor: 1000 },
    });

    // 1. googleAdsAdapter
    {
      const config = googleAdsAdapter.configSchema.parse({ customerId: "1234567890", conversionActions: { purchase: "111" } });
      const mapped = googleAdsAdapter.map(event, { config, testMode: false, now });
      assert.equal(mapped.kind, "item");
      const items: MappedItem[] = [{ eventId: event.event_id, ...mapped }];
      let oauthCalls = 0;
      let apiCalls = 0;
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("oauth2")) {
          oauthCalls++;
          return new Response(JSON.stringify({ access_token: `ya29.ads-tok-${oauthCalls}`, expires_in: 3600 }), { status: 200 });
        }
        apiCalls++;
        const authHeader = new Headers(init?.headers).get("authorization");
        // First API call succeeds and warms cache; second API call rejects stale cached token with 401; third succeeds with refreshed token.
        if (apiCalls === 2 && authHeader === "Bearer ya29.ads-tok-1") {
          return new Response(JSON.stringify({ error: { status: "UNAUTHENTICATED", message: "expired ya29.ads-tok-1" } }), { status: 401 });
        }
        return new Response(JSON.stringify({ results: [{}] }), { status: 200 });
      }) as typeof fetch;

      const warm = await googleAdsAdapter.send(items, { config, credentials: CREDS_A, testMode: false, fetch: mockFetch, now });
      assert.equal(warm.outcomes[0]?.ok, true);
      assert.equal(oauthCalls, 1);

      const retried = await googleAdsAdapter.send(items, { config, credentials: CREDS_A, testMode: false, fetch: mockFetch, now });
      assert.equal(retried.outcomes[0]?.ok, true);
      assert.equal(oauthCalls, 2, "401 on cached token must trigger exactly one refresh");
      assert.equal(apiCalls, 3, "401 on cached token must retry API request once");
      const dump = JSON.stringify(retried);
      assert.ok(!dump.includes("ya29.ads-tok-1") && !dump.includes("ya29.ads-tok-2"));
    }

    // 2. googleAdsDataManagerAdapter
    {
      const config = googleAdsDataManagerAdapter.configSchema.parse({ customerId: "1234567890", conversionActions: { purchase: "111" } });
      const mapped = googleAdsDataManagerAdapter.map(event, { config, testMode: false, now });
      assert.equal(mapped.kind, "item");
      const items: MappedItem[] = [{ eventId: event.event_id, ...mapped }];
      let oauthCalls = 0;
      let apiCalls = 0;
      const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("oauth2")) {
          oauthCalls++;
          return new Response(JSON.stringify({ access_token: `ya29.dm-tok-${oauthCalls}`, expires_in: 3600 }), { status: 200 });
        }
        apiCalls++;
        const authHeader = new Headers(init?.headers).get("authorization");
        if (apiCalls === 2 && authHeader === "Bearer ya29.dm-tok-1") {
          return new Response(JSON.stringify({ error: { code: 401, status: "UNAUTHENTICATED", message: "revoked ya29.dm-tok-1" } }), { status: 401 });
        }
        return new Response(JSON.stringify({ requestId: "req-ok" }), { status: 200 });
      }) as typeof fetch;

      const warm = await googleAdsDataManagerAdapter.send(items, { config, credentials: CREDS_B, testMode: false, fetch: mockFetch, now });
      assert.equal(warm.outcomes[0]?.ok, true);
      assert.equal(oauthCalls, 1);

      const retried = await googleAdsDataManagerAdapter.send(items, { config, credentials: CREDS_B, testMode: false, fetch: mockFetch, now });
      assert.equal(retried.outcomes[0]?.ok, true);
      assert.equal(oauthCalls, 2);
      assert.equal(apiCalls, 3);
      const dump = JSON.stringify(retried);
      assert.ok(!dump.includes("ya29.dm-tok-1") && !dump.includes("ya29.dm-tok-2"));
    }
  });
});
