import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateEventEntryExit, evaluateFrequencyCap, FrequencyCapError } from "./frequency-cap.ts";
import type { ActiveRunInput, EventTriggerPolicyInput, FrequencyCapPolicyInput, PriorSendInput } from "./frequency-cap.ts";

const workspaceId = "11111111-1111-4111-a111-111111111111";
const T = Date.parse("2026-01-15T15:00:00Z");
const iso = (offsetSec: number) => new Date(T + offsetSec * 1000).toISOString();
const policy: FrequencyCapPolicyInput = {
  workspaceId,
  rules: [
    { id: "email-daily", scope: "email", maxSends: 2, windowSec: 86_400 },
    { id: "global-weekly", scope: "all_channels", maxSends: 4, windowSec: 7 * 86_400, allowTransactionalOverride: true },
  ],
};
const send = (channel: PriorSendInput["channel"], offsetSec: number, transactional = false): PriorSendInput => ({ channel, sentAt: iso(offsetSec), transactional });

test("a channel cap counts sends from an inclusive window start and reports when the oldest one expires", () => {
  const sends = [send("email", -86_400), send("email", -3600)];
  assert.deepEqual(evaluateFrequencyCap(policy, sends, { channel: "email", at: iso(0) }),
    { allowed: false, reason: "channel_cap", retryAfterSec: 1, matchedRuleId: "email-daily" });
  assert.deepEqual(evaluateFrequencyCap(policy, sends, { channel: "email", at: iso(1) }), { allowed: true });
  assert.deepEqual(evaluateFrequencyCap(policy, [send("email", -7200), send("email", -3600)], { channel: "email", at: iso(0) }),
    { allowed: false, reason: "channel_cap", retryAfterSec: 79_201, matchedRuleId: "email-daily" });
  assert.deepEqual(evaluateFrequencyCap(policy, sends, { channel: "sms", at: iso(0) }), { allowed: true }, "email sends do not cap sms");
  assert.deepEqual(evaluateFrequencyCap(policy, [send("email", 10), send("email", 20)], { channel: "email", at: iso(0) }), { allowed: true },
    "sends after the candidate are not history");
});

test("a global cap counts every channel", () => {
  const sends = [send("sms", -6 * 86_400), send("push", -86_400), send("in_app", -600), send("email", -300)];
  assert.deepEqual(evaluateFrequencyCap(policy, sends, { channel: "push", at: iso(0) }),
    { allowed: false, reason: "global_cap", retryAfterSec: 86_401, matchedRuleId: "global-weekly" });
});

test("transactional traffic bypasses only rules that allow it, and those rules do not count it", () => {
  const capped = [send("sms", -500), send("push", -400), send("in_app", -300), send("email", -200)];
  assert.equal(evaluateFrequencyCap(policy, capped, { channel: "sms", at: iso(0) }).allowed, false);
  assert.deepEqual(evaluateFrequencyCap(policy, capped, { channel: "sms", at: iso(0), transactional: true }), { allowed: true });
  const receipts = [send("email", -500, true), send("email", -400, true)];
  assert.deepEqual(evaluateFrequencyCap(policy, receipts, { channel: "email", at: iso(0), transactional: true }),
    { allowed: false, reason: "channel_cap", retryAfterSec: 85_901, matchedRuleId: "email-daily" }, "email-daily has no override");
  const globalOnly: FrequencyCapPolicyInput = { workspaceId, rules: [{ id: "g", scope: "all_channels", maxSends: 1, windowSec: 3600, allowTransactionalOverride: true }] };
  assert.deepEqual(evaluateFrequencyCap(globalOnly, receipts, { channel: "push", at: iso(0) }), { allowed: true }, "transactional sends are not counted");
});

test("cooldowns run from the last non-transactional send, globally or per channel", () => {
  const cooled: FrequencyCapPolicyInput = { workspaceId, rules: [], cooldownSec: { all_channels: 3600, sms: 7200 } };
  assert.deepEqual(evaluateFrequencyCap(cooled, [send("push", -1800)], { channel: "email", at: iso(0) }),
    { allowed: false, reason: "cooldown", retryAfterSec: 1800 });
  assert.deepEqual(evaluateFrequencyCap(cooled, [send("push", -3600)], { channel: "email", at: iso(0) }), { allowed: true });
  assert.deepEqual(evaluateFrequencyCap(cooled, [send("sms", -3600)], { channel: "sms", at: iso(0) }),
    { allowed: false, reason: "cooldown", retryAfterSec: 3600 });
  assert.deepEqual(evaluateFrequencyCap(cooled, [send("push", -60, true)], { channel: "email", at: iso(0) }), { allowed: true });
  assert.deepEqual(evaluateFrequencyCap(cooled, [send("push", -60)], { channel: "email", at: iso(0), transactional: true }), { allowed: true });
});

