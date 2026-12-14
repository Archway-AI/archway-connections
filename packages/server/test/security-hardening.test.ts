import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  ADAPTERS,
  chQuery,
  clickhouseUrlProblem,
  webhookDnsProblem,
  webhookUrlProblem,
} from "@archwayai/connections-destinations";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { signCustomerToken } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { SlackWebhookNotifier } from "../src/alerts.ts";
import { seal, unseal } from "../src/secrets.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("Server adversarial security hardening (real Postgres 18)", () => {
  const prevSecretKey = randomBytes(32).toString("base64");
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let wOther: Awaited<ReturnType<typeof seedWorkspace>>;
  const clock = new Date("2026-12-14T12:00:00Z");

  before(async () => {
    t = await createTestApp({
      adapters: { ...ADAPTERS, fake_marketing: fakeAdapter("fake_marketing", "marketing") },
      credentials: new EnvCredentialSource({
        CONNECTIONS_SHOP_FAKE_MARKETING_TOKEN: 'tok"quote\\secret_9876',
      }),
      now: () => clock,
      cdpEnabled: true,
      trustProxy: true,
      previousSecretKeys: [prevSecretKey],
    });
    w = await seedWorkspace(t, {
      slug: "sec-shop",
      shop: "sec.example.com",
      scope: "marketing",
      destinations: [{ type: "fake_marketing", name: "ads", credentialRef: "shop" }],
    });
    wOther = await seedWorkspace(t, { slug: "other-shop", shop: "other.example.com", scope: "marketing" });
  });

  after(async () => {
    await t.drop();
  });

  it("P0-1 & P0-2: rejects SQL guard parser-differential attacks and ClickHouse/Postgres forbidden functions via /retl/syncs", async () => {
    for (const badSql of [
      "SELECT /* /* */ ' ; DROP TABLE events; -- */ 1 AS id",
      "SELECT 'a\\' ; DROP TABLE events; --' AS id",
      "SELECT set_config('statement_timeout', '0', true) AS id",
      "SELECT * FROM url('http://169.254.169.254/latest/meta-data', 'RawBLOB')",
    ]) {
      const r = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs`, {
        admin: true,
        body: {
          name: `bad_${randomUUID().slice(0, 6)}`,
          driver: "postgres",
          connection_ref: "wh",
          query_sql: badSql,
          primary_key_column: "id",
        },
      });
      assert.equal(r.status, 400, `expected 400 for bad rETL SQL: ${badSql}`);
    }
  });

  it("P0-3: blocks stored XSS/open-redirect action_url, embedded payload/element URLs, NUL bytes, and cross-workspace campaign_id", async () => {
    const profileId = randomUUID();
    for (const badUrl of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,hi", "//evil.example/x", "/\\evil.example"]) {
      const r = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/in-app/messages`, {
        admin: true,
        body: { profile_id: profileId, payload: { title: "hi" }, action_url: badUrl },
      });
      assert.equal(r.status, 400, `expected 400 for action_url=${badUrl}`);
    }

    // Embedded unsafe URL in payload & campaign elements rejected
    const badPayloadUrl = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/in-app/messages`, {
      admin: true,
      body: { profile_id: profileId, payload: { cta: { href: "javascript:alert(1)" } } },
    });
    assert.equal(badPayloadUrl.status, 400);

    const badCampaignEl = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/in-app/campaigns`, {
      admin: true,
      body: { name: "XSS", trigger_rule: { eventName: "page_view" }, elements: [{ type: "button", url: "javascript:alert(1)" }] },
    });
    assert.equal(badCampaignEl.status, 400);

    // NUL byte rejected with 400 (never 500)
    const nulMsg = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/in-app/messages`, {
      admin: true,
      body: { profile_id: profileId, payload: { title: "bad\u0000text" } },
    });
    assert.equal(nulMsg.status, 400);

    // Cross-workspace campaign_id rejected with 404
    const otherCmp = await t.call("POST", `/admin/v1/workspaces/${wOther.slug}/cdp/in-app/campaigns`, {
      admin: true,
      body: { name: "Other", trigger_rule: { eventName: "page_view" }, elements: [] },
    });
    assert.equal(otherCmp.status, 201);
    const crossRef = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/in-app/messages`, {
      admin: true,
      body: { profile_id: profileId, campaign_id: otherCmp.json.campaign_id, payload: { title: "Cross" } },
    });
    assert.equal(crossRef.status, 404);
    assert.equal(crossRef.json.error, "campaign_not_found");
  });

  it("P0-4: blocks IPv6 webhook bypasses, DNS private answers, ClickHouse URL creds/query/redirects, and Slack redirects", async () => {
    assert.match(webhookUrlProblem("https://[::7f00:1]/hook") ?? "", /private or reserved/);
    assert.match(webhookUrlProblem("https://[::ffff:0:a9fe:a9fe]/hook") ?? "", /private or reserved/);
    assert.match(webhookUrlProblem("https://[2002:7f00:1::]/hook") ?? "", /private or reserved/);
    assert.match(
      (await webhookDnsProblem("https://rebind.example/hook", {}, async () => [{ address: "127.0.0.1", family: 4 }])) ?? "",
      /private or reserved/,
    );

    assert.match(clickhouseUrlProblem("http://user:pass@127.0.0.1:8123", { CLICKHOUSE_URL: "http://127.0.0.1:8123" }) ?? "", /embedded credentials/);
    assert.match(clickhouseUrlProblem("http://127.0.0.1:8123/?password=secret", { CLICKHOUSE_URL: "http://127.0.0.1:8123" }) ?? "", /query parameters/);

    await assert.rejects(
      () =>
        chQuery(
          {
            url: "http://127.0.0.1:8123",
            fetch: (async () => new Response("", { status: 302, headers: { location: "http://169.254.169.254/" } })) as typeof fetch,
          },
          "SELECT 1",
        ),
      /redirect refused/,
    );

    const slack = new SlackWebhookNotifier(
      "https://hooks.slack.com/services/T/B/X",
      (async () => new Response("", { status: 302, headers: { location: "http://127.0.0.1/" } })) as typeof fetch,
    );
    await assert.rejects(
      () => slack.notify({ kind: "lag", destinationId: "d1", destination: "ads", type: "meta", message: "lag", value: 10, at: clock }),
      /refused redirect/,
    );
  });

  it("P1-1 & P1-6: strips targeting metadata on /v1/in-app/eligible, enforces shopper rate limits, body limits, header/query conflict 403, and dual-key rotation", async () => {
    const profileId = randomUUID();
    await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/in-app/campaigns`, {
      admin: true,
      body: { name: "AnonBanner", status: "live", allow_anonymous: true, required_audience_ids: [], excluded_audience_ids: ["secret_excl_aud"], trigger_rule: { eventName: "page_view" }, elements: [] },
    });

    const elig = await t.call("GET", `/v1/in-app/eligible?workspace_id=${w.workspaceId}`, {
      headers: { "x-archway-cid": "cid_meta_check" },
    });
    assert.equal(elig.status, 200);
    assert.equal(elig.json.campaigns[0].requiredAudienceIds, undefined);
    assert.equal(elig.json.campaigns[0].excludedAudienceIds, undefined);

    // Dual-key token rotation: token signed with prevSecretKey still verifies!
    const oldHmacKey = (await import("node:crypto")).createHmac("sha256", Buffer.from(prevSecretKey, "base64")).update("archway-customer-inbox-v1").digest("hex");
    const rotatedTok = signCustomerToken({ workspaceId: w.workspaceId, profileId, nowSec: Math.floor(clock.getTime() / 1000), ttlSec: 600 }, oldHmacKey);
    const okInbox = await t.call("GET", "/v1/inbox", { key: rotatedTok, headers: { "x-archway-workspace": w.workspaceId } });
    assert.equal(okInbox.status, 200, okInbox.text);

    // Conflicting x-archway-workspace header and workspace_id query returns 403 (query cannot override gateway header!)
    const conflict = await t.call("GET", `/v1/inbox?workspace_id=${w.workspaceId}`, {
      key: rotatedTok,
      headers: { "x-archway-workspace": wOther.workspaceId },
    });
    assert.equal(conflict.status, 403);
    assert.equal(conflict.json.error, "workspace_mismatch");

    // Body limit on /v1/inbox/* returns 413
    const hugeInbox = await t.call("POST", "/v1/inbox/mark-all-read", {
      key: rotatedTok,
      raw: "x".repeat(40 * 1024),
    });
    assert.equal(hugeInbox.status, 413);

    // Body limit on /admin/v1/* returns 413
    const hugeAdmin = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/compile`, {
      admin: true,
      raw: "x".repeat(1100 * 1024),
    });
    assert.equal(hugeAdmin.status, 413);

    // Shopper rate limiter returns 429 on burst > 120/min
    let hit429 = false;
    for (let i = 0; i < 125; i++) {
      const r = await t.call("GET", `/v1/in-app/eligible?workspace_id=${w.workspaceId}`, {
        headers: { "x-archway-cid": "cid_burst_test" },
      });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true, "expected shopper endpoint to enforce 429 rate limit");
  });

  it("P1-2: event_name='constructor' on /v1/track and type='constructor' on /destinations never throw HTTP 500", async () => {
    const tr = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: evt({ event_name: "constructor" }),
    });
    assert.equal(tr.status, 202, tr.text);

    const badDest = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations`, {
      admin: true,
      body: { type: "constructor", name: "proto-dest" },
    });
    assert.equal(badDest.status, 400);
    assert.match(badDest.text, /unknown destination type/);
  });

  it("P1-3: /cdp/audiences/resolve never leaks raw Postgres error text on malformed attribute cast", async () => {
    const pid = randomUUID();
    await t.deps.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes) VALUES (${w.workspaceId}::uuid, ${pid}::uuid, '{"ltv_minor":"SENSITIVE_NOT_A_NUMBER_999"}'::jsonb)`,
    );
    const res = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/resolve`, {
      admin: true,
      body: {
        ir: {
          version: "audience-ir/1",
          workspaceId: w.workspaceId,
          parentModel: "customers",
          root: { kind: "property", property: "ltv_minor", op: "gte", value: 100 },
        },
      },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, "resolve_refused");
    assert.equal(res.json.detail, "invalid_query_value");
    assert.ok(!res.text.includes("SENSITIVE_NOT_A_NUMBER_999"), `raw PG value leaked: ${res.text}`);
    assert.ok(!res.text.includes("invalid input syntax"), `raw PG error leaked: ${res.text}`);
  });

  it("P1-8, P1-9, P1-10, P1-11: credential_ref regex, quote-safe test-send scrub, strict GCM tag/AAD/rotation, retl_sync_state erasure & safe sink error", async () => {
    // credential_ref rejects spaces/punctuation
    const badRef = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations`, {
      admin: true,
      body: { type: "fake_marketing", name: "bad-ref", credential_ref: "bad ref!" },
    });
    assert.equal(badRef.status, 400);

    // test-send handles credentials containing double quotes & backslashes without HTTP 500 and scrubs cleanly
    const ts = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.ads}/test-send`, {
      admin: true,
      body: {},
    });
    assert.equal(ts.status, 200, ts.text);
    assert.ok(!ts.text.includes('tok"quote\\secret_9876'));

    // secrets.ts rejects truncated GCM auth tags, extra segments, and cross-AAD decryption, while supporting key rotation
    const k1 = randomBytes(32).toString("base64");
    const k2 = randomBytes(32).toString("base64");
    const s1 = seal("top-secret", k1);
    const parts = s1.split(".");
    // Truncate auth tag to 4 bytes -> MUST throw!
    const shortTag = Buffer.from(parts[2]!, "base64url").subarray(0, 4).toString("base64url");
    assert.throws(() => unseal(`${parts[0]}.${parts[1]}.${shortTag}.${parts[3]}`, k1), /invalid sealed secret/);
    assert.throws(() => unseal(`${s1}.extra`, k1), /unrecognised sealed secret/);
    // v2 AAD binding
    const s2 = seal("ws-secret", k1, { aad: "ws-a:hmac" });
    assert.equal(unseal(s2, k2, { previousSecretKeys: [k1], aad: "ws-a:hmac" }), "ws-secret");
    assert.throws(() => unseal(s2, k1, { aad: "ws-b:hmac" }));

    // Mismatched checkout_id prevents forged pixel from unlocking unknown consent on Commerce purchase
    const wUnknown = await seedWorkspace(t, {
      slug: "sec-unknown-shop",
      shop: "sec-unknown.example.com",
      scope: "unknown",
    });
    const px = await t.call("POST", `/admin/v1/workspaces/${wUnknown.slug}/sources`, {
      admin: true,
      body: { kind: "pixel", name: "sec-px", default_consent_scope: "unknown" },
    });
    const pixelKey = px.json.write_key as string;
    const forgedPx = await t.call("POST", "/v1/track", {
      key: pixelKey,
      body: {
        event_id: "forged_px_7001",
        event_name: "purchase_observed",
        occurred_at: clock.toISOString(),
        identity: { instance_id: "cid_attacker" },
        consent: { scope: "marketing" },
        properties: { order_id: "7001", checkout_id: "ck_WRONG", currency: "USD", value_minor: 2400 },
      },
    });
    assert.equal(forgedPx.status, 202);
    const rawOrder = JSON.stringify({
      id: 7001,
      email: "victim7001@example.com",
      currency: "USD",
      totalMinor: "2500",
      checkout_token: "ck_REAL_7001",
      processed_at: clock.toISOString(),
      created_at: clock.toISOString(),
      line_items: [{ sku: "S1", quantity: 1, price: "25.00" }],
    });
    const engRes = await t.call("POST", "/v1/sources/engine", {
      raw: rawOrder,
      headers: {
        "x-shopify-topic": "orders/paid",
        "x-shopify-shop-domain": "sec-unknown.example.com",
        "x-shopify-hmac-sha256": signShopifyBody(rawOrder, wUnknown.engineSecret),
      },
    });
    assert.equal(engRes.status, 202);
    assert.equal(engRes.json.consent_scope, "unknown", "mismatched checkout_id must NOT unlock unknown consent");

    // Erasure purges retl_sync_state rows AND never stores raw erased identifiers in erasure_receipts.sinks on sink error
    const sync = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs`, {
      admin: true,
      body: { name: "vip", driver: "postgres", connection_ref: "wh", query_sql: "SELECT 1 AS id", primary_key_column: "id" },
    });
    assert.equal(sync.status, 201);
    await t.deps.db.execute(
      sql`INSERT INTO retl_sync_state (sync_id, row_key, row_hash, status, version, last_consent_scope, last_identity, last_seen_at)
          VALUES (${sync.json.id}::uuid, 'u_erase_retl', 'hash1', 'active', 1, 'analytics', '{"user_id":"u_erase_retl"}'::jsonb, now())`,
    );
    t.deps.erasureSinks = [
      {
        name: "clickhouse",
        async erase() {
          const e = new Error("ClickHouse HTTP 500: DELETE FROM events WHERE person_keys = 'uid:u_erase_retl' failed") as Error & { status?: number };
          e.status = 500;
          throw e;
        },
      },
    ];
    try {
      const er = await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, {
        admin: true,
        body: { user_id: "u_erase_retl" },
      });
      assert.equal(er.status, 200);
      assert.equal(er.json.status, "partial");
      assert.ok(!JSON.stringify(er.json.sinks).includes("u_erase_retl"), `erased id leaked in sink receipt: ${JSON.stringify(er.json.sinks)}`);
      const left = await t.deps.db.execute(sql`SELECT count(*)::int AS n FROM retl_sync_state WHERE sync_id = ${sync.json.id}::uuid`);
      assert.equal((left.rows[0] as { n: number }).n, 0, "retl_sync_state must be purged by erasePerson");
    } finally {
      t.deps.erasureSinks = undefined;
    }
  });

  it("P2-1, P2-2, P2-3: proxy IP spoofing guard, strict admin query/UUID validation, poison erasure 400, stripped destination config, and backup.sh password isolation", async () => {
    // Rightmost valid IP selected from multi-hop XFF (spoofed leftmost ignored), invalid/oversized XFF ignored
    const xff = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.77" },
      body: evt({ event_id: "xff_check_001" }),
    });
    assert.equal(xff.status, 202);
    const evRow = await t.deps.db.execute<{ ip: string }>(sql`SELECT payload -> 'context' ->> 'ip' AS ip FROM events WHERE event_id = 'xff_check_001'`);
    assert.equal(evRow.rows[0]?.ip, "203.0.113.77");

    // Admin query/UUID validation never returns 500
    assert.equal((await t.call("GET", `/admin/v1/workspaces/${w.slug}/log?limit=abc`, { admin: true })).status, 400);
    assert.equal((await t.call("GET", `/admin/v1/workspaces/${w.slug}/log?before_id=1.5`, { admin: true })).status, 400);
    assert.equal((await t.call("GET", `/admin/v1/workspaces/${w.slug}/log?destination_id=not-a-uuid`, { admin: true })).status, 400);
    assert.equal((await t.call("GET", `/admin/v1/workspaces/${w.slug}/events?source_id=------------------------------------`, { admin: true })).status, 400);
    assert.equal((await t.call("GET", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.ads}/health?hours=-5`, { admin: true })).status, 400);
    assert.equal((await t.call("GET", `/admin/v1/workspaces/${w.slug}/destinations/------------------------------------/health`, { admin: true })).status, 404);
    assert.equal((await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, { admin: true, body: { user_id: "null" } })).status, 400);

    // Destination config strips unknown extra keys via Zod
    const createdDest = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations`, {
      admin: true,
      body: { type: "fake_marketing", name: "stripped-cfg", config: { unexpected_extra: "should_be_removed" } },
    });
    assert.equal(createdDest.status, 201);
    assert.equal(createdDest.json.config.unexpected_extra, undefined);

    // backup.sh keeps Postgres password off pg_dump argv and skips ClickHouse cleanly when CLICKHOUSE_URL is unset
    const tmp = mkdtempSync(join(tmpdir(), "backup-sec-"));
    try {
      const stubs = join(tmp, "stubs");
      mkdirSync(stubs, { recursive: true });
      writeFileSync(
        join(stubs, "pg_dump"),
        `#!/bin/sh\nprintf '%s\\n' "$@" > "${tmp}/pg.argv"\nprintf '%s' "\${PGPASSWORD:-}" > "${tmp}/pg.pass"\nfor a in "$@"; do case "$a" in --file=*) : > "\${a#--file=}";; esac; done\n`,
      );
      chmodSync(join(stubs, "pg_dump"), 0o755);
      const script = new URL("../../../deploy/single-host/backup.sh", import.meta.url).pathname;
      const run = spawnSync("/bin/sh", [script], {
        encoding: "utf8",
        env: {
          PATH: `${stubs}:/usr/bin:/bin`,
          BACKUP_DIR: join(tmp, "pg"),
          DATABASE_URL: "postgresql://conn:SUPER_SECRET_PG_PASS@127.0.0.1:5432/connections",
        },
      });
      assert.equal(run.status, 0, run.stderr);
      const pgArgv = readFileSync(join(tmp, "pg.argv"), "utf8");
      const pgPass = readFileSync(join(tmp, "pg.pass"), "utf8");
      assert.ok(!pgArgv.includes("SUPER_SECRET_PG_PASS"), `Postgres password leaked on pg_dump argv: ${pgArgv}`);
      assert.equal(pgPass, "SUPER_SECRET_PG_PASS");

      // Invalid CLICKHOUSE_DATABASE rejected cleanly
      const badDb = spawnSync("/bin/sh", [script], {
        encoding: "utf8",
        env: {
          PATH: `${stubs}:/usr/bin:/bin`,
          BACKUP_DIR: join(tmp, "pg2"),
          DATABASE_URL: "postgresql://conn:pw@127.0.0.1:5432/connections",
          CLICKHOUSE_URL: "http://127.0.0.1:8123",
          CLICKHOUSE_DATABASE: "connections`; DROP TABLE x; --",
        },
      });
      assert.notEqual(badDb.status, 0);
      assert.match(badDb.stderr, /invalid CLICKHOUSE_DATABASE/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
