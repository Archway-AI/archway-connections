import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createTestApp, seedWorkspace } from "../packages/server/test/helpers.ts";
import { readCohortMatchReport } from "../packages/server/src/cdp/cohort-sync.ts";

const admin = URL.parse(process.env.TEST_DATABASE_ADMIN_URL);
assert.ok(admin?.hostname === "127.0.0.1" && !admin.password && !admin.search && admin.pathname === "/postgres");
assert.equal(process.env.TEST_DB_PREFIX, undefined);

const list = "/api/lists/Shared/relationships/profiles";
const names = ["north", "south"];
const ids = (name, i) => name + "-profile-" + i;
const field = (name, valueType = "string") => ({
  name, valueType, sensitivity: "public", allowed_uses: ["segmentation", "external_destination"],
});

// Deliberately reuse the list ID. Only the credential selects an account.
async function receiver(t, connections, subjects, clock) {
  const accounts = connections.map(({ name, token, target }) => {
    // Independent synthetic panel. Controls already have observed matches without any list upload.
    const matches = name === "north" ? [0, 5, 6] : [0, 1, 5];
    const panel = subjects.map((subject, i) => ({
      subject, profile: ids(name, i),
      match: [2, 3, 4, 7].includes(i) ? "unobservable" : matches.includes(i) ? "matched" : "unmatched",
    }));
    return { name, token, target: { ...target }, panel, profiles: new Set(panel.map(p => p.profile)),
      members: new Set(), exposures: new Set(), seen: new Set() };
  });
  const writes = [];
  const server = createServer(async (req, res) => {
    const account = accounts.find(a => req.headers.authorization === "Klaviyo-API-Key " + a.token);
    if (!account) return res.writeHead(401).end();
    if (req.method === "GET" && req.url === "/fixture/readback") {
      return res.end(JSON.stringify({ profiles: [...account.profiles], members: [...account.members].sort() }));
    }
    // This is the local measurement partner, independent of Klaviyo list responses.
    if (req.method === "GET" && req.url === "/fixture/observations") {
      const outcomes = account.panel.map(({ subject, profile, match }) => ({
        subject, match, exposed: account.exposures.has(profile),
      }));
      return res.end(JSON.stringify({ target: account.target, asOf: clock(), outcomes }));
    }
    if (req.url !== list || !["POST", "DELETE"].includes(req.method) ||
        req.headers.revision !== "2026-10-15" || req.headers["content-type"] !== "application/vnd.api+json") {
      return res.writeHead(400).end();
    }
    let body = "";
    for await (const part of req) body += part;
    const { data } = JSON.parse(body);
    if (!data.every(row => row.type === "profile" && account.profiles.has(row.id))) return res.writeHead(404).end();
    const key = req.headers["idempotency-key"];
    const duplicate = account.seen.has(key);
    writes.push({ name: account.name, method: req.method, key, body, duplicate });
    if (!duplicate) {
      account.seen.add(key);
      for (const { id } of data) {
        if (req.method === "POST") {
          account.members.add(id);
          if (account.panel.some(p => p.profile === id && p.match === "matched")) account.exposures.add(id);
        } else account.members.delete(id);
      }
    }
    // Lose the first acknowledgement after the receiver committed the relationship.
    if (account.name === "north" && writes.length === 1) return res.writeHead(503).end();
    res.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = "http://127.0.0.1:" + server.address().port;
  async function read(account, path = "readback") {
    const response = await fetch(origin + "/fixture/" + path, {
      headers: { authorization: "Klaviyo-API-Key " + account.token }, redirect: "error",
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  return { writes, origin, read };
}

test("one audience, two isolated list accounts and a separately authorized holdout report", async t => {
  let now = Date.now();
  const app = await createTestApp({ cdpEnabled: true, now: () => new Date(now) });
  t.after(() => app.drop());
  const { workspaceId, slug } = await seedWorkspace(app, { scope: "marketing" });
  const accounts = names.map(name => ({ name, token: randomUUID() }));
  const [north, south] = accounts;
  const api = async (method, path, body, status = 200) => {
    const r = await app.call(method, "/admin/v1/workspaces/" + slug + "/cdp/" + path, { admin: true, body });
    assert.equal(r.status, status, method + " " + path + " returned " + r.status);
    assert.ok(accounts.every(a => !r.text.includes(a.token)));
    return r.json;
  };
  await api("PUT", "data-graph", { graph: {
    parentModel: "customers", models: {
      customers: { name: "customers", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: { profile_id: field("profile_id", "uuid"), arm: field("arm"), north_id: field("north_id"), south_id: field("south_id") } },
    },
  } });
  const subjects = [];
  for (let i = 0; i < 8; i++) {
    const arm = i < 5 ? "treatment" : "holdout";
    const attributes = { arm };
    for (const a of accounts) {
      attributes[a.name + "_id"] = ids(a.name, i);
    }
    const profile = await api("POST", "profiles", {
      email: "member" + i + "@example.test", attributes,
      consent: [{ channel: "email", purpose: "marketing", status: i === 4 ? "unsubscribed" : "subscribed" }],
    }, 201);
    subjects.push(profile.profile_id);
  }
  await api("PATCH", "profiles/" + subjects[3], { suppressed: true });
  const audience = await api("POST", "audiences", {
    name: "Treatment", ir: { version: "audience-ir/1", workspaceId, parentModel: "customers",
      root: { kind: "property", property: "arm", op: "eq", value: "treatment" } },
  }, 201);
  for (const account of accounts) {
    const sync = await api("POST", "audience-syncs", {
      audience_id: audience.audience_id, name: account.name, destination_type: "klaviyo_list",
      config: { list_id: "Shared", external_id_field: account.name + "_id" }, credentials: { token: account.token },
    }, 201);
    account.sync = sync.sync_id;
    account.target = { workspaceId, audienceId: audience.audience_id, syncId: account.sync,
      accountId: account.name, provider: "fixture_measurement", region: "us-test", revision: "v1" };
  }
  const { writes, origin, read } = await receiver(t, accounts, subjects, () => new Date(now).toISOString());
  app.deps.cohortLoopbackOrigin = origin;
  const materialize = () => api("POST", "materialize", { emit_cohort_events: false });
  const run = account => api("POST", "audience-syncs/" + account.sync + "/run", {});
  now += 60000;
  await materialize();
  assert.equal((await run(north)).pending, 3);
  assert.equal((await run(south)).delivered, 3);
  now += 60000;
  assert.equal((await run(north)).delivered, 3);
  assert.equal(writes.length, 3);
  assert.ok(writes[0].key && writes[2].duplicate);
  assert.equal(writes[0].key, writes[2].key);
  assert.equal(writes[0].body, writes[2].body);
  assert.notEqual(writes[0].key, writes[1].key);
  for (const account of accounts) {
    account.initial = await read(account);
    assert.deepEqual(account.initial.members, [0, 1, 2].map(i => ids(account.name, i)));
    assert.equal(account.initial.profiles.length, 8);
  }
  t.diagnostic("Two credential scopes, one list ID. Six memberships across three requests, one retry after acceptance, no holdout, suppressed or denied additions.");

  // In this fixture there is exactly one email consent row per subject and no other grant sources.
  const assignments = (await app.pool.query(
    `SELECT p.profile_id AS subject, p.attributes->>'arm' AS arm, p.suppressed_at IS NOT NULL AS suppressed,
       jsonb_build_object('scope', CASE WHEN c.status='subscribed' THEN 'marketing' ELSE 'denied' END) AS consent
     FROM cdp_profiles p JOIN cdp_effective_consent c USING(workspace_id, profile_id)
     WHERE p.workspace_id=$1 AND c.channel='email' AND c.purpose='marketing' AND c.effective_at<=$2`,
    [workspaceId, new Date(now)],
  )).rows;
  assert.equal(assignments.length, 8);
  const roster = { assignments, asOf: new Date(now).toISOString() };
  let lookups = 0;
  const readers = accounts.map(account => ({
    target: account.target, read: () => { lookups++; return read(account, "observations"); },
  }));
  const report = target => readCohortMatchReport(app.deps, readers, target, roster);
  const target = readers[0].target;
  for (const change of [{ region: "eu-test" }, { provider: "unsupported" }, { accountId: "south" }, { revision: "v2" }]) {
    await assert.rejects(report({ ...target, ...change }), /not uniquely approved/);
  }
  assert.equal(lookups, 0);
  const reports = await Promise.all(readers.map(r => report(r.target)));
  for (const [i, result] of reports.entries()) {
    assert.equal(result.accountId, accounts[i].name);
    assert.deepEqual(result.treatment, {
      assigned: 5, suppressed: 1, withheld: 1, matched: 1 + i, unmatched: 1 - i, exposed: 1 + i,
      observable: 2, unobservable: 1, matchRate: (1 + i) / 2,
    });
    assert.deepEqual(result.holdout, {
      assigned: 3, suppressed: 0, withheld: 0, matched: 2 - i, unmatched: i, exposed: 0,
      observable: 2, unobservable: 1, matchRate: (2 - i) / 2,
    });
    assert.equal(result.activationAllowed, false);
    assert.equal(result.observedDifference, i - 0.5);
    assert.ok(subjects.every(id => !JSON.stringify(result).includes(id)));
    t.diagnostic(JSON.stringify({ account: result.accountId, treatment: result.treatment, holdout: result.holdout }));
  }
  t.diagnostic("Unapproved provider, region, account and revision blocked before lookup.");

  // Unbind only north. No consent change and no deletion of a provider or local profile.
  await api("PATCH", "profiles/" + subjects[0], { ops: [{ op: "unset", key: "north_id" }] });
  await materialize();
  assert.equal((await run(north)).delivered, 1);
  assert.equal((await run(south)).delivered, 0);
  await materialize();
  for (const account of accounts) assert.equal((await run(account)).delivered, 0);
  assert.equal(writes.length, 4);
  assert.equal(writes[3].method, "DELETE");
  assert.equal(writes[3].name, "north");
  assert.deepEqual(JSON.parse(writes[3].body), { data: [{ type: "profile", id: ids("north", 0) }] });
  assert.deepEqual(await read(north), { profiles: north.initial.profiles, members: north.initial.members.slice(1) });
  assert.deepEqual(await read(south), south.initial);
  const local = await app.pool.query(
    "SELECT status FROM cdp_effective_consent WHERE workspace_id=$1 AND profile_id=$2", [workspaceId, subjects[0]],
  );
  assert.deepEqual(local.rows, [{ status: "subscribed" }]);
  const saved = await app.pool.query(
    "SELECT attributes->>'south_id' AS retained, attributes ? 'north_id' AS bound FROM cdp_profiles WHERE workspace_id=$1 AND profile_id=$2",
    [workspaceId, subjects[0]],
  );
  assert.deepEqual(saved.rows, [{ retained: ids("south", 0), bound: false }]);
  const outbox = await api("GET", "cohort-outbox");
  assert.deepEqual(outbox.counts, { pending: 0, leased: 0, dead_letter: 0, delivered: 7 });
  t.diagnostic("A single relationship removal reached north. Both profile sets, south's memberships and local consent survived. Seven durable outbox completions and no further requests.");
});