test("quiet hours wrap past midnight in the policy timezone and end at the local end hour", () => {
  const quiet: FrequencyCapPolicyInput = { workspaceId, rules: [], quietHours: { startHour: 22, endHour: 8, timezone: "America/New_York" } };
  // 03:30Z on 15 January is 22:30 in New York (UTC-5); quiet ends at 08:00 local, 13:00Z.
  assert.deepEqual(evaluateFrequencyCap(quiet, [], { channel: "sms", at: "2026-01-15T03:30:00Z" }),
    { allowed: false, reason: "quiet_hours", retryAfterSec: 34_200 });
  assert.deepEqual(evaluateFrequencyCap(quiet, [], { channel: "sms", at: "2026-01-15T12:59:59Z" }),
    { allowed: false, reason: "quiet_hours", retryAfterSec: 1 });
  assert.deepEqual(evaluateFrequencyCap(quiet, [], { channel: "sms", at: "2026-01-15T13:00:00Z" }), { allowed: true });
  assert.deepEqual(evaluateFrequencyCap(quiet, [], { channel: "sms", at: "2026-01-15T02:59:59Z" }), { allowed: true });
  assert.deepEqual(evaluateFrequencyCap(quiet, [], { channel: "sms", at: "2026-01-15T03:30:00Z", transactional: true }), { allowed: true });
  const lunch: FrequencyCapPolicyInput = { workspaceId, rules: [], quietHours: { startHour: 12, endHour: 14, timezone: "Europe/London" } };
  assert.deepEqual(evaluateFrequencyCap(lunch, [], { channel: "push", at: "2026-07-01T11:15:00Z" }),
    { allowed: false, reason: "quiet_hours", retryAfterSec: 6300 }, "12:15 BST");
  assert.deepEqual(evaluateFrequencyCap(lunch, [], { channel: "push", at: "2026-07-01T13:00:00Z" }), { allowed: true }, "14:00 BST");
});

test("the quiet-hours wait counts real seconds across a DST change", () => {
  const quiet: FrequencyCapPolicyInput = { workspaceId, rules: [], quietHours: { startHour: 22, endHour: 8, timezone: "America/New_York" } };
  // 22:00 EST on 7 March; clocks spring forward at 02:00, so 08:00 EDT is 12:00Z, nine real hours later.
  assert.deepEqual(evaluateFrequencyCap(quiet, [], { channel: "email", at: "2026-03-08T03:00:00Z" }),
    { allowed: false, reason: "quiet_hours", retryAfterSec: 32_400 });
  // 22:00 EDT on 31 October; clocks fall back at 02:00, so 08:00 EST is 13:00Z, eleven real hours later.
  assert.deepEqual(evaluateFrequencyCap(quiet, [], { channel: "email", at: "2026-11-01T02:00:00Z" }),
    { allowed: false, reason: "quiet_hours", retryAfterSec: 39_600 });
});

test("the verdict reports the constraint with the longest wait", () => {
  const both: FrequencyCapPolicyInput = { ...policy, quietHours: { startHour: 22, endHour: 8, timezone: "America/New_York" } };
  // 22:30 in New York: quiet hours wait 34,200 s.
  const at = Date.parse("2026-01-15T03:30:00Z");
  const before = (seconds: number) => ({ channel: "email" as const, sentAt: new Date(at - seconds * 1000).toISOString() });
  assert.deepEqual(evaluateFrequencyCap(both, [before(86_000), before(85_000)], { channel: "email", at: new Date(at).toISOString() }),
    { allowed: false, reason: "quiet_hours", retryAfterSec: 34_200 }, "the cap clears in 401 s");
  assert.deepEqual(evaluateFrequencyCap(both, [before(60), before(30)], { channel: "email", at: new Date(at).toISOString() }),
    { allowed: false, reason: "channel_cap", retryAfterSec: 86_341, matchedRuleId: "email-daily" });
});

