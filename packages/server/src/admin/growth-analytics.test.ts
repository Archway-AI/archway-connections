import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { createApp } from "../app.ts";
import type { Db } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { getWorkspaceGrowthOverview } from "./growth-analytics.ts";

const WORKSPACE_ID = "01a28e92-ac48-7200-8623-2a66b2dd55cb";
const WORKSPACE_SLUG = "archwayai-com";
const WORKSPACE_NAME = "Archway AI";
const ADMIN_KEY = "adm_test_key_0123456789abcdef";
const REPORT_KEY = "rpt_test_key_9876543210fedcba";
const SECRET_KEY = randomBytes(32).toString("base64");
const FIXED_NOW = new Date("2026-12-19T18:00:00.000Z");

type ChMockCall = { url: string; sql: string };

function createMockClickHouseFetch() {
  const calls: ChMockCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, sql: body });

    if (body.includes("unique_sessions")) {
      return new Response(
        JSON.stringify({
          events: 420,
          page_views: 310,
          unique_instances: 128,
          unique_sessions: 164,
          leads: 14,
          sign_ups: 4,
          link_clicks: 29,
        }) + "\n",
        { status: 200 },
      );
    }
    if (body.includes("AS day")) {
      return new Response(
        [
          JSON.stringify({ day: "2026-12-18", events: 180, page_views: 130, unique_instances: 55, leads: 5, sign_ups: 1 }),
          JSON.stringify({ day: "2026-12-19", events: 240, page_views: 180, unique_instances: 73, leads: 9, sign_ups: 3 }),
        ].join("\n") + "\n",
        { status: 200 },
      );
    }
    if (body.includes("AS step")) {
      return new Response(
        [
          JSON.stringify({ step: "page_view", events: 310, unique_instances: 128 }),
          JSON.stringify({ step: "content_view", events: 95, unique_instances: 62 }),
          JSON.stringify({ step: "promotion_selected", events: 31, unique_instances: 24 }),
          JSON.stringify({ step: "lead", events: 14, unique_instances: 13 }),
          JSON.stringify({ step: "sign_up", events: 4, unique_instances: 4 }),
        ].join("\n") + "\n",
        { status: 200 },
      );
    }
    if (body.includes("AS scope")) {
      return new Response(
        [
          JSON.stringify({ scope: "analytics", events: 340 }),
          JSON.stringify({ scope: "marketing", events: 65 }),
          JSON.stringify({ scope: "unknown", events: 15 }),
        ].join("\n") + "\n",
        { status: 200 },
      );
    }
    if (body.includes("AS views")) {
      return new Response(
        [
          JSON.stringify({ page_path: "/?email=secret@example.com", views: 190, unique_instances: 112 }),
          JSON.stringify({ page_path: "/pricing", views: 78, unique_instances: 58 }),
          JSON.stringify({ page_path: "/early-access", views: 42, unique_instances: 31 }),
        ].join("\n") + "\n",
        { status: 200 },
      );
    }
    if (body.includes("utm_campaign")) {
      return new Response(
        [
          JSON.stringify({ utm_source: "x", utm_medium: "social", utm_campaign: "launch", events: 120, unique_instances: 54, leads: 8 }),
          JSON.stringify({ utm_source: "(direct)", utm_medium: "(none)", utm_campaign: "(none)", events: 300, unique_instances: 74, leads: 6 }),
        ].join("\n") + "\n",
        { status: 200 },
      );
    }
    if (body.includes("referrer_origin")) {
      return new Response(
        [
          JSON.stringify({ referrer_origin: "https://x.com/path?token=leak", events: 88, unique_instances: 41 }),
          JSON.stringify({ referrer_origin: "https://github.com", events: 45, unique_instances: 22 }),
        ].join("\n") + "\n",
        { status: 200 },
      );
    }
    if (body.includes("link_clicked")) {
      return new Response(
        [
          JSON.stringify({ code: "early-access", clicks: 19 }),
          JSON.stringify({ code: "x-bio", clicks: 10 }),
        ].join("\n") + "\n",
        { status: 200 },
      );
    }
    if (body.includes("experiment_exposed") && body.includes("experiment_viewed")) {
      return new Response(
        [
          JSON.stringify({
            experiment_id: "home_hero_v1",
            variant_id: "19g",
            is_holdout: 0,
            exposures: 210,
            unique_instances: 180,
            pricing_views: 42,
            leads: 9,
            sign_ups: 2,
          }),
          JSON.stringify({
            experiment_id: "home_hero_v1",
            variant_id: "19a",
            is_holdout: 0,
            exposures: 215,
            unique_instances: 184,
            pricing_views: 58,
            leads: 16,
            sign_ups: 5,
          }),
        ].join("\n") + "\n",
        { status: 200 },
      );
    }
    return new Response("", { status: 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function createStubDb(opts: { includePgAnalytics?: boolean } = {}): Db {
  const execute = async (query: { queryChunks?: unknown[] }) => {
    const raw = JSON.stringify(query);
    if (raw.includes("short_links")) {
      return {
        rows: [
          {
            code: "early-access",
            target_url: "https://www.archwayai.com/early-access",
            campaign_id: "launch",
            utm_params: { utm_source: "x", utm_medium: "bio", utm_campaign: "early-access" },
            click_count: 42,
            disabled_at: null,
          },
          {
            code: "x-bio",
            target_url: "https://www.archwayai.com/",
            campaign_id: null,
            utm_params: { utm_source: "x", utm_medium: "profile" },
            click_count: 15,
            disabled_at: null,
          },
        ],
      };
    }
    if (raw.includes("from destinations")) {
      return {
        rows: [
          {
            id: "11111111-1111-7111-8111-111111111111",
            name: "clickhouse-analytics",
            type: "clickhouse",
            enabled: true,
            test_mode: false,
            paused_reason: null,
            needs_reauth_at: null,
            delivered: 418,
            failed: 2,
            blocked_consent: 0,
            pending: 0,
          },
        ],
      };
    }
    // Link clicks come from PostgreSQL in both engines. The ClickHouse fake still answers with other click numbers.
    if (raw.includes("link_clicked")) {
      return { rows: [{ code: "early-access", clicks: 3, total: 5 }] };
    }
    if (opts.includePgAnalytics) {
      if (raw.includes("unique_sessions")) {
        return {
          rows: [{ events: 12, page_views: 8, unique_instances: 5, unique_sessions: 6, leads: 2, sign_ups: 1, link_clicks: 1 }],
        };
      }
      if (raw.includes("as day")) {
        return { rows: [{ day: "2026-12-19", events: 12, page_views: 8, unique_instances: 5, leads: 2, sign_ups: 1 }] };
      }
      if (raw.includes("as step")) {
        return {
          rows: [
            { step: "page_view", events: 8, unique_instances: 5 },
            { step: "lead", events: 2, unique_instances: 2 },
          ],
        };
      }
      if (raw.includes("as scope")) {
        return { rows: [{ scope: "analytics", events: 12 }] };
      }
      if (raw.includes("as views")) {
        return { rows: [{ page_path: "/pricing", views: 8, unique_instances: 5 }] };
      }
      if (raw.includes("utm_campaign")) {
        return { rows: [{ utm_source: "reddit", utm_medium: "organic", utm_campaign: "oss", events: 6, unique_instances: 3, leads: 1 }] };
      }
      if (raw.includes("referrer_origin")) {
        return { rows: [{ referrer_origin: "https://reddit.com", events: 6, unique_instances: 3 }] };
      }
      if (raw.includes("experiment_viewed")) {
        return {
          rows: [
            { experiment_id: "home_hero_v1", variant_id: "19g", is_holdout: false, exposures: 3, unique_instances: 3, pricing_views: 1, leads: 0, sign_ups: 0 },
            { experiment_id: "home_hero_v1", variant_id: "19a", is_holdout: false, exposures: 2, unique_instances: 2, pricing_views: 2, leads: 1, sign_ups: 1 },
          ],
        };
      }
    }
    if (raw.includes("archway_lookup_workspace")) {
      return {
        rows: [
          {
            id: WORKSPACE_ID,
            slug: WORKSPACE_SLUG,
            name: WORKSPACE_NAME,
            shop_domain: null,
            created_at: FIXED_NOW.toISOString(),
          },
        ],
      };
    }
    return { rows: [] };
  };

  // Minimal Drizzle chain for `resolveWorkspaceByRef` (`db.select().from(workspaces).where(...).limit(1)`).
  const select = () => ({
    from: () => ({
      where: () => ({
        limit: async () => [{ id: WORKSPACE_ID, slug: WORKSPACE_SLUG, name: WORKSPACE_NAME, shopDomain: null, createdAt: FIXED_NOW }],
      }),
    }),
  });

  return { execute, select } as unknown as Db;
}

describe("growth analytics overview (ClickHouse + Postgres fallback + reportKey isolation)", () => {
  it("queries ClickHouse readonly with FINAL, sanitizes URLs/origins, and returns zero raw PII", async () => {
    const ch = createMockClickHouseFetch();
    const deps: Deps = {
      db: createStubDb(),
      adapters: {},
      credentials: new EnvCredentialSource({}),
      fetch: ch.fetchImpl,
      secretKey: SECRET_KEY,
      adminKey: ADMIN_KEY,
      reportKey: REPORT_KEY,
      clickHouse: { url: "http://127.0.0.1:8123", database: "connections", fetch: ch.fetchImpl },
      now: () => FIXED_NOW,
    };

    const overview = await getWorkspaceGrowthOverview(
      deps,
      { id: WORKSPACE_ID, slug: WORKSPACE_SLUG, name: WORKSPACE_NAME },
      { days: 30, environment: "production" },
    );

    assert.equal(overview.engine, "clickhouse");
    assert.equal(overview.window.days, 30);
    assert.equal(overview.window.environment, "production");
    assert.equal(overview.totals.events, 420);
    assert.equal(overview.totals.page_views, 310);
    assert.equal(overview.totals.leads, 14);
    assert.equal(overview.totals.link_clicks, 5);

    // Every ClickHouse query enforces readonly=1 and FINAL deduplication
    assert.ok(ch.calls.length >= 8);
    for (const c of ch.calls) {
      assert.ok(c.url.includes("readonly=1"), `Expected readonly=1 in ${c.url}`);
      assert.ok(c.sql.includes("FROM events FINAL"), `Expected FROM events FINAL in ${c.sql}`);
      assert.ok(c.sql.includes("environment = 'production'"), `Expected environment filter in ${c.sql}`);
    }

    // Query strings and paths are stripped so PII/tokens can never leak
    assert.equal(overview.top_pages[0]?.page_path, "/");
    assert.equal(overview.top_referrers[0]?.referrer_origin, "https://x.com");
    assert.equal(JSON.stringify(overview).includes("secret@example.com"), false);
    assert.equal(JSON.stringify(overview).includes("token=leak"), false);

    // Shortlinks merged with window clicks from PostgreSQL, also when ClickHouse serves the rest
    assert.equal(overview.short_links[0]?.code, "early-access");
    assert.equal(overview.short_links[0]?.total_clicks, 42);
    assert.equal(overview.short_links[0]?.window_clicks, 3);
    assert.equal(ch.calls.some((c) => c.sql.includes("link_clicked")), false);

    // Experiment variants grouped cleanly
    assert.equal(overview.experiments.length, 1);
    assert.equal(overview.experiments[0]?.experiment_id, "home_hero_v1");
    assert.equal(overview.experiments[0]?.variants.length, 2);
    assert.equal(overview.experiments[0]?.variants[1]?.leads, 16);

    // Destination health calculated accurately
    assert.equal(overview.destinations[0]?.name, "clickhouse-analytics");
    assert.equal(overview.destinations[0]?.success_rate, 418 / 420);
  });

  it("falls back to PostgreSQL 18 when CLICKHOUSE_URL is not configured", async () => {
    const deps: Deps = {
      db: createStubDb({ includePgAnalytics: true }),
      adapters: {},
      credentials: new EnvCredentialSource({}),
      fetch: globalThis.fetch,
      secretKey: SECRET_KEY,
      adminKey: ADMIN_KEY,
      now: () => FIXED_NOW,
    };

    const overview = await getWorkspaceGrowthOverview(
      deps,
      { id: WORKSPACE_ID, slug: WORKSPACE_SLUG, name: WORKSPACE_NAME },
      { days: 7 },
    );

    assert.equal(overview.engine, "postgres");
    assert.equal(overview.window.days, 7);
    assert.equal(overview.window.environment, null);
    assert.equal(overview.totals.events, 12);
    assert.equal(overview.totals.link_clicks, 5);
    assert.equal(overview.totals.leads, 2);
    assert.equal(overview.funnel.find((s) => s.step === "page_view")?.events, 8);
    assert.equal(overview.funnel.find((s) => s.step === "promotion_selected")?.events, 0);
    assert.equal(overview.experiments[0]?.variants.find((v) => v.variant_id === "19a")?.leads, 1);
  });

  it("authorizes CONNECTIONS_REPORT_KEY strictly on GET /admin/v1/workspaces/:ws/analytics/overview and rejects all other admin routes", async () => {
    const ch = createMockClickHouseFetch();
    const deps: Deps = {
      db: createStubDb(),
      adapters: {},
      credentials: new EnvCredentialSource({}),
      fetch: ch.fetchImpl,
      secretKey: SECRET_KEY,
      adminKey: ADMIN_KEY,
      reportKey: REPORT_KEY,
      clickHouse: { url: "http://127.0.0.1:8123", database: "connections", fetch: ch.fetchImpl },
      now: () => FIXED_NOW,
    };
    const app = createApp(deps);

    // Unauthenticated -> 401
    const noAuth = await app.request(`/admin/v1/workspaces/${WORKSPACE_SLUG}/analytics/overview`);
    assert.equal(noAuth.status, 401);

    // Wrong bearer -> 401
    const badAuth = await app.request(`/admin/v1/workspaces/${WORKSPACE_SLUG}/analytics/overview`, {
      headers: { authorization: "Bearer wrong_key" },
    });
    assert.equal(badAuth.status, 401);

    // REPORT_KEY on GET overview -> 200 with private no-store cache headers
    const okReport = await app.request(`/admin/v1/workspaces/${WORKSPACE_SLUG}/analytics/overview?days=14`, {
      headers: { authorization: `Bearer ${REPORT_KEY}` },
    });
    assert.equal(okReport.status, 200);
    assert.match(okReport.headers.get("cache-control") ?? "", /no-store/);
    const body = (await okReport.json()) as { engine: string; window: { days: number }; totals: { events: number } };
    assert.equal(body.engine, "clickhouse");
    assert.equal(body.window.days, 14);
    assert.equal(body.totals.events, 420);

    // ADMIN_KEY also works -> 200
    const okAdmin = await app.request(`/admin/v1/workspaces/${WORKSPACE_SLUG}/analytics/overview`, {
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(okAdmin.status, 200);

    // Invalid query parameters -> 400
    const badDays = await app.request(`/admin/v1/workspaces/${WORKSPACE_SLUG}/analytics/overview?days=0`, {
      headers: { authorization: `Bearer ${REPORT_KEY}` },
    });
    assert.equal(badDays.status, 400);
    const badEnv = await app.request(`/admin/v1/workspaces/${WORKSPACE_SLUG}/analytics/overview?environment=evil`, {
      headers: { authorization: `Bearer ${REPORT_KEY}` },
    });
    assert.equal(badEnv.status, 400);

    // REPORT_KEY is strictly denied (401) on every other admin endpoint & method!
    for (const [method, path] of [
      ["GET", "/admin/v1/workspaces"],
      ["GET", `/admin/v1/workspaces/${WORKSPACE_SLUG}/events`],
      ["GET", `/admin/v1/workspaces/${WORKSPACE_SLUG}/sources`],
      ["GET", `/admin/v1/workspaces/${WORKSPACE_SLUG}/destinations`],
      ["GET", `/admin/v1/workspaces/${WORKSPACE_SLUG}/log`],
      ["GET", `/admin/v1/workspaces/${WORKSPACE_SLUG}/links`],
      ["POST", `/admin/v1/workspaces/${WORKSPACE_SLUG}/sources`],
      ["POST", `/admin/v1/workspaces/${WORKSPACE_SLUG}/analytics/overview`],
    ] as const) {
      const denied = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${REPORT_KEY}` },
      });
      assert.equal(denied.status, 401, `Expected 401 for reportKey on ${method} ${path}, got ${denied.status}`);
    }
  });
});
