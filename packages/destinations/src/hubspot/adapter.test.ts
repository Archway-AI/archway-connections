import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { describeAdapter } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import { hubspotAdapter, hubspotConfig } from "./index.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/hubspot", import.meta.url));
const NOW = new Date("2026-12-11T17:00:00Z");

describe("hubspot contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) {
    it(`${file}: ${c.name}`, () => runContractCase(hubspotAdapter, c));
  }
});

describe("hubspot declarative action destination", () => {
  it("exposes 3 actions (upsert_contact, upsert_company, track_event) and resolves dynamicFields.ownerId", async () => {
    const manifest = describeAdapter(hubspotAdapter);
    assert.equal(manifest.type, "hubspot");
    assert.equal(manifest.ordering, "person");
    assert.deepEqual(manifest.actions.map((a) => a.key), ["upsert_contact", "upsert_company", "track_event"]);
    assert.deepEqual(manifest.actions[0]?.dynamic_fields, ["ownerId"]);

    const { fetch, requests } = recordingFetch([
      {
        status: 200,
        body: {
          results: [
            { id: "101", firstName: "Grace", lastName: "Hopper", email: "grace@internal.example" },
            { id: "102", firstName: "", lastName: "" },
          ],
          paging: { next: { after: "cursor_page_2" } },
        },
      },
      {
        status: 200,
        body: {
          results: [
            { id: "103", firstName: "Alan", lastName: "Turing", email: "alan@internal.example" },
          ],
        },
      },
    ]);
    const choices = await hubspotAdapter.resolveDynamicField!("upsert_contact", "ownerId", {
      config: hubspotConfig.parse({}),
      credentials: { access_token: "pat-secret-token" },
      fetch,
    });
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.headers.authorization, "Bearer pat-secret-token");
    assert.ok(requests[1]?.url.includes("after=cursor_page_2"));
    assert.deepEqual(choices, [
      { label: "Grace Hopper", value: "101" },
      { label: "Owner 102", value: "102" },
      { label: "Alan Turing", value: "103" },
    ]);
    // Staff email is never echoed in choices
    assert.equal(JSON.stringify(choices).includes("grace@internal.example"), false);
    assert.equal(JSON.stringify(choices).includes("alan@internal.example"), false);
  });

  it("never logs contact PII from HubSpot response bodies in http excerpts", async () => {
    const parsed = parseEvent({
      event_id: "identify_hs_pii",
      type: "identify",
      event_name: "identify",
      occurred_at: NOW.toISOString(),
      source: "server",
      traits: { email: "secret-buyer@example.com", phone: "+15551234567" },
      consent: { scope: "analytics" },
    });
    assert.equal(parsed.ok, true);
    const cfg = hubspotConfig.parse({});
    const mapped = hubspotAdapter.map(parsed.event, { config: cfg, testMode: false, now: NOW });
    assert.equal(mapped.kind, "item");

    const { fetch } = recordingFetch([
      {
        status: 200,
        body: {
          status: "COMPLETE",
          results: [{ id: "1", properties: { email: "secret-buyer@example.com", phone: "+15551234567" } }],
        },
      },
    ]);
    const res = await hubspotAdapter.send(
      [{ eventId: "identify_hs_pii", item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName }],
      { config: cfg, credentials: { access_token: "pat-secret-token" }, testMode: false, fetch, now: NOW },
    );
    assert.equal(res.outcomes[0]?.ok, true);
    const serializedHttp = JSON.stringify(res.http);
    assert.equal(serializedHttp.includes("secret-buyer@example.com"), false);
    assert.equal(serializedHttp.includes("+15551234567"), false);
    assert.equal(serializedHttp.includes("pat-secret-token"), false);
  });

  it("skips unmapped track events cleanly without failing", () => {
    const parsed = parseEvent({
      event_id: "evt_hs_skip_1",
      type: "track",
      event_name: "button_clicked",
      occurred_at: NOW.toISOString(),
      source: "web",
      traits: { email: "user@example.com" },
      consent: { scope: "analytics" },
    });
    assert.equal(parsed.ok, true);
    const mapped = hubspotAdapter.map(parsed.event, { config: hubspotConfig.parse({}), testMode: false, now: NOW });
    assert.equal(mapped.kind, "skip");
  });

  it("splits duplicate company domains in the same batch into sequential rounds to avoid HubSpot DUPLICATE_ID 400s", async () => {
    const cfg = hubspotConfig.parse({});
    const e1 = parseEvent({ event_id: "grp_dup_1", type: "group", event_name: "group", occurred_at: NOW.toISOString(), source: "server", consent: { scope: "analytics" }, properties: { group_id: "g1", domain: "acme.io", name: "Acme 1" } });
    const e2 = parseEvent({ event_id: "grp_dup_2", type: "group", event_name: "group", occurred_at: NOW.toISOString(), source: "server", consent: { scope: "analytics" }, properties: { group_id: "g2", domain: "ACME.IO", name: "Acme 2" } });
    assert.equal(e1.ok, true);
    assert.equal(e2.ok, true);
    const m1 = hubspotAdapter.map(e1.event, { config: cfg, testMode: false, now: NOW });
    const m2 = hubspotAdapter.map(e2.event, { config: cfg, testMode: false, now: NOW });
    assert.equal(m1.kind, "item");
    assert.equal(m2.kind, "item");

    const { fetch, requests } = recordingFetch([
      { status: 200, body: { status: "COMPLETE", results: [{ id: "1" }] } },
      { status: 200, body: { status: "COMPLETE", results: [{ id: "1" }] } },
    ]);
    const res = await hubspotAdapter.send(
      [
        { eventId: "grp_dup_1", item: m1.item, matchInputs: m1.matchInputs, vendorEventName: m1.vendorEventName },
        { eventId: "grp_dup_2", item: m2.item, matchInputs: m2.matchInputs, vendorEventName: m2.vendorEventName },
      ],
      { config: cfg, credentials: { access_token: "pat-secret" }, testMode: false, fetch, now: NOW },
    );
    assert.equal(requests.length, 2);
    assert.deepEqual(res.outcomes, [{ ok: true }, { ok: true }]);
  });

  it("preserves known successes and retries unresolved items on HTTP 207 without context.id", async () => {
    const cfg = hubspotConfig.parse({});
    const e1 = parseEvent({ event_id: "hs_207_ok", type: "identify", event_name: "identify", occurred_at: NOW.toISOString(), source: "server", traits: { email: "good@example.com" }, consent: { scope: "analytics" } });
    const e2 = parseEvent({ event_id: "hs_207_unk", type: "identify", event_name: "identify", occurred_at: NOW.toISOString(), source: "server", traits: { email: "other@example.com" }, consent: { scope: "analytics" } });
    assert.equal(e1.ok, true);
    assert.equal(e2.ok, true);
    const m1 = hubspotAdapter.map(e1.event, { config: cfg, testMode: false, now: NOW });
    const m2 = hubspotAdapter.map(e2.event, { config: cfg, testMode: false, now: NOW });
    assert.equal(m1.kind, "item");
    assert.equal(m2.kind, "item");

    const { fetch } = recordingFetch([
      {
        status: 207,
        body: {
          status: "COMPLETE",
          results: [{ id: "101", properties: { email: "good@example.com" } }],
          errors: [{ status: "ERROR", category: "VALIDATION_ERROR", message: "Batch item failed without context.id" }],
        },
      },
    ]);
    const res = await hubspotAdapter.send(
      [
        { eventId: "hs_207_ok", item: m1.item, matchInputs: m1.matchInputs, vendorEventName: m1.vendorEventName },
        { eventId: "hs_207_unk", item: m2.item, matchInputs: m2.matchInputs, vendorEventName: m2.vendorEventName },
      ],
      { config: cfg, credentials: { access_token: "pat-secret" }, testMode: false, fetch, now: NOW },
    );
    assert.deepEqual(res.outcomes[0], { ok: true });
    assert.equal(res.outcomes[1]?.ok, false);
    if (!res.outcomes[1]?.ok) {
      assert.equal(hubspotAdapter.classify(res.outcomes[1].error), "retry");
    }
  });

  it("gives each track_event its own groupKey, stamps a stable UUID, treats 409 replay as ok, and stops immediately on 429", async () => {
    const cfg = hubspotConfig.parse({ eventMap: { demo_booked: "pe99_demo" } });
    const e1 = parseEvent({ event_id: "demo_evt_1", type: "track", event_name: "demo_booked", occurred_at: NOW.toISOString(), source: "server", traits: { email: "a@example.com" }, consent: { scope: "analytics" } });
    const e2 = parseEvent({ event_id: "demo_evt_2", type: "track", event_name: "demo_booked", occurred_at: NOW.toISOString(), source: "server", traits: { email: "b@example.com" }, consent: { scope: "analytics" } });
    assert.equal(e1.ok, true);
    assert.equal(e2.ok, true);
    const m1 = hubspotAdapter.map(e1.event, { config: cfg, testMode: false, now: NOW });
    const m2 = hubspotAdapter.map(e2.event, { config: cfg, testMode: false, now: NOW });
    assert.equal(m1.kind, "item");
    assert.equal(m2.kind, "item");

    const item1 = { eventId: "demo_evt_1", item: m1.item, matchInputs: m1.matchInputs, vendorEventName: m1.vendorEventName };
    const item2 = { eventId: "demo_evt_2", item: m2.item, matchInputs: m2.matchInputs, vendorEventName: m2.vendorEventName };
    assert.notEqual(hubspotAdapter.groupKey!(item1), hubspotAdapter.groupKey!(item2));

    // Deterministic UUID + 409 duplicate occurrence replay treated as ok
    const m1Again = hubspotAdapter.map(e1.event, { config: cfg, testMode: false, now: NOW });
    assert.equal(m1Again.kind, "item");
    assert.deepEqual(m1.item, m1Again.item);
    const { fetch: fetch409, requests: req409 } = recordingFetch([{ status: 409, body: { category: "CONFLICT", message: "Duplicate uuid" } }]);
    const res409 = await hubspotAdapter.send([item1], { config: cfg, credentials: { access_token: "pat-secret" }, testMode: false, fetch: fetch409, now: NOW });
    assert.deepEqual(res409.outcomes, [{ ok: true }]);
    const sent409 = JSON.parse(req409[0]!.bodyText) as { uuid: string };
    assert.match(sent409.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    // Direct multi-item send stops immediately on 429 without firing remaining HTTP requests
    const { fetch: fetch429, requests: req429 } = recordingFetch([
      { status: 429, headers: { "retry-after": "5" }, body: { category: "RATE_LIMITS" } },
      { status: 204 },
    ]);
    const res429 = await hubspotAdapter.send([item1, item2], { config: cfg, credentials: { access_token: "pat-secret" }, testMode: false, fetch: fetch429, now: NOW });
    assert.equal(req429.length, 1);
    assert.equal(res429.outcomes.length, 2);
    assert.equal(res429.outcomes[0]?.ok, false);
    assert.equal(res429.outcomes[1]?.ok, false);
    if (!res429.outcomes[1]?.ok) {
      assert.equal(res429.outcomes[1].error.status, 429);
      assert.equal(res429.outcomes[1].error.retryAfterMs, 5000);
    }
  });
});
