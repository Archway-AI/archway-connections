import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dateTriggerMatch,
  JourneyGraphSchema,
  journeyReentryPolicy,
  journeyWebhookRetryDelaySec,
  simulateJourney,
  WEBHOOK_MAX_ATTEMPTS,
} from "./index.ts";
import type { JourneyGraph } from "./index.ts";

const AUDIENCE = "6f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f";
const graph = (over: Record<string, unknown> = {}, entry: Record<string, unknown> = {}, rest: unknown[] = []) => ({
  journeyId: "j1",
  versionId: "v1",
  versionNum: 1,
  entryNodeId: "entry",
  nodes: [{ id: "entry", type: "entry", triggerKind: "event", eventName: "start", next: null, ...entry }, ...rest],
  ...over,
});
const parses = (raw: unknown) => JourneyGraphSchema.safeParse(raw).success;

describe("journey graph rules for the runtime tiles", () => {
  it("accepts re-entry settings and refuses a cooldown on a journey that forbids re-entry", () => {
    assert.equal(parses(graph({ allowReentry: true })), true);
    assert.equal(parses(graph({ reentryCooldownSeconds: 86_400 })), true);
    assert.equal(parses(graph({ allowReentry: true, reentryCooldownSeconds: 0 })), true);
    assert.equal(parses(graph({ allowReentry: false, reentryCooldownSeconds: 60 })), false);
    assert.equal(parses(graph({ reentryCooldownSeconds: -1 })), false);
  });

  it("requires an audience for audience triggers and a date property for date triggers", () => {
    assert.equal(parses(graph({}, { triggerKind: "audience_enter", eventName: undefined })), false);
    assert.equal(parses(graph({}, { triggerKind: "audience_exit", audienceId: AUDIENCE })), true);
    assert.equal(parses(graph({}, { triggerKind: "audience_enter", audienceId: "not-a-uuid" })), false);
    assert.equal(parses(graph({}, { triggerKind: "date_property" })), false);
    const birthday = { source: "profile", field: "birthdate", recurrence: "yearly" };
    assert.equal(parses(graph({}, { triggerKind: "date_property", dateProperty: birthday })), true);
    assert.equal(parses(graph({}, { triggerKind: "date_property", dateProperty: { ...birthday, source: "object" } })), false);
    assert.equal(parses(graph({}, { triggerKind: "date_property", dateProperty: { ...birthday, source: "object", objectType: "pets" } })), true);
    assert.equal(parses(graph({}, { triggerKind: "date_property", dateProperty: { ...birthday, field: "__proto__" } })), false);
  });

  it("lets update_profile set or clear plain values, never an identity or a nested object", () => {
    const tile = (set: Record<string, unknown>) => graph({}, { next: "u" }, [{ id: "u", type: "update_profile", set, next: null }]);
    assert.equal(parses(tile({ vip: true, tier: "gold", visits: 3, nickname: null })), true);
    assert.equal(parses(tile({})), false);
    for (const key of ["email", "phone", "__proto__", "password"]) assert.equal(parses(tile({ [key]: "x" })), false, key);
    assert.equal(parses(tile({ address: { city: "Oslo" } })), false);
    assert.equal(parses(tile({ note: "x".repeat(1025) })), false);
  });
});

describe("journeyReentryPolicy", () => {
  const policy = (over: Record<string, unknown>) => journeyReentryPolicy(JourneyGraphSchema.parse(graph(over)));
  it("keeps a profile to one entry ever unless the journey allows re-entry", () => {
    assert.deepEqual(policy({}), { kind: "once" });
    assert.deepEqual(policy({ allowReentry: false }), { kind: "once" });
    assert.deepEqual(policy({ allowReentry: true }), { kind: "reenter", cooldownSec: 0 });
    assert.deepEqual(policy({ reentryCooldownSeconds: 3_600 }), { kind: "reenter", cooldownSec: 3_600 });
  });
});

describe("dateTriggerMatch", () => {
  it("matches the same month and day every year, and a Feb 29 date on Feb 28 of a common year", () => {
    assert.deepEqual(dateTriggerMatch("2026-12-23T08:00:00.000Z", "yearly"), { occurrence: "2026-12-23", monthDays: ["12-23"] });
    assert.deepEqual(dateTriggerMatch("2027-02-28T00:00:00.000Z", "yearly"), { occurrence: "2027-02-28", monthDays: ["02-28", "02-29"] });
    assert.deepEqual(dateTriggerMatch("2028-02-28T00:00:00.000Z", "yearly"), { occurrence: "2028-02-28", monthDays: ["02-28"] });
    assert.deepEqual(dateTriggerMatch("2028-02-29T00:00:00.000Z", "yearly"), { occurrence: "2028-02-29", monthDays: ["02-29"] });
  });

  it("matches only the exact date for a one-time date", () => {
    assert.deepEqual(dateTriggerMatch("2026-12-23T23:59:59.000Z", "once"), { occurrence: "2026-12-23", date: "2026-12-23" });
  });
});

describe("journeyWebhookRetryDelaySec", () => {
  it("doubles from 30 seconds, caps at one hour, and waits at least as long as Retry-After asks", () => {
    assert.deepEqual([1, 2, 3, 4].map((attempt) => journeyWebhookRetryDelaySec(attempt, null)), [30, 60, 120, 240]);
    assert.equal(journeyWebhookRetryDelaySec(20, null), 3_600);
    assert.equal(journeyWebhookRetryDelaySec(1, 600), 600);
    assert.equal(journeyWebhookRetryDelaySec(3, 10), 120);
    assert.equal(journeyWebhookRetryDelaySec(1, 86_400), 3_600);
    assert.ok(WEBHOOK_MAX_ATTEMPTS >= 3);
  });
});

describe("simulateJourney with update_profile", () => {
  it("lets a later split read the attribute the tile set", () => {
    const sim: JourneyGraph = JourneyGraphSchema.parse(graph({}, { next: "u" }, [
      { id: "u", type: "update_profile", set: { tier: "gold" }, next: "split" },
      { id: "split", type: "conditional_split", branches: [{ label: "gold", field: "profile.tier", op: "eq", value: "gold", next: null }], elseNext: null },
    ]));
    const [result] = simulateJourney(sim, [{ profileId: "p1", attributes: { tier: "silver" } }]).profiles;
    assert.deepEqual(result!.trace.map((step) => step.outcome), ["entered", "updated_profile:tier", "branch:gold"]);
  });
});
