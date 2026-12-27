import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { after, before, beforeEach, describe, it } from "node:test";
import { eq, sql } from "drizzle-orm";
import {
  clickhouseAdapter,
  ga4Adapter,
  googleAdsAdapter,
  klaviyoAdapter,
  redactKlaviyoBody,
  metaAdapter,
  redditAdsAdapter,
  webhookAdapter,
} from "@archwayai/connections-destinations";
import { HttpCampaignsChannelActionPort } from "../src/cdp/campaigns-channel-port.ts";
import { destinationTypes, sendCohortBatch } from "../src/cdp/cohort-adapters.ts";
import { deliveries, deliveryLog, destinations } from "../src/db/schema.ts";
import { isDestinationFenced, parseShadowSinkUrl, shadowFenceFromEnv } from "../src/shadow-fence.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, fixtureCredentials, purchaseEvt, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

type SinkHit = { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> };

async function startSink() {
  const hits: SinkHit[] = [];
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString("utf8");
    hits.push({
      method: req.method ?? "",
      url: req.url ?? "",
      headers: req.headers,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
    });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

describe("shadow-fence env parsing", () => {
  it("parses CONNECTIONS_DRY_RUN_ALL, CONNECTIONS_DRY_RUN_KEEP_CLICKHOUSE, and CONNECTIONS_SHADOW_SINK_URL", () => {
    assert.deepEqual(shadowFenceFromEnv({}), { dryRunAll: false, keepClickHouse: true });
    assert.deepEqual(shadowFenceFromEnv({ CONNECTIONS_DRY_RUN_ALL: "1" }), { dryRunAll: true, keepClickHouse: true });
    assert.deepEqual(
      shadowFenceFromEnv({
        CONNECTIONS_DRY_RUN_ALL: "true",
        CONNECTIONS_DRY_RUN_KEEP_CLICKHOUSE: "0",
        CONNECTIONS_SHADOW_SINK_URL: "http://127.0.0.1:4499/",
      }),
      { dryRunAll: true, keepClickHouse: false, shadowSinkUrl: "http://127.0.0.1:4499" },
    );

    const fenceKeepCh = shadowFenceFromEnv({ CONNECTIONS_DRY_RUN_ALL: "1" });
    for (const type of ["meta", "reddit_ads", "ga4", "google_ads", "google_ads_data_manager", "klaviyo", "slack", "hubspot", "posthog", "segment", "webhook", "x_ads"]) {
      assert.equal(isDestinationFenced(type, fenceKeepCh), true, type);
    }
    assert.equal(isDestinationFenced("clickhouse", fenceKeepCh), false);
    assert.equal(isDestinationFenced("clickhouse", shadowFenceFromEnv({ CONNECTIONS_DRY_RUN_ALL: "1", CONNECTIONS_DRY_RUN_KEEP_CLICKHOUSE: "0" })), true);

    assert.equal(parseShadowSinkUrl(undefined), undefined);
    assert.equal(parseShadowSinkUrl("  "), undefined);
    for (const bad of ["not-a-url", "ftp://bad.test", "http://user:pass@127.0.0.1:4499", "https://sink.test?x=1", "https://sink.test#h"]) {
      assert.throws(() => parseShadowSinkUrl(bad), /CONNECTIONS_SHADOW_SINK_URL/, bad);
    }
  });
});

describe("CONNECTIONS_DRY_RUN_ALL delivery worker fence", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let sink: Awaited<ReturnType<typeof startSink>>;
  let prevClickHouse: string | undefined;
  let clock = new Date("2026-12-20T12:00:00Z");
  const externalFetchUrls: string[] = [];
  const clickhouseFetchUrls: string[] = [];

  const guardedFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (sink && url.startsWith(sink.baseUrl)) {
      return fetch(input, init);
    }
    if (url.startsWith("http://127.0.0.1:8123")) {
      clickhouseFetchUrls.push(url);
      return new Response("", { status: 200 });
    }
    externalFetchUrls.push(url);
    throw new Error(`FORBIDDEN external fetch escaped shadow fence: ${url}`);
  };

  before(async () => {
    prevClickHouse = process.env.CLICKHOUSE_URL;
    process.env.CLICKHOUSE_URL = "http://127.0.0.1:8123";
    sink = await startSink();
    t = await createTestApp({
      adapters: {
        meta: metaAdapter,
        reddit_ads: redditAdsAdapter,
        ga4: ga4Adapter,
        google_ads: googleAdsAdapter,
        webhook: webhookAdapter,
        klaviyo: klaviyoAdapter,
        clickhouse: clickhouseAdapter,
      },
      fetch: guardedFetch,
      now: () => clock,
      credentials: fixtureCredentials({
        CONNECTIONS_META_ACCESS_TOKEN: "EAAG_LIVE_META_TOKEN",
        CONNECTIONS_REDDIT_ADS_ACCESS_TOKEN: "REDDIT_LIVE_TOKEN",
        CONNECTIONS_GA4_API_SECRET: "GA4_LIVE_SECRET",
        CONNECTIONS_GOOGLE_ADS_CLIENT_ID: "gads_cid",
        CONNECTIONS_GOOGLE_ADS_CLIENT_SECRET: "gads_secret",
        CONNECTIONS_GOOGLE_ADS_REFRESH_TOKEN: "gads_refresh",
        CONNECTIONS_WEBHOOK_SIGNING_SECRET: "whsec_live_secret",
        CONNECTIONS_KLAVIYO_API_KEY: "pk_live_klaviyo",
        CONNECTIONS_CLICKHOUSE_USER: "default",
        CONNECTIONS_CLICKHOUSE_PASSWORD: "dev",
      }),
    });
    w = await seedWorkspace(t, {
      scope: "marketing",
      destinations: [
        { type: "meta", name: "meta_live", config: { pixelId: "1234567890", testEventCode: "TEST999" } },
        { type: "reddit_ads", name: "reddit_live", config: { pixelId: "a2_pixel123", testId: "rdt_test_1" } },
        { type: "ga4", name: "ga4_live", config: { measurementId: "G-SHADOW123" } },
        { type: "google_ads", name: "gads_live", config: { customerId: "1234567890", conversionActions: { purchase: "987654" } } },
        { type: "webhook", name: "webhook_live", config: { url: "https://merchant.example.com/hook" } },
        { type: "clickhouse", name: "ch_local", config: { url: "http://127.0.0.1:8123", database: "connections", table: "events" } },
      ],
    });
  });

  after(async () => {
    if (prevClickHouse === undefined) delete process.env.CLICKHOUSE_URL;
    else process.env.CLICKHOUSE_URL = prevClickHouse;
    await t.drop();
    await sink.close();
  });

  beforeEach(async () => {
    externalFetchUrls.length = 0;
    clickhouseFetchUrls.length = 0;
    sink.hits.length = 0;
    clock = new Date("2026-12-20T12:00:00Z");
    await t.db.execute(sql`truncate delivery_log, deliveries, events restart identity cascade`);
    await t.db.execute(sql`delete from rate_buckets`);
    await t.db.execute(sql`delete from destination_runtime`);
    await t.db.update(destinations).set({ enabled: true, pausedReason: null, pausedAt: null, needsReauthAt: null });
  });

  async function ingestPurchase(orderId: string) {
    const r = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: purchaseEvt(orderId, {
        occurred_at: clock.toISOString(),
        traits: { email: "buyer@magicstory.example", phone: "+14165550199" },
        context: {
          ip: "198.51.100.7",
          user_agent: "Mozilla/5.0 ShadowTest",
          page_url: "https://magicstory.example/checkout/thanks?fbclid=fb.click.1&rdt_cid=rdt.click.1",
          click_ids: { ga: "GA1.1.123456789.1700000000", gclid: "gclid_shadow_1", fbp: "fb.1.1700000000.99999" },
        },
        consent: { scope: "marketing", ad_storage: "granted", analytics_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" },
      }),
    });
    assert.equal(r.status, 202, r.text);
    assert.equal(r.json.results[0].status, "accepted", r.text);
  }

  for (const testMode of [false, true]) {
    it(`makes 0 external HTTP calls to Meta/Reddit/GA4/Google Ads/webhook with testMode=${String(testMode)}, keeps ClickHouse, and routes summaries to CONNECTIONS_SHADOW_SINK_URL`, async () => {
      await t.db.update(destinations).set({ testMode }).where(eq(destinations.workspaceId, w.workspaceId));
      // Keep ClickHouse out of testMode so we prove ClickHouse writes still pass through when keepClickHouse=true.
      await t.db.update(destinations).set({ testMode: false }).where(eq(destinations.id, w.dests.ch_local!));

      await ingestPurchase(`ord_${testMode ? "test" : "live"}`);
      const fencedDeps = {
        ...t.deps,
        shadowFence: shadowFenceFromEnv({
          CONNECTIONS_DRY_RUN_ALL: "1",
          CONNECTIONS_SHADOW_SINK_URL: sink.baseUrl,
        }),
      };
      const res = await runWorkerOnce(fencedDeps);

      assert.equal(externalFetchUrls.length, 0, `unexpected external fetch: ${externalFetchUrls.join(", ")}`);
      assert.equal(res.delivered, 6);
      assert.equal(res.retried, 0);
      assert.equal(res.dropped, 0);
      assert.equal(res.dead, 0);
      assert.equal(clickhouseFetchUrls.length, 1, "local ClickHouse write should still run by default");

      // All 5 external destinations landed on the shadow sink and nowhere else.
      const sinkPaths = sink.hits.map((h) => h.url).sort();
      assert.deepEqual(sinkPaths, [
        "/webhook/connections/ga4",
        "/webhook/connections/google_ads",
        "/webhook/connections/meta",
        "/webhook/connections/reddit_ads",
        "/webhook/connections/webhook",
      ]);
      for (const hit of sink.hits) {
        assert.equal(hit.method, "POST");
        assert.equal(hit.headers["x-archway-shadow-mode"], "1");
        assert.equal(hit.body.shadow_mode, true);
        assert.equal(hit.body.source, "worker");
        assert.equal(hit.body.batch_size, 1);
        const raw = JSON.stringify(hit.body);
        assert.ok(!raw.includes("EAAG_LIVE_META_TOKEN"));
        assert.ok(!raw.includes("GA4_LIVE_SECRET"));
        assert.ok(!raw.includes("REDDIT_LIVE_TOKEN"));
        assert.ok(!raw.includes("buyer@magicstory.example"), "shadow summary must not leak raw email");
      }

      // Verify delivery_log recorded outcome='dry_run' for fenced destinations and status='delivered' in deliveries.
      // Fenced destinations must NOT write send_started_at, while unfenced ClickHouse writes send_started_at.
      const rows = await t.db.select().from(deliveries);
      assert.equal(rows.length, 6);
      assert.ok(rows.every((r) => r.status === "delivered"));
      const fencedRows = rows.filter((r) => r.destinationId !== w.dests.ch_local);
      assert.equal(fencedRows.length, 5);
      assert.ok(fencedRows.every((r) => r.sendStartedAt === null), "fenced shadow deliveries must not write send_started_at");
      const chRow = rows.find((r) => r.destinationId === w.dests.ch_local);
      assert.ok(chRow?.sendStartedAt instanceof Date, "unfenced ClickHouse delivery should record send_started_at");
      const logs = await t.db.select().from(deliveryLog);
      const externalLogs = logs.filter((l) => l.destinationId !== w.dests.ch_local);
      assert.equal(externalLogs.length, 5);
      assert.ok(externalLogs.every((l) => l.outcome === "dry_run"));
    });
  }

  it("interrupted shadow-fenced wave leaves send_started_at null so a reclaimed non-idempotent delivery succeeds instead of recording maybe_delivered", async () => {
    // Enable only webhook_live so we exercise a non-idempotent adapter cleanly.
    await t.db.update(destinations).set({ enabled: false }).where(eq(destinations.workspaceId, w.workspaceId));
    await t.db.update(destinations).set({ enabled: true, testMode: false }).where(eq(destinations.id, w.dests.webhook_live!));
    await ingestPurchase("ord_interrupted_shadow");

    let liveWebhookSends = 0;
    const nonIdempotentWebhook = {
      ...webhookAdapter,
      idempotent: () => false,
      send: async (items: unknown[]) => {
        liveWebhookSends += items.length;
        return {
          http: [{ method: "POST", url: "https://merchant.example.com/hook", status: 200, durationMs: 1, request: { items: items.length } }],
          outcomes: items.map(() => ({ ok: true as const })),
        };
      },
    };

    // Simulate a worker crash mid-shadow-wave right after markSending (before finish writes).
    let shadowObservedSendStartedAt: Date | null | undefined;
    const crashingShadowFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(sink.baseUrl)) {
        const [inFlight] = await t.db.select().from(deliveries).where(eq(deliveries.destinationId, w.dests.webhook_live!));
        shadowObservedSendStartedAt = inFlight?.sendStartedAt;
        // Abort the worker by throwing an error inside a DB wrapper on finish after the shadow sink responds.
        return fetch(input, init);
      }
      throw new Error(`FORBIDDEN external fetch escaped shadow fence: ${url}`);
    };

    // Fail DB writes after the shadow sink responds to simulate a hard worker crash mid-shadow-wave before finish commits.
    const crashingDb = new Proxy(t.deps.db, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return async (...args: Parameters<typeof target.execute>) => {
            if (shadowObservedSendStartedAt !== undefined) {
              throw new Error("simulated worker crash during shadow wave");
            }
            return target.execute(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await assert.rejects(
      runWorkerOnce({
        ...t.deps,
        db: crashingDb,
        adapters: { ...t.deps.adapters, webhook: nonIdempotentWebhook },
        fetch: crashingShadowFetch,
        shadowFence: shadowFenceFromEnv({ CONNECTIONS_DRY_RUN_ALL: "1", CONNECTIONS_SHADOW_SINK_URL: sink.baseUrl }),
      }),
      /simulated worker crash during shadow wave/,
    );

    assert.equal(shadowObservedSendStartedAt, null, "send_started_at must stay NULL during shadow-fenced wave");
    assert.equal(liveWebhookSends, 0, "shadow-fenced wave must make 0 live vendor sends");

    const [stuckRow] = await t.db.select().from(deliveries).where(eq(deliveries.destinationId, w.dests.webhook_live!));
    assert.equal(stuckRow?.status, "in_flight");
    assert.equal(stuckRow?.sendStartedAt, null, "interrupted shadow-fenced delivery must leave send_started_at NULL");

    // Advance past the lease expiry and run an unfenced real worker: the non-idempotent delivery must succeed, NOT record maybe_delivered.
    clock = new Date(clock.getTime() + 10 * 60_000);
    const liveRes = await runWorkerOnce({
      ...t.deps,
      adapters: { ...t.deps.adapters, webhook: nonIdempotentWebhook },
      shadowFence: { dryRunAll: false, keepClickHouse: true },
    });
    assert.equal(liveRes.delivered, 1);
    assert.equal(liveRes.maybe_delivered, 0);
    assert.equal(liveWebhookSends, 1, "reclaimed live delivery must send once to the vendor");

    const [finalRow] = await t.db.select().from(deliveries).where(eq(deliveries.destinationId, w.dests.webhook_live!));
    assert.equal(finalRow?.status, "delivered");
    assert.ok(finalRow?.sendStartedAt instanceof Date, "live send must set send_started_at");
  });

  it("shadow-fenced waves still enforce source-disconnect filtering in markSending", async () => {
    await t.db.update(destinations).set({ enabled: false }).where(eq(destinations.workspaceId, w.workspaceId));
    await t.db.update(destinations).set({ enabled: true, testMode: false }).where(eq(destinations.id, w.dests.meta_live!));
    await ingestPurchase("ord_disconnected_shadow");

    // Disconnect the source right after claim by restricting source_ids on the destination to an unrelated UUID.
    let disconnected = false;
    const disconnectingDb = new Proxy(t.deps.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof target.transaction>) => {
            const res = await target.transaction(...args);
            if (!disconnected) {
              disconnected = true;
              await t.db.update(destinations)
                .set({ eventFilter: { source_ids: ["00000000-0000-4000-8000-000000000099"] } })
                .where(eq(destinations.id, w.dests.meta_live!));
            }
            return res;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const res = await runWorkerOnce({
      ...t.deps,
      db: disconnectingDb,
      shadowFence: shadowFenceFromEnv({ CONNECTIONS_DRY_RUN_ALL: "1", CONNECTIONS_SHADOW_SINK_URL: sink.baseUrl }),
    });
    assert.equal(res.delivered, 0);
    assert.equal(res.skipped, 1);
    assert.equal(sink.hits.length, 0, "disconnected source must not reach shadow sink");
    const [row] = await t.db.select().from(deliveries).where(eq(deliveries.destinationId, w.dests.meta_live!));
    assert.equal(row?.status, "skipped");
    assert.equal(row?.sendStartedAt, null);
    // Restore eventFilter for subsequent tests.
    await t.db.update(destinations).set({ eventFilter: {} }).where(eq(destinations.id, w.dests.meta_live!));
  });

  it("fences ClickHouse too when CONNECTIONS_DRY_RUN_KEEP_CLICKHOUSE=0, and succeeds even when vendor credentials are missing", async () => {
    await t.db.update(destinations).set({ testMode: false }).where(eq(destinations.workspaceId, w.workspaceId));
    await ingestPurchase("ord_no_creds");

    const prevDryRun = process.env.CONNECTIONS_DRY_RUN_ALL;
    const prevKeepCh = process.env.CONNECTIONS_DRY_RUN_KEEP_CLICKHOUSE;
    process.env.CONNECTIONS_DRY_RUN_ALL = "1";
    process.env.CONNECTIONS_DRY_RUN_KEEP_CLICKHOUSE = "0";
    try {
      const res = await runWorkerOnce({ ...t.deps, credentials: fixtureCredentials({}) });
      assert.equal(externalFetchUrls.length, 0);
      assert.equal(clickhouseFetchUrls.length, 0);
      assert.equal(res.delivered, 6);
      assert.equal(res.deferred, 0);
      const logs = await t.db.select().from(deliveryLog);
      assert.equal(logs.length, 6);
      assert.ok(logs.every((l) => l.outcome === "dry_run"));
    } finally {
      if (prevDryRun === undefined) delete process.env.CONNECTIONS_DRY_RUN_ALL;
      else process.env.CONNECTIONS_DRY_RUN_ALL = prevDryRun;
      if (prevKeepCh === undefined) delete process.env.CONNECTIONS_DRY_RUN_KEEP_CLICKHOUSE;
      else process.env.CONNECTIONS_DRY_RUN_KEEP_CLICKHOUSE = prevKeepCh;
    }
  });

  it("blocks external HTTP on POST /destinations/:id/test-send even with live=true when CONNECTIONS_DRY_RUN_ALL=1", async () => {
    const prevDryRun = process.env.CONNECTIONS_DRY_RUN_ALL;
    const prevSink = process.env.CONNECTIONS_SHADOW_SINK_URL;
    process.env.CONNECTIONS_DRY_RUN_ALL = "1";
    process.env.CONNECTIONS_SHADOW_SINK_URL = sink.baseUrl;
    try {
      const r = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.meta_live}/test-send`, {
        admin: true,
        body: {
          live: true,
          event: purchaseEvt("test_send_1", {
            occurred_at: clock.toISOString(),
            traits: { email: "buyer@magicstory.example" },
            context: { ip: "198.51.100.7", user_agent: "Mozilla/5.0", page_url: "https://magicstory.example/" },
            consent: { scope: "marketing" },
          }),
        },
      });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.dry_run, true);
      assert.equal(externalFetchUrls.length, 0);
      assert.equal(sink.hits.length, 1);
      assert.equal(sink.hits[0]?.url, "/webhook/connections/meta");
    } finally {
      if (prevDryRun === undefined) delete process.env.CONNECTIONS_DRY_RUN_ALL;
      else process.env.CONNECTIONS_DRY_RUN_ALL = prevDryRun;
      if (prevSink === undefined) delete process.env.CONNECTIONS_SHADOW_SINK_URL;
      else process.env.CONNECTIONS_SHADOW_SINK_URL = prevSink;
    }
  });
});

describe("CDP outbound fences (HttpCampaignsChannelActionPort + sendCohortBatch)", () => {
  let sink: Awaited<ReturnType<typeof startSink>>;

  before(async () => {
    sink = await startSink();
  });
  after(async () => {
    await sink.close();
  });
  beforeEach(() => {
    sink.hits.length = 0;
  });

  it("HttpCampaignsChannelActionPort makes 0 HTTP calls to Campaigns on send and retract when CONNECTIONS_DRY_RUN_ALL=1", async () => {
    const escapedUrls: string[] = [];
    const spyingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(sink.baseUrl)) return fetch(input, init);
      escapedUrls.push(url);
      throw new Error(`FORBIDDEN Campaigns call: ${url}`);
    };
    const port = new HttpCampaignsChannelActionPort({
      db: {} as never,
      campaignsBaseUrl: "https://campaigns.live.example",
      campaignsAdminKey: "campaigns-fixture-key",
      fetch: spyingFetch,
      shadowFence: { dryRunAll: true, keepClickHouse: true, shadowSinkUrl: sink.baseUrl },
    });

    const sent = await port.send({
      workspaceId: "00000000-0000-4000-8000-000000000001",
      journeyId: "00000000-0000-4000-8000-000000000002",
      journeyRunId: "00000000-0000-4000-8000-000000000003",
      nodeId: "email_1",
      profileId: "00000000-0000-4000-8000-000000000004",
      channel: "email",
      templateVersionId: "00000000-0000-4000-8000-000000000005",
      contextVars: { subject: "Welcome" },
      idempotencyKey: "idem-shadow-1",
    });
    assert.equal(sent.status, "sent");
    assert.equal(sent.sendId, "dry_run:idem-shadow-1");

    await port.retract("run:00000000-0000-4000-8000-000000000001:00000000-0000-4000-8000-000000000003:q1", "exited");
    await port.retract("dry_run:idem-shadow-1", "exited");

    assert.deepEqual(escapedUrls, []);
    assert.equal(sink.hits.length, 2);
    assert.ok(sink.hits.every((h) => h.url === "/webhook/connections/campaigns_channel"));
    assert.ok(sink.hits.every((h) => !JSON.stringify(h.body).includes("campaigns_live_secret_999")));
    assert.ok(sink.hits.every((h) => h.headers["authorization"] === undefined));
  });

  it("sendCohortBatch makes 0 DNS lookups and 0 external HTTP calls for every cohort destination when CONNECTIONS_DRY_RUN_ALL=1", async (ctx) => {
    let dnsCalls = 0;
    const dnsMock = ctx.mock.method(dns, "lookup", async () => {
      dnsCalls++;
      throw new Error("FORBIDDEN DNS lookup during CONNECTIONS_DRY_RUN_ALL");
    });
    syncBuiltinESMExports();
    ctx.after(() => {
      dnsMock.mock.restore();
      syncBuiltinESMExports();
    });

    const configs = {
      meta_custom_audience: { audience_id: "123" },
      google_customer_match: { customer_id: "123", user_list_id: "456" },
      tiktok_custom_audience: { advertiser_id: "123", audience_id: "456" },
      pinterest_audience: { ad_account_id: "123", customer_list_id: "456" },
      snapchat_audience: { segment_id: "123" },
      linkedin_matched_audience: { segment_id: "123" },
      hubspot_list: { list_id: "123" },
      salesforce_campaign: { instance_url: "https://example.my.salesforce.com", campaign_id: "701000000000001" },
      klaviyo_list: { list_id: "123" },
      signed_webhook: { url: "https://partner.example.com/hook" },
    };
    const members = [{ email_hash: "a".repeat(64), phone_hash: "b".repeat(64), external_id: "003000000000001", idempotency_key: "row-1" }];
    const escapedUrls: string[] = [];
    const spyingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(sink.baseUrl)) return fetch(input, init);
      escapedUrls.push(url);
      throw new Error(`FORBIDDEN cohort fetch: ${url}`);
    };

    for (const destination of destinationTypes) {
      for (const action of ["add", "remove"] as const) {
        await sendCohortBatch({
          destination,
          config: configs[destination],
          credentials: { token: "live_cohort_token", secret: "live_cohort_secret", developer_token: "live_dev_token" },
          action,
          members,
          shadowFence: { dryRunAll: true, keepClickHouse: true, shadowSinkUrl: sink.baseUrl },
          fetch: spyingFetch,
        });
      }
    }

    assert.equal(dnsCalls, 0);
    assert.deepEqual(escapedUrls, []);
    assert.equal(sink.hits.length, destinationTypes.length * 2);
    for (const hit of sink.hits) {
      assert.equal(hit.headers["x-archway-shadow-mode"], "1");
      assert.equal(hit.body.shadow_mode, true);
      assert.equal(hit.body.source, "cdp_cohort");
      const raw = JSON.stringify(hit.body);
      assert.ok(!raw.includes("live_cohort_token"));
      assert.ok(!raw.includes("live_cohort_secret"));
      assert.ok(!raw.includes("a".repeat(64)), "shadow summary must not leak member hashes");
    }
  });
});

it("previews Klaviyo events and profiles without credentials or writes and matches the captured request at the same revision", async (ctx) => {
  const sink = await startSink();
  ctx.after(() => sink.close());
  let reads = 0;
  const urls: string[] = [];
  const t = await createTestApp({
    adapters: { klaviyo: klaviyoAdapter, meta: metaAdapter },
    credentials: { async get() { reads++; return { private_api_key: "private-sentinel" }; } },
    fetch: async (input, init) => {
      urls.push(String(input));
      return fetch(sink.baseUrl + new URL(String(input)).pathname, init);
    },
  });
  ctx.after(() => t.drop());
  const revision = "2026-07-15";
  const w = await seedWorkspace(t, { destinations: [
    { type: "klaviyo", name: "email", config: { revision, eventMap: { lead: "private-metric" } } },
    { type: "klaviyo", name: "transformed", config: {
      revision, transform: {
        version: "archway.transform/1",
        ops: [
          { op: "drop_event", reason: "private_reason", when: 'event_name == "debug_ping"' },
          { op: "rename_event", to: "identify", when: 'event_name == "purchase"' },
        ],
      },
    } },
    { type: "meta", name: "ads", config: { pixelId: "123456789" } },
  ] });
  const send = (body: unknown, destination = w.dests.email) =>
    t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${destination}/test-send`, { admin: true, body });
  const purchaser = purchaseEvt("private-order", {
    occurred_at: new Date().toISOString(),
    traits: { email: "private-buyer@example.org", first_name: "PrivateBuyer", extra: { privateAttribute: "private-value" } },
    identity: { user_id: "private-customer" },
    consent: { scope: "marketing" },
  });
  const examples = [
    { event: purchaser, endpoint: "events" },
    { event: { ...purchaser, event_name: "lead", properties: { privateField: "private-detail" } }, endpoint: "events" },
    { event: { ...purchaser, event_name: "identify", type: "identify", properties: {} }, endpoint: "profile-import" },
  ] as const;

  t.deps.shadowFence = { dryRunAll: true, keepClickHouse: true, shadowSinkUrl: sink.baseUrl };
  assert.equal((await send({ preview: true, live: true, event: purchaser })).status, 400);
  assert.equal((await send({ preview: true, event: purchaser }, w.dests.ads)).status, 400);
  const renamed = await send({ preview: true, event: purchaser }, w.dests.transformed);
  assert.equal(renamed.json.preview?.url, "https://a.klaviyo.com/api/profile-import", renamed.text);
  assert.doesNotMatch(renamed.text, /private|transform_trace/i);
  const dropped = await send({ preview: true, event: { ...purchaser, event_name: "debug_ping", properties: {} } }, w.dests.transformed);
  assert.equal(dropped.json.decision.kind, "skipped", dropped.text);
  assert.doesNotMatch(dropped.text, /private|transform_trace/i);
  const denied = await send({ preview: true, event: { ...purchaser, consent: { scope: "denied" } } });
  assert.equal(denied.json.decision.kind, "blocked_consent");
  assert.equal(denied.json.preview, undefined);
  const skipped = await send({ preview: true, event: { ...purchaser, event_name: "private_unmapped", properties: {} } });
  assert.equal(skipped.json.decision.kind, "skipped", skipped.text);
  assert.doesNotMatch(skipped.text, /private/i);
  for (const { event, endpoint } of examples) {
    const result = await send({ preview: true, event });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.dry_run, true);
    assert.equal(result.json.outcomes, undefined);
    assert.doesNotMatch(result.text, /private|authorization|2500|"USD"|example\.org/i);
    assert.equal(reads, 0);
    assert.equal(urls.length, 0);
    assert.equal(sink.hits.length, 0);
    assert.equal(result.json.preview.url, `https://a.klaviyo.com/api/${endpoint}`);
    assert.equal(result.json.preview.revision, revision);
    assert.match(result.text, /"email":"\[redacted\]"/);
  }
  t.deps.shadowFence = { dryRunAll: false, keepClickHouse: true };
  for (const [i, { event, endpoint }] of examples.entries()) {
    const result = await send({ preview: true, event });
    assert.equal(reads, i);
    assert.equal(urls.length, i);
    const sent = await send({ live: true, event });
    assert.equal(sent.json.dry_run, false, sent.text);
    assert.equal(sent.json.outcomes[0].ok, true);
    assert.equal(reads, i + 1);
    assert.equal(sink.hits.length, i + 1);
    const hit = sink.hits[i]!;
    assert.equal(hit.method, result.json.preview.method);
    assert.equal(hit.url, `/api/${endpoint}`);
    assert.equal(urls[i], result.json.preview.url);
    assert.equal(hit.headers.revision, revision);
    assert.match(JSON.stringify(hit.body), /private-buyer@example.org/);
    assert.deepEqual(result.json.preview.body, redactKlaviyoBody(hit.body));
  }
  t.deps.shadowFence = { dryRunAll: true, keepClickHouse: true, shadowSinkUrl: sink.baseUrl };
  const fenced = await send({ live: true, event: purchaser });
  assert.equal(fenced.json.dry_run, true);
  assert.equal(sink.hits.at(-1)?.url, "/webhook/connections/klaviyo");
});
