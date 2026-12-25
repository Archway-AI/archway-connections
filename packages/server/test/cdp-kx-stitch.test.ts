import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { erasePerson } from "../src/lifecycle.ts";
import { mintClickToken, withClickToken } from "../src/links/attribution-loop.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const SAMPLE_FP = "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";

describe("Archway click token (_kx) subscriber stitching (real Postgres 18)", () => {
  let t: TestApp;
  let ws: Awaited<ReturnType<typeof seedWorkspace>>;
  let other: Awaited<ReturnType<typeof seedWorkspace>>;
  let profileId: string;
  let webLinkId: string;
  let appLinkId: string;

  const ownerOf = async (instance: string): Promise<string | null> => {
    const res = await t.db.execute<{ profile_id: string }>(
      sql`SELECT profile_id FROM cdp_identities WHERE workspace_id = ${ws.workspaceId}::uuid AND id_type = 'instance_id' AND id_value_norm = ${instance}`,
    );
    return res.rows[0] ? String(res.rows[0].profile_id) : null;
  };
  const knownProfile = async (userId: string, email: string, w = ws): Promise<string> => {
    const res = await t.call("POST", "/v1/identify", {
      key: w.writeKey,
      body: { userId, traits: { email }, context: { consent: { categoryPreferences: { Analytics: true, Advertising: true } } } },
    });
    assert.equal(res.status, 202, res.text);
    const row = await t.db.execute<{ profile_id: string }>(
      sql`SELECT profile_id FROM cdp_identities WHERE workspace_id = ${w.workspaceId}::uuid AND id_type = 'customer_id' AND id_value_norm = ${userId}`,
    );
    return String(row.rows[0]!.profile_id);
  };
  const anonDevice = async (instance: string): Promise<string> => {
    const res = await t.call("POST", "/v1/track", {
      key: ws.writeKey,
      body: { event_id: `evt_${instance}`, event_name: "page_viewed", identity: { instance_id: instance }, consent: { scope: "analytics" } },
    });
    assert.equal(res.status, 202, res.text);
    const owner = await ownerOf(instance);
    assert.ok(owner);
    return owner;
  };
  const stitch = (body: Record<string, unknown>, key = ws.writeKey) => t.call("POST", "/v1/links/click-token/stitch", { key, body });
  const token = (claims: { profileId?: string; linkId?: string; workspaceId?: string } = {}) =>
    mintClickToken(t.deps, { workspaceId: claims.workspaceId ?? ws.workspaceId, profileId: claims.profileId ?? profileId, ...(claims.linkId ? { linkId: claims.linkId } : {}) });
  const conflicts = async (reason: string): Promise<number> => {
    const res = await t.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM cdp_idr_conflicts WHERE workspace_id = ${ws.workspaceId}::uuid AND reason = ${reason}`,
    );
    return res.rows[0]!.n;
  };
  const androidClick = async (code: string, kx: string): Promise<string> => {
    const click = await t.app.request(`http://localhost/l/${code}?platform=android&_kx=${encodeURIComponent(kx)}`);
    assert.equal(click.status, 302);
    const referrer = new URL(click.headers.get("location")!).searchParams.get("referrer");
    assert.ok(typeof referrer === "string" && referrer.startsWith("archway_dl="));
    return referrer;
  };
  const resolveInstall = (deferredToken: string, instance: string, consent: string) =>
    t.call("POST", "/v1/links/deferred/resolve", {
      key: ws.writeKey,
      body: { mechanism: "play_install_referrer", deferred_token: deferredToken, instance_id: instance, consent_scope: consent },
    });

  before(async () => {
    t = await createTestApp({ cdpEnabled: true });
    ws = await seedWorkspace(t, { slug: "kx-stitch" });
    other = await seedWorkspace(t, { slug: "kx-other" });
    profileId = await knownProfile("kx_shopper_1", "kx-shopper@example.com");
    const web = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/links`, {
      admin: true, body: { code: "kxweb", target_url: "https://shop-kx.example/landing?utm_source=email" },
    });
    assert.equal(web.status, 201, web.text);
    webLinkId = String(web.json.id);
    const cfg = await t.call("PUT", `/admin/v1/workspaces/${ws.slug}/links/config`, {
      admin: true, body: { android_package_name: "com.kx.app", android_sha256_fingerprints: [SAMPLE_FP] },
    });
    assert.equal(cfg.status, 200, cfg.text);
    const app = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/links`, {
      admin: true, body: { code: "kxapp", target_url: "https://shop-kx.example/app", app_route: "/drops/1" },
    });
    assert.equal(app.status, 201, app.text);
    appLinkId = String(app.json.id);
  });
  after(async () => {
    await t.drop();
  });

  it("forwards a valid _kx from the click to the landing page, which binds its instance to the profile", async () => {
    const kx = token({ linkId: webLinkId });
    const messageUrl = withClickToken("https://go.kx.example/l/kxweb?utm_medium=email#top", kx);
    assert.equal(new URL(messageUrl).searchParams.get("_kx"), kx);
    assert.equal(new URL(messageUrl).hash, "#top");

    const click = await t.app.request(`http://localhost/l/kxweb?_kx=${encodeURIComponent(kx)}`);
    assert.equal(click.status, 302);
    assert.equal(click.headers.get("cache-control"), "no-store");
    const landing = new URL(click.headers.get("location")!);
    assert.equal(landing.origin + landing.pathname, "https://shop-kx.example/landing");
    assert.equal(landing.searchParams.get("_kx"), kx);

    const res = await stitch({ click_token: landing.searchParams.get("_kx"), instance_id: "web_kx_fresh", consent_scope: "analytics" });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json, { stitched: true });
    assert.equal(await ownerOf("web_kx_fresh"), profileId);
  });

  it("merges the anonymous profile that owned the instance into the token's profile", async () => {
    const anon = await anonDevice("web_kx_anon");
    assert.notEqual(anon, profileId);
    const res = await stitch({ click_token: token(), instance_id: "web_kx_anon", consent_scope: "marketing" });
    assert.deepEqual(res.json, { stitched: true });
    assert.equal(await ownerOf("web_kx_anon"), profileId);
    const merge = await t.db.execute<{ reason: string }>(
      sql`SELECT reason FROM cdp_profile_merges WHERE workspace_id = ${ws.workspaceId}::uuid AND from_profile_id = ${anon}::uuid AND to_profile_id = ${profileId}::uuid`,
    );
    assert.deepEqual(merge.rows.map((r) => r.reason), ["anon_to_known"]);
    const gone = await t.db.execute(sql`SELECT 1 FROM cdp_profiles WHERE workspace_id = ${ws.workspaceId}::uuid AND profile_id = ${anon}::uuid`);
    assert.equal(gone.rowCount, 0);
  });

  it("refuses expired, tampered, wrong-workspace, malformed and oversized tokens, and never breaks the redirect", async () => {
    const anon = await anonDevice("web_kx_bad_tokens");
    const expired = mintClickToken({ ...t.deps, now: () => new Date(Date.now() - 2 * 3600_000) }, { workspaceId: ws.workspaceId, profileId, ttlSec: 3600 });
    const [version, payload, sig] = token().split(".") as [string, string, string];
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    const tampered = `${version}.${Buffer.from(JSON.stringify({ ...claims, p: anon })).toString("base64url")}.${sig}`;
    const otherProfile = await knownProfile("kx_other_1", "kx-other@example.com", other);
    const wrongWorkspace = token({ workspaceId: other.workspaceId, profileId: otherProfile });
    for (const bad of [expired, tampered, wrongWorkspace, "k1.not.valid", "garbage"]) {
      const res = await stitch({ click_token: bad, instance_id: "web_kx_bad_tokens", consent_scope: "analytics" });
      assert.equal(res.status, 401, bad);
      assert.deepEqual(res.json, { error: "invalid_click_token" });

      const click = await t.app.request(`http://localhost/l/kxweb?_kx=${encodeURIComponent(bad)}`);
      assert.equal(click.status, 302, "an invalid _kx must not break the redirect");
      assert.equal(new URL(click.headers.get("location")!).searchParams.get("_kx"), bad, "another vendor's _kx still reaches the target");
    }
    const oversized = await stitch({ click_token: `k1.${"a".repeat(600)}.b`, instance_id: "web_kx_bad_tokens" });
    assert.equal(oversized.status, 400);
    // The other workspace's own token works only there.
    const elsewhere = await stitch({ click_token: wrongWorkspace, instance_id: "web_kx_bad_tokens", consent_scope: "analytics" }, other.writeKey);
    assert.deepEqual(elsewhere.json, { stitched: true });
    assert.equal(await ownerOf("web_kx_bad_tokens"), anon, "no invalid token moved the instance in this workspace");
  });

  it("binds nothing without analytics or marketing consent", async () => {
    const anon = await anonDevice("web_kx_no_consent");
    for (const consent of ["denied", "unknown", undefined]) {
      const res = await stitch({ click_token: token(), instance_id: "web_kx_no_consent", ...(consent ? { consent_scope: consent } : {}) });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, { stitched: false }, String(consent));
    }
    assert.equal(await ownerOf("web_kx_no_consent"), anon);
  });

  it("refuses a denylisted instance id and logs the conflict", async () => {
    const put = await t.call("PUT", `/admin/v1/workspaces/${ws.slug}/cdp/idr-policy`, { admin: true, body: { denylist_values: ["kiosk-shared-1"] } });
    assert.equal(put.status, 200, put.text);
    try {
      const before = await conflicts("denylisted_identifier");
      const res = await stitch({ click_token: token(), instance_id: "kiosk-shared-1", consent_scope: "analytics" });
      assert.deepEqual(res.json, { stitched: false });
      assert.equal(await ownerOf("kiosk-shared-1"), null);
      assert.equal(await conflicts("denylisted_identifier"), before + 1);
    } finally {
      await t.call("PUT", `/admin/v1/workspaces/${ws.slug}/cdp/idr-policy`, { admin: true, body: { denylist_values: [] } });
    }
  });

  it("refuses an erased profile and an erased instance", async () => {
    const erased = await knownProfile("kx_erased_1", "kx-erased@example.com");
    const erasedToken = token({ profileId: erased });
    await erasePerson(t.deps, ws.workspaceId, { email: "kx-erased@example.com" }, "kx-test");
    const res = await stitch({ click_token: erasedToken, instance_id: "web_kx_after_erasure", consent_scope: "analytics" });
    assert.deepEqual(res.json, { stitched: false });
    assert.equal(await ownerOf("web_kx_after_erasure"), null);

    await anonDevice("web_kx_erased_device");
    await erasePerson(t.deps, ws.workspaceId, { instance_id: "web_kx_erased_device" }, "kx-test-device");
    const device = await stitch({ click_token: token(), instance_id: "web_kx_erased_device", consent_scope: "analytics" });
    assert.deepEqual(device.json, { stitched: false });
    assert.equal(await ownerOf("web_kx_erased_device"), null);
  });

  it("carries the profile of a valid click to the app that installs from it", async () => {
    const anon = await anonDevice("android_kx_1");
    const resolved = await resolveInstall(await androidClick("kxapp", token({ linkId: appLinkId })), "android_kx_1", "analytics");
    assert.equal(resolved.status, 200, resolved.text);
    assert.equal(resolved.json.app_route, "/drops/1");
    assert.equal(await ownerOf("android_kx_1"), profileId);
    assert.notEqual(anon, profileId);
  });

  it("does not bind the installing app without consent, with a token for another link, or for an erased profile", async () => {
    const denied = await resolveInstall(await androidClick("kxapp", token()), "android_kx_denied", "denied");
    assert.equal(denied.status, 200, denied.text);
    assert.equal(await ownerOf("android_kx_denied"), null);

    const mismatchToken = await androidClick("kxapp", token({ linkId: webLinkId }));
    const intent = await t.db.execute<{ profile_id: string | null }>(
      sql`SELECT profile_id FROM deferred_link_intents WHERE workspace_id = ${ws.workspaceId}::uuid AND link_id = ${appLinkId}::uuid AND consumed_at IS NULL`,
    );
    assert.deepEqual(intent.rows.map((r) => r.profile_id), [null], "a token bound to another link leaves no profile on the intent");
    await resolveInstall(mismatchToken, "android_kx_mismatch", "analytics");
    const mismatchOwner = await ownerOf("android_kx_mismatch");
    assert.notEqual(mismatchOwner, profileId);

    const gone = await knownProfile("kx_erased_2", "kx-erased-2@example.com");
    const goneToken = token({ profileId: gone });
    await erasePerson(t.deps, ws.workspaceId, { email: "kx-erased-2@example.com" }, "kx-test-2");
    const erasedClick = await androidClick("kxapp", goneToken);
    const erasedIntent = await t.db.execute<{ profile_id: string | null }>(
      sql`SELECT profile_id FROM deferred_link_intents WHERE workspace_id = ${ws.workspaceId}::uuid AND link_id = ${appLinkId}::uuid AND consumed_at IS NULL`,
    );
    assert.deepEqual(erasedIntent.rows.map((r) => r.profile_id), [null]);
    await resolveInstall(erasedClick, "android_kx_erased", "analytics");
    assert.notEqual(await ownerOf("android_kx_erased"), gone);
  });
});
