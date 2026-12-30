import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { it, type TestContext } from "node:test";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH, filterRowByPrivacy } from "@archwayai/connections-cdp";
import { ADAPTERS, verifyWebhookSignature } from "@archwayai/connections-destinations";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { sql } from "drizzle-orm";
import { HttpCampaignsChannelActionPort } from "../src/cdp/campaigns-channel-port.ts";
import { readCohortMatchReport, runDueCohortSyncs, type CohortMatchReader } from "../src/cdp/cohort-sync.ts";
import { runJourneyWorkerCycle } from "../src/cdp/journey-worker.ts";
import { runWithWorkspaceScope } from "../src/db/client.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, seedWorkspace, type TestApp } from "./helpers.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const shopper = { email: "Shopper@example.test", phone: "+14155550123" };
const email = hash("shopper@example.test");
const phone = hash("14155550123");
const messaging = [
  { channel: "email", status: "subscribed" },
  { channel: "sms", status: "subscribed", tcpa_evidence: {
    opt_in_method: "import", sender_id: "STORE", disclosure_copy_hash: hash("SMS terms"),
  } },
];
const ads = { channel: "ads", status: "subscribed" };
const country = { kind: "property", property: "country", op: "eq", value: "US" };
const audience = (workspaceId: string, root: object) => ({ version: "audience-ir/1", workspaceId, parentModel: "customers", root });
const vendors = {
  meta_custom_audience: { audience_id: "101" },
  google_customer_match: { customer_id: "202", user_list_id: "203" },
  tiktok_custom_audience: { advertiser_id: "303", audience_id: "304" },
};

async function fixture(ctx: TestContext, options: Parameters<typeof createTestApp>[0] = {}) {
  let time = Date.parse("2026-12-27T12:00:00Z");
  const now = () => new Date(time);
  const t = await createTestApp({ cdpEnabled: true, now, ...options });
  ctx.after(() => t.drop());
  return { t, now, advance: (seconds: number) => { time += seconds * 1000; } };
}

function cdp(t: TestApp, slug: string) {
  return async (method: string, path: string, body?: unknown, status = 200) => {
    const res = await t.call(method, `/admin/v1/workspaces/${slug}/cdp/${path}`, { admin: true, body });
    assert.equal(res.status, status, `${method} ${path} (${res.json?.error ?? res.status})`);
    return res.json;
  };
}

