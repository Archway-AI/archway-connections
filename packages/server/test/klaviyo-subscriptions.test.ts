import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { sources, workspaces } from "../src/db/schema.ts";
import { createActionLedgerBridge, type ActionLedgerBridge } from "../src/governance/action-ledger-bridge.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { createTestApp } from "./helpers.ts";

const email = "intent@example.test";
const phone = "+14155550188";
const proof = { opt_in_method: "import", disclosure_copy_hash: "a".repeat(64), sender_id: "test" };

async function setup(ctx: TestContext) {
  let now = Date.parse("2026-12-01T00:00:00Z");
  const t = await createTestApp({ cdpEnabled: true, now: () => new Date(now) });
  ctx.after(() => t.drop());
  const workspaceId = randomUUID(), profileId = randomUUID();
  await t.db.insert(workspaces).values({ id: workspaceId, name: "Consent", slug: "rehearsal" });
  const base = "/admin/v1/workspaces/rehearsal/cdp/profiles";
  const path = base + "/" + profileId;
  const target = path + "/klaviyo-subscriptions";
  const created = await t.call("POST", base, { admin: true, body: { profile_id: profileId, email, phone } });
  assert.equal(created.status, 201);
  const consent = async (channel: string, status: string, options = {}) => {
    now += 1000;
    const response = await t.call("POST", path + "/consent", {
      admin: true, body: { channel, status, ...options },
    });
    assert.equal(response.status, 201);
  };
  const provider = {
    email: "NEVER_SUBSCRIBED", sms: "NEVER_SUBSCRIBED", suppressed: false, malformed: false, ambiguous: false, incomplete: false, paginated: false, previous: false,
    lost: false, reads: 0, requests: [] as object[], beforeLookup: async () => {}, beforeReceipt: async () => {},
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    assert.equal(req.headers.revision, "2026-10-15");
    assert.equal(req.headers.accept, "application/vnd.api+json");
    assert.equal(req.headers.authorization, undefined);
    if (req.method === "GET") {
      assert.equal(url.pathname, "/api/profiles");
      assert.equal(url.searchParams.get("additional-fields[profile]"), "subscriptions");
      assert.ok([`equals(email,"${email}")`, `equals(phone_number,"${phone}")`].includes(url.searchParams.get("filter")!));
      provider.reads++;
      await provider.beforeLookup();
      const profile = { type: "profile", id: "known", links: { self: origin + "/api/profiles/known" }, attributes: {
        email: provider.malformed ? "another@example.test" : email, phone_number: phone, subscriptions: {
          email: { marketing: {
            consent: provider.email,
            can_receive_email_marketing: provider.email === "SUBSCRIBED",
            suppression: provider.incomplete ? undefined : provider.suppressed ? [{ reason: "SPAM_REPORT" }] : [],
          } },
          sms: { marketing: { consent: provider.sms, can_receive_sms_marketing: provider.sms === "SUBSCRIBED" } },
        },
      } };
      res.setHeader("content-type", "application/vnd.api+json");
      const links = {
        self: origin + req.url,
        next: provider.paginated ? origin + "/api/profiles?next" : null,
        prev: provider.previous ? origin + "/api/profiles?prev" : undefined,
      };
      res.end(JSON.stringify({ data: provider.ambiguous ? [profile, profile] : [profile], links }));
    } else {
      assert.equal(req.method, "POST");
      assert.equal(req.headers["content-type"], "application/vnd.api+json");
      let body = "";
      for await (const chunk of req) body += chunk;
      provider.requests.push({ path: url.pathname, body: JSON.parse(body) });
      await provider.beforeReceipt();
      if (provider.lost) res.destroy();
      else res.writeHead(202).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  ctx.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const { adminKey: _key, ...common } = t.deps;
  const app = (binding = { origin, workspaceId }, bridge?: ActionLedgerBridge) => createApp({
    ...common, klaviyoSubscriptionTest: binding,
    actionLedgerBridge: bridge ?? createActionLedgerBridge({ mode: "off" }),
    consoleOidcVerifier: { async verify(token) {
      return { ok: true, principal: {
        authSource: "console_oidc", actorKind: "person", actor: "console:" + token, subject: token,
        orgId: "subscriptions", orgRole: token === "viewer" ? "viewer" : "owner",
        localRole: token === "viewer" ? "read_only" : "operator",
        scope: "org", tenantId: workspaceId, allowedTenantIds: [workspaceId],
        storeId: null, storeRole: null, commerceOrgId: null, jti: null, issuedAt: 1, expiresAt: 2,
      } };
    } },
  });
  const call = async (body?: object, actor = "owner", instance = app(), uri = target) => {
    const res = await instance.request(uri, {
      method: body ? "POST" : "GET",
      headers: { authorization: "Bearer " + actor, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    if (uri === target) {
      assert.doesNotMatch(text, /intent@|example\.test|1415555|disclosure_copy_hash|SPAM_REPORT|address_or_token/);
      if (res.ok) assert.match(res.headers.get("cache-control") ?? "", /\bno-store\b/);
    }
    return { status: res.status, json: JSON.parse(text) };
  };
  const read = async () => {
    const view = await call();
    assert.equal(view.status, 200);
    assert.equal(view.json.test_mode, true);
    assert.deepEqual(view.json.channels.map((row: { channel: string }) => row.channel), ["email", "sms"]);
    return view.json.channels;
  };
  return { t, workspaceId, profileId, origin, path, target, provider, app, call, consent, read };
}

function confirm(row: { channel: string; revision: string; action: string }) {
  return { channel: row.channel, action: row.action, revision: row.revision, confirm: true };
}

function request(channel: "email" | "sms", operation: "create" | "delete") {
  const type = "profile-subscription-bulk-" + operation + "-job";
  const attributes = {
    ...(channel === "email" ? { email } : { phone_number: phone }),
    subscriptions: { [channel]: { marketing: { consent: operation === "create" ? "SUBSCRIBED" : "UNSUBSCRIBED" } } },
  };
  return { path: "/api/" + type + "s", body: { data: { type, attributes: { profiles: { data: [{ type: "profile", attributes }] } } } } };
}

test("review only one email or SMS job at a time and confirm its effect independently", async ctx => {
  const { t, path, app, call, read, consent, provider } = await setup(ctx);
  assert.equal((await call(undefined, "owner", app(), path)).json.klaviyo_subscription_test, true);
  await consent("email", "subscribed");
  await consent("sms", "subscribed", { tcpa_evidence: proof });
  const ledger = async () => (await t.pool.query("SELECT * FROM cdp_consent_ledger ORDER BY effective_at")).rows;
  for (const channel of ["email", "sms"] as const) {
    const i = channel === "email" ? 0 : 1;
    const [emailRow, smsRow] = await read();
    const input = confirm(i ? smsRow : emailRow);
    assert.match(input.revision, /^[a-f0-9]{64}$/);
    assert.equal(input.action, "subscribe");
    const before = await ledger();
    const calls = await Promise.all([call(input), call(input)]);
    assert.deepEqual(calls.map(r => r.status).sort(), [200, 409]);
    assert.equal(calls.find(r => r.status === 200)!.json.channels[i].state, "pending");
    assert.equal((await read())[i].state, "pending");
    assert.equal((await call(input)).status, 409);
    assert.deepEqual(await ledger(), before);
    provider[channel] = "SUBSCRIBED";
    assert.equal((await read())[i].state, "matched");
    await consent(channel, "unsubscribed");
    const remove = confirm((await read())[i]);
    assert.equal(remove.action, "unsubscribe");
    provider.lost = true;
    assert.equal((await call(remove)).json.channels[i].state, "uncertain");
    assert.equal((await call(remove)).status, 409);
    assert.equal((await read())[i].state, "uncertain");
    provider[channel] = "UNSUBSCRIBED";
    assert.equal((await read())[i].state, "matched");
    provider.lost = false;
  }
  assert.deepEqual(provider.requests, [request("email", "create"), request("email", "delete"), request("sms", "create"), request("sms", "delete")]);
});

test("isolate test bindings, check the operator, confirm exactly and honor governance", async ctx => {
  const { t, workspaceId, origin, path, target, provider, read, app, call, consent } = await setup(ctx);
  assert.equal((await t.call("GET", target, { admin: true })).status, 404);
  for (const binding of [{ workspaceId: randomUUID(), origin }, { workspaceId, origin: origin + "/path" }]) {
    assert.equal((await call(undefined, "owner", app(binding))).status, 404);
    assert.equal((await call(undefined, "owner", app(binding), path)).json.klaviyo_subscription_test, undefined);
  }
  assert.equal(provider.reads, 0);
  await consent("email", "subscribed");
  assert.equal((await call(undefined, "viewer")).status, 200);
  const input = confirm((await read())[0]);
  assert.equal((await createApp({ ...t.deps, klaviyoSubscriptionTest: { workspaceId, origin } }).request(target, {
    method: "POST", headers: { authorization: "Bearer " + t.deps.adminKey }, body: JSON.stringify(input),
  })).status, 403);
  assert.equal((await call(input, "viewer")).status, 403);
  assert.equal((await call({ ...input, confirm: false })).status, 400);
  assert.equal((await call({ ...input, email })).status, 400);
  assert.equal((await call({ ...input, action: "unsubscribe" })).status, 409);
  const guarded = app(undefined, {
    ...createActionLedgerBridge({ mode: "off" }), mode: "enforced",
    async govern() {
      return { status: "refused", code: "warrant_required", httpStatus: 428, actionId: null, decisionCardUrl: null };
    },
  });
  assert.equal((await call(input, "owner", guarded)).status, 428);
  provider.email = "UNSUBSCRIBED";
  assert.equal((await call(input, "owner", guarded)).status, 409);
  await t.db.insert(sources).values({ id: randomUUID(), workspaceId, kind: "http", name: "Live", environment: "production" });
  assert.equal((await call(input)).status, 404);
  assert.equal((await call(undefined, "owner", app(), path)).json.klaviyo_subscription_test, undefined);
  assert.deepEqual(provider.requests, []);
});

for (const lost of [false, true]) {
  test(`a local withdrawal survives a ${lost ? "lost" : "pending"} grant until independent readback`, async ctx => {
    const { t, read, consent, call, provider } = await setup(ctx);
    await consent("email", "subscribed");
    const add = confirm((await read())[0]);
    provider.lost = lost;
    const state = lost ? "uncertain" : "pending";
    assert.equal((await call(add)).json.channels[0].state, state);
    await consent("email", "unsubscribed");
    const waiting = (await read())[0];
    assert.equal(waiting.state, state);
    assert.equal(waiting.consent, "unsubscribed");
    assert.equal(waiting.action, null);
    assert.equal((await call(add)).status, 409);

    provider.email = "SUBSCRIBED";
    const remove = confirm((await read())[0]);
    assert.equal(remove.action, "unsubscribe");
    provider.lost = false;
    assert.equal((await call(remove)).json.channels[0].state, "pending");
    assert.equal((await read())[0].state, "pending");
    assert.equal((await call(remove)).status, 409);
    provider.email = "UNSUBSCRIBED";
    assert.equal((await read())[0].state, "matched");
    assert.deepEqual(provider.requests, [request("email", "create"), request("email", "delete")]);
    const ledger = await t.pool.query("SELECT status FROM cdp_consent_ledger ORDER BY effective_at");
    assert.deepEqual(ledger.rows, [{ status: "subscribed" }, { status: "unsubscribed" }]);
  });
}

test("pending withdrawals take precedence over a later local grant", async ctx => {
  const { read, consent, call, provider } = await setup(ctx);
  provider.email = "SUBSCRIBED";
  await consent("email", "unsubscribed");
  const remove = confirm((await read())[0]);
  assert.equal((await call(remove)).json.channels[0].state, "pending");
  await consent("email", "subscribed");
  assert.equal((await read())[0].state, "pending");
  provider.email = "UNSUBSCRIBED";
  assert.equal((await read())[0].reason, "provider_unsubscribed");
  assert.deepEqual(provider.requests, [request("email", "delete")]);
});

test("suppression for another purpose blocks an existing review and a racing grant", async ctx => {
  const { provider, consent, read, call } = await setup(ctx);
  await consent("email", "subscribed");
  const ready = confirm((await read())[0]);
  const other = { purpose: "transactional" };
  await consent("email", "suppressed", other);
  assert.equal((await read())[0].reason, "suppressed");
  assert.equal((await call(ready)).status, 409);
  await consent("email", "unsubscribed", other);
  const renewed = confirm((await read())[0]);
  provider.beforeLookup = async () => {
    provider.beforeLookup = async () => {};
    await consent("email", "suppressed", other);
  };
  assert.equal((await call(renewed)).status, 409);
  assert.equal((await read())[0].reason, "suppressed");
  assert.equal(provider.requests.length, 0);
});

test("only unambiguous, current, explicit local marketing permission enables opt-in", async ctx => {
  const { t, path, provider, consent, read } = await setup(ctx);
  const blocked = async (channel: "email" | "sms", reason: string) => {
    const row = (await read())[channel === "email" ? 0 : 1];
    assert.equal(row.state, "blocked");
    assert.equal(row.action, null);
    assert.equal(row.reason, reason);
    assert.match(row.revision, /^[a-f0-9]{64}$/);
  };
  await blocked("email", "no_consent");
  await consent("email", "subscribed", { purpose: "analytics" });
  await consent("email", "subscribed", { endpoint_id: randomUUID() });
  await consent("email", "subscribed", { effective_at: "2030-01-01T00:00:00Z" });
  await blocked("email", "no_consent");
  await consent("email", "subscribed", { source: "v1_consent" });
  await blocked("email", "no_consent");
  await consent("email", "pending_double_opt_in");
  await blocked("email", "pending_double_opt_in");
  await consent("email", "suppressed");
  await blocked("email", "suppressed");
  const tie = { effective_at: "2026-12-01T00:00:07Z" };
  await consent("email", "subscribed", tie);
  await consent("email", "unsubscribed", tie);
  await blocked("email", "conflicting_consent");
  await consent("sms", "subscribed", { tcpa_evidence: proof });
  await t.pool.query("UPDATE cdp_consent_ledger SET evidence='{}' WHERE channel='sms'");
  await blocked("sms", "sms_proof_required");
  await consent("sms", "subscribed", { tcpa_evidence: proof });
  await t.pool.query("UPDATE cdp_channel_endpoints SET address_or_token = '+14155551999' WHERE channel='sms'");
  await blocked("sms", "invalid_endpoint");
  await consent("email", "subscribed");
  await t.pool.query("UPDATE cdp_channel_endpoints SET address_or_token = 'other@example.invalid' WHERE channel='email'");
  await blocked("email", "invalid_endpoint");
  await t.pool.query("UPDATE cdp_channel_endpoints SET address_or_token = $1, status='suppressed' WHERE channel='email'", [email]);
  await blocked("email", "suppressed");
  await t.pool.query("UPDATE cdp_channel_endpoints SET status='active' WHERE channel='email'");
  assert.equal((await t.call("PATCH", path, { admin: true, body: { suppressed: true } })).status, 200);
  await blocked("email", "suppressed");
  await t.pool.query(`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash)
    SELECT workspace_id, gen_random_uuid(), profile_id, channel, 'second@example.test', 'second' FROM cdp_channel_endpoints WHERE channel='email'`);
  await blocked("email", "ambiguous_endpoint");
  assert.equal(provider.reads, 0);
  assert.deepEqual(provider.requests, []);
});

test("provider ambiguity, suppression, opt-out and stale proof never send", async ctx => {
  const { provider, read, consent, call } = await setup(ctx);
  await consent("email", "subscribed");
  const add = confirm((await read())[0]);
  for (const issue of ["ambiguous", "malformed", "incomplete", "suppressed", "paginated", "previous"] as const) {
    provider[issue] = true;
    const row = (await read())[0];
    assert.equal(row.state, "blocked");
    assert.equal(row.reason, issue === "suppressed" ? "suppressed" : "provider_unavailable");
    assert.equal((await call(add)).status, 409);
    provider[issue] = false;
  }
  provider.email = "UNSUBSCRIBED";
  assert.equal((await read())[0].reason, "provider_unsubscribed");
  assert.equal((await call(add)).status, 409);
  provider.email = "NEVER_SUBSCRIBED";
  provider.beforeLookup = async () => {
    provider.beforeLookup = async () => {};
    await consent("email", "unsubscribed");
  };
  assert.equal((await call(add)).status, 409);
  assert.equal((await read())[0].consent, "unsubscribed");
  assert.deepEqual(provider.requests, []);
});

test("a late grant receipt cannot overwrite a newer withdrawal or show a stale opt-in", async ctx => {
  const { provider, read, consent, call } = await setup(ctx);
  await consent("email", "subscribed");
  const add = confirm((await read())[0]);
  provider.beforeReceipt = async () => {
    provider.beforeReceipt = async () => {};
    await consent("email", "unsubscribed");
    assert.equal((await read())[0].state, "uncertain");
    provider.email = "SUBSCRIBED";
    const remove = confirm((await read())[0]);
    assert.equal(remove.action, "unsubscribe");
    assert.equal((await call(remove)).json.channels[0].state, "pending");
  };
  const late = (await call(add)).json.channels[0];
  assert.equal(late.consent, "unsubscribed");
  assert.equal(late.state, "pending");
  assert.equal((await read())[0].state, "pending");
  assert.equal((await call(add)).status, 409);
  provider.email = "UNSUBSCRIBED";
  assert.equal((await read())[0].state, "matched");
  assert.deepEqual(provider.requests, [request("email", "create"), request("email", "delete")]);
});

test("erasure removes the endpoint claim and prevents further test sends", async ctx => {
  const { t, workspaceId, profileId, provider, read, consent, call } = await setup(ctx);
  await consent("email", "subscribed");
  const input = confirm((await read())[0]);
  assert.equal((await call(input)).status, 200);
  const jobs = async () => (await t.pool.query("SELECT count(*)::int AS n FROM cdp_klaviyo_test_jobs")).rows[0].n;
  assert.equal(await jobs(), 1);
  await erasePerson(t.deps, workspaceId, { user_id: profileId });
  assert.equal(await jobs(), 0);
  assert.equal((await call()).status, 404);
  assert.equal((await call(input)).status, 404);
  assert.deepEqual(provider.requests, [request("email", "create")]);
});

test("lost receipts settle as unknown in governance and remain uncertain to the operator", async ctx => {
  const { provider, read, consent, call, app } = await setup(ctx);
  await consent("email", "subscribed");
  const input = confirm((await read())[0]);
  const outcomes: unknown[] = [];
  const guarded = app(undefined, createActionLedgerBridge({ mode: "advisory", origin: "https://ledger.example.test" }, {
    fetch: async () => new Response("", { status: 503 }),
    log: line => { if (line.outcome) outcomes.push(line.outcome); },
  }));
  provider.lost = true;
  const result = await call(input, "owner", guarded);
  assert.equal(result.status, 200);
  assert.equal(result.json.channels[0].state, "uncertain");
  assert.deepEqual(outcomes, ["outcome_unknown"]);
  assert.equal((await call(input, "owner", guarded)).status, 409);
  assert.deepEqual(provider.requests, [request("email", "create")]);
});
