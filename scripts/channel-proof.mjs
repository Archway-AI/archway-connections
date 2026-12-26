// Both handlers run in process. Only disposable PostgreSQL uses a socket.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { HttpCampaignsChannelActionPort } from "../packages/server/src/cdp/campaigns-channel-port.ts";
import { PostgresJourneyRunner } from "@archwayai/connections-cdp";
import { drain } from "../packages/server/src/worker.ts";
import { signShopifyBody } from "../packages/server/src/sources/engine.ts";
import { runJourneyWorkerCycle } from "../packages/server/src/cdp/journey-worker.ts";
import { createTestApp, evt, seedWorkspace } from "../packages/server/test/helpers.ts";

const admin = URL.parse(process.env.TEST_DATABASE_ADMIN_URL);
assert.ok(admin?.hostname === "127.0.0.1" && admin.pathname === "/postgres" && !admin.search && !process.env.TEST_DB_PREFIX,
  "Use a disposable local PostgreSQL test cluster");
assert.ok(process.env.CAMPAIGNS_ROOT, "Set CAMPAIGNS_ROOT to a trusted Archway Campaigns checkout with dependencies installed");
const runtime = resolve(process.env.CAMPAIGNS_ROOT, "packages/runtime");
const { Pool } = createRequire(resolve(runtime, "package.json"))("pg");
const campaigns = await import(pathToFileURL(resolve(runtime, "src/index.ts")));
const { CaptureMailProvider, UnifiedSenderService } = await import(pathToFileURL(
  resolve(runtime, "node_modules/@archwayai/sender-port/dist/index.js"),
));
const tenant = "commerce:local:flow";
const email = "riley@example.test";
const phone = "+12125550130";
const document = {
  schemaVersion: "archway-email-block/1", isMarketing: true, subject: "Your update",
  documentTheme: { backgroundColor: "#ffffff", textColor: "#111827", accentColor: "#2563eb", fontFamily: "Inter" },
  sections: [{ sectionId: "body", showOn: "all", blocks: [
    { blockId: "first", type: "text", showOn: "all", variants: [], content: { text: "Welcome {{ person.first_name }}" } },
    { blockId: "last", type: "text", showOn: "all", variants: [], content: { text: "Unsubscribe {{ unsubscribe_url }}" } },
  ] }],
};

async function storedTemplate(pool, ws, channel, content) {
  const id = randomUUID();
  const version = randomUUID();
  await pool.query(`INSERT INTO templates (id, workspace_id, tenant_key, name, channel, editor_mode, latest_published_version_id)
    VALUES ($1,$2,$3,'Reminder',$4,$4,$5)`, [id, ws, tenant, channel, version]);
  await pool.query(`INSERT INTO template_versions (id, workspace_id, template_id, version_num, status, block_json, published_at)
    VALUES ($1,$2,$3,1,'published',$4,now())`, [version, ws, id, content]);
  return version;
}