async function loopback(ctx: TestContext, handle: (req: IncomingMessage, raw: string) => Promise<{ status?: number; body?: object }>) {
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req.setEncoding("utf8")) raw += chunk;
      const reply = await handle(req, raw);
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(reply.body ?? {}));
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  ctx.after(async () => {
    await server[Symbol.asyncDispose]();
    if (errors.length) throw errors[0];
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

function adSync(audience_id: string, destination_type: keyof typeof vendors) {
  return { audience_id, name: destination_type, destination_type, config: vendors[destination_type],
    credentials: { token: randomUUID(), developer_token: randomUUID() } };
}

async function adVendors(ctx: TestContext, subject: string, segments = { EMAIL_SHA256: [email], PHONE_SHA256: [phone] }) {
  const meta: string[] = [];
  const google: string[] = [];
  const tiktok: string[] = [];
  const phoneAttempts: string[] = [];
  const jobs = new Map<string, string>();
  const targets = new Map<string, CohortMatchReader["target"]>();
  const uploads = new Map<string, string>();
  const base = "/open_api/v1.3/dmp/custom_audience";
  const origin = await loopback(ctx, async (req, raw) => {
    const path = req.url!;
    if (req.method === "GET") {
      const url = new URL(path, "http://127.0.0.1");
      const target = targets.get(url.pathname);
      assert.ok(target);
      const matched = target.provider === "meta_custom_audience" ? meta.at(-1) === "POST"
        : target.provider === "google_customer_match" ? google.at(-1) === "create"
        : tiktok.at(-1) === "APPEND PHONE_SHA256";
      return { body: { target, asOf: url.searchParams.get("as_of"),
        outcomes: [{ subject, match: matched ? "matched" : "unmatched", exposed: false }] } };
    }
    const key = req.headers["idempotency-key"];
    assert.ok(typeof key === "string" && /^[a-f0-9]{64}$/.test(key));
    if (path === "/v22.0/101/users") {
      const { payload } = JSON.parse(raw);
      assert.deepEqual(payload, { schema: ["EMAIL", "PHONE"], data: [[email, phone]] });
      meta.push(req.method!);
      return { body: { num_received: 1, num_invalid_entries: 0 } };
    }
    assert.equal(req.method, "POST");
    if (path === "/v25/customers/202/offlineUserDataJobs:create") {
      assert.equal(JSON.parse(raw).job.customerMatchUserListMetadata.userList, "customers/202/userLists/203");
      const resourceName = "customers/202/offlineUserDataJobs/" + (jobs.size + 1);
      jobs.set("/v25/" + resourceName, "");
      return { body: { resourceName } };
    }
    if (path.endsWith(":addOperations")) {
      const job = path.split(":")[0]!;
      assert.equal(jobs.get(job), "");
      const { operations } = JSON.parse(raw);
      const action = Object.keys(operations[0])[0]!;
      assert.deepEqual(operations, [{ [action]: { userIdentifiers: [{ hashedEmail: email }, { hashedPhoneNumber: phone }] } }]);
      jobs.set(job, action);
      return {};
    }
    if (path.endsWith(":run")) {
      const action = jobs.get(path.split(":")[0]!);
      assert.ok(action);
      google.push(action);
      return { body: { name: "operations/" + google.length } };
    }
    if (path === base + "/file/upload/") {
      const form = await new Response(raw, { headers: { "content-type": req.headers["content-type"]! } }).formData();
      const file = form.get("file");
      assert.ok(file instanceof File);
      const type = form.get("calculate_type");
      assert.ok(type === "EMAIL_SHA256" || type === "PHONE_SHA256");
      assert.deepEqual((await file.text()).trimEnd().split("\n").sort(), [...segments[type]].sort());
      assert.equal(form.get("advertiser_id"), "303");
      const file_path = randomUUID();
      uploads.set(file_path, type);
      return { body: { code: 0, data: { file_path } } };
    }
    assert.equal(path, base + "/update/");
    const { action, file_paths, advertiser_id, custom_audience_id } = JSON.parse(raw);
    assert.deepEqual([advertiser_id, custom_audience_id], ["303", "304"]);
    assert.equal(file_paths.length, 1);
    const type = uploads.get(file_paths[0]);
    assert.ok(type);
    if (action === "APPEND" && type === "PHONE_SHA256") {
      phoneAttempts.push(key);
      if (phoneAttempts.length === 1) return { status: 503 };
    }
    tiktok.push(action + " " + type);
    return { body: { code: 0 } };
  });
  const reader = (target: CohortMatchReader["target"]): CohortMatchReader => {
    const path = "/receipts/" + target.provider;
    targets.set(path, target);
    return { target, read: async asOf => (await fetch(origin + path + "?as_of=" + encodeURIComponent(asOf))).json() };
  };
  return { origin, meta, google, tiktok, phoneAttempts, reader };
}

it("D06/A10 requires ads consent, retries only unacknowledged segments and removes the same member on opt-out", async ctx => {
  const { t, now, advance } = await fixture(ctx);
  const { workspaceId, slug } = await seedWorkspace(t);
  const api = cdp(t, slug);
  const attributes = { country: "US" };
  const member = await api("POST", "profiles", { ...shopper, attributes, consent: [ads] }, 201);
  const remote = await adVendors(ctx, member.profile_id);
  t.deps.cohortLoopbackOrigin = remote.origin;
  const denied = await api("POST", "profiles", {
    email: "denied@example.test", phone: "+14155550124", attributes, consent: [{ channel: "ads", status: "unsubscribed" }],
  }, 201);
  advance(1);
  for (const grant of messaging) await api("POST", `profiles/${denied.profile_id}/consent`, grant, 201);
  const undecided = await api("POST", "profiles", {
    email: "undecided@example.test", phone: "+14155550125", attributes, consent: messaging,
  }, 201);
  const ir = audience(workspaceId, country);
  const resolved = await api("POST", "audiences/resolve", { ir, context: "external_sync" });
  assert.deepEqual(resolved.profile_ids, [denied.profile_id, member.profile_id, undecided.profile_id].sort());
  for (const channel of ["email", "sms"]) {
    const grants = await api("POST", "audiences/resolve", {
      ir: audience(workspaceId, { kind: "consent", channel, purpose: "marketing", status: "subscribed" }),
    });
    assert.deepEqual(grants.profile_ids, [denied.profile_id, undecided.profile_id].sort());
  }
  const { audience_id } = await api("POST", "audiences", { name: "US", ir }, 201);
  const readers: CohortMatchReader[] = [];
  for (const provider of Object.keys(vendors) as (keyof typeof vendors)[]) {
    const sync = await api("POST", "audience-syncs", adSync(audience_id, provider), 201);
    readers.push(remote.reader({ workspaceId, audienceId: audience_id, syncId: sync.sync_id,
      provider, accountId: slug, region: "us", revision: "v1" }));
  }
  const checkMatches = async (matched: number) => {
    for (const { target } of readers) {
      const report = await readCohortMatchReport(t.deps, readers, target, {
        asOf: now().toISOString(), assignments: [
          { subject: member.profile_id, arm: "treatment", suppressed: false, consent: { scope: "marketing" } },
        ],
      });
      assert.equal(report.treatment.matched, matched, target.provider);
      assert.equal(report.treatment.unmatched, 1 - matched, target.provider);
    }
  };
  await api("POST", "materialize", {});
  const receipts = () => runWithWorkspaceScope(workspaceId, async () => (await t.runtimeDb.execute(sql`
    SELECT sync_id, profile_id, action, status, attempts,
      extract(epoch from delivered_at-created_at)::int AS lag
    FROM cdp_cohort_outbox WHERE sync_id IS NOT NULL ORDER BY generation,sync_id`)).rows);
  const expected = (action: string, lag: number | null) => readers.map(({ target }) => {
    const retried = target.provider === "tiktok_custom_audience" && action === "add";
    return {
      sync_id: target.syncId, profile_id: member.profile_id, action, status: lag === null ? "pending" : "delivered",
      attempts: lag === null ? 0 : retried ? 2 : 1, lag: lag !== null && retried ? lag + 30 : lag,
    };
  }).sort((a, b) => a.sync_id.localeCompare(b.sync_id));
  assert.deepEqual(await receipts(), expected("add", null));
  advance(12);
  assert.deepEqual(await runDueCohortSyncs(t.deps), { attempted: 3, failed: 0 });
  const waiting = await api("GET", "cohort-outbox");
  assert.deepEqual(waiting.counts, { delivered: 2, pending: 1, leased: 0, dead_letter: 0 });
  const pending = waiting.rows.find((r: { status: string }) => r.status === "pending");
  assert.equal(pending.sync_id, readers.find(r => r.target.provider === "tiktok_custom_audience")!.target.syncId);
  assert.equal(Date.parse(pending.next_attempt_at) - now().getTime(), 30_000);
  assert.deepEqual(remote.tiktok, ["APPEND EMAIL_SHA256"]);
  await api("POST", "materialize", {});
  advance(29);
  assert.equal((await runDueCohortSyncs(t.deps)).attempted, 0);
  advance(1);
  assert.deepEqual(await runDueCohortSyncs(t.deps), { attempted: 1, failed: 0 });
  assert.deepEqual(await receipts(), expected("add", 12));
  assert.deepEqual(remote.tiktok, ["APPEND EMAIL_SHA256", "APPEND PHONE_SHA256"]);
  assert.equal(remote.phoneAttempts.length, 2);
  assert.equal(remote.phoneAttempts[0], remote.phoneAttempts[1]);
  assert.deepEqual(remote.meta, ["POST"]);
  assert.deepEqual(remote.google, ["create"]);
  await checkMatches(1);
  advance(1);
  await api("POST", `profiles/${member.profile_id}/consent`, { ...ads, status: "unsubscribed" }, 201);
  const outbox = await api("GET", "cohort-outbox");
  assert.equal(outbox.counts.pending, 3);
  assert.ok(outbox.rows.every((r: { action: string; priority: string }) => r.action === "add" || r.priority === "urgent"));
  advance(2);
  assert.deepEqual(await runDueCohortSyncs(t.deps), { attempted: 3, failed: 0 });
  await api("POST", "materialize", {});
  assert.equal((await runDueCohortSyncs(t.deps)).attempted, 0);
  assert.deepEqual(await receipts(), [...expected("add", 12), ...expected("remove", 2)]);
  assert.deepEqual(remote.meta, ["POST", "DELETE"]);
  assert.deepEqual(remote.google, ["create", "remove"]);
  assert.deepEqual(remote.tiktok, ["APPEND EMAIL_SHA256", "APPEND PHONE_SHA256", "REMOVE EMAIL_SHA256", "REMOVE PHONE_SHA256"]);
  await checkMatches(0);
});

it("D06 settles email-only members when a mixed TikTok batch must retry phone identifiers", async ctx => {
  const { t, advance } = await fixture(ctx);
  const { workspaceId, slug } = await seedWorkspace(t);
  const api = cdp(t, slug);
  const create = async (contact: object) => (await api("POST", "profiles", {
    ...contact, attributes: { country: "US" }, consent: [ads],
  }, 201)).profile_id as string;
  const both = await create(shopper);
  const emailOnly = await create({ email: "only@example.test" });
  const phoneOnly = await create({ phone: "+14155550126" });
  const remote = await adVendors(ctx, both, {
    EMAIL_SHA256: [email, hash("only@example.test")], PHONE_SHA256: [phone, hash("14155550126")],
  });
  t.deps.cohortLoopbackOrigin = remote.origin;
  const { audience_id } = await api("POST", "audiences", { name: "US", ir: audience(workspaceId, country) }, 201);
  const { sync_id } = await api("POST", "audience-syncs", adSync(audience_id, "tiktok_custom_audience"), 201);
  await api("POST", "materialize", {});
  const run = () => api("POST", `audience-syncs/${sync_id}/run`, {});
  assert.deepEqual(await run(), { delivered: 1, pending: 2, dead_letter: 0 });
  const progress = await runWithWorkspaceScope(workspaceId, () => t.runtimeDb.execute(sql`
    SELECT profile_id,status FROM cdp_cohort_outbox WHERE sync_id=${sync_id} ORDER BY status,profile_id`));
  assert.deepEqual(progress.rows, [
    { profile_id: emailOnly, status: "delivered" },
    ...[both, phoneOnly].sort().map(profile_id => ({ profile_id, status: "pending" })),
  ]);
  advance(30);
  assert.deepEqual(await run(), { delivered: 2, pending: 0, dead_letter: 0 });
  assert.deepEqual(remote.tiktok, ["APPEND EMAIL_SHA256", "APPEND PHONE_SHA256"]);
  assert.equal(remote.phoneAttempts.length, 2);
  assert.equal(remote.phoneAttempts[0], remote.phoneAttempts[1]);
});

it("D06 narrows endpoint consent and withdraws idle membership despite a later messaging grant", async ctx => {
  const { t, now, advance } = await fixture(ctx);
  const { workspaceId, slug } = await seedWorkspace(t);
  const api = cdp(t, slug);
  const updates: object[] = [];
  t.deps.cohortLoopbackOrigin = await loopback(ctx, async (req, raw) => {
    assert.equal(req.url, "/v22.0/101/users");
    updates.push({ method: req.method, data: JSON.parse(raw).payload.data });
    return { body: { num_received: 1 } };
  });
  const { profile_id } = await api("POST", "profiles", {
    ...shopper, customer_id: "shopper", attributes: { country: "US" }, consent: messaging,
  }, 201);
  const endpoints = await runWithWorkspaceScope(workspaceId, () =>
    t.runtimeDb.execute<{ endpoint_id: string }>(sql`SELECT endpoint_id FROM cdp_channel_endpoints WHERE channel='email'`));
  const consent = `profiles/${profile_id}/consent`;
  await api("POST", consent, { ...ads, endpoint_id: endpoints.rows[0]!.endpoint_id }, 201);
  const { audience_id } = await api("POST", "audiences", { name: "US", ir: audience(workspaceId, country) }, 201);
  await api("POST", "audience-syncs", adSync(audience_id, "meta_custom_audience"), 201);
  await api("POST", "materialize", {});
  assert.deepEqual(await runDueCohortSyncs(t.deps), { attempted: 1, failed: 0 });
  assert.deepEqual(updates, [{ method: "POST", data: [[email, ""]] }]);
  advance(1);
  await api("POST", consent, { channel: "push", status: "unsubscribed" }, 201);
  assert.equal((await api("GET", "cohort-outbox")).counts.pending, 0);
  const at = (seconds: number) => new Date(now().getTime() + seconds * 1000).toISOString();
  await api("POST", consent, { ...ads, status: "unsubscribed", effective_at: at(5) }, 201);
  await api("POST", consent, { ...messaging[0], effective_at: at(6) }, 201);
  advance(4);
  assert.equal((await runDueCohortSyncs(t.deps)).attempted, 0);
  advance(2);
  assert.deepEqual(await runDueCohortSyncs(t.deps), { attempted: 1, failed: 0 });
  await api("POST", "materialize", {});
  assert.deepEqual(updates, [{ method: "POST", data: [[email, ""]] }, { method: "DELETE", data: [[email, ""]] }]);
  assert.equal((await api("GET", "cohort-outbox")).counts.pending, 0);
});

it("A10 blocks restricted attributes and custom-object fields at compilation and sync creation", async ctx => {
  const { t } = await fixture(ctx);
  const { workspaceId, slug } = await seedWorkspace(t);
  const api = cdp(t, slug);
  const { profile_id } = await api("POST", "profiles", { ...shopper, attributes: { first_name: "Ada" }, consent: [ads] }, 201);
  await api("POST", "objects/types", { slug: "pets", name: "Pets", fields: { category: { type: "string" } } }, 201);
  await api("POST", "objects/pets/records", { record_id: "dog1", profile_id, attributes: { category: "dog" } });
  const property = (property: string) => ({ kind: "property", property, op: "exists" });
  const restricted = property("first_name");
  const object = { kind: "object", slug: "pets", exists: true, where: [{ key: "category", op: "eq", value: "dog" }] };
  for (const [root, reason] of [
    [restricted, /sync_blocked/], [property("raw_email"), /redacted/], [property("ssn_last4"), /blocked/],
    [property("private_note"), /not registered/], [{ kind: "trait", trait: "child_birthday_month", op: "exists" }, /sync_blocked/],
    [object, /no export-use classification/],
  ] as const) {
    const ir = audience(workspaceId, root);
    const refused = await api("POST", "audiences/resolve", { ir, context: "external_sync" }, 400);
    assert.equal(refused.error, "resolve_refused");
    assert.match(refused.detail, reason);
  }
  for (const [name, root] of [["Personalization", restricted], ["Pet owners", object]] as const) {
    const ir = audience(workspaceId, root);
    assert.deepEqual((await api("POST", "audiences/resolve", { ir })).profile_ids, [profile_id]);
    const { audience_id } = await api("POST", "audiences", { name, ir }, 201);
    const refused = await api("POST", "audience-syncs", adSync(audience_id, "meta_custom_audience"), 400);
    assert.equal(refused.error, "audience_disallowed");
  }
  assert.deepEqual(await api("GET", "audience-syncs"), []);
});

it("A10 keeps nested restricted data out of scalar audience filters and external rows", async ctx => {
  const { t } = await fixture(ctx);
  const { workspaceId, slug } = await seedWorkspace(t);
  const api = cdp(t, slug);
  const attributes = { country: "US", tier: { raw_email: "restricted@example.test" } };
  await api("POST", "profiles", { ...shopper, attributes, consent: [ads] }, 201);
  const scalar = await api("POST", "profiles", { attributes: { tier: "restricted" } }, 201);
  const ir = audience(workspaceId, { kind: "property", property: "tier", op: "contains", value: "restricted" });
  assert.deepEqual((await api("POST", "audiences/resolve", { ir, context: "external_sync" })).profile_ids, [scalar.profile_id]);
  const { audience_id } = await api("POST", "audiences", { name: "Tier", ir }, 201);
  await api("POST", "audience-syncs", adSync(audience_id, "meta_custom_audience"), 201);
  await api("POST", "materialize", {});
  assert.deepEqual((await api("GET", "cohort-outbox")).rows, []);
  const graph = DEFAULT_COMMERCE_SCHEMA_GRAPH;
  assert.deepEqual(filterRowByPrivacy(graph, "customers", attributes, "external_sync").row, { country: "US" });
  const properties = { category: [{ child_name: "restricted" }], currency: "USD" };
  const effective_at = new Date(0);
  assert.deepEqual(filterRowByPrivacy(graph, "events", { effective_at, properties }, "external_sync"), {
    row: { effective_at, properties: { currency: "USD" } }, stripped: ["properties.category"],
  });
});

it("C07 targets a mobile screen, records interactions on one profile and caps delivery across sessions", async ctx => {
  const { t, now, advance } = await fixture(ctx);
  const { workspaceId, slug, writeKey } = await seedWorkspace(t, { scope: "marketing" });
  const api = cdp(t, slug);
  const customer_id = "cart-shopper";
  const { profile_id } = await api("POST", "profiles", { ...shopper, customer_id, consent: [
    { channel: "analytics", purpose: "analytics", status: "subscribed" }, { channel: "in_app", status: "subscribed" },
  ] }, 201);
  await api("PUT", "frequency-caps", { rules: [{ id: "mobile", scope: "in_app", maxSends: 1, windowSec: 3600 }] });
  const journeyId = randomUUID();
  const templateVersionId = randomUUID();
  await api("POST", "journeys", {
    journey_id: journeyId, name: "Cart reminder", status: "active", node_statuses: { send: "live" },
    graph: {
      journeyId, versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", allowReentry: true, exitRules: [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "screen_view", next: "screen" },
        { id: "screen", type: "conditional_split", branches: [
          { label: "cart", field: "trigger.name", op: "eq", value: "Cart", next: "device" },
        ], elseNext: null },
        { id: "device", type: "conditional_split", branches: [
          { label: "ios", field: "trigger.device", op: "eq", value: "ios", next: "title" },
        ], elseNext: null },
        { id: "title", type: "set_variable", key: "title", value: "Your cart", next: "send" },
        { id: "send", type: "send_message", channel: "in_app_modal", templateVersionId, next: null },
      ],
    },
  }, 201);
  const cycle = () => runJourneyWorkerCycle(t.deps, {
    workerId: "mobile", channelPort: new HttpCampaignsChannelActionPort({ db: t.runtimeDb, now }),
  });
  const screen = async (name: string, device: string) => {
    advance(1);
    const tracked = await t.call("POST", "/v1/screen", { key: writeKey, body: {
      event_id: randomUUID(), occurred_at: now().toISOString(), identity: { user_id: customer_id, session_id: randomUUID() },
      consent: { scope: "marketing" }, properties: { name, device },
    } });
    assert.equal(tracked.json.results[0].status, "accepted");
    const result = await cycle();
    assert.equal(result.claimed, 1);
    return [result.messagesSent, result.deferred];
  };
  const session = async () => (await api("POST", "customer-tokens", { profile_id }, 201)).token as string;
  const inbox = async (key: string) => {
    const res = await t.call("GET", "/v1/inbox", { key });
    assert.equal(res.status, 200);
    assert.equal(res.json.metadata.total_count, res.json.items.length);
    return res.json.items;
  };
  assert.deepEqual(await screen("Home", "ios"), [0, 0]);
  assert.deepEqual(await screen("Cart", "android"), [0, 0]);
  const first = await session();
  assert.deepEqual(await inbox(first), []);
  assert.deepEqual(await screen("Cart", "ios"), [1, 0]);
  const items = await inbox(first);
  assert.equal(items.length, 1);
  const [card] = items;
  assert.equal(card.profileId, profile_id);
  assert.deepEqual(card.payload, { title: "Your cart", template_version_id: templateVersionId, node_id: "send" });
  const actions = [["seen", "message_impression"], ["interacted", "message_clicked"], ["archive", "message_dismissed"]];
  for (const [action, event] of actions) {
    advance(1);
    const res = await t.call("POST", `/v1/inbox/${card.messageId}/${action}`, { key: first });
    assert.equal(res.status, 200);
    assert.equal(res.json.changed, true);
    assert.equal(res.json.event.event_name, event);
    assert.equal(res.json.event.identity.user_id, profile_id);
  }
  const second = await session();
  assert.deepEqual(await inbox(second), []);
  assert.deepEqual(await screen("Cart", "ios"), [0, 1]);
  assert.deepEqual(await inbox(second), []);
  const cap = await api("POST", "frequency-caps/evaluate", { profile_id, channel: "in_app" });
  assert.equal(cap.prior_send_count, 1);
  assert.equal(cap.verdict.reason, "channel_cap");
  assert.equal(cap.verdict.matchedRuleId, "mobile");
  const interactions = await runWithWorkspaceScope(workspaceId, () => t.runtimeDb.execute(sql`
    SELECT c.event_name,c.profile_id,e.payload->'identity'->>'user_id' AS user_id,c.properties->>'message_id' AS message_id
    FROM cdp_events c JOIN events e USING (workspace_id,event_id)
    WHERE c.event_name LIKE 'message_%' ORDER BY c.effective_at`));
  assert.deepEqual(interactions.rows, actions.map(([, event_name]) => ({
    event_name, profile_id, user_id: profile_id, message_id: card.messageId,
  })));
  advance(cap.verdict.retryAfterSec);
  assert.equal((await cycle()).messagesSent, 1);
  const later = await inbox(await session());
  assert.equal(later.length, 1);
  assert.notEqual(later[0].messageId, card.messageId);
});

it("P07 scopes signed webhooks, deduplicates replay, respects causal order and stops delivery on disable", async ctx => {
  const env: Record<string, string> = {};
  const { t, now, advance } = await fixture(ctx, {
    adapters: ADAPTERS, credentials: new EnvCredentialSource(env, { requireRef: true }), fetch,
  });
  const keys = [randomUUID(), randomUUID()];
  const attempts: { id: string; event: string; signedBy: number; status: number }[] = [];
  const applied = new Set<string>();
  const processed: string[] = [];
  let latest = { time: 0, page: "" };
  let unavailable = false;
  const origin = await loopback(ctx, async (req, raw) => {
    assert.equal(req.url, "/subscriber");
    const signature = String(req.headers["x-archway-signature"]);
    const signedBy = keys.findIndex(key => verifyWebhookSignature(raw, signature, key, { nowSec: now().getTime() / 1000 }).ok);
    assert.notEqual(signedBy, -1);
    const { delivery_id, event } = JSON.parse(raw);
    assert.equal(req.headers["x-archway-delivery-id"], delivery_id);
    assert.equal(event.event_name, "page_view");
    const status = unavailable ? 503 : 200;
    attempts.push({ id: delivery_id, event: event.event_id, signedBy, status });
    if (status === 200 && !applied.has(delivery_id)) {
      applied.add(delivery_id);
      processed.push(event.event_id);
      const time = Date.parse(event.occurred_at);
      if (time > latest.time) latest = { time, page: event.properties.page };
    }
    return { status };
  });
  const previous = process.env.CONNECTIONS_WEBHOOK_ALLOWED_ORIGINS;
  process.env.CONNECTIONS_WEBHOOK_ALLOWED_ORIGINS = origin;
  ctx.after(() => {
    if (previous === undefined) delete process.env.CONNECTIONS_WEBHOOK_ALLOWED_ORIGINS;
    else process.env.CONNECTIONS_WEBHOOK_ALLOWED_ORIGINS = previous;
  });
  const w = await seedWorkspace(t, { scope: "marketing", destinations: [{
    type: "webhook", name: "hook", credentialRef: "first", config: { url: origin + "/subscriber", mode: "single" },
    filter: { include: ["page_view"] },
  }] });
  const other = await seedWorkspace(t, { slug: "other", scope: "marketing" });
  const prefix = "CONNECTIONS_WS_" + w.workspaceId.toUpperCase().replaceAll("-", "_");
  env[prefix + "_FIRST_WEBHOOK_SIGNING_SECRET"] = keys[0]!;
  env[prefix + "_SECOND_WEBHOOK_SIGNING_SECRET"] = keys[1]!;
  const destination = `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.hook}`;
  const post = async (body: object, key = w.writeKey) => {
    const res = await t.call("POST", "/v1/track", { key, body });
    assert.equal(res.status, 202);
    return res.json.results[0];
  };
  const replay = async (from: string) => {
    const res = await t.call("POST", destination + "/replay", { admin: true, body: { from, to: from, mode: "all" } });
    assert.equal(res.status, 200);
    return res.json;
  };
  const drain = () => runWorkerOnce(t.deps);
  const newer = evt({ occurred_at: now().toISOString(), properties: { page: "paid" } });
  const older = evt({ occurred_at: new Date(now().getTime() - 5000).toISOString(), properties: { page: "cart" } });
  assert.equal((await post(newer, other.writeKey)).status, "accepted");
  assert.equal((await post(evt({ event_name: "product_view", occurred_at: now().toISOString() }))).status, "accepted");
  assert.equal((await drain()).claimed, 0);
  assert.equal((await post(newer)).status, "accepted");
  assert.equal((await post(newer)).status, "duplicate");
  assert.equal((await drain()).delivered, 1);
  assert.equal((await post(older)).status, "accepted");
  assert.equal((await drain()).delivered, 1);
  assert.deepEqual(latest, { time: Date.parse(newer.occurred_at), page: "paid" });
  assert.deepEqual(attempts.map(a => [a.event, a.signedBy]), [[newer.event_id, 0], [older.event_id, 0]]);

  const rotate = await t.call("PATCH", destination, { admin: true, body: { credential_ref: "second" } });
  assert.equal(rotate.status, 200);
  advance(1);
  unavailable = true;
  const next = evt({ occurred_at: now().toISOString(), properties: { page: "receipt" } });
  assert.equal((await post(next)).status, "accepted");
  assert.equal((await drain()).retried, 1);
  assert.equal((await drain()).claimed, 0);
  assert.equal(applied.size, 2);
  unavailable = false;
  advance(31);
  assert.equal((await drain()).delivered, 1);
  assert.equal((await replay(next.occurred_at)).requeued, 1);
  assert.equal((await drain()).delivered, 1);
  assert.deepEqual(attempts.slice(2), [503, 200, 200].map(status => ({
    id: attempts[2]!.id, event: next.event_id, signedBy: 1, status,
  })));
  assert.deepEqual(processed, [newer.event_id, older.event_id, next.event_id]);
  assert.equal(latest.page, "receipt");
  const log = await runWithWorkspaceScope(w.workspaceId, () => t.runtimeDb.execute(sql`
    SELECT outcome,response_status FROM delivery_log WHERE event_id=${next.event_id} ORDER BY id`));
  assert.deepEqual(log.rows, [
    { outcome: "retry", response_status: 503 }, { outcome: "delivered", response_status: 200 },
    { outcome: "delivered", response_status: 200 },
  ]);

  const identity = { instance_id: "recent-opt-out" };
  await post(evt({ identity, occurred_at: now().toISOString(), consent: { scope: "denied" } }));
  const late = evt({ identity, occurred_at: new Date(now().getTime() - 1000).toISOString(), consent: { scope: "marketing" } });
  assert.equal((await post(late)).routed[w.dests.hook!], "blocked_consent");
  assert.equal((await replay(late.occurred_at)).requeued, 0);
  advance(1);
  assert.equal((await post(evt({ occurred_at: now().toISOString() }))).routed[w.dests.hook!], "pending");
  const disabled = await t.call("PATCH", destination, { admin: true, body: { enabled: false } });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.json.enabled, false);
  assert.equal((await post(evt({ occurred_at: now().toISOString() }))).status, "accepted");
  advance(3600);
  assert.equal((await drain()).claimed, 0);
  assert.equal(attempts.length, 5);
});

