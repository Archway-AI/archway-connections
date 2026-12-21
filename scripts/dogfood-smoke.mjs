#!/usr/bin/env node
// End-to-end dogfood smoke verification for Archway Connections over real HTTP:
//   - Mode 1 (default): runs against an already-running server (`CONNECTIONS_URL` + `CONNECTIONS_ADMIN_KEY`).
//   - Mode 2 (`--spawn`): spawns a real Connections HTTP server against `DATABASE_URL` with `CONNECTIONS_CDP_ENABLED=0`
//     (Monday routing-only), verifies paired purchase accuracy ($24 browser hold vs $25 Commerce verified, $5+$7=$12 refunds,
//     PII-safe order trace), then restarts on the SAME Postgres 18 database with `CONNECTIONS_CDP_ENABLED=1` (Month 2/Month 6)
//     to prove zero data loss, Privacy Firewall, Journey exit simulation, Signed-Token Bell Inbox, XSS guard, and Campaigns HTTP seam.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SPAWN_MODE = process.argv.includes("--spawn");

const signShopify = (rawBody, secret) =>
  createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");

async function api(baseUrl, method, path, { adminKey, token, rawBody, body, headers = {} } = {}) {
  const hdrs = { ...headers };
  if (adminKey) hdrs.authorization = `Bearer ${adminKey}`;
  else if (token) hdrs.authorization = `Bearer ${token}`;
  const payload = rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined);
  if (payload !== undefined && !hdrs["content-type"]) hdrs["content-type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, { method, headers: hdrs, body: payload, redirect: "manual" });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json };
}

async function waitHealthy(baseUrl, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/healthz`);
      if (r.ok) return;
    } catch {
      // retry until server listens
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Connections server at ${baseUrl} did not become healthy within ${timeoutMs}ms`);
}

