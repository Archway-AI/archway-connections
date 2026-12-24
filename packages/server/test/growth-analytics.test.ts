import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestApp, fakeAdapter, seedWorkspace } from "./helpers.ts";

describe("GET /admin/v1/workspaces/:ws/analytics/overview (Postgres 18 E2E)", () => {
  it("computes zero-PII funnel, UTMs, short links, experiment lift inputs, and enforces CONNECTIONS_REPORT_KEY scope", async () => {
    const now = new Date("2026-12-19T16:00:00.000Z");
    const reportKey = "rpt_pg_e2e_secret_0123456789abcdef";
    const t = await createTestApp({
      adapters: { fake_analytics: fakeAdapter("fake_analytics", "analytics") },
      now: () => now,
      reportKey,
    });
    try {
      const ws = await seedWorkspace(t, {
        slug: "growth-demo",
        scope: "analytics",
        destinations: [{ type: "fake_analytics", name: "analytics-sink", enabled: true, credentialRef: "FAKE_ANALYTICS" }],
      });

      // Create a short link and simulate one public click
      const createdLink = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/links`, {
        admin: true,
        body: {
          code: "launch-x",
          target_url: "https://www.archwayai.com/early-access",
          utm_params: { utm_source: "x", utm_medium: "bio", utm_campaign: "launch" },
        },
      });
      assert.equal(createdLink.status, 201);
      const redir = await t.call("GET", "/l/launch-x");
      assert.equal(redir.status, 302);
      await t.app.flushLinks();

      // Ingest browser & server events including raw PII traits (must never leak in analytics overview!)
      const batch = await t.call("POST", "/v1/batch", {
        key: ws.writeKey,
        body: {
          batch: [
            {
              protocol_version: "archway.event.v1",
              event_id: "evt_exp_1",
              event_name: "experiment_exposed",
              occurred_at: "2026-12-19T15:00:00.000Z",
              environment: "production",
              identity: { instance_id: "inst_a", session_id: "sess_a" },
              consent: { scope: "analytics" },
              context: {
                page_url: "https://www.archwayai.com/?email=private@example.com",
                referrer: "https://x.com/archwayai/status/123?secret=1",
                campaign: { source: "x", medium: "social", name: "launch" },
              },
              properties: { experiment_id: "home_hero_v1", variant_id: "19a", is_holdout: false },
            },
            {
              protocol_version: "archway.event.v1",
              event_id: "evt_pv_1",
              event_name: "page_view",
              occurred_at: "2026-12-19T15:01:00.000Z",
              environment: "production",
              identity: { instance_id: "inst_a", session_id: "sess_a" },
              consent: { scope: "analytics" },
              context: {
                page_url: "https://www.archwayai.com/pricing?coupon=secret",
                referrer: "https://x.com/archwayai",
                campaign: { source: "x", medium: "social", name: "launch" },
              },
            },
            {
              protocol_version: "archway.event.v1",
              event_id: "evt_lead_1",
              event_name: "lead",
              occurred_at: "2026-12-19T15:02:00.000Z",
              environment: "production",
              identity: { instance_id: "inst_a", session_id: "sess_a" },
              traits: { email: "private@example.com", phone: "+15550199999", first_name: "Alice" },
              consent: { scope: "marketing" },
              context: {
                page_url: "https://www.archwayai.com/early-access",
                campaign: { source: "x", medium: "social", name: "launch" },
              },
            },
            {
              protocol_version: "archway.event.v1",
              event_id: "evt_exp_2",
              event_name: "experiment_viewed",
              occurred_at: "2026-12-19T15:05:00.000Z",
              environment: "production",
              identity: { instance_id: "inst_b", session_id: "sess_b" },
              consent: { scope: "analytics" },
              context: { page_url: "https://www.archwayai.com/" },
              properties: { experiment_id: "home_hero_v1", variant_id: "19g", is_holdout: false },
            },
            {
              protocol_version: "archway.event.v1",
              event_id: "evt_pv_2",
              event_name: "page_view",
              occurred_at: "2026-12-19T15:05:05.000Z",
              environment: "production",
              identity: { instance_id: "inst_b", session_id: "sess_b" },
              consent: { scope: "analytics" },
              context: { page_url: "https://www.archwayai.com/" },
            },
          ],
        },
      });
      assert.equal(batch.status, 202);

      // REPORT_KEY succeeds on GET analytics/overview
      const overview = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/analytics/overview?days=30&environment=production`, {
        key: reportKey,
      });
      assert.equal(overview.status, 200);
      const data = overview.json as {
        engine: string;
        totals: { events: number; page_views: number; leads: number; link_clicks: number };
        funnel: Array<{ step: string; events: number; unique_instances: number }>;
        top_pages: Array<{ page_path: string; views: number }>;
        top_referrers: Array<{ referrer_origin: string; events: number }>;
        short_links: Array<{ code: string; total_clicks: number; window_clicks: number }>;
        experiments: Array<{
          experiment_id: string;
          variants: Array<{ variant_id: string; unique_instances: number; pricing_views: number; leads: number }>;
        }>;
      };

      assert.equal(data.engine, "postgres");
      assert.equal(data.totals.page_views, 2);
      assert.equal(data.totals.leads, 1);
      assert.equal(data.totals.link_clicks, 1);
      assert.equal(data.funnel.find((s) => s.step === "lead")?.unique_instances, 1);
      assert.ok(data.top_pages.some((p) => p.page_path === "/pricing" && p.views === 1));
      assert.ok(data.top_referrers.some((r) => r.referrer_origin === "https://x.com"));
      assert.equal(data.short_links[0]?.code, "launch-x");
      assert.equal(data.short_links[0]?.total_clicks, 1);
      assert.equal(data.short_links[0]?.window_clicks, 1);

      const exp = data.experiments.find((e) => e.experiment_id === "home_hero_v1");
      assert.ok(exp);
      const v19a = exp.variants.find((v) => v.variant_id === "19a");
      const v19g = exp.variants.find((v) => v.variant_id === "19g");
      assert.equal(v19a?.unique_instances, 1);
      assert.equal(v19a?.pricing_views, 1);
      assert.equal(v19a?.leads, 1);
      assert.equal(v19g?.unique_instances, 1);
      assert.equal(v19g?.leads, 0);

      // Zero PII or query-string leak check
      assert.equal(overview.text.includes("private@example.com"), false);
      assert.equal(overview.text.includes("5550199999"), false);
      assert.equal(overview.text.includes("Alice"), false);
      assert.equal(overview.text.includes("coupon=secret"), false);
      assert.equal(overview.text.includes("inst_a"), false);

      // REPORT_KEY is rejected on every other admin route
      const deniedEvents = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/events`, { key: reportKey });
      assert.equal(deniedEvents.status, 401);
      const deniedSources = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/sources`, { key: reportKey });
      assert.equal(deniedSources.status, 401);
    } finally {
      await t.drop();
    }
  });

  it("reads link clicks from PostgreSQL while ClickHouse serves the other numbers", async () => {
    const now = new Date("2026-12-19T16:00:00.000Z");
    const t = await createTestApp({ now: () => now });
    try {
      const ws = await seedWorkspace(t, { slug: "clicks-pg" });
      const other = await seedWorkspace(t, { slug: "clicks-other" });
      const created = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/links`, {
        admin: true,
        body: { code: "c000", target_url: "https://shop.example/c" },
      });
      assert.equal(created.status, 201, created.text);

      let seq = 0;
      const click = (code?: string, over: Record<string, unknown> = {}) => ({
        protocol_version: "archway.event.v1",
        event_id: `evt_click_${(seq += 1)}`,
        event_name: "link_clicked",
        occurred_at: "2026-12-19T15:00:00.000Z",
        environment: "production",
        identity: { instance_id: `inst_${seq}` },
        properties: code ? { code } : {},
        ...over,
      });
      // 105 codes, two more clicks on the first, and one click with no code: 108. The test-environment click and the old one fall outside the first overview.
      const batch = [
        ...Array.from({ length: 105 }, (_, i) => click(`c${String(i).padStart(3, "0")}`)),
        click("c000"),
        click("c000"),
        click(),
        click("c000", { environment: "test" }),
        click("c000", { occurred_at: "2026-10-01T00:00:00.000Z" }),
      ];
      for (let i = 0; i < batch.length; i += 100) {
        const sent = await t.call("POST", "/v1/batch", { key: ws.writeKey, body: { batch: batch.slice(i, i + 100) } });
        assert.equal(sent.status, 202, sent.text);
      }
      const foreign = await t.call("POST", "/v1/batch", { key: other.writeKey, body: { batch: [click("c000")] } });
      assert.equal(foreign.status, 202, foreign.text);

      // A ClickHouse that still answers with click numbers of its own, which the overview must not use.
      t.deps.clickHouse = {
        url: "http://127.0.0.1:8123",
        database: "connections",
        fetch: (async (_url: unknown, init?: RequestInit) => {
          const query = String(init?.body ?? "");
          if (query.includes("unique_sessions")) return new Response(JSON.stringify({ events: 7, link_clicks: 999 }) + "\n");
          if (query.includes("link_clicked")) return new Response(JSON.stringify({ code: "c000", clicks: 999 }) + "\n");
          return new Response("");
        }) as typeof fetch,
      };
      const overview = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/analytics/overview?days=30&environment=production`, { admin: true });
      assert.equal(overview.status, 200, overview.text);
      const data = overview.json as {
        engine: string;
        totals: { events: number; link_clicks: number };
        short_links: Array<{ code: string; window_clicks: number }>;
      };
      assert.equal(data.engine, "clickhouse");
      assert.equal(data.totals.events, 7);
      assert.equal(data.totals.link_clicks, 108);
      assert.equal(data.short_links.find((l) => l.code === "c000")?.window_clicks, 3);

      // Both left-out clicks were stored: a wider window with every environment counts them.
      const wide = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/analytics/overview?days=90`, { admin: true });
      const wideData = wide.json as typeof data;
      assert.equal(wideData.totals.link_clicks, 110);
      assert.equal(wideData.short_links.find((l) => l.code === "c000")?.window_clicks, 5);
    } finally {
      await t.drop();
    }
  });
});
