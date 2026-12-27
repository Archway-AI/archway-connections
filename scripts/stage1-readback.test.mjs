import assert from "node:assert/strict";
import test from "node:test";
import { verifyReadback, verifyTarget } from "./stage1-readback.mjs";

const profiles = [
  { externalId: "web-1", events: [
    { metric: "Product Added", timestamp: 15, properties: { AddedItemProductID: "sku-17" } },
    { metric: "Product Viewed", timestamp: 18, properties: { ProductID: "sku-17" } },
  ] },
  { externalId: "wh-1", firstName: "Updated", events: [] },
];
const absent = ["web-2", "wh-2"];

function fixture() {
  const requests = [];
  const rows = {
    accounts: [{ type: "account", id: "Fixture1", attributes: { test_account: true } }],
    flows: [{ type: "flow", id: "F1", attributes: { status: "draft" } }],
    profiles: [
      { type: "profile", id: "P1", attributes: { external_id: "web-1" } },
      { type: "profile", id: "P2", attributes: { external_id: "wh-1", first_name: "Updated" } },
    ],
    events: profiles[0].events.map(({ timestamp, properties }, i) => ({
      type: "event", id: "E" + i, attributes: { timestamp, event_properties: { ...properties, $extra: 1 } },
      relationships: { profile: { data: { type: "profile", id: "P1" } }, metric: { data: { type: "metric", id: "M" + i } } },
    })).reverse(),
    metrics: profiles[0].events.map(({ metric }, i) => ({ type: "metric", id: "M" + i, attributes: { name: metric } })),
  };
  const links = { next: null, prev: null };
  async function fetch(input, init) {
    const url = new URL(input);
    requests.push({ url, ...init });
    const endpoint = url.pathname.split("/").at(-1);
    if (endpoint === "events") {
      const web = url.searchParams.get("filter") === 'equals(profile_id,"P1")';
      return Response.json({ data: web ? rows.events : [], included: web ? rows.metrics : [], links });
    }
    return Response.json({ data: rows[endpoint], links });
  }
  return { rows, requests, links, args: { apiKey: "fixture-only", accountId: "Fixture1", profiles, absent, fetch } };
}

test("verifies mapped names and location, including leading zeros in postal codes", async () => {
  const { args, rows, requests } = fixture();
  args.profiles = structuredClone(profiles);
  const location = { city: "Boston", region: "MA", zip: "02108", country: "US" };
  Object.assign(args.profiles[1], { lastName: "Rivera", location });
  const stored = rows.profiles[1].attributes;
  Object.assign(stored, { last_name: "Rivera", location: { ...location, address1: null } });
  await verifyReadback(args);
  assert.equal(requests[2].url.searchParams.get("fields[profile]"), "external_id,first_name,last_name,location");
  stored.location.zip = "2108";
  await assert.rejects(verifyReadback(args), /failed at profiles/);
  stored.location.zip = "02108";
  delete stored.last_name;
  await assert.rejects(verifyReadback(args), /failed at profiles/);
});

test("reads typed custom profile properties and fails on missing or coerced values", async () => {
  const { args, rows, requests } = fixture();
  args.profiles = structuredClone(profiles);
  args.profiles[1].properties = { "Loyalty tier": "Gold", VIP: false, Points: 0 };
  const stored = rows.profiles[1].attributes;
  stored.properties = { ...args.profiles[1].properties, Unrelated: "OK" };
  await verifyReadback(args);
  assert.equal(requests[2].url.searchParams.get("fields[profile]"), "external_id,first_name,properties");
  stored.properties.VIP = "false";
  await assert.rejects(verifyReadback(args), /failed at profiles/);
  stored.properties.VIP = false;
  delete stored.properties.Points;
  await assert.rejects(verifyReadback(args), /failed at profiles/);
  args.profiles[1].properties = {};
  await assert.rejects(verifyReadback(args), /failed at expectations/);
});

test("reads only the fixed account, flows and scoped receipts, matching out of order", async () => {
  const { args, requests } = fixture();
  assert.deepEqual(await verifyReadback(args), { profiles: 2, events: 2 });
  for (const { url, method, headers, redirect, signal } of requests) {
    assert.equal(url.origin, "https://a.klaviyo.com");
    assert.equal(method, "GET");
    assert.equal(redirect, "error");
    assert.equal(headers.Authorization, "Klaviyo-API-Key fixture-only");
    assert.equal(headers.revision, "2026-10-15");
    assert.ok(signal instanceof AbortSignal);
  }
  assert.deepEqual(requests.map(r => r.url.pathname), ["/api/accounts", "/api/flows", "/api/profiles", "/api/events", "/api/events"]);
  assert.equal(requests[0].url.searchParams.get("fields[account]"), "test_account");
  assert.equal(requests[1].url.searchParams.get("fields[flow]"), "status");
  const query = requests[2].url.searchParams;
  assert.equal(query.get("filter"), 'any(external_id,["web-1","wh-1","web-2","wh-2"])');
  assert.equal(query.get("fields[profile]"), "external_id,first_name");
  assert.equal(requests[3].url.searchParams.get("include"), "metric");
  assert.equal(requests[4].url.searchParams.get("filter"), 'equals(profile_id,"P2")');
});