test("invalid policies, including unknown timezones, throw instead of allowing a send", () => {
  const bad: unknown[] = [
    { workspaceId, rules: [], quietHours: { startHour: 22, endHour: 8, timezone: "Mars/Olympus_Mons" } },
    { workspaceId, rules: [], quietHours: { startHour: 22, endHour: 8, timezone: "+05:00" } },
    { workspaceId, rules: [], quietHours: { startHour: 9, endHour: 9, timezone: "UTC" } },
    { workspaceId, rules: [], quietHours: { startHour: 24, endHour: 8, timezone: "UTC" } },
    { workspaceId, rules: [{ id: "a", scope: "email", maxSends: 0, windowSec: 60 }] },
    { workspaceId, rules: [{ id: "a", scope: "fax", maxSends: 1, windowSec: 60 }] },
    { workspaceId, rules: [{ id: "a", scope: "email", maxSends: 1, windowSec: 60 }, { id: "a", scope: "sms", maxSends: 1, windowSec: 60 }] },
    { workspaceId, rules: [], extra: true },
    { workspaceId: "not-a-uuid", rules: [] },
  ];
  for (const input of bad) {
    assert.throws(() => evaluateFrequencyCap(input as FrequencyCapPolicyInput, [], { channel: "email", at: iso(0) }), FrequencyCapError, JSON.stringify(input));
  }
  assert.throws(() => evaluateFrequencyCap(policy, [], { channel: "email", at: "yesterday" }), FrequencyCapError);
  assert.throws(() => evaluateFrequencyCap(policy, [{ channel: "email", sentAt: "2026-01-01" }], { channel: "email", at: iso(0) }), FrequencyCapError);
});

const trigger: EventTriggerPolicyInput = {
  workspaceId, journeyId: "cart-recovery",
  entry: { eventName: "checkout_started", propertyEquals: { currency: "USD" }, maxConcurrentRuns: 2, reentryCooldownSec: 3600 },
  exits: [
    { id: "purchased", eventName: "order_completed", matchCorrelationKey: "cart_id" },
    { id: "unsubscribed", eventName: "email_unsubscribed" },
  ],
};
const checkout = (eventId: string, offsetSec: number, cart: string, extra: Record<string, string> = {}) => ({
  eventId, profileId: "prof-1", name: "checkout_started", occurredAt: iso(offsetSec), properties: { currency: "USD", cart_id: cart, ...extra },
});
const run = (runId: string, offsetSec: number, cart: string, profileId = "prof-1"): ActiveRunInput => ({
  runId, journeyId: "cart-recovery", profileId, enteredAt: iso(offsetSec), correlation: { cart_id: cart },
});

test("a matching event enters with a deterministic run that keeps only the correlated properties", () => {
  const result = evaluateEventEntryExit(trigger, [], checkout("evt-1", 0, "c1", { coupon: "SPRING" }));
  const expected = { runId: "cart-recovery:evt-1", journeyId: "cart-recovery", profileId: "prof-1", enteredAt: iso(0), correlation: { cart_id: "c1" } };
  assert.deepEqual(result, { exits: [], entry: { entered: true, run: expected }, activeRuns: [expected] });
  assert.deepEqual(evaluateEventEntryExit(trigger, [], checkout("evt-1", 0, "c1")), evaluateEventEntryExit(trigger, [], checkout("evt-1", 0, "c1")));
});

test("entry is refused for other events, property mismatches, replays, full concurrency and the re-entry cooldown", () => {
  const skipped = (result: ReturnType<typeof evaluateEventEntryExit>) => (result.entry.entered ? "entered" : result.entry.reason);
  assert.equal(skipped(evaluateEventEntryExit(trigger, [], { ...checkout("e", 0, "c1"), name: "page_viewed" })), "not_entry_event");
  assert.equal(skipped(evaluateEventEntryExit(trigger, [], checkout("e", 0, "c1", { currency: "EUR" }))), "filter_mismatch");
  assert.equal(skipped(evaluateEventEntryExit(trigger, [], { ...checkout("e", 0, "c1"), properties: { cart_id: "c1" } })), "filter_mismatch");
  assert.equal(skipped(evaluateEventEntryExit(trigger, [run("cart-recovery:evt-1", -7200, "c1")], checkout("evt-1", 0, "c1"))), "duplicate_event");
  assert.equal(skipped(evaluateEventEntryExit(trigger, [run("r1", -9000, "c1"), run("r2", -8000, "c2")], checkout("e", 0, "c3"))), "max_concurrent_runs");
  const cooling = evaluateEventEntryExit(trigger, [run("r1", -600, "c1")], checkout("e", 0, "c2"));
  assert.deepEqual(cooling.entry, { entered: false, reason: "reentry_cooldown", retryAfterSec: 3000 });
  const finished = evaluateEventEntryExit(trigger, [], checkout("e", 0, "c2"), { lastEnteredAt: iso(-1200) });
  assert.deepEqual(finished.entry, { entered: false, reason: "reentry_cooldown", retryAfterSec: 2400 });
  assert.equal(evaluateEventEntryExit(trigger, [], checkout("e", 0, "c2"), { lastEnteredAt: iso(-3600) }).entry.entered, true);
  assert.equal(evaluateEventEntryExit(trigger, [run("other", -10, "c1", "prof-2")], checkout("e", 0, "c2")).entry.entered, true,
    "another profile's runs neither count nor cool down");
});

