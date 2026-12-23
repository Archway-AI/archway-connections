import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { deferredLinkIntents, events, shortLinks } from "../src/db/schema.ts";
import { erasePerson, pruneOnce } from "../src/lifecycle.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const SAMPLE_FP = "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";

describe("Archway Links HTTP API — CDP=0 routing-only install (real Postgres 18)", () => {
  let t: TestApp;
  let wsA: Awaited<ReturnType<typeof seedWorkspace>>;
  let wsB: Awaited<ReturnType<typeof seedWorkspace>>;
  let clockMs = Date.parse("2026-12-15T12:00:00Z");

  before(async () => {
    t = await createTestApp({ cdpEnabled: false, fetch: globalThis.fetch, now: () => new Date(clockMs) });
    wsA = await seedWorkspace(t, { slug: "links-a" });
    wsB = await seedWorkspace(t, { slug: "links-b" });
  });
  after(async () => {
    await t.drop();
  });

  it("runs completely on core Connections migrations with ZERO cdp_* tables when CDP=0", async () => {
    const res = await t.deps.db.execute<{ tablename: string }>(
      sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'cdp_%'`,
    );
    assert.equal(res.rows.length, 0, `expected 0 cdp_* tables when CDP=0, got ${res.rows.map((r) => r.tablename).join(", ")}`);
  });

  it("rejects the shared link host and the current platform host as custom domains", async () => {
    t.deps.linksSharedHost = "shared.example";
    for (const domain of ["SHARED.example.", "admin.example"]) {
      const put = await t.call("PUT", `/admin/v1/workspaces/${wsB.slug}/links/config`, {
        admin: true, headers: { host: "admin.example:443" }, body: { custom_domain: domain },
      });
      assert.equal(put.status, 400);
      assert.equal(put.json.error, "reserved_custom_domain");
    }
  });

  it("ignores unverified domain claims for association documents and other tenants' links", async () => {
    const put = await t.call("PUT", `/admin/v1/workspaces/${wsA.slug}/links/config`, {
      admin: true,
      body: {
        custom_domain: "pending.example",
        apple_team_id: "ZZ99YY88XX",
        apple_bundle_ids: ["com.shopbeta.app"],
        android_package_name: "com.shopbeta.app",
        android_sha256_fingerprints: [SAMPLE_FP],
      },
    });
    assert.equal(put.status, 200, put.text);
    const link = await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/links`, {
      admin: true, body: { code: "shared26", target_url: "https://shop-b.example/item" },
    });
    assert.equal(link.status, 201, link.text);
    const headers = { host: "pending.example" };
    const statuses = await Promise.all(
      ["/.well-known/apple-app-site-association", "/.well-known/assetlinks.json", "/l/shared26"].map(
        async (path) => (await t.app.request(path, { headers })).status,
      ),
    );
    assert.deepEqual(statuses, [404, 404, 302]);
  });

  it("serves zero-redirect AASA & assetlinks.json, verifies custom domain via loopback, and blocks SSRF", async () => {
    const putA = await t.call("PUT", `/admin/v1/workspaces/${wsA.slug}/links/config`, {
      admin: true,
      body: {
        custom_domain: "go.shop-a.example",
        brand_name: "Shop Alpha",
        apple_team_id: "AB12CD34EF",
        apple_bundle_ids: ["com.shopalpha.app"],
        apple_app_clip_ids: ["com.shopalpha.app.Clip"],
        apple_paths: ["/l/*", "/promo/*"],
        ios_app_store_url: "https://apps.apple.com/us/app/id1234567890",
        android_package_name: "com.shopalpha.app",
        android_sha256_fingerprints: [SAMPLE_FP],
        default_fallback_url: "https://shop-a.example",
      },
    });
    assert.equal(putA.status, 200, putA.text);
    assert.equal(putA.json.custom_domain, "go.shop-a.example");

    const putB = await t.call("PUT", `/admin/v1/workspaces/${wsB.slug}/links/config`, {
      admin: true,
      body: {
        custom_domain: "go.shop-b.example",
        brand_name: "Shop Beta",
        apple_team_id: "ZZ99YY88XX",
        apple_bundle_ids: ["com.shopbeta.app"],
      },
    });
    assert.equal(putB.status, 200, putB.text);

    const dup = await t.call("PUT", `/admin/v1/workspaces/${wsB.slug}/links/config`, {
      admin: true,
      body: { custom_domain: "go.shop-a.example", brand_name: "Hijack" },
    });
    assert.equal(dup.status, 409, dup.text);

    // The external domain operator publishes the workspace preview before switching traffic to Connections.
    const server = createServer(async (req, res) => {
      const url = `http://127.0.0.1${req.url ?? "/"}?workspace=${wsA.slug}`;
      const headers = new Headers();
      if (req.headers.host) headers.set("host", req.headers.host);
      const honoRes = await t.app.request(url, { method: req.method, headers });
      res.statusCode = honoRes.status;
      honoRes.headers.forEach((v, k) => res.setHeader(k, v));
      res.end(Buffer.from(await honoRes.arrayBuffer()));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const port = (server.address() as AddressInfo).port;
      t.deps.linksLoopbackOrigin = `http://127.0.0.1:${port}`;
      const verifyRes = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/links/verify-domain`, { admin: true });
      assert.equal(verifyRes.status, 200, verifyRes.text);
      assert.equal(verifyRes.json.ok, true);
      assert.equal(verifyRes.json.apple.ok, true);
      assert.equal(verifyRes.json.android.ok, true);

      const cfgAfter = await t.call("GET", `/admin/v1/workspaces/${wsA.slug}/links/config`, { admin: true });
      assert.ok(cfgAfter.json.domain_verified_at, "domain_verified_at should be set after successful verification");

      const aasaHost = await t.app.request("http://localhost/.well-known/apple-app-site-association", {
        headers: { host: "go.shop-a.example" },
      });
      assert.equal(aasaHost.status, 200);
      assert.match(aasaHost.headers.get("content-type") ?? "", /application\/json/);
      const aasaBody = (await aasaHost.json()) as { applinks: { details: { appIDs: string[] }[] }; appclips: { apps: string[] } };
      assert.deepEqual(aasaBody.applinks.details[0]?.appIDs, ["AB12CD34EF.com.shopalpha.app"]);
      assert.deepEqual(aasaBody.appclips.apps, ["AB12CD34EF.com.shopalpha.app.Clip"]);

      const androidRes = await t.app.request("/.well-known/assetlinks.json", { headers: { host: "go.shop-a.example" } });
      assert.equal(androidRes.status, 200);
      const androidBody = (await androidRes.json()) as { target: { package_name: string; sha256_cert_fingerprints: string[] } }[];
      assert.equal(androidBody[0]?.target.package_name, "com.shopalpha.app");
      assert.deepEqual(androidBody[0]?.target.sha256_cert_fingerprints, [SAMPLE_FP]);

      let mutTriggered = false;
      const raceServer = createServer(async (req, res) => {
        if (!mutTriggered) {
          mutTriggered = true;
          clockMs += 1000;
          await t.call("PUT", `/admin/v1/workspaces/${wsA.slug}/links/config`, {
            admin: true,
            body: {
              custom_domain: "go.shop-a.example",
              brand_name: "Shop Alpha Updated Mid-Flight",
              apple_team_id: "AB12CD34EF",
              apple_bundle_ids: ["com.shopalpha.app"],
              apple_app_clip_ids: ["com.shopalpha.app.Clip"],
              apple_paths: ["/l/*", "/promo/*"],
              ios_app_store_url: "https://apps.apple.com/us/app/id1234567890",
              android_package_name: "com.shopalpha.app",
              android_sha256_fingerprints: [SAMPLE_FP],
            },
          });
        }
        const url = `http://127.0.0.1${req.url ?? "/"}?workspace=${wsA.slug}`;
        const headers = new Headers();
        if (req.headers.host) headers.set("host", req.headers.host);
        const honoRes = await t.app.request(url, { method: req.method, headers });
        res.statusCode = honoRes.status;
        honoRes.headers.forEach((v, k) => res.setHeader(k, v));
        res.end(Buffer.from(await honoRes.arrayBuffer()));
      });
      await new Promise<void>((resolve) => raceServer.listen(0, "127.0.0.1", () => resolve()));
      try {
        t.deps.linksLoopbackOrigin = `http://127.0.0.1:${(raceServer.address() as AddressInfo).port}`;
        const staleVerify = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/links/verify-domain`, { admin: true });
        assert.equal(staleVerify.status, 409, staleVerify.text);
        assert.equal(staleVerify.json.error, "config_changed_during_verification");
      } finally {
        await new Promise<void>((resolve) => raceServer.close(() => resolve()));
      }
      t.deps.linksLoopbackOrigin = `http://127.0.0.1:${port}`;
      const reverified = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/links/verify-domain`, { admin: true });
      assert.equal(reverified.json.ok, true, reverified.text);
    } finally {
      t.deps.linksLoopbackOrigin = undefined;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const badCfg = await t.call("PUT", `/admin/v1/workspaces/${wsB.slug}/links/config`, {
      admin: true,
      body: {
        custom_domain: "metadata.google.internal",
        apple_team_id: "ZZ99YY88XX",
        apple_bundle_ids: ["com.shopbeta.app"],
      },
    });
    assert.equal(badCfg.status, 200);
    const ssrfRes = await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/links/verify-domain`, { admin: true });
    assert.equal(ssrfRes.status, 400);
    assert.equal(ssrfRes.json.ok, false);
    assert.equal(ssrfRes.json.error, "ssrf_blocked_domain");

    const restoreB = await t.call("PUT", `/admin/v1/workspaces/${wsB.slug}/links/config`, {
      admin: true,
      body: { custom_domain: "go.shop-b.example", brand_name: "Shop Beta" },
    });
    assert.equal(restoreB.status, 200);
  });

  it("handles short links, QR SVG, zero-PII link_clicked, single-use Android/iOS/App-Clip deferred resolution, and tenant isolation", async () => {
    const unsafeUrl = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/links`, {
      admin: true,
      body: { target_url: "javascript:alert(1)" },
    });
    assert.equal(unsafeUrl.status, 400);
    const unsafeRoute = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/links`, {
      admin: true,
      body: { target_url: "https://shop-a.example/item/1", app_route: "javascript:alert(1)" },
    });
    assert.equal(unsafeRoute.status, 400);

    const created = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/links`, {
      admin: true,
      body: {
        code: "spring26",
        target_url: "https://shop-a.example/products/rocket-book",
        app_route: "/products/rocket-book",
        campaign_id: "cmp_spring_launch",
        utm_params: { utm_source: "qr_insert", utm_campaign: "spring26" },
      },
    });
    assert.equal(created.status, 201, created.text);
    const linkId = String(created.json.id);
    assert.equal(created.json.short_url, "https://go.shop-a.example/l/spring26");

    const qrRes = await t.app.request(`http://localhost/admin/v1/workspaces/${wsA.slug}/links/${linkId}/qr.svg`, {
      headers: { authorization: `Bearer ${t.deps.adminKey}` },
    });
    assert.equal(qrRes.status, 200);
    assert.match(qrRes.headers.get("content-type") ?? "", /image\/svg\+xml/);
    const qrSvg = await qrRes.text();
    assert.ok(qrSvg.startsWith("<svg ") && qrSvg.includes("</svg>"));

    const overlongBase = `https://${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(30)}.example`;
    const qrTooLong = await t.app.request(
      `http://localhost/admin/v1/workspaces/${wsA.slug}/links/${linkId}/qr.svg?base_url=${encodeURIComponent(overlongBase)}`,
      { headers: { authorization: `Bearer ${t.deps.adminKey}` } },
    );
    assert.equal(qrTooLong.status, 400);
    const qrTooLongJson = (await qrTooLong.json()) as { error: string };
    assert.equal(qrTooLongJson.error, "qr_url_too_long");

    const wsNoDomain = await seedWorkspace(t, { slug: "links-nodomain" });
    const noDomLink = await t.call("POST", `/admin/v1/workspaces/${wsNoDomain.slug}/links`, {
      admin: true,
      body: { target_url: "https://nodomain.example/x" },
    });
    assert.equal(noDomLink.status, 201);
    const qrMissingOrigin = await t.app.request(
      `http://localhost/admin/v1/workspaces/${wsNoDomain.slug}/links/${String(noDomLink.json.id)}/qr.svg`,
      { headers: { authorization: `Bearer ${t.deps.adminKey}` } },
    );
    assert.equal(qrMissingOrigin.status, 400);
    const qrMissingJson = (await qrMissingOrigin.json()) as { error: string };
    assert.equal(qrMissingJson.error, "link_origin_required");

    const wrongHost = await t.app.request(`/l/${String(noDomLink.json.code)}`, {
      headers: { host: "go.shop-a.example" },
    });
    assert.equal(wrongHost.status, 404);

    const webClick = await t.app.request("http://localhost/l/spring26", {
      headers: { host: "go.shop-a.example", "user-agent": "Mozilla/5.0 (Macintosh)", "x-forwarded-for": "198.51.100.42" },
    });
    assert.equal(webClick.status, 302);
    assert.equal(webClick.headers.get("referrer-policy"), "no-referrer");
    assert.equal(webClick.headers.get("cache-control"), "no-store");
    const webLoc = new URL(webClick.headers.get("location")!);
    assert.equal(webLoc.origin, "https://shop-a.example");
    assert.equal(webLoc.searchParams.get("utm_source"), "qr_insert");
    assert.equal(webLoc.searchParams.get("utm_campaign"), "spring26");

    await t.app.flushLinks();

    const storedClicks = await t.deps.db
      .select()
      .from(events)
      .where(and(eq(events.workspaceId, wsA.workspaceId), eq(events.eventName, "link_clicked")));
    assert.equal(storedClicks.length, 1);
    const [linkAfterClick] = await t.deps.db.select().from(shortLinks).where(eq(shortLinks.id, linkId)).limit(1);
    assert.equal(linkAfterClick?.clickCount, 1);
    const payload = storedClicks[0]!.payload as {
      identity?: { instance_id?: string };
      context?: { ip?: unknown; user_agent?: unknown };
      properties?: Record<string, unknown>;
    };
    assert.equal(payload.context?.ip, undefined, "link_clicked must never store raw IP");
    assert.equal(payload.context?.user_agent, undefined, "link_clicked must never store raw user_agent");
    assert.match(payload.identity?.instance_id ?? "", /^lnk_clk_/, "link_clicked must use click-local instance_id");
    assert.notEqual(payload.identity?.instance_id, `link:${linkId}`);
    assert.equal(payload.properties?.campaign_id, "cmp_spring_launch");

    const appResolve = await t.call("GET", "/v1/links/resolve?code=spring26", { key: wsA.writeKey });
    assert.equal(appResolve.status, 200, appResolve.text);
    assert.equal(appResolve.json.app_route, "/products/rocket-book");
    const appResolveWrongWs = await t.call("GET", "/v1/links/resolve?code=spring26", { key: wsB.writeKey });
    assert.equal(appResolveWrongWs.status, 404);

    const androidClick = await t.app.request("http://localhost/l/spring26?platform=android", {
      headers: { host: "go.shop-a.example" },
    });
    assert.equal(androidClick.status, 302);
    const playUrl = new URL(androidClick.headers.get("location")!);
    assert.equal(playUrl.hostname, "play.google.com");
    assert.equal(playUrl.searchParams.get("id"), "com.shopalpha.app");
    const referrerParam = playUrl.searchParams.get("referrer")!;
    assert.ok(referrerParam.startsWith("archway_dl="));

    const crossResolve = await t.call("POST", "/v1/links/deferred/resolve", {
      key: wsB.writeKey,
      body: { mechanism: "play_install_referrer", deferred_token: referrerParam },
    });
    assert.equal(crossResolve.status, 404);

    const playResolved = await t.call("POST", "/v1/links/deferred/resolve", {
      key: wsA.writeKey,
      body: { mechanism: "play_install_referrer", deferred_token: referrerParam, instance_id: "android_dev_1" },
    });
    assert.equal(playResolved.status, 200, playResolved.text);
    assert.equal(playResolved.json.ok, true);
    assert.equal(playResolved.json.app_route, "/products/rocket-book");
    assert.equal(playResolved.json.campaign_id, "cmp_spring_launch");

    const playReplay = await t.call("POST", "/v1/links/deferred/resolve", {
      key: wsA.writeKey,
      body: { mechanism: "play_install_referrer", deferred_token: referrerParam },
    });
    assert.equal(playReplay.status, 404);

    const iosClick = await t.app.request("http://localhost/l/spring26?platform=ios", {
      headers: { host: "go.shop-a.example" },
    });
    assert.equal(iosClick.status, 200);
    assert.match(iosClick.headers.get("content-type") ?? "", /text\/html/);
    assert.match(iosClick.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const iosHtml = await iosClick.text();
    const tokMatch = iosHtml.match(/data-archway-deferred-token="([^"]+)"/);
    assert.ok(tokMatch?.[1], "iOS fallback page should expose explicit deferred token");

    const iosResolved = await t.call("POST", "/v1/links/deferred/resolve", {
      key: wsA.writeKey,
      body: { mechanism: "ios_paste_control", deferred_token: `archway_dl:${tokMatch[1]}` },
    });
    assert.equal(iosResolved.status, 200, iosResolved.text);
    assert.equal(iosResolved.json.app_route, "/products/rocket-book");

    const iosReplay = await t.call("POST", "/v1/links/deferred/resolve", {
      key: wsA.writeKey,
      body: { mechanism: "ios_paste_control", deferred_token: tokMatch[1] },
    });
    assert.equal(iosReplay.status, 404);

    const mintedClip = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/links/${linkId}/deferred-intents`, {
      admin: true,
      body: { mechanism: "app_clip", ttl_seconds: 300 },
    });
    assert.equal(mintedClip.status, 201, mintedClip.text);
    const clipRes = await t.call("POST", "/v1/links/deferred/resolve", {
      key: wsA.writeKey,
      body: { mechanism: "app_clip", deferred_token: mintedClip.json.deferred_token },
    });
    assert.equal(clipRes.status, 200, clipRes.text);
    assert.equal(clipRes.json.mechanism, "app_clip");

    const stitchOff = await t.call("POST", "/v1/links/deferred/resolve", {
      key: wsA.writeKey,
      body: { mechanism: "cdp_identity_stitch", customer_token: "a".repeat(32) },
    });
    assert.equal(stitchOff.status, 404);
    assert.equal(stitchOff.json.error, "cdp_disabled");

    const expiring = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/links/${linkId}/deferred-intents`, {
      admin: true,
      body: { mechanism: "app_clip", ttl_seconds: 60 },
    });
    assert.equal(expiring.status, 201);
    clockMs += 120_000;
    await pruneOnce(t.deps);
    const remaining = await t.deps.db
      .select()
      .from(deferredLinkIntents)
      .where(eq(deferredLinkIntents.id, String(expiring.json.id)));
    assert.equal(remaining.length, 0, "pruneOnce must delete expired deferred_link_intents");
  });

  it("handles 50 concurrent hot-link clicks with exact coalesced click_count and link_clicked events", async () => {
    const created = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/links`, {
      admin: true,
      body: {
        code: "hot50",
        target_url: "https://shop-a.example/drops/hot50",
        utm_params: { utm_source: "blast" },
      },
    });
    assert.equal(created.status, 201, created.text);
    const hotLinkId = String(created.json.id);

    const responses = await Promise.all(
      Array.from({ length: 50 }, () =>
        t.app.request("http://localhost/l/hot50", { headers: { host: "go.shop-a.example" } }),
      ),
    );
    for (const res of responses) {
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("location"), "https://shop-a.example/drops/hot50?utm_source=blast");
    }

    await t.app.flushLinks();

    const [linkRow] = await t.deps.db.select().from(shortLinks).where(eq(shortLinks.id, hotLinkId)).limit(1);
    assert.equal(linkRow?.clickCount, 50, "coalesced batch update must record all 50 concurrent clicks");

    const clickEvents = await t.deps.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM events
          WHERE workspace_id = ${wsA.workspaceId}::uuid
            AND event_name = 'link_clicked'
            AND payload -> 'properties' ->> 'link_id' = ${hotLinkId}`,
    );
    assert.equal(clickEvents.rows[0]?.n, 50, "all 50 link_clicked analytics events must be persisted");
  });
});