test("supports empty baselines without querying events", async () => {
  const { args, rows, requests } = fixture();
  rows.profiles = [];
  rows.flows = [];
  assert.deepEqual(await verifyReadback({ ...args, profiles: [] }), { profiles: 0, events: 0 });
  assert.equal(requests.length, 3);
});

for (const [fault, mutate, stage] of [
  ["a different account", rows => rows.accounts[0].id = "Other", "accounts"],
  ["a production account", rows => rows.accounts[0].attributes.test_account = false, "accounts"],
  ["a missing test designation", rows => rows.accounts[0].attributes = {}, "accounts"],
  ["a string test designation", rows => rows.accounts[0].attributes.test_account = "true", "accounts"],
  ["extra accounts", rows => rows.accounts.push(rows.accounts[0]), "accounts"],
  ["live flows", rows => rows.flows[0].attributes.status = "live", "flows"],
  ["manual flows", rows => rows.flows[0].attributes.status = "manual", "flows"],
  ["missing flow status", rows => rows.flows[0].attributes = {}, "flows"],
  ["a missing profile", rows => rows.profiles.pop(), "profiles"],
  ["a withheld profile", rows => rows.profiles[1].attributes.external_id = "wh-2", "profiles"],
  ["a duplicate profile", rows => rows.profiles[1].attributes.external_id = "web-1", "profiles"],
  ["a duplicate profile ID", rows => rows.profiles[1].id = "P1", "profiles"],
  ["a stale profile field", rows => rows.profiles[1].attributes.first_name = "Initial", "profiles"],
  ["a missing event", rows => rows.events.pop(), "events"],
  ["an extra event", rows => rows.events.push(rows.events[0]), "events"],
  ["a duplicate event ID", rows => rows.events[0].id = rows.events[1].id, "events"],
  ["a duplicate metric ID", rows => rows.metrics.push(rows.metrics[0]), "metrics"],
  ["an unrelated metric", rows => rows.metrics.push({ type: "metric", id: "M9", attributes: { name: "Other" } }), "metrics"],
  ["a missing metric", rows => rows.metrics.pop(), "events"],
  ["a mismatched profile", rows => rows.events[0].relationships.profile.data.id = "P2", "relationships"],
  ["a mismatched timestamp", rows => rows.events[0].attributes.timestamp++, "events"],
  ["a mismatched property", rows => rows.events[0].attributes.event_properties.ProductID = "other", "events"],
]) {
  test("rejects " + fault, async () => {
    const { rows, args, requests } = fixture();
    mutate(rows);
    await assert.rejects(verifyReadback(args), { message: "Klaviyo readback failed at " + stage });
    if (stage === "accounts" || stage === "flows") assert.equal(requests.at(-1).url.pathname, "/api/" + stage);
  });
}

test("rejects ambiguous or invalid filters before any read", async () => {
  const { args, requests } = fixture();
  for (const ids of [["web-1"], ['wh-1")'], []]) {
    await assert.rejects(verifyReadback({ ...args, profiles: ids.length ? profiles : [], absent: ids }), /expectations/);
  }
  assert.equal(requests.length, 0);
});

test("fails closed on partial results or API errors after resolving the account", async () => {
  const { args } = fixture();
  for (const patch of [{ links: { next: "sensitive" } }, { links: { prev: "sensitive", next: null } }, { errors: [] }]) {
    const fetch = async (input, init) => {
      if (!input.includes("/profiles?")) return args.fetch(input, init);
      const response = await args.fetch(input, init);
      return Response.json({ ...await response.json(), ...patch });
    };
    await assert.rejects(verifyReadback({ ...args, fetch }), { message: "Klaviyo readback failed at profiles" });
  }
});

test("rejects pagination, malformed bodies and transport errors without exposing vendor details", async () => {
  const { args, rows } = fixture();
  for (const fetch of [
    async () => { throw new Error("sensitive"); },
    async () => new Response("sensitive"),
    async () => new Response("sensitive", { status: 403 }),
    async () => Response.json({ data: rows.accounts, errors: ["sensitive"] }),
    async () => Response.json({ data: rows.accounts, links: { next: "sensitive" } }),
  ]) {
    await assert.rejects(verifyTarget({ ...args, fetch }), { message: "Klaviyo readback failed at accounts" });
  }
});