function startLocalCaptureWebhook() {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/ingest`,
        received,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function runMondayRoutingCheck(baseUrl, adminKey, { expectCdpOff = false, webhookCaptureUrl, onWorkspace } = {}) {
  const health = await api(baseUrl, "GET", "/healthz");
  assert.equal(health.status, 200, health.text);
  assert.equal(health.json?.ok, true);

  const suffix = randomBytes(4).toString("hex");
  const slug = `dogfood-${suffix}`;
  const shopDomain = `${slug}.example.com`;
  const ws = await api(baseUrl, "POST", "/admin/v1/workspaces", {
    adminKey,
    body: { slug, name: `Dogfood ${suffix}`, shop_domain: shopDomain },
  });
  assert.equal(ws.status, 201, ws.text);
  const workspaceId = ws.json.id;
  await onWorkspace?.(workspaceId);

  const pxSrc = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/sources`, {
    adminKey,
    body: { kind: "pixel", name: "storefront-pixel", default_consent_scope: "unknown" },
  });
  assert.equal(pxSrc.status, 201, pxSrc.text);
  const pixelKey = pxSrc.json.write_key;

  const engSrc = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/sources`, {
    adminKey,
    body: { kind: "engine", name: "commerce-engine", default_consent_scope: "unknown" },
  });
  assert.equal(engSrc.status, 201, engSrc.text);
  const engineSecret = engSrc.json.hmac_secret;

  if (webhookCaptureUrl) {
    const dest = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/destinations`, {
      adminKey,
      body: {
        type: "webhook",
        name: "local-capture",
        enabled: true,
        credential_ref: "dogfood",
        // Exclude observational browser purchase_observed so this webhook acts as a verified-conversion consumer.
        event_filter: { exclude: ["purchase_observed"] },
        config: { url: webhookCaptureUrl, mode: "single" },
      },
    });
    assert.equal(dest.status, 201, dest.text);
  }

  // Optional live vendor sandbox test-send when operator configures sandbox credentials + IDs.
  // Sandbox destinations are created with `enabled: false` so RUN_WORKER=1 never forwards synthetic dogfood traffic to live pixels.
  if (
    process.env.DOGFOOD_META_PIXEL_ID &&
    process.env.DOGFOOD_META_TEST_EVENT_CODE &&
    process.env.CONNECTIONS_DOGFOOD_META_ACCESS_TOKEN
  ) {
    const metaDest = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/destinations`, {
      adminKey,
      body: {
        type: "meta",
        name: "meta-sandbox",
        enabled: false,
        test_mode: true,
        credential_ref: "dogfood",
        config: {
          pixelId: process.env.DOGFOOD_META_PIXEL_ID,
          testEventCode: process.env.DOGFOOD_META_TEST_EVENT_CODE,
        },
      },
    });
    assert.equal(metaDest.status, 201, metaDest.text);
    const ts = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/destinations/${metaDest.json.id}/test-send`, {
      adminKey,
      body: {},
    });
    assert.equal(ts.status, 200, ts.text);
    assert.ok(Array.isArray(ts.json?.outcomes) && ts.json.outcomes.length > 0 && ts.json.outcomes.every((o) => o?.ok === true), `Meta sandbox test-send failed: ${ts.text}`);
    console.log(`✔ Optional Meta CAPI sandbox test-send passed (${ts.json.outcomes.length} ok)`);
  }

  if (process.env.DOGFOOD_GA4_MEASUREMENT_ID && process.env.CONNECTIONS_DOGFOOD_GA4_API_SECRET) {
    const ga4Dest = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/destinations`, {
      adminKey,
      body: {
        type: "ga4",
        name: "ga4-sandbox",
        enabled: false,
        test_mode: true,
        credential_ref: "dogfood",
        config: { measurementId: process.env.DOGFOOD_GA4_MEASUREMENT_ID },
      },
    });
    assert.equal(ga4Dest.status, 201, ga4Dest.text);
    const ts = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/destinations/${ga4Dest.json.id}/test-send`, {
      adminKey,
      body: {},
    });
    assert.equal(ts.status, 200, ts.text);
    assert.ok(Array.isArray(ts.json?.outcomes) && ts.json.outcomes.length > 0 && ts.json.outcomes.every((o) => o?.ok === true), `GA4 sandbox test-send failed: ${ts.text}`);
    console.log(`✔ Optional GA4 DebugView sandbox test-send passed (${ts.json.outcomes.length} ok)`);
  }

  const nowIso = new Date().toISOString();
  const orderNum = Math.floor(100_000 + Math.random() * 899_999);
  const orderId = String(orderNum);
  const buyerEmail = `dogfood.${orderId}@example.com`;

  // 1. Browser pixel reports $24.00 purchase_observed with marketing consent -> held cleanly in paired shop.
  const pxRes = await api(baseUrl, "POST", "/v1/batch", {
    token: pixelKey,
    body: {
      protocol_version: "archway.event.v1",
      sent_at: nowIso,
      consent: {
        consent_scope: "marketing",
        analytics_storage: "granted",
        ad_storage: "granted",
        ad_user_data: "granted",
        ad_personalization: "granted",
        source: "cmp",
      },
      events: [
        {
          protocol_version: "archway.event.v1",
          event_id: `px_purchase_${orderId}`,
          type: "track",
          event_name: "purchase_observed",
          occurred_at: nowIso,
          source: "web",
          identity: { instance_id: `cid_${orderId}`, session_id: `sess_${orderId}`, user_id: null },
          context: {
            page_url: `https://${shopDomain}/thank-you`,
            click_ids: { ga: "GA1.1.9999.1700000001", gclid: `gclid_${orderId}` },
          },
          properties: { order_id: orderId, currency: "USD", value_minor: 2400, items: [{ item_id: "sku-1", quantity: 1, price_minor: 2400, name: "Mug" }] },
        },
      ],
    },
  });
  assert.equal(pxRes.status, 202, pxRes.text);

  // 2. Signed Commerce engine confirms $25.00 purchase.
  const paidRaw = JSON.stringify({
    id: orderNum,
    number: orderNum,
    email: buyerEmail,
    currency: "USD",
    totalMinor: "2500",
    total_price: "25.00",
    checkout_token: `ck_${orderId}`,
    processed_at: nowIso,
    created_at: nowIso,
    customer: { id: 9001, first_name: "Ada", last_name: "Lovelace", phone: "+14155550133" },
    line_items: [{ sku: "MUG-1", title: "Mug", quantity: 1, price: "25.00" }],
  });
  const paidRes = await api(baseUrl, "POST", "/v1/sources/engine", {
    rawBody: paidRaw,
    headers: {
      "x-shopify-topic": "orders/paid",
      "x-shopify-shop-domain": shopDomain,
      "x-shopify-hmac-sha256": signShopify(paidRaw, engineSecret),
    },
  });
  assert.equal(paidRes.status, 202, paidRes.text);

  // 3. Two settled partial refunds ($5 + $7) + duplicate retry -> must total $12.00 (1200 minor).
  const sendRefund = async (refundId, amount) => {
    const raw = JSON.stringify({
      id: refundId,
      order_id: orderNum,
      created_at: nowIso,
      processed_at: nowIso,
      transactions: [{ id: refundId * 10, status: "success", kind: "refund", amount, currency: "USD" }],
    });
    const r = await api(baseUrl, "POST", "/v1/sources/engine", {
      rawBody: raw,
      headers: {
        "x-shopify-topic": "refunds/create",
        "x-shopify-shop-domain": shopDomain,
        "x-shopify-hmac-sha256": signShopify(raw, engineSecret),
      },
    });
    assert.equal(r.status, 202, r.text);
  };
  await sendRefund(501, "5.00");
  await sendRefund(502, "7.00");
  await sendRefund(502, "7.00"); // duplicate retry

  // 4. Inspect PII-safe order trace: $25 verified, $24 browser held, $12 refunds, net $13, ZERO raw PII!
  const trace = await api(baseUrl, "GET", `/admin/v1/workspaces/${slug}/orders/${orderId}/trace`, { adminKey });
  assert.equal(trace.status, 200, trace.text);
  assert.equal(trace.json.verified_purchase?.value_minor, 2500);
  assert.equal(trace.json.browser_observations?.length, 1);
  assert.equal(trace.json.browser_observations[0]?.value_minor, 2400);
  assert.equal(trace.json.refund_total_minor, 1200);
  assert.equal(trace.json.verified_purchase.value_minor - trace.json.refund_total_minor, 1300);
  assert.ok(!trace.text.includes(buyerEmail), "order trace must not leak raw buyer email");
  assert.ok(!trace.text.includes("Lovelace"), "order trace must not leak raw customer name");

  // 5. Prototype-key public collector check (never HTTP 500)
  const protoEvt = await api(baseUrl, "POST", "/v1/track", {
    token: pixelKey,
    body: { event_id: `proto_${suffix}`, event_name: "constructor", occurred_at: nowIso, identity: { instance_id: "cid_proto" } },
  });
  assert.equal(protoEvt.status, 202, protoEvt.text);

  const inboxProbe = await api(baseUrl, "GET", "/v1/inbox");
  if (expectCdpOff) {
    assert.equal(inboxProbe.status, 404, `expected CDP OFF (/v1/inbox -> 404), got ${inboxProbe.status}`);
  }
  console.log(`✔ Monday routing check passed (workspace=${slug}, order=${orderId}, verified=$25, refunds=$12, net=$13, PII-safe trace verified, cdp=${inboxProbe.status === 404 ? "off" : "on"})`);
  return { slug, workspaceId, orderId, cdpEnabled: inboxProbe.status !== 404 };
}