describe("Archway Links HTTP API — CDP=1 identity stitch & privacy erasure (real Postgres 18)", () => {
  let t: TestApp;
  let ws: Awaited<ReturnType<typeof seedWorkspace>>;

  before(async () => {
    t = await createTestApp({ cdpEnabled: true });
    ws = await seedWorkspace(t, { slug: "links-cdp" });
  });
  after(async () => {
    await t.drop();
  });

  it("stitches verified CDP customer token across click->install and purges intents on GDPR erasure", async () => {
    const idRes = await t.call("POST", "/v1/identify", {
      key: ws.writeKey,
      body: {
        userId: "shopper_stitch_1",
        traits: { email: "stitch@example.com" },
        context: { consent: { categoryPreferences: { Analytics: true, Advertising: true } } },
      },
    });
    assert.equal(idRes.status, 202, idRes.text);

    const profRes = await t.deps.db.execute<{ profile_id: string }>(
      sql`SELECT profile_id FROM cdp_identities WHERE workspace_id = ${ws.workspaceId}::uuid AND id_value_norm = 'shopper_stitch_1' LIMIT 1`,
    );
    const profileId = String(profRes.rows[0]!.profile_id);

    const tokRes = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/cdp/customer-tokens`, {
      admin: true,
      body: { profile_id: profileId, ttl_sec: 3600 },
    });
    assert.equal(tokRes.status, 201, tokRes.text);
    const customerToken = String(tokRes.json.token);

    const linkRes = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/links`, {
      admin: true,
      body: {
        code: "vipstitch",
        target_url: "https://shop-cdp.example/vip-drop",
        app_route: "/drops/vip",
        campaign_id: "cmp_vip_drop",
      },
    });
    assert.equal(linkRes.status, 201, linkRes.text);
    const linkId = String(linkRes.json.id);

    const anonStartup = await t.call("POST", "/v1/track", {
      key: ws.writeKey,
      body: {
        event_id: "evt_anon_startup_99",
        event_name: "app_opened",
        identity: { instance_id: "ios_anon_install_99" },
        consent: { scope: "analytics" },
      },
    });
    assert.equal(anonStartup.status, 202, anonStartup.text);
    const beforeOwner = await t.deps.db.execute<{ profile_id: string }>(
      sql`SELECT profile_id FROM cdp_identities WHERE workspace_id = ${ws.workspaceId}::uuid AND id_type = 'instance_id' AND id_value_norm = 'ios_anon_install_99' LIMIT 1`,
    );
    assert.equal(beforeOwner.rows.length, 1);
    assert.notEqual(String(beforeOwner.rows[0]!.profile_id), profileId, "pre-stitch app instance should start on an anonymous profile");

    const click = await t.app.request(
      `http://localhost/l/vipstitch?stitch_token=${encodeURIComponent(customerToken)}`,
    );
    assert.equal(click.status, 302);

    const stitched = await t.call("POST", "/v1/links/deferred/resolve", {
      key: ws.writeKey,
      body: {
        mechanism: "cdp_identity_stitch",
        customer_token: customerToken,
        instance_id: "ios_anon_install_99",
        consent_scope: "analytics",
      },
    });
    assert.equal(stitched.status, 200, stitched.text);
    assert.equal(stitched.json.app_route, "/drops/vip");
    assert.equal(stitched.json.campaign_id, "cmp_vip_drop");

    const afterOwner = await t.deps.db.execute<{ profile_id: string }>(
      sql`SELECT profile_id FROM cdp_identities WHERE workspace_id = ${ws.workspaceId}::uuid AND id_type = 'instance_id' AND id_value_norm = 'ios_anon_install_99' LIMIT 1`,
    );
    assert.equal(
      String(afterOwner.rows[0]?.profile_id),
      profileId,
      "consented cdp_identity_stitch must merge pre-existing anonymous app instance_id onto the verified profile",
    );

    const replay = await t.call("POST", "/v1/links/deferred/resolve", {
      key: ws.writeKey,
      body: { mechanism: "cdp_identity_stitch", customer_token: customerToken },
    });
    assert.equal(replay.status, 404);

    const mint2 = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/links/${linkId}/deferred-intents`, {
      admin: true,
      body: { mechanism: "cdp_identity_stitch", profile_id: profileId },
    });
    assert.equal(mint2.status, 201, mint2.text);

    await erasePerson(t.deps, ws.workspaceId, { email: "stitch@example.com" }, "gdpr-links-test");

    const rowsAfterErase = await t.deps.db
      .select()
      .from(deferredLinkIntents)
      .where(and(eq(deferredLinkIntents.workspaceId, ws.workspaceId), eq(deferredLinkIntents.profileId, profileId)));
    assert.equal(rowsAfterErase.length, 0, "erasure must delete all deferred_link_intents bound to erased profile");

    const mintAfterErase = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/links/${linkId}/deferred-intents`, {
      admin: true,
      body: { mechanism: "cdp_identity_stitch", profile_id: profileId },
    });
    assert.equal(mintAfterErase.status, 409);
    assert.equal(mintAfterErase.json.error, "profile_erased");

    const clickAfterErase = await t.app.request(
      `http://localhost/l/vipstitch?stitch_token=${encodeURIComponent(customerToken)}`,
    );
    assert.equal(clickAfterErase.status, 302);
    const rowsAfterClick = await t.deps.db
      .select()
      .from(deferredLinkIntents)
      .where(and(eq(deferredLinkIntents.workspaceId, ws.workspaceId), eq(deferredLinkIntents.profileId, profileId)));
    assert.equal(rowsAfterClick.length, 0, "erased profile must never get a new deferred_link_intent");
  });

  it("does not synthesize throwaway cdp_profiles rows for un-stitched short-link clicks", async () => {
    const linkRes = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/links`, {
      admin: true,
      body: { code: "noprof", target_url: "https://shop-cdp.example/catalog" },
    });
    assert.equal(linkRes.status, 201, linkRes.text);
    const linkId = String(linkRes.json.id);

    const beforeProfiles = await t.deps.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM cdp_profiles WHERE workspace_id = ${ws.workspaceId}::uuid`,
    );

    const clicks = await Promise.all(
      Array.from({ length: 20 }, () => t.app.request("http://localhost/l/noprof")),
    );
    for (const r of clicks) assert.equal(r.status, 302);
    await t.app.flushLinks();

    const afterProfiles = await t.deps.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM cdp_profiles WHERE workspace_id = ${ws.workspaceId}::uuid`,
    );
    assert.equal(
      afterProfiles.rows[0]?.n,
      beforeProfiles.rows[0]?.n,
      "un-stitched link clicks must create 0 throwaway cdp_profiles rows",
    );

    const clickIdentities = await t.deps.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM cdp_identities
          WHERE workspace_id = ${ws.workspaceId}::uuid AND id_value_norm LIKE 'lnk_clk_%'`,
    );
    assert.equal(clickIdentities.rows[0]?.n, 0, "un-stitched link clicks must create 0 throwaway cdp_identities rows");

    const [linkRow] = await t.deps.db.select().from(shortLinks).where(eq(shortLinks.id, linkId)).limit(1);
    assert.equal(linkRow?.clickCount, 20);
    const clickEvents = await t.deps.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM events
          WHERE workspace_id = ${ws.workspaceId}::uuid
            AND event_name = 'link_clicked'
            AND payload -> 'properties' ->> 'link_id' = ${linkId}`,
    );
    assert.equal(clickEvents.rows[0]?.n, 20);
  });
});