it("X09 keeps identical shopper keys, ad decisions, IDR audits and vendor receipts isolated under FORCE RLS", async ctx => {
  const { t, now, advance } = await fixture(ctx);
  const remote: string[] = [];
  t.deps.cohortLoopbackOrigin = await loopback(ctx, async (req, raw) => {
    assert.deepEqual(JSON.parse(raw).payload.data, [[email, phone]]);
    remote.push(req.method + " " + req.url);
    return { body: { num_received: 1 } };
  });
  const brand = async (slug: string, status: string) => {
    const { workspaceId, writeKey } = await seedWorkspace(t, { slug, scope: "marketing" });
    const api = cdp(t, slug);
    await api("PUT", "idr-policy", { strict_auth: true });
    const { profile_id } = await api("POST", "profiles", {
      ...shopper, customer_id: "customer-42", instance_id: "phone-42", attributes: { country: "US", tier: slug },
      consent: messaging,
    }, 201);
    const { consent_id } = await api("POST", `profiles/${profile_id}/consent`, { ...ads, status }, 201);
    const collision = await t.call("POST", "/v1/track", { key: writeKey, body: evt({
      event_id: "same-conflicting-event", occurred_at: now().toISOString(),
      identity: { user_id: "customer-99", instance_id: "phone-42" },
    }) });
    assert.equal(collision.json.results[0].status, "accepted");
    const { audience_id } = await api("POST", "audiences", { name: "US", ir: audience(workspaceId, country) }, 201);
    const { sync_id } = await api("POST", "audience-syncs", {
      ...adSync(audience_id, "meta_custom_audience"), config: { audience_id: slug },
    }, 201);
    const sync = async () => {
      await api("POST", "materialize", {});
      return api("POST", `audience-syncs/${sync_id}/run`, {});
    };
    return { api, slug, workspaceId, writeKey, profile_id, consent_id, status, sync_id, sync };
  };
  const a = await brand("north", "subscribed");
  const b = await brand("south", "unsubscribed");
  assert.notEqual(a.profile_id, b.profile_id);
  const tables = ["cdp_profiles", "cdp_identities", "cdp_identity_edges", "cdp_profile_merges", "cdp_consent_ledger",
    "cdp_idr_conflicts", "cdp_audience_syncs", "cdp_cohort_outbox"];
  const protectedTables = await t.runtimeDb.execute(sql`
    SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace AND relname=ANY(${sql.param(tables)}::text[])
      AND relforcerowsecurity AND row_security_active(oid)`);
  assert.deepEqual(protectedTables.rows.map(r => r.relname).sort(), tables.sort());
  const conflicts = [];
  for (const [own, other] of [[a, b], [b, a]] as const) {
    for (const key of [{ email: shopper.email.toUpperCase() }, { phone: "+1 (415) 555-0123" }]) {
      const { profile } = await own.api("POST", "profiles/resolve", key);
      assert.equal(profile.profile_id, own.profile_id);
      assert.equal(profile.attributes.tier, own.slug);
      assert.equal(profile.consent["ads:marketing"], own.status);
    }
    assert.equal((await own.api("POST", "profiles/resolve", { profile_id: other.profile_id })).status, "not_found");
    await own.api("POST", "profiles/merge", { from_profile_id: other.profile_id, to_profile_id: own.profile_id }, 404);
    await own.api("POST", `profiles/${other.profile_id}/consent`, ads, 404);
    await own.api("POST", `audience-syncs/${other.sync_id}/run`, {}, 404);
    const audit = (await own.api("GET", "idr-conflicts")).conflicts;
    assert.equal(audit.length, 1);
    assert.equal(audit[0].reason, "strict_auth_collision");
    assert.equal(audit[0].existing_profile_id, own.profile_id);
    conflicts.push(audit[0]);
    await runWithWorkspaceScope(own.workspaceId, async () => {
      const { rows } = await t.runtimeDb.execute(sql`
        SELECT (SELECT array_agg(profile_id) FROM cdp_profiles) profiles,
          (SELECT array_agg(DISTINCT profile_id) FROM cdp_identities) owners,
          (SELECT array_agg(DISTINCT profile_id) FROM cdp_identity_edges) edges,
          (SELECT count(*)::int FROM cdp_profile_merges) merges,
          (SELECT array_agg(consent_id) FROM cdp_consent_ledger WHERE channel='ads') grants,
          (SELECT array_agg(conflict_id) FROM cdp_idr_conflicts) conflicts`);
      assert.deepEqual(rows, [{ profiles: [own.profile_id], owners: [own.profile_id], edges: [own.profile_id],
        merges: 0, grants: [own.consent_id], conflicts: [audit[0].conflict_id] }]);
    });
  }
  assert.notEqual(conflicts[0].id_value_hash, conflicts[1].id_value_hash);
  assert.notEqual(conflicts[0].incoming_event_id, conflicts[1].incoming_event_id);
  assert.equal((await a.sync()).delivered, 1);
  assert.equal((await b.sync()).delivered, 0);
  assert.deepEqual(remote, ["POST /v22.0/north/users"]);
  advance(1);
  await b.api("POST", `profiles/${b.profile_id}/consent`, ads, 201);
  assert.equal((await b.sync()).delivered, 1);
  advance(1);
  const withdrawal = await t.call("POST", "/v1/consent", { key: a.writeKey, body: {
    occurred_at: now().toISOString(), traits: { email: shopper.email }, consent: { scope: "denied" },
  } });
  assert.equal(withdrawal.status, 202);
  assert.equal((await a.sync()).delivered, 1);
  assert.equal((await b.sync()).delivered, 0);
  assert.deepEqual(remote, ["POST /v22.0/north/users", "POST /v22.0/south/users", "DELETE /v22.0/north/users"]);
  for (const own of [a, b]) {
    const { profile } = await own.api("POST", "profiles/resolve", { email: shopper.email });
    assert.equal(profile.consent["ads:marketing"], own === a ? "unsubscribed" : "subscribed");
    assert.equal(profile.consent["email:marketing"], "subscribed");
    assert.equal(profile.consent["sms:marketing"], "subscribed");
    const actions = own === a ? ["add", "remove"] : ["add"];
    const ledger = await runWithWorkspaceScope(own.workspaceId, () => t.runtimeDb.execute(sql`
      SELECT workspace_id,sync_id,profile_id,action,status FROM cdp_cohort_outbox WHERE sync_id IS NOT NULL ORDER BY generation`));
    assert.deepEqual(ledger.rows, actions.map(action => ({
      workspace_id: own.workspaceId, sync_id: own.sync_id, profile_id: own.profile_id, action, status: "delivered",
    })));
    const outbox = await own.api("GET", "cohort-outbox");
    assert.equal(outbox.counts.delivered, actions.length);
    assert.ok(outbox.rows.every((r: { sync_id: string }) => r.sync_id === own.sync_id));
  }
});