async function channelFixture(t, now) {
  const cleanup = new globalThis.AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const cdp = await createTestApp({ cdpEnabled: true, now });
  cleanup.defer(() => cdp.drop());
  const { workspaceId, writeKey, engineSecret } = await seedWorkspace(cdp, { scope: "marketing" });
  await cdp.pool.query("CREATE SCHEMA campaign_fixture");
  const pool = new Pool({ connectionString: cdp.url, options: "-c search_path=campaign_fixture", max: 8 });
  // pg-pool can resolve end() before its idle clients finish disconnecting.
  const disconnects = [];
  pool.on("connect", client => disconnects.push(new Promise(resolve => client.once("end", resolve))));
  cleanup.defer(async () => {
    await pool.end();
    await Promise.all(disconnects);
  });
  await campaigns.applyCampaignsWorkerMigrations(pool);

  const adminKey = randomUUID();
  const hmacSecret = randomUUID();
  const sms = new campaigns.CaptureSmsProvider();
  const push = new campaigns.CapturePushProvider();
  class CapturedEmail extends CaptureMailProvider {
    rendered = [];
    sendRaw(payload) {
      this.rendered.push(payload.html);
      return super.sendRaw(payload);
    }
  }
  const mail = new CapturedEmail();
  const suppressions = new campaigns.PostgresSuppressionStore(pool);
  const deliverability = new campaigns.PostgresTenantDeliverabilityStore(pool, () => now().getTime());
  const sender = new UnifiedSenderService({
    hmacSecret, suppressions, deliverability: deliverability.senderView(), marketingProvider: mail,
    transactionalProvider: mail, defaultUnsubscribeBaseUrl: "https://unsubscribe.example.test/v1/unsubscribe",
    idempotencyStore: new campaigns.PostgresSendIdempotencyStore(pool), now: () => now().getTime(),
  });
  const smsSenders = new campaigns.PostgresSmsSenderStore(pool);
  const pushStore = new campaigns.PostgresPushStore(pool, hmacSecret);
  const flows = new campaigns.PostgresFlowStudioStore(pool);
  const lookups = [];
  const faults = { unavailable: false, pauseLookup: undefined };
  const directory = new campaigns.HttpConnectionsAudienceDirectory({
    baseUrl: "https://connections.test", adminKey: cdp.deps.adminKey,
    async fetch(url, init) {
      const dest = new URL(url);
      assert.equal(dest.origin, "https://connections.test");
      lookups.push(dest.searchParams.get("channel"));
      if (faults.pauseLookup) await faults.pauseLookup();
      if (faults.unavailable) return new Response(null, { status: 503 });
      return cdp.app.request(new Request(url, init));
    },
  });
  const webhookKey = randomBytes(32);
  const feedback = [];
  const api = campaigns.createCampaignsApi({
    resendWebhookSecretsByWorkspace: { [workspaceId]: ["whsec_" + webhookKey.toString("base64")] },
    onEvent: event => { feedback.push(event); },
    adminKey, hmacSecret, sender, suppressions, deliverability, directory, flows, now,
    repo: new campaigns.PostgresCampaignRepository(pool), coupons: new campaigns.PostgresCouponPoolAllocator(pool),
    smsProvider: sms, smsSenders, smsSuppressions: new campaigns.PostgresSuppressionStore(pool, "sms"),
    pushProvider: push, pushStore, pushSuppressions: new campaigns.PostgresSuppressionStore(pool, "push"),
    trackingBuffer: { mode: "sync" },
  });
  cleanup.defer(() => api.close());
  const request = async (path, body, expected = 200) => {
    const result = await api.fetch(new Request(`https://campaigns.test/admin/v1/workspaces/${workspaceId}/${path}`, {
      method: "POST", headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    const reply = await result.json();
    assert.equal(result.status, expected, path + " " + reply.error);
    return reply;
  };
  const dispatches = [];
  const port = new HttpCampaignsChannelActionPort({
    db: cdp.runtimeDb, campaignsBaseUrl: "https://campaigns.test", campaignsAdminKey: adminKey,
    defaultFromEmail: "shop@mail.example.test", now,
    fetch(url, init) {
      assert.equal(new URL(url).origin, "https://campaigns.test");
      if (new URL(url).pathname === "/internal/channels/send") dispatches.push(JSON.parse(init.body));
      return api.fetch(new Request(url, init));
    },
  });
  const profiles = `/admin/v1/workspaces/${workspaceId}/cdp/profiles`;
  await request("sender-domains", { tenant_key: tenant, domain: "mail.example.test", physical_postal_address: "100 Fixture Road, Test, TX 78701", status: "active" }, 201);
  return { cdp, workspaceId, engineSecret, writeKey, pool, request, api, port, profiles, flows, dispatches,
    mail, sms, push, smsSenders, pushStore, lookups, faults, webhookKey, feedback };
}

test("Connections and Campaigns use the same profile, channel, template and review decision", async t => {
  let clock = Date.parse("2026-12-15T15:00:00.000Z");
  const now = () => new Date(clock);
  const { cdp, workspaceId, writeKey, pool, request, api, port, profiles, flows, dispatches,
    mail, sms, push, smsSenders, pushStore, lookups, faults, webhookKey, feedback } = await channelFixture(t, now);
  const profile = await cdp.call("POST", profiles, { admin: true, body: {
    customer_id: "subscriber", email, phone, attributes: { first_name: "Riley", timezone: "UTC" },
    consent: ["email", "push", "sms", "in_app"].map(channel => ({
      channel, status: "subscribed", effective_at: "2026-12-14T15:00:00Z",
      ...(channel === "sms" && { tcpa_evidence: { opt_in_method: "import", sender_id: "SHOP", disclosure_copy_hash: "b".repeat(64) } }),
    })),
  } });
  assert.equal(profile.status, 201, profile.json.error);
  const profileId = profile.json.profile_id;
  const ingest = async (event_name, fields) => {
    const result = await cdp.call("POST", "/v1/batch", { key: writeKey, body: { events: [evt({
      type: "track", event_name, occurred_at: now().toISOString(), identity: { user_id: "subscriber", instance_id: "instance_1" }, ...fields,
    })] } });
    assert.equal(result.json.accepted, 1);
  };
  const token = "test_" + randomUUID();
  await ingest("push_token_registered", { context: { device: { platform: "ios", push_token: token, push_permission: "granted" } }, properties: { platform: "ios" } });
  const quietHoursPolicy = { startHour: 8, endHour: 21, defaultTimezone: "UTC" };
  await smsSenders.upsertSender({
    workspaceId, tenantKey: tenant, provider: "twilio", credentialRef: "env:CAPTURE", countryCode: "US", quietHoursPolicy,
    senderType: "toll_free", senderIdentifier: "+18005550111", status: "active", orgPrefix: "Fixture",
  });
  const app = { workspaceId, platform: "ios_apns", appIdentifier: "test.example.reminders" };
  await pushStore.upsertPushApp({ ...app, tenantKey: tenant, credentialRef: "env:CAPTURE", environment: "capture", quietHoursPolicy });
  await pushStore.registerDeviceToken({ ...app, profileId, token, timezone: "UTC" });
  const template = await request("templates", { tenant_key: tenant, name: "Welcome", document }, 201);
  for (const event of ["validate", "publish"]) await request(`templates/version/${template.version.id}/transition`, { event, actor: "marketer" });
  const templates = {
    email: template.version.id,
    sms: await storedTemplate(pool, workspaceId, "sms", { body: "Your code is {{coupon_code}}" }),
    push: await storedTemplate(pool, workspaceId, "push", { title: "Welcome", body: "Use {{coupon_code}}" }),
  };
  const journeyId = randomUUID();
  const nodes = [
    { id: "entry", type: "entry", triggerKind: "event", eventName: "checkout_started", next: "delay" },
    { id: "delay", type: "time_delay", delaySec: 60, next: "email" },
    { id: "email", type: "send_message", channel: "email", templateVersionId: templates.email, next: "code" },
    { id: "code", type: "set_variable", key: "coupon_code", value: "WELCOME20", next: "sms" },
    { id: "sms", type: "send_message", channel: "sms", templateVersionId: templates.sms, next: "push" },
    { id: "push", type: "send_message", channel: "push", templateVersionId: templates.push, next: "notice" },
    { id: "notice", type: "send_message", channel: "in_app_feed", templateVersionId: randomUUID(), next: null },
  ];
  await request("flows/drafts", {
    flow_id: journeyId, tenant_key: tenant, actor_kind: "person",
    graph_json: { entryNodeId: "entry", nodes },
  }, 201);
  const publication = { name: "Welcome", trigger_event: "checkout_started", rollout_policy: "stay", base_receipt_ref: "fixture_review" };
  await request(`flows/${journeyId}/publish`, { ...publication, actor_kind: "eve" }, 403);
  const { versionId } = await request(`flows/${journeyId}/publish`, { ...publication, actor_kind: "person" }, 201);
  const graph = { journeyId, versionId, versionNum: 1, entryNodeId: "entry", exitRules: [], nodes };
  const activate = (nextGraph, name = "Welcome") => cdp.call("POST", `/admin/v1/workspaces/${workspaceId}/cdp/journeys`, {
    admin: true, body: { journey_id: nextGraph.journeyId, name, status: "active", graph: nextGraph,
      node_statuses: { email: "live", code: "live", sms: "live", push: "live", notice: "live" } },
  });
  const unsupported = await activate({ ...graph, nodes: nodes.map(n => n.id === "push" ? { ...n, channel: "whatsapp" } : n) });
  assert.equal(unsupported.status, 400);
  const activated = await activate(graph);
  assert.equal(activated.status, 201, activated.json.error);
  const send = (channel, options = {}) => port.send({
    channel, profileId, workspaceId, journeyId, nodeId: channel, journeyRunId: randomUUID(),
    templateVersionId: templates[channel], idempotencyKey: randomUUID(),
    contextVars: { __journey_version_id: versionId, coupon_code: "WELCOME20" }, ...options,
  });
  const release = receipt => request(`flows/review-queue/${receipt.sendId.split(":").at(-1)}/release`, {});
  await flows.setNodeMode(workspaceId, journeyId, "email", "manual");
  const held = await send("email");
  assert.equal(held.status, "held_for_review");
  assert.equal(mail.sent.length, 0);
  const first = await release(held);
  assert.equal(first.status, "sent");
  assert.equal(first.provider_message_id, mail.sent[0].providerMessageId);
  assert.equal((await release(held)).provider_message_id, first.provider_message_id);
  assert.equal(mail.sent.length, 1);
  assert.equal(mail.sent[0].toEmail, email);
  assert.match(mail.rendered[0], /Welcome Riley/);
  t.diagnostic("One captured email after two review releases");
  const cancel = await send("email");
  await port.retract(cancel.sendId, "exited", workspaceId);
  assert.equal((await release(cancel)).status, "retracted");
  for (const channel of Object.keys(templates)) await flows.setNodeMode(workspaceId, journeyId, channel, "live");
  const foreign = await storedTemplate(pool, randomUUID(), "sms", { body: "Other workspace" });
  await assert.rejects(send("sms", { templateVersionId: foreign }), /failed \(404\)/);
  await assert.rejects(send("sms", { templateVersionId: templates.push }), /failed \(422\)/);
  assert.equal(sms.sent.length, 0);
  t.diagnostic("Foreign workspace and mismatched channel templates refused");
  const runner = new PostgresJourneyRunner({ sql: cdp.pool, now, channelPort: port });
  const { runId } = await runner.enroll({ workspaceId, graph, profileId });
  const cycle = () => runJourneyWorkerCycle(cdp.deps, { channelPort: port, workerId: "channel-proof", deferRetrySec: 60 });
  await cycle();
  clock += 59_000;
  await cycle();
  const attempts = () => dispatches.filter(d => d.journey_run_id === runId);
  assert.equal(attempts().length, 0);
  clock += 2_000;
  faults.unavailable = true;
  assert.equal((await cycle()).deferred, 1);
  assert.equal(mail.sent.length, 1);
  faults.unavailable = false;
  clock += 61_000;
  const final = await cycle();
  assert.equal(final.completed, 1);
  assert.equal(mail.sent.length, 2);
  assert.equal(mail.sent[1].toEmail, email);
  assert.match(mail.rendered[1], /Welcome Riley/);
  assert.deepEqual(attempts().map(a => a.node_id), ["email", "email", "sms", "push"]);
  assert.equal(attempts()[0].idempotency_key, attempts()[1].idempotency_key);
  for (const attempt of attempts()) {
    assert.equal(attempt.version_id, versionId);
    assert.equal(attempt.workspace_id, workspaceId);
    assert.equal(attempt.profile_id, profileId);
    assert.equal(attempt.template_version_id, templates[attempt.node_id]);
  }
  const receipts = await cdp.pool.query(`SELECT node_id, detail->>'send_id' AS id FROM journey_run_steps
    WHERE workspace_id = $1 AND run_id = $2 AND outcome = 'sent' ORDER BY step_log_id`, [workspaceId, runId]);
  assert.deepEqual(receipts.rows, [
    { node_id: "email", id: mail.sent[1].providerMessageId },
    { node_id: "sms", id: sms.sent[0].providerMessageId },
    { node_id: "push", id: push.sent[0].providerMessageId },
  ]);
  const notices = await cdp.pool.query(`SELECT delivery_status FROM in_app_messages
    WHERE workspace_id = $1 AND profile_id = $2 AND journey_run_id = $3`, [workspaceId, profileId, runId]);
  assert.deepEqual(notices.rows, [{ delivery_status: "delivered" }]);
  t.diagnostic("One delayed journey retried with the same key and delivered an in-app notice. WhatsApp unavailable.");
  const unsubscribe = async ({ headers }) => {
    assert.equal(headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
    const response = await api.fetch(new Request(headers["List-Unsubscribe"].slice(1, -1), {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: headers["List-Unsubscribe-Post"],
    }));
    assert.equal(response.status, 200);
    const { event_id } = await response.json();
    assert.ok(event_id);
    return event_id;
  };
  const blocked = await send("email", { contextVars: { __journey_version_id: versionId, __node_mode: "manual" } });
  assert.equal(blocked.status, "held_for_review");
  const scheduled = mail.sent[1];
  const id = randomUUID();
  const timestamp = Math.floor(clock / 1000);
  const body = JSON.stringify({
    type: "email.bounced", created_at: now().toISOString(),
    data: { email_id: scheduled.providerMessageId, to: [scheduled.toEmail], bounce: { type: "Permanent" } },
  });
  const signature = createHmac("sha256", webhookKey).update(id + "." + timestamp + "." + body).digest("base64");
  const bounce = async () => {
    const response = await api.fetch(new Request("https://campaigns.test/v1/webhooks/email/resend?workspace_id=" + workspaceId, {
      method: "POST", body,
      headers: { "svix-id": id, "svix-timestamp": String(timestamp), "svix-signature": "v1," + signature },
    }));
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.kind, "hard_bounce");
    assert.equal(result.results[0].provider_message_id, scheduled.providerMessageId);
    return result.results[0].event_id;
  };
  const bounceId = await bounce();
  assert.equal(await bounce(), bounceId);
  const matching = feedback.filter(event => event.event_id === bounceId);
  assert.equal(matching.length, 1);
  const [event] = matching;
  assert.equal(event.event_name, "message_bounced");
  assert.equal(event.properties.message_id, scheduled.providerMessageId);
  assert.equal(event.properties.bounce_type, "hard");
  await ingest(event.event_name, { properties: event.properties, traits: { email: scheduled.toEmail } });
  assert.equal((await release(blocked)).status, "suppressed");
  assert.equal(mail.sent.length, 2);
  assert.equal(await unsubscribe(scheduled), await unsubscribe(scheduled));
  assert.equal((await send("email")).status, "suppressed");
  assert.equal(mail.sent.length, 2);
  t.diagnostic("Published journey, delayed render, captured receipt, one signed bounce after retry and one-click unsubscribe on the same message. The next send was suppressed.");
  assert.equal(sms.sent[0].toPhoneE164, phone);
  assert.match(sms.sent[0].body, /Your code is WELCOME20/);
  await ingest("sms_opt_out", { properties: { keyword: "STOP" } });
  assert.equal((await send("sms")).status, "suppressed");
  assert.equal(sms.sent.length, 1);
  t.diagnostic("SMS template and STOP passed");
  assert.equal(push.sent[0].deviceToken, token);
  assert.equal(push.sent[0].body, "Use WELCOME20");
  await ingest("push_token_revoked", { context: { device: { platform: "ios", push_token: token } }, properties: { platform: "ios", reason: "uninstalled" } });
  assert.equal((await send("push")).status, "suppressed");
  assert.equal(push.sent.length, 1);
  assert.deepEqual(new Set(lookups), new Set(["email", "sms", "push"]));
  t.diagnostic("Push template and revoked token passed");
  const subscriber = await cdp.call("POST", profiles, { admin: true, body: {
    customer_id: "other", email: "other@example.test",
    consent: [{ channel: "email", status: "subscribed", effective_at: "2026-12-14T15:00:00Z" }],
  } });
  assert.equal(subscriber.status, 201);
  const sendOther = () => send("email", { profileId: subscriber.json.profile_id });
  assert.equal((await sendOther()).status, "sent");
  assert.equal(mail.sent[2].toEmail, "other@example.test");
  const subscriberId = subscriber.json.profile_id;
  const base = `/admin/v1/workspaces/${workspaceId}/cdp`;
  const list = await cdp.call("POST", `${base}/lists`, { admin: true, body: { name: "Weekly" } });
  assert.equal(list.status, 201);
  const members = `${base}/lists/${list.json.list_id}/members`;
  const added = await cdp.call("POST", members + "/add", { admin: true, body: { profile_ids: [subscriberId] } });
  assert.equal(added.json.added, 1);
  const policy = await cdp.call("PUT", `${base}/frequency-caps`, {
    admin: true, body: { rules: [{ id: "one_email", scope: "email", maxSends: 1, windowSec: 60 }] },
  });
  assert.equal(policy.status, 200);
  const emailSlots = async () => (await cdp.pool.query(`SELECT 1 FROM cdp_frequency_sends
    WHERE workspace_id = $1 AND profile_id = $2 AND channel = 'email'`, [workspaceId, subscriberId])).rowCount;
  const reminder = randomUUID();
  await request("flows/drafts", {
    flow_id: reminder, tenant_key: tenant, actor_kind: "person",
    graph_json: { entryNodeId: "entry", nodes },
  }, 201);
  const published = await request(`flows/${reminder}/publish`, { ...publication, name: "Reminder", actor_kind: "person" }, 201);
  const otherGraph = { ...graph, journeyId: reminder, versionId: published.versionId };
  const secondJourney = await activate(otherGraph, "Reminder");
  assert.equal(secondJourney.status, 201, secondJourney.json.error);
  for (const channel of Object.keys(templates)) await flows.setNodeMode(workspaceId, reminder, channel, "live");
  const pending = await Promise.all([graph, otherGraph].map(g => runner.enroll({ workspaceId, graph: g, profileId: subscriberId })));
  const emailAttempts = () => dispatches.filter(d => d.profile_id === subscriberId && d.node_id === "email" &&
    pending.some(run => run.runId === d.journey_run_id));
  assert.equal((await cycle()).waiting, 2);
  assert.equal(emailAttempts().length, 0);
  clock += 61_000;
  const lookup = Promise.withResolvers();
  const releaseLookup = Promise.withResolvers();
  faults.pauseLookup = () => {
    faults.pauseLookup = undefined;
    lookup.resolve();
    return releaseLookup.promise;
  };
  faults.unavailable = true;
  const firstWorker = runJourneyWorkerCycle(cdp.deps, { channelPort: port, workerId: "first", limit: 1, deferRetrySec: 60 });
  try {
    await Promise.race([lookup.promise, firstWorker]);
    assert.equal(await emailSlots(), 1);
    assert.equal((await cycle()).deferred, 1);
    assert.equal(emailAttempts().length, 1);
    assert.equal(await unsubscribe(mail.sent[2]), await unsubscribe(mail.sent[2]));
  } finally {
    releaseLookup.resolve();
    await firstWorker;
    faults.unavailable = false;
  }
  assert.equal((await firstWorker).deferred, 1);
  assert.equal(await emailSlots(), 0);
  clock += 60_000;
  await cycle();
  assert.equal(emailAttempts().length, 2);
  clock += 2_000;
  await cycle();
  assert.equal(emailAttempts().length, 3);
  const [initial] = emailAttempts();
  for (const { runId } of pending) {
    const history = await cdp.pool.query(`SELECT outcome FROM journey_run_steps
      WHERE workspace_id = $1 AND run_id = $2 AND node_id = 'email' ORDER BY step_log_id`, [workspaceId, runId]);
    const reason = runId === initial.journey_run_id ? "deferred_retry" : "frequency_cap_deferred";
    assert.deepEqual(history.rows, [{ outcome: reason }, { outcome: "suppressed" }]);
  }
  const retry = emailAttempts().slice(1).find(d => d.journey_run_id === initial.journey_run_id);
  assert.equal(initial.idempotency_key, retry.idempotency_key);
  assert.deepEqual((await cdp.call("GET", members, { admin: true })).json.profile_ids, [subscriberId]);
  assert.equal(await emailSlots(), 0);
  assert.equal((await sendOther()).status, "suppressed");
  assert.equal(mail.sent.length, 3);
  assert.deepEqual(cdp.vendor.requests, []);
  t.diagnostic("Two journeys shared one email slot. A concurrent unsubscribe blocked both retries and a new message without removing list membership or consuming quota.");
});

// This separate process stops after claiming the work. It cannot finish a step,
// release its lease or pass in-memory state to the replacement worker.
async function claimAndExit(dbUrl, at) {
  const claim = `
    import { PostgresJourneyRunner } from "@archwayai/connections-cdp";
    import { createDb } from "./packages/server/src/db/client.ts";
    const database = new URL(process.env.TEST_JOURNEY_DB);
    if (database.hostname !== "127.0.0.1" || !database.pathname.startsWith("/connections_test_")) {
      throw new Error("Expected an isolated test database");
    }
    const { pool } = createDb(database.href);
    const runner = new PostgresJourneyRunner({
      sql: pool, now: () => new Date(process.env.CLAIM_TIME),
    });
    const work = await runner.claimDueBatch("lost-worker", 10, 60);
    process.stdout.write(JSON.stringify(work.map(item => item.runId)), () => process.exit(0));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", claim], {
    cwd: new URL("../", import.meta.url),
    env: { TEST_JOURNEY_DB: dbUrl, CLAIM_TIME: at.toISOString() },
    timeout: 60_000,
  });
  return JSON.parse(stdout);
}

test("an edited flow recovers abandoned claims across spring DST, purchase and withdrawal", async t => {
  let clock = Date.parse("2027-03-14T06:45:00Z");
  const now = () => new Date(clock);
  const { cdp, workspaceId, engineSecret, request, port, profiles, flows, dispatches, mail } = await channelFixture(t, now);
  const addProfile = async name => {
    const result = await cdp.call("POST", profiles, { admin: true, body: {
      customer_id: name, email: name + "@example.test",
      attributes: { first_name: name, timezone: "America/New_York" },
      consent: [{ channel: "email", status: "subscribed", effective_at: now().toISOString() }],
    } });
    assert.equal(result.status, 201, result.json.error);
    return result.json.profile_id;
  };
  const labels = ["paid", "withdrawn", "original", "edited"];
  const ids = Object.fromEntries(await Promise.all(labels.map(async name => [name, await addProfile(name)])));
  const journeyId = randomUUID();
  const publish = async (versionNum, subject) => {
    const template = await request("templates", { tenant_key: tenant, name: subject, document: { ...document, subject } }, 201);
    const templateVersionId = template.version.id;
    for (const event of ["validate", "publish"]) {
      await request(`templates/version/${templateVersionId}/transition`, { event, actor: "marketer" });
    }
    const nodes = [
      { id: "entry", type: "entry", triggerKind: "event", eventName: "checkout_started", next: "delay" },
      { id: "delay", type: "time_delay", delaySec: 3600, next: "email" },
      { id: "email", type: "send_message", channel: "email", templateVersionId, next: null },
    ];
    const exitRules = [{ eventName: "purchase", matchCorrelationKey: false, reason: "purchased" }];
    await request("flows/drafts", {
      flow_id: journeyId, tenant_key: tenant, actor_kind: "person",
      graph_json: { entryNodeId: "entry", nodes, exitRules },
    }, 201);
    const { versionId } = await request(`flows/${journeyId}/publish`, {
      name: "Wait", trigger_event: "checkout_started", rollout_policy: "stay",
      actor_kind: "person", base_receipt_ref: "local_review",
    }, 201);
    const graph = { journeyId, versionId, versionNum, entryNodeId: "entry", exitRules, nodes };
    const active = await cdp.call("POST", `/admin/v1/workspaces/${workspaceId}/cdp/journeys`, {
      admin: true, body: { journey_id: journeyId, name: "Wait", status: "active", graph, node_statuses: { email: "live" } },
    });
    assert.equal(active.status, 201, active.json.error);
    await flows.setNodeMode(workspaceId, journeyId, "email", "live");
    return { graph, templateVersionId };
  };
  const runner = new PostgresJourneyRunner({ sql: cdp.pool, now, channelPort: port });
  const enroll = (profileId, version) => runner.enroll({ workspaceId, profileId, graph: version.graph });
  const work = workerId => runJourneyWorkerCycle(cdp.deps, { channelPort: port, workerId });
  const status = async run => (await cdp.pool.query("SELECT status FROM journey_runs WHERE run_id=$1", [run.runId])).rows[0].status;
  const localTime = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });

  const first = await publish(1, "Original email");
  const enrolled = await Promise.all(labels.slice(0, 3).map(name => enroll(ids[name], first)));
  assert.equal(localTime.format(now()), "01:45");
  assert.equal((await work("start")).waiting, 3);
  assert.equal(mail.sent.length, 0);
  clock += 5 * 60_000;

  const paid = JSON.stringify({
    id: 95001, number: 5001, email: "paid@example.test", currency: "USD", totalMinor: "2500",
    checkout_token: "ck_a", processed_at: now().toISOString(), customer: { id: "paid", first_name: "Shopper" },
    archway: { consent_scope: "marketing", client_id: "cid_a" },
  });
  const payment = await cdp.call("POST", "/v1/sources/engine", { raw: paid, headers: {
    "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": "shop.example.com",
    "x-shopify-hmac-sha256": signShopifyBody(paid, engineSecret), "x-shopify-webhook-id": "wh_paid_dst_1",
  } });
  assert.equal(payment.status, 202, payment.json.error);
  await drain(cdp.deps);
  assert.equal(await status(enrolled[0]), "exited");
  const withdrawal = await cdp.call("POST", profiles + "/" + ids.withdrawn + "/consent", {
    admin: true, body: { channel: "email", status: "unsubscribed", effective_at: now().toISOString() },
  });
  assert.ok([200, 201].includes(withdrawal.status), withdrawal.json.error);
  t.diagnostic("Signed orders/paid closed one waiting run. A second subscriber withdrew before the clock changed.");

  const second = await publish(2, "Edited email");
  assert.notEqual(first.graph.versionId, second.graph.versionId);
  const later = await enroll(ids.edited, second);
  assert.equal((await work("edited")).waiting, 1);
  clock += 55 * 60_000;
  assert.equal(localTime.format(now()), "03:45");
  const abandoned = await claimAndExit(cdp.url, now());
  assert.deepEqual(abandoned.sort(), enrolled.slice(1).map(run => run.runId).sort());
  await work("too-early");
  assert.equal(mail.sent.length, 0);
  clock += 61_000;
  await work("recovered");
  assert.deepEqual(mail.sent.map(message => message.toEmail), ["original@example.test"]);
  assert.equal(await status(enrolled[2]), "completed");
  clock += 240_000;
  await work("edited-due");
  await work("retry");
  assert.equal(await status(later), "completed");
  assert.deepEqual(mail.sent.map(message => message.toEmail), ["original@example.test", "edited@example.test"]);
  for (const [name, version] of [["original", first], ["edited", second]]) {
    const attempts = dispatches.filter(item => item.profile_id === ids[name]);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].version_id, version.graph.versionId);
    assert.equal(attempts[0].template_version_id, version.templateVersionId);
  }
  t.diagnostic("The hour crossed 01:45 EST to 03:45 EDT. A separate process exited with two claims. No early takeover. Old and new enrollments each received their pinned template once.");
});
