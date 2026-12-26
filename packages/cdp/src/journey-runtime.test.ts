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
  it("binds a canonical language plan to one supported channel", () => {
    const localized = (languagePlan: unknown, channel = "email") => graph({}, { next: "send" }, [
      { id: "send", type: "send_message", channel, templateVersionId: AUDIENCE, languagePlan, next: null },
    ]);
    const translation = { channel: "email", locale: "fr_ca", templateVersionId: AUDIENCE, subject: "Bonjour", fromName: "Ma boutique" };
    const plan = { sourceLanguage: "en", defaultLanguage: "fr-CA", translations: [translation] };
    const send = JourneyGraphSchema.parse(localized(plan)).nodes[1]!;
    assert.equal(send.type, "send_message");
    assert.deepEqual(send.languagePlan, { ...plan, translations: [{ ...translation, locale: "fr-CA" }] });
    for (const channel of ["sms", "push", "in_app_feed"]) assert.equal(parses(localized(plan, channel)), false);
    for (const invalid of [
      { defaultLanguage: "es" }, { sourceLanguage: "fr-CA" }, { languageProperty: "email" },
      { translations: [translation, { ...translation, locale: "fr-CA" }] },
      { translations: [{ ...translation, fromName: "Store\nSender" }] },
      { translations: [{ ...translation, fromName: " " }] },
    ]) assert.equal(parses(localized({ ...plan, ...invalid })), false);
    const push = { channel: "push", locale: "fr-CA", pushTitle: "Bonjour", pushBody: "Bienvenue" };
    for (const invalid of [{ pushImageUrl: "http://localhost/image" }, { pushImageUrl: "https://intranet/banner" }, { pushDeepLink: "javascript:alert()" }]) {
      assert.equal(parses(localized({ ...plan, translations: [{ ...push, ...invalid }] }, "push")), false);
    }
  });

  it("keeps existing language splits in the default graph", () => {
    for (const field of ["language", "preferred_language"]) {
      const sim = JourneyGraphSchema.parse(graph({}, { next: "split" }, [
        { id: "split", type: "conditional_split", branches: [
          { label: "fr", field: `profile.${field}`, op: "eq", value: "fr", next: null },
        ], elseNext: null },
      ]));
      const [result] = simulateJourney(sim, [{ profileId: "p1", attributes: { [field]: "fr" } }]).profiles;
      assert.equal(result!.trace.at(-1)?.outcome, "branch:fr");
    }
  });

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

describe("simulated message languages", () => {
  const french = "b961fd46-c4f2-4b13-9f9b-7823f7bc72cd";
  const canadian = "286c20c3-f07c-49fa-99ea-7c1f365de261";
  const email = {
    id: "email", type: "send_message", channel: "email", templateVersionId: "original", next: null,
    languagePlan: {
      sourceLanguage: "en", defaultLanguage: "fr", languageProperty: "preferred_language",
      translations: [
        { channel: "email", locale: "fr", subject: "Bonjour", templateVersionId: french },
        { channel: "email", locale: "fr-CA", subject: "Allô", templateVersionId: canadian },
      ],
    },
  };

  it("offers a regional translation when the generic version is absent", () => {
    const regional = { ...email, languagePlan: {
      ...email.languagePlan, defaultLanguage: "en", translations: email.languagePlan.translations.slice(1),
    } };
    const sim = JourneyGraphSchema.parse(graph({}, { next: "email" }, [regional]));
    const profiles = ["fr-BE", "France", "Canada", "French "].map((preferred_language, i) => ({
      profileId: String(i), attributes: { preferred_language },
    }));
    const report = simulateJourney(sim, profiles);
    assert.deepEqual(report.profiles.map(p => p.messagesWouldSend[0]?.locale), ["fr-CA", "fr-CA", "en", "en"]);
  });

  it("reports the exact, base, source or default template without exposing content", () => {
    const sim = JourneyGraphSchema.parse(graph({}, { next: "email" }, [email]));
    const preferences = ["fr_ca", "fr-BE", "en-GB", "  French ", " Français ", "unknown", ""];
    const report = simulateJourney(sim, preferences.map((preferred_language, i) => ({
      profileId: String(i), attributes: { preferred_language, locale: "fr-CA" },
    })));
    const selected = (locale: string, templateVersionId: string) => [{ nodeId: "email", channel: "email", locale, templateVersionId }];
    assert.deepEqual(report.profiles.map(profile => profile.messagesWouldSend), [
      selected("fr-CA", canadian), selected("fr", french), selected("en", "original"),
      selected("fr", french), selected("fr", french), selected("fr", french), selected("fr-CA", canadian),
    ]);
  });

  it("uses updated profile attributes, preserves inline template references and keeps held steps out", () => {
    const source = { sourceLanguage: "en", defaultLanguage: "en" };
    const sim = JourneyGraphSchema.parse(graph({}, { next: "edit" }, [
      { id: "edit", type: "update_profile", set: { preferred_language: "fr-CA", locale: "fr" }, next: "email" },
      { ...email, next: "sms" },
      { id: "sms", type: "send_message", channel: "sms", templateVersionId: "sms-source", next: "push",
        languagePlan: { ...source, languageProperty: "language", useLocaleWhenMissing: false,
          translations: [{ channel: "sms", locale: "fr", smsBody: "Bonjour" }] } },
      { id: "push", type: "send_message", channel: "push", templateVersionId: "push-source", next: "plain",
        languagePlan: { ...source, translations: [{ channel: "push", locale: "fr", pushTitle: "Bienvenue", pushBody: "Bonjour" }] } },
      { id: "plain", type: "send_message", channel: "email", templateVersionId: "plain", next: null },
    ]));
    const profile = { profileId: "buyer", attributes: { preferred_language: "en", locale: "en" } };
    const [result] = simulateJourney(sim, [profile]).profiles;
    assert.deepEqual(result!.messagesWouldSend, [
      { nodeId: "email", channel: "email", locale: "fr-CA", templateVersionId: canadian },
      { nodeId: "sms", channel: "sms", locale: "en", templateVersionId: "sms-source" },
      { nodeId: "push", channel: "push", locale: "fr", templateVersionId: "push-source" },
      { nodeId: "plain", channel: "email", templateVersionId: "plain" },
    ]);
    const [held] = simulateJourney(sim, [{ ...profile, consentEmailSubscribed: false }], {
      nodeStatuses: { sms: "draft", push: "manual" },
    }).profiles;
    assert.deepEqual(held!.messagesWouldSend, []);
    assert.equal(held!.finalStatus, "awaiting_review");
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