test("exits match on event name and enforce the correlation key, leaving unrelated runs untouched", () => {
  const runs = [run("r-b", -5000, "c2"), run("r-a", -4000, "c1"), run("r-x", -4000, "c1", "prof-2")];
  const order = (properties: Record<string, string>, offsetSec = 0) =>
    ({ eventId: "o1", profileId: "prof-1", name: "order_completed", occurredAt: iso(offsetSec), properties });
  const purchased = evaluateEventEntryExit(trigger, runs, order({ cart_id: "c1" }));
  assert.deepEqual(purchased.exits, [{ action: "exit", runId: "r-a", ruleId: "purchased" }]);
  assert.deepEqual(purchased.activeRuns.map((active) => active.runId), ["r-b", "r-x"]);
  assert.deepEqual(purchased.entry, { entered: false, reason: "not_entry_event" });
  assert.deepEqual(evaluateEventEntryExit(trigger, runs, order({})).exits, [], "an exit event without the key ends no run");
  assert.deepEqual(evaluateEventEntryExit(trigger, runs, order({ cart_id: "c1" }, -4500)).exits, [], "an event older than the run is not an exit");
  const unsubscribed = evaluateEventEntryExit(trigger, runs, { eventId: "u1", profileId: "prof-1", name: "email_unsubscribed", occurredAt: iso(0) });
  assert.deepEqual(unsubscribed.exits, [
    { action: "exit", runId: "r-a", ruleId: "unsubscribed" }, { action: "exit", runId: "r-b", ruleId: "unsubscribed" },
  ]);
  assert.deepEqual(unsubscribed.activeRuns.map((active) => active.runId), ["r-x"]);
});

test("exits apply before entry, so one event can replace a run", () => {
  const restart: EventTriggerPolicyInput = {
    ...trigger,
    entry: { eventName: "checkout_started", maxConcurrentRuns: 1 },
    exits: [{ id: "restarted", eventName: "checkout_started", matchCorrelationKey: "cart_id" }],
  };
  const result = evaluateEventEntryExit(restart, [run("old", -60, "c1")], checkout("evt-9", 0, "c1"));
  assert.deepEqual(result.exits, [{ action: "exit", runId: "old", ruleId: "restarted" }]);
  assert.equal(result.entry.entered, true);
  assert.deepEqual(result.activeRuns.map((active) => active.runId), ["cart-recovery:evt-9"]);
});

test("the optional frequency-cap precheck refuses entry with the cap verdict", () => {
  const capped: EventTriggerPolicyInput = {
    ...trigger, entry: { eventName: "checkout_started", frequencyCap: { policy, channel: "email" } },
  };
  const result = evaluateEventEntryExit(capped, [], checkout("e", 0, "c1"), { priorSends: [send("email", -7200), send("email", -3600)] });
  assert.deepEqual(result.entry, {
    entered: false, reason: "frequency_cap", retryAfterSec: 79_201,
    frequencyCap: { allowed: false, reason: "channel_cap", retryAfterSec: 79_201, matchedRuleId: "email-daily" },
  });
  assert.equal(evaluateEventEntryExit(capped, [], checkout("e", 0, "c1")).entry.entered, true);
  const foreign = { ...capped, entry: { ...capped.entry, frequencyCap: { policy: { ...policy, workspaceId: "22222222-2222-4222-a222-222222222222" }, channel: "email" } } };
  assert.throws(() => evaluateEventEntryExit(foreign as EventTriggerPolicyInput, [], checkout("e", 0, "c1")), /same workspace/);
  const polluted = JSON.parse("{\"currency\": \"USD\", \"cart_id\": \"c1\", \"__proto__\": {\"polluted\": true}}") as Record<string, string>;
  const safe = evaluateEventEntryExit(trigger, [], { ...checkout("e", 0, "c1"), properties: polluted });
  assert.equal(safe.entry.entered && Object.getPrototypeOf(safe.entry.run.correlation), Object.prototype);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});
