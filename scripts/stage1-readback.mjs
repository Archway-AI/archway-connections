import { isDeepStrictEqual } from "node:util";
import { readBoundedText } from "@archwayai/connections-sdk";

const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const id = value => typeof value === "string" && /^[a-zA-Z0-9]+$/.test(value);
const resource = (value, type) => value?.type === type && id(value.id);

function check(condition, stage) {
  if (!condition) throw new Error("Klaviyo readback failed at " + stage);
}

async function get({ fetch, apiKey }, endpoint, query = {}) {
  const url = new URL(endpoint, "https://a.klaviyo.com/api/");
  url.search = new URLSearchParams(query).toString();
  // Transport exceptions, vendor errors and parser diagnostics can expose account data.
  try {
    const response = await fetch(url.href, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { Authorization: "Klaviyo-API-Key " + apiKey, revision: "2026-10-15", accept: "application/vnd.api+json" },
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error();
    }
    const { text } = await readBoundedText(response, 1024 * 1024, { throwOnOverflow: true });
    const body = JSON.parse(text);
    check(record(body) && !("errors" in body || "error" in body) && Array.isArray(body.data), endpoint);
    // The singleton accounts response can omit pagination metadata.
    if (endpoint !== "accounts" || body.links !== undefined) {
      check(record(body.links) && body.links.prev == null &&
        (body.links.next === null || (endpoint === "accounts" && body.links.next === undefined)), endpoint);
    }
    return body;
  } catch {
    throw new Error("Klaviyo readback failed at " + endpoint);
  }
}

export async function verifyTarget(target) {
  check(id(target.accountId) && typeof target.fetch === "function" &&
    typeof target.apiKey === "string" && /^[!-~]+$/.test(target.apiKey), "configuration");
  const accounts = await get(target, "accounts", { "fields[account]": "test_account" });
  check(accounts.data.length === 1 && resource(accounts.data[0], "account") &&
    accounts.data[0].id === target.accountId && accounts.data[0].attributes?.test_account === true, "accounts");
  const flows = await get(target, "flows", { "fields[flow]": "status" });
  const seen = new Set();
  for (const flow of flows.data) {
    check(resource(flow, "flow") && !seen.has(flow.id) && flow.attributes?.status === "draft", "flows");
    seen.add(flow.id);
  }
}

function matches(event, attributes, metric) {
  return event.metric === metric && event.timestamp === attributes.timestamp &&
    record(attributes.event_properties) && Object.entries(event.properties).every(([name, value]) =>
      Object.hasOwn(attributes.event_properties, name) && isDeepStrictEqual(attributes.event_properties[name], value));
}

async function verifyEvents(target, profileId, expected, seen) {
  const { data, included = [] } = await get(target, "events", {
    filter: `equals(profile_id,"${profileId}")`, include: "metric",
  });
  check(data.length === expected.length && Array.isArray(included), "events");
  const metrics = new Map();
  for (const metric of included) {
    check(resource(metric, "metric") && !metrics.has(metric.id) && typeof metric.attributes?.name === "string", "metrics");
    metrics.set(metric.id, metric.attributes.name);
  }
  const used = new Set();
  const remaining = [...expected];
  for (const event of data) {
    check(resource(event, "event") && !seen.has(event.id) && record(event.attributes), "events");
    seen.add(event.id);
    const profile = event.relationships?.profile?.data;
    const metric = event.relationships?.metric?.data;
    check(resource(profile, "profile") && profile.id === profileId && resource(metric, "metric"), "relationships");
    const name = metrics.get(metric.id);
    used.add(metric.id);
    const index = remaining.findIndex(item => matches(item, event.attributes, name));
    check(index !== -1, "events");
    remaining.splice(index, 1);
  }
  check(used.size === metrics.size, "metrics");
}

export async function verifyReadback({ profiles, absent, ...target }) {
  check(Array.isArray(profiles) && Array.isArray(absent), "expectations");
  const expected = new Map();
  const fields = new Set(["external_id", "first_name"]);
  for (const profile of profiles) {
    check(record(profile) && (profile.firstName === undefined || typeof profile.firstName === "string") &&
      Array.isArray(profile.events) && profile.events.every(event => typeof event?.metric === "string" &&
        event.metric && Number.isSafeInteger(event.timestamp) && record(event.properties)), "expectations");
    if (profile.lastName !== undefined) {
      check(typeof profile.lastName === "string", "expectations");
      fields.add("last_name");
    }
    if (profile.location !== undefined) {
      check(record(profile.location) && Object.keys(profile.location).length > 0 &&
        Object.entries(profile.location).every(([key, value]) =>
          ["city", "region", "zip", "country"].includes(key) && typeof value === "string"), "expectations");
      fields.add("location");
    }
    if (profile.properties !== undefined) {
      check(record(profile.properties) && Object.keys(profile.properties).length > 0 &&
        Object.entries(profile.properties).every(([name, value]) =>
          name.trim() && (typeof value === "string" || typeof value === "boolean" || Number.isFinite(value))), "expectations");
      fields.add("properties");
    }
    expected.set(profile.externalId, profile);
  }
  const ids = [...expected.keys(), ...absent];
  check(ids.length && new Set(ids).size === profiles.length + absent.length &&
    ids.every(value => typeof value === "string" && /^[a-zA-Z0-9_-]+$/.test(value)), "expectations");

  await verifyTarget(target);
  const { data } = await get(target, "profiles", {
    filter: `any(external_id,${JSON.stringify(ids)})`, "fields[profile]": [...fields].join(","),
  });
  check(data.length === profiles.length, "profiles");
  const profileIds = new Map();
  for (const row of data) {
    check(resource(row, "profile") && !profileIds.has(row.id), "profiles");
    const profile = expected.get(row.attributes?.external_id);
    check(profile && (profile.firstName === undefined || row.attributes.first_name === profile.firstName), "profiles");
    if (profile.lastName !== undefined) check(row.attributes.last_name === profile.lastName, "profiles");
    if (profile.location !== undefined) {
      check(record(row.attributes.location) &&
        Object.entries(profile.location).every(([key, value]) => row.attributes.location[key] === value), "profiles");
    }
    if (profile.properties !== undefined) {
      const stored = row.attributes.properties;
      check(record(stored) && Object.entries(profile.properties).every(([name, value]) =>
        Object.hasOwn(stored, name) && stored[name] === value), "profiles");
    }
    expected.delete(profile.externalId);
    profileIds.set(row.id, profile);
  }
  const events = new Set();
  for (const [profileId, profile] of profileIds) {
    await verifyEvents(target, profileId, profile.events, events);
  }
  return { profiles: profileIds.size, events: events.size };
}
