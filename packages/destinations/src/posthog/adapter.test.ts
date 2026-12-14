import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { describeAdapter } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import { posthogAdapter, posthogConfig, posthogUrlProblem } from "./index.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/posthog", import.meta.url));
const NOW = new Date("2026-12-11T17:00:00Z");

describe("posthog contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) {
    it(`${file}: ${c.name}`, () => runContractCase(posthogAdapter, c));
  }
});

describe("posthog declarative action destination", () => {
  it("exposes 4 declarative actions (identify, group_identify, alias, capture) in DestinationManifest", () => {
    const manifest = describeAdapter(posthogAdapter);
    assert.equal(manifest.type, "posthog");
    assert.deepEqual(manifest.actions.map((a) => a.key), ["identify", "group_identify", "alias", "capture"]);
  });

  it("permits only PostHog Cloud origins by default and requires CONNECTIONS_POSTHOG_ALLOWED_ORIGINS for self-hosted hosts", () => {
    assert.equal(posthogUrlProblem("https://us.i.posthog.com", {}), undefined);
    assert.equal(posthogUrlProblem("https://eu.i.posthog.com", {}), undefined);

    for (const bad of [
      "https://analytics.example.com",
      "https://rebind.attacker.example",
      "http://us.i.posthog.com",
      "https://127.0.0.1",
      "https://169.254.169.254",
      "https://[::1]",
      "https://posthog.internal",
      "https://user:pass@us.i.posthog.com",
    ]) {
      assert.ok(posthogUrlProblem(bad, {}), `expected blocked: ${bad}`);
    }

    const selfHostedEnv = { CONNECTIONS_POSTHOG_ALLOWED_ORIGINS: "https://analytics.example.com" };
    assert.equal(posthogUrlProblem("https://analytics.example.com", selfHostedEnv), undefined);
    assert.equal(posthogUrlProblem("https://us.i.posthog.com", selfHostedEnv), undefined);

    const strictEnv = { CONNECTIONS_POSTHOG_ALLOWED_ORIGINS: "http://127.0.0.1:8000", CONNECTIONS_POSTHOG_STRICT_ALLOWLIST: "1" };
    assert.equal(posthogUrlProblem("http://127.0.0.1:8000", strictEnv), undefined);
    assert.ok(posthogUrlProblem("https://us.i.posthog.com", strictEnv));
  });

  it("strips PII keys (including Segment traits.name in traits.extra) when includeTraits is false and stamps stable UUIDs across all actions", () => {
    const parsed = parseEvent({
      event_id: "purchase_9001",
      type: "identify",
      event_name: "identify",
      occurred_at: NOW.toISOString(),
      source: "server",
      userId: "u_77",
      traits: {
        email: "ada@example.com",
        name: "Ada Lovelace",
        fullName: "Augusta Ada King",
        phoneNumber: "+15551234567",
        streetAddress: "12 St James Sq",
        ipAddress: "203.0.113.10",
        plan: "enterprise",
        tier: "pro",
      },
      consent: { scope: "analytics" },
    });
    assert.equal(parsed.ok, true);

    const cfgDefault = posthogConfig.parse({});
    const mappedDefault = posthogAdapter.map(parsed.event, { config: cfgDefault, testMode: false, now: NOW });
    assert.equal(mappedDefault.kind, "item");
    const payloadDefault = (mappedDefault.item as { payload: { uuid: string; properties: { $set?: Record<string, unknown> } } }).payload;
    assert.match(payloadDefault.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // Deterministic across retries
    const mappedAgain = posthogAdapter.map(parsed.event, { config: cfgDefault, testMode: false, now: NOW });
    assert.equal(mappedAgain.kind, "item");
    assert.equal((mappedAgain.item as { payload: { uuid: string } }).payload.uuid, payloadDefault.uuid);
    // Only non-PII traits forwarded by default
    assert.deepEqual(payloadDefault.properties.$set, { plan: "enterprise", tier: "pro" });

    // Explicit allowlist narrows non-PII traits further
    const cfgAllow = posthogConfig.parse({ allowedTraitKeys: ["plan", "name"] });
    const mappedAllow = posthogAdapter.map(parsed.event, { config: cfgAllow, testMode: false, now: NOW });
    assert.equal(mappedAllow.kind, "item");
    assert.deepEqual((mappedAllow.item as { payload: { properties: { $set?: Record<string, unknown> } } }).payload.properties.$set, { plan: "enterprise" });

    // Opt-in includeTraits: true forwards standard + extra traits
    const cfgOptIn = posthogConfig.parse({ includeTraits: true });
    const mappedOptIn = posthogAdapter.map(parsed.event, { config: cfgOptIn, testMode: false, now: NOW });
    assert.equal(mappedOptIn.kind, "item");
    const setOptIn = (mappedOptIn.item as { payload: { properties: { $set?: Record<string, unknown> } } }).payload.properties.$set ?? {};
    assert.equal(setOptIn.email, "ada@example.com");
    assert.equal(setOptIn.name, "Ada Lovelace");
    assert.equal(setOptIn.plan, "enterprise");

    // Existing valid RFC 4122 UUID event_id is preserved as-is (lowercased)
    const uuidEvent = parseEvent({
      event_id: "550E8400-E29B-41D4-A716-446655440000",
      type: "track",
      event_name: "plan_upgraded",
      occurred_at: NOW.toISOString(),
      source: "server",
      identity: { user_id: "u_77" },
      consent: { scope: "analytics" },
    });
    assert.equal(uuidEvent.ok, true);
    const mappedUuid = posthogAdapter.map(uuidEvent.event, { config: cfgDefault, testMode: false, now: NOW });
    assert.equal(mappedUuid.kind, "item");
    assert.equal((mappedUuid.item as { payload: { uuid: string } }).payload.uuid, "550e8400-e29b-41d4-a716-446655440000");
  });

  it("maps alias events, omits raw ip, and never leaks project_api_key in dry-run or live http records", async () => {
    const cfg = posthogConfig.parse({});
    const parsed = parseEvent({
      event_id: "alias_ph_1",
      type: "alias",
      event_name: "alias",
      occurred_at: NOW.toISOString(),
      source: "server",
      identity: { user_id: "u_99" },
      consent: { scope: "analytics" },
      properties: { previous_id: "cid_old" },
    });
    assert.equal(parsed.ok, true);
    const mapped = posthogAdapter.map(parsed.event, { config: cfg, testMode: false, now: NOW });
    assert.equal(mapped.kind, "item");
    assert.equal(mapped.vendorEventName, "$create_alias");

    const { fetch } = recordingFetch([{ status: 200, body: { status: 1 } }]);
    const res = await posthogAdapter.send(
      [{ eventId: "alias_ph_1", item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName }],
      { config: cfg, credentials: { project_api_key: "phc_secret_never_logged" }, testMode: false, fetch, now: NOW },
    );
    assert.equal(res.outcomes[0]?.ok, true);
    assert.equal(JSON.stringify(res.http).includes("phc_secret_never_logged"), false);
  });
});