async function runMonth2CdpCheck(baseUrl, adminKey, { slug, workspaceId, orderId }) {
  // 1. Monday's order trace survives intact after enabling optional CDP on the same DB!
  const trace = await api(baseUrl, "GET", `/admin/v1/workspaces/${slug}/orders/${orderId}/trace`, { adminKey });
  assert.equal(trace.status, 200, trace.text);
  assert.equal(trace.json.verified_purchase?.value_minor, 2500);
  assert.equal(trace.json.refund_total_minor, 1200);

  // 2. Privacy Firewall refuses sync_blocked column on external_sync compilation.
  const blocked = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/cdp/audiences/compile`, {
    adminKey,
    body: {
      dialect: "postgres",
      context: "external_sync",
      ir: { version: "audience-ir/1", workspaceId, parentModel: "customers", root: { kind: "property", property: "child_name", op: "exists" } },
    },
  });
  assert.equal(blocked.status, 400, blocked.text);
  assert.equal(blocked.json.error, "compile_refused");

  // 3. Journey 30-day dry-run simulator proves automatic purchase exit.
  const sim = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/cdp/journeys/simulate`, {
    adminKey,
    body: {
      graph: {
        journeyId: "jrn_dogfood",
        versionId: "jv_1",
        versionNum: 1,
        entryNodeId: "entry",
        exitRules: [{ eventName: "purchase" }],
        nodes: [
          { id: "entry", type: "entry", triggerKind: "event", eventName: "checkout_started", next: "wait" },
          { id: "wait", type: "time_delay", delaySec: 3600, next: "send" },
          { id: "send", type: "send_message", channel: "email", templateVersionId: "tmpl_1", next: null },
        ],
      },
      profiles: [{ profileId: "p_buy", attributes: {}, futureEvents: [{ eventName: "purchase", atOffsetSec: 300 }] }],
    },
  });
  assert.equal(sim.status, 200, sim.text);
  assert.equal(sim.json.profiles[0]?.finalStatus, "exited");

  // 4. Signed-Token Bell Inbox + XSS guard + 401/403/404 isolation + lifecycle transitions.
  const profileId = randomUUID();
  const tokRes = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/cdp/customer-tokens`, {
    adminKey,
    body: { profile_id: profileId, ttl_sec: 900 },
  });
  assert.equal(tokRes.status, 201, tokRes.text);
  const customerToken = tokRes.json.token;

  const xssAttempt = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/cdp/in-app/messages`, {
    adminKey,
    body: { profile_id: profileId, payload: { title: "XSS" }, action_url: "javascript:alert(1)" },
  });
  assert.equal(xssAttempt.status, 400, xssAttempt.text);

  const pub = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/cdp/in-app/messages`, {
    adminKey,
    body: { profile_id: profileId, payload: { title: "Order confirmed" }, action_url: `/orders/${orderId}` },
  });
  assert.equal(pub.status, 201, pub.text);

  assert.equal((await api(baseUrl, "GET", "/v1/inbox")).status, 401);
  const feed = await api(baseUrl, "GET", "/v1/inbox", { token: customerToken, headers: { "x-archway-workspace": workspaceId } });
  assert.equal(feed.status, 200, feed.text);
  assert.equal(feed.json.items.length, 1);
  assert.equal(feed.json.items[0].actionUrl, `/orders/${orderId}`);

  const read = await api(baseUrl, "POST", `/v1/inbox/${pub.json.message_id}/read`, {
    token: customerToken,
    headers: { "x-archway-workspace": workspaceId },
  });
  assert.equal(read.status, 200, read.text);
  assert.equal(read.json.changed, true);

  // 5. Campaigns HTTP seam (`/cdp/audiences/resolve` + `/cdp/profiles/:id/recipient` 404 on unknown profile).
  const resolveRes = await api(baseUrl, "POST", `/admin/v1/workspaces/${slug}/cdp/audiences/resolve`, {
    adminKey,
    body: {
      ir: { version: "audience-ir/1", workspaceId, parentModel: "customers", root: { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" } },
    },
  });
  assert.equal(resolveRes.status, 200, resolveRes.text);
  assert.ok(Array.isArray(resolveRes.json.profile_ids));

  const missingRecip = await api(baseUrl, "GET", `/admin/v1/workspaces/${slug}/cdp/profiles/${profileId}/recipient?channel=email`, { adminKey });
  assert.equal(missingRecip.status, 404, missingRecip.text);
  console.log("✔ Month 2/Month 6 Optional CDP + Bell Inbox + Campaigns HTTP seam check passed");
}

function spawnConnectionsServer(env) {
  const child = spawn(process.execPath, ["packages/server/src/main.ts"], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += String(d);
  });
  return {
    child,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 5000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    stderr: () => stderr,
  };
}

async function main() {
  if (!SPAWN_MODE) {
    const baseUrl = (process.env.CONNECTIONS_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
    const adminKey = process.env.CONNECTIONS_ADMIN_KEY;
    if (!adminKey) {
      throw new Error("Set CONNECTIONS_ADMIN_KEY (and optional CONNECTIONS_URL) or run with --spawn and DATABASE_URL");
    }
    const monday = await runMondayRoutingCheck(baseUrl, adminKey);
    if (monday.cdpEnabled) {
      await runMonth2CdpCheck(baseUrl, adminKey, monday);
    } else {
      console.log("ℹ Server running with CONNECTIONS_CDP_ENABLED=0 (restart with CONNECTIONS_CDP_ENABLED=1 to verify Month 2/Month 6 CDP checks)");
    }
    return;
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("--spawn mode requires DATABASE_URL pointing to a Postgres 18 database");
  const port = Number(process.env.DOGFOOD_PORT ?? 18787);
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminKey = randomBytes(24).toString("hex");
  const secretKey = randomBytes(32).toString("base64");
  const capture = await startLocalCaptureWebhook();
  const baseEnv = {
    HOST: "127.0.0.1",
    PORT: String(port),
    RUN_WORKER: "1",
    DATABASE_URL: databaseUrl,
    CONNECTIONS_ADMIN_KEY: adminKey,
    CONNECTIONS_SECRET_KEY: secretKey,
    CONNECTIONS_WEBHOOK_ALLOWED_ORIGINS: new URL(capture.url).origin,
  };

  let monday;
  let proc1 = spawnConnectionsServer({ ...baseEnv, CONNECTIONS_CDP_ENABLED: "0" });
  try {
    await waitHealthy(baseUrl);
    monday = await runMondayRoutingCheck(baseUrl, adminKey, {
      expectCdpOff: true, webhookCaptureUrl: capture.url,
      async onWorkspace(id) {
        // The server assigns the UUID. Restart with credentials bound to this smoke workspace.
        await proc1.stop();
        const prefix = `CONNECTIONS_WS_${id.toUpperCase().replaceAll("-", "_")}_DOGFOOD`;
        baseEnv[`${prefix}_WEBHOOK_SIGNING_SECRET`] = randomBytes(32).toString("hex");
        for (const key of ["META_ACCESS_TOKEN", "GA4_API_SECRET"]) {
          const value = process.env[`CONNECTIONS_DOGFOOD_${key}`];
          if (value) baseEnv[`${prefix}_${key}`] = value;
        }
        proc1 = spawnConnectionsServer({ ...baseEnv, CONNECTIONS_CDP_ENABLED: "0" });
        await waitHealthy(baseUrl);
      },
    });
    // Wait for the live delivery worker to actually deliver the verified $25 purchase and both settled refunds ($5 + $7)
    // to our local capture webhook (and verify the held $24 browser purchase and duplicate $7 refund were NOT delivered).
    const deadline = Date.now() + 10_000;
    let deliveredEvents = [];
    while (Date.now() < deadline) {
      deliveredEvents = capture.received
        .map((r) => {
          try {
            return JSON.parse(r.body)?.event;
          } catch {
            return null;
          }
        })
        .filter((e) => e && e.properties?.order_id === monday.orderId);
      const hasPurchase = deliveredEvents.some((e) => e.event_name === "purchase");
      const refunds = deliveredEvents.filter((e) => e.event_name === "refund");
      if (hasPurchase && refunds.length >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const deliveredPurchases = deliveredEvents.filter((e) => e.event_name === "purchase" || e.event_name === "purchase_observed");
    const deliveredRefunds = deliveredEvents.filter((e) => e.event_name === "refund");
    assert.equal(deliveredPurchases.length, 1, `expected exactly 1 delivered purchase, got ${JSON.stringify(deliveredPurchases)}`);
    assert.equal(deliveredPurchases[0].event_name, "purchase");
    assert.equal(deliveredPurchases[0].properties.value_minor, 2500, "delivered purchase must carry verified $25 amount, not browser $24");
    assert.equal(deliveredRefunds.length, 2, `expected exactly 2 delivered refunds (duplicate suppressed), got ${deliveredRefunds.length}`);
    const deliveredRefundSum = deliveredRefunds.reduce((acc, e) => acc + Number(e.properties.value_minor ?? 0), 0);
    assert.equal(deliveredRefundSum, 1200, "delivered refunds must sum to $12.00");
    console.log(`✔ Live worker outbound delivery verified (${deliveredPurchases.length} purchase=$25, ${deliveredRefunds.length} refunds=$12, duplicate & $24 browser hold suppressed)`);
  } catch (err) {
    console.error("Server stderr (CDP=0):\n", proc1.stderr());
    throw err;
  } finally {
    await proc1.stop();
  }

  const proc2 = spawnConnectionsServer({ ...baseEnv, CONNECTIONS_CDP_ENABLED: "1" });
  try {
    await waitHealthy(baseUrl);
    await runMonth2CdpCheck(baseUrl, adminKey, monday);
  } catch (err) {
    console.error("Server stderr (CDP=1):\n", proc2.stderr());
    throw err;
  } finally {
    await proc2.stop();
    await capture.close();
  }
  console.log("✔ Full spawned Monday (CDP=0) -> Month 2/Month 6 (CDP=1) dogfood proof PASSED!");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
