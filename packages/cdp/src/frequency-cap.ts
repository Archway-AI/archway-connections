import { z } from "zod";

/**
 * Pure cross-channel frequency caps and event-triggered journey entry/exit. No clock, randomness or I/O: every time comes
 * from the inputs, so the same inputs always give the same verdict.
 */

export const FREQUENCY_CAP_CHANNELS = ["email", "sms", "push", "in_app"] as const;
export type FrequencyCapChannel = typeof FREQUENCY_CAP_CHANNELS[number];
export const FREQUENCY_CAP_SCOPES = ["all_channels", ...FREQUENCY_CAP_CHANNELS] as const;
export type FrequencyCapScope = typeof FREQUENCY_CAP_SCOPES[number];

const MAX_WINDOW_SEC = 366 * 86_400;
const MAX_HISTORY = 10_000;
const DAY_SEC = 86_400;

export class FrequencyCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FrequencyCapError";
  }
}

function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/);
const seconds = z.number().int().min(1).max(MAX_WINDOW_SEC);
const hour = z.number().int().min(0).max(23);
const timestamp = z.iso.datetime({ offset: true });
const channel = z.enum(FREQUENCY_CAP_CHANNELS);
const uniqueIds = (items: readonly { id: string }[]) => new Set(items.map((item) => item.id)).size === items.length;

export const FrequencyCapRuleSchema = z.strictObject({
  id,
  scope: z.enum(FREQUENCY_CAP_SCOPES),
  maxSends: z.number().int().min(1).max(10_000),
  windowSec: seconds,
  /** A transactional send ignores this rule, and this rule does not count transactional sends. */
  allowTransactionalOverride: z.boolean().default(false),
});

export const QuietHoursSchema = z.strictObject({
  /** Local hour the quiet window starts (inclusive). A start after the end wraps past midnight, such as 22 to 8. */
  startHour: hour,
  /** Local hour the quiet window ends (exclusive). */
  endHour: hour,
  timezone: z.string().max(64).regex(/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/).refine(isTimeZone, "unknown IANA timezone"),
}).refine((quiet) => quiet.startHour !== quiet.endHour, "quiet hours need distinct start and end hours");

export const FrequencyCapPolicySchema = z.strictObject({
  workspaceId: z.uuid(),
  rules: z.array(FrequencyCapRuleSchema).max(50).refine(uniqueIds, "rule ids must be unique"),
  /** Minimum gap after the last non-transactional send, across all channels or on one channel. */
  cooldownSec: z.strictObject({
    all_channels: seconds.optional(), email: seconds.optional(), sms: seconds.optional(), push: seconds.optional(), in_app: seconds.optional(),
  }).optional(),
  quietHours: QuietHoursSchema.optional(),
});
export type FrequencyCapPolicy = z.output<typeof FrequencyCapPolicySchema>;
export type FrequencyCapPolicyInput = z.input<typeof FrequencyCapPolicySchema>;

export const PriorSendSchema = z.strictObject({ channel, sentAt: timestamp, transactional: z.boolean().default(false) });
export type PriorSendInput = z.input<typeof PriorSendSchema>;

export const SendCandidateSchema = z.strictObject({ channel, at: timestamp, transactional: z.boolean().default(false) });
export type SendCandidateInput = z.input<typeof SendCandidateSchema>;

export type FrequencyCapBlockReason = "channel_cap" | "global_cap" | "cooldown" | "quiet_hours";
export type FrequencyCapBlocked = {
  readonly allowed: false;
  readonly reason: FrequencyCapBlockReason;
  /** Earliest wait that clears the reported constraint. Evaluate again then: another constraint may still apply. */
  readonly retryAfterSec: number;
  readonly matchedRuleId?: string;
};
export type FrequencyCapVerdict = { readonly allowed: true } | FrequencyCapBlocked;

function parse<T extends z.ZodType>(schema: T, input: unknown, label: string): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new FrequencyCapError(`Invalid ${label}: ${parsed.error.issues[0]?.message ?? "rejected"}.`);
  return parsed.data;
}

const waitSec = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

function localSecondOfDay(format: Intl.DateTimeFormat, ms: number): number {
  const parts = format.formatToParts(new Date(ms));
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((candidate) => candidate.type === type)?.value);
  return (part("hour") % 24) * 3600 + part("minute") * 60 + part("second");
}

/** Seconds until the quiet window ends, or 0 outside it. Corrects once for a DST shift inside the wait. */
function quietHoursWait(quiet: z.output<typeof QuietHoursSchema>, at: number): number {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: quiet.timezone, hourCycle: "h23", hour: "numeric", minute: "numeric", second: "numeric",
  });
  const quietAt = (ms: number) => {
    const hourOfDay = Math.floor(localSecondOfDay(format, ms) / 3600);
    return quiet.startHour < quiet.endHour
      ? hourOfDay >= quiet.startHour && hourOfDay < quiet.endHour
      : hourOfDay >= quiet.startHour || hourOfDay < quiet.endHour;
  };
  if (!quietAt(at)) return 0;
  const end = quiet.endHour * 3600;
  const wall = (end - localSecondOfDay(format, at) + DAY_SEC) % DAY_SEC;
  const drift = ((localSecondOfDay(format, at + wall * 1000) - end + DAY_SEC * 1.5) % DAY_SEC) - DAY_SEC / 2;
  const corrected = wall - drift;
  return corrected > 0 && !quietAt(at + corrected * 1000) ? corrected : wall;
}

type Send = { readonly channel: FrequencyCapChannel; readonly at: number; readonly transactional: boolean };

type HistoryMode = "as_of" | "committed";

function evaluateParsed(policy: FrequencyCapPolicy, sends: readonly Send[], candidate: Send, mode: HistoryMode = "as_of"): FrequencyCapVerdict {
  const blocks: FrequencyCapBlocked[] = [];
  // Live reservations have already committed, even if another worker's clock is ahead.
  const history = mode === "committed" ? sends : sends.filter((send) => send.at <= candidate.at);
  if (!candidate.transactional) {
    if (policy.quietHours) {
      const wait = quietHoursWait(policy.quietHours, candidate.at);
      if (wait > 0) blocks.push({ allowed: false, reason: "quiet_hours", retryAfterSec: wait });
    }
    for (const scope of ["all_channels", candidate.channel] as const) {
      const cooldown = policy.cooldownSec?.[scope];
      if (cooldown === undefined) continue;
      const last = Math.max(...history.filter((send) => !send.transactional && (scope === "all_channels" || send.channel === scope)).map((send) => send.at));
      const ready = last + cooldown * 1000;
      if (ready > candidate.at) blocks.push({ allowed: false, reason: "cooldown", retryAfterSec: waitSec(ready - candidate.at) });
    }
  }
  for (const rule of policy.rules) {
    if (rule.scope !== "all_channels" && rule.scope !== candidate.channel) continue;
    if (candidate.transactional && rule.allowTransactionalOverride) continue;
    const windowStart = candidate.at - rule.windowSec * 1000;
    const counted = history
      .filter((send) => send.at >= windowStart && (rule.scope === "all_channels" || send.channel === rule.scope))
      .filter((send) => !(send.transactional && rule.allowTransactionalOverride))
      .map((send) => send.at)
      .sort((a, b) => a - b);
    if (counted.length < rule.maxSends) continue;
    // The cap clears once this send falls out of the window, whose start is inclusive.
    const oldestToExpire = counted[counted.length - rule.maxSends]!;
    blocks.push({
      allowed: false, reason: rule.scope === "all_channels" ? "global_cap" : "channel_cap",
      retryAfterSec: waitSec(oldestToExpire + rule.windowSec * 1000 + 1 - candidate.at), matchedRuleId: rule.id,
    });
  }
  // The longest wait is the best single lower bound; ties keep check order (quiet hours, cooldown, rules in policy order).
  return blocks.reduce<FrequencyCapVerdict>(
    (worst, block) => (worst.allowed || block.retryAfterSec > worst.retryAfterSec ? block : worst), { allowed: true },
  );
}

function sendsOf(priorSends: readonly PriorSendInput[]): Send[] {
  const sends = parse(z.array(PriorSendSchema).max(MAX_HISTORY), priorSends, "prior sends");
  return sends.map((send) => ({ channel: send.channel, at: Date.parse(send.sentAt), transactional: send.transactional }));
}

function candidateOf(input: SendCandidateInput): Send {
  const candidate = parse(SendCandidateSchema, input, "send candidate");
  return { channel: candidate.channel, at: Date.parse(candidate.at), transactional: candidate.transactional };
}

/** Throws `FrequencyCapError` on an invalid policy (an unknown timezone included), so nothing is sent on bad input. */
export function evaluateFrequencyCap(
  policy: FrequencyCapPolicyInput, priorSends: readonly PriorSendInput[], candidate: SendCandidateInput,
  mode: HistoryMode = "as_of",
): FrequencyCapVerdict {
  return evaluateParsed(parse(FrequencyCapPolicySchema, policy, "frequency cap policy"), sendsOf(priorSends), candidateOf(candidate), mode);
}

// ---------------------------------------------------------------------------------------------------------------
// Event-triggered entry and exit.

// Zod drops an own `__proto__` key, and every lookup below uses Object.hasOwn.
const propertyKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/);
const scalar = z.union([z.string().max(1024), z.number(), z.boolean(), z.null()]);
const properties = z.record(propertyKey, scalar).refine((record) => Object.keys(record).length <= 64, "at most 64 properties");
const eventName = z.string().min(1).max(128);
const profileId = z.string().min(1).max(512);

export const EventExitRuleSchema = z.strictObject({
  id,
  eventName,
  propertyEquals: properties.optional(),
  /** The exit event must carry the same value for this property as the run's entry event did. */
  matchCorrelationKey: propertyKey.optional(),
});

export const EventTriggerPolicySchema = z.strictObject({
  workspaceId: z.uuid(),
  journeyId: id,
  entry: z.strictObject({
    eventName,
    propertyEquals: properties.optional(),
    /** Active runs one profile may hold in this journey at once. */
    maxConcurrentRuns: z.number().int().min(1).max(100).default(1),
    /** Minimum gap between two entries of one profile, counted from the latest entry. */
    reentryCooldownSec: z.number().int().min(0).max(MAX_WINDOW_SEC).default(0),
    /** Refuses entry when the journey's first send would be capped at the event time. */
    frequencyCap: z.strictObject({
      policy: FrequencyCapPolicySchema, channel, transactional: z.boolean().default(false),
    }).optional(),
  }),
  exits: z.array(EventExitRuleSchema).max(20).refine(uniqueIds, "exit rule ids must be unique").default([]),
}).refine((policy) => !policy.entry.frequencyCap || policy.entry.frequencyCap.policy.workspaceId === policy.workspaceId,
  "the frequency cap policy must belong to the same workspace");
export type EventTriggerPolicy = z.output<typeof EventTriggerPolicySchema>;
export type EventTriggerPolicyInput = z.input<typeof EventTriggerPolicySchema>;

export const ActiveRunSchema = z.strictObject({
  runId: z.string().min(1).max(256),
  journeyId: id,
  profileId,
  enteredAt: timestamp,
  /** Entry-event values of the properties that exit rules correlate on. */
  correlation: properties.default({}),
});
export type ActiveRun = z.output<typeof ActiveRunSchema>;
export type ActiveRunInput = z.input<typeof ActiveRunSchema>;

export const TriggerEventSchema = z.strictObject({
  eventId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
  profileId,
  name: eventName,
  occurredAt: timestamp,
  properties: properties.default({}),
});
export type TriggerEventInput = z.input<typeof TriggerEventSchema>;

export type EventTriggerContext = {
  /** Latest entry of this profile into this journey, finished runs included. Active runs are read from `activeRuns`. */
  readonly lastEnteredAt?: string;
  /** Send history for the optional frequency-cap precheck. */
  readonly priorSends?: readonly PriorSendInput[];
};

export type EventExitAction = { readonly action: "exit"; readonly runId: string; readonly ruleId: string };
export type EntrySkipReason =
  | "not_entry_event" | "filter_mismatch" | "duplicate_event" | "max_concurrent_runs" | "reentry_cooldown" | "frequency_cap";
export type EventEntryDecision =
  | { readonly entered: true; readonly run: ActiveRun }
  | { readonly entered: false; readonly reason: EntrySkipReason; readonly retryAfterSec?: number; readonly frequencyCap?: FrequencyCapBlocked };

export type EventEntryExitResult = {
  /** Sorted by run id. */
  readonly exits: readonly EventExitAction[];
  readonly entry: EventEntryDecision;
  /** Runs after the event: exited runs removed, the new run (if any) appended, every other run unchanged and in order. */
  readonly activeRuns: readonly ActiveRun[];
};

type Properties = z.output<typeof properties>;

function matchesAll(expected: Properties | undefined, actual: Properties): boolean {
  return Object.entries(expected ?? {}).every(([key, value]) => Object.hasOwn(actual, key) && actual[key] === value);
}

/** Exits run first, so an event that exits a run and also qualifies for entry is measured against the remaining runs. */
export function evaluateEventEntryExit(
  policyInput: EventTriggerPolicyInput, activeRunsInput: readonly ActiveRunInput[], eventInput: TriggerEventInput,
  context: EventTriggerContext = {},
): EventEntryExitResult {
  const policy = parse(EventTriggerPolicySchema, policyInput, "event trigger policy");
  const runs = parse(z.array(ActiveRunSchema).max(MAX_HISTORY), activeRunsInput, "active runs");
  const event = parse(TriggerEventSchema, eventInput, "trigger event");
  const lastEnteredAt = context.lastEnteredAt === undefined ? undefined : Date.parse(parse(timestamp, context.lastEnteredAt, "last entry time"));
  const at = Date.parse(event.occurredAt);
  const ownRun = (run: ActiveRun) => run.journeyId === policy.journeyId && run.profileId === event.profileId;

  const exits: EventExitAction[] = [];
  const remaining = runs.filter((run) => {
    // An event older than the run's entry is late history for that run, not an exit signal.
    if (!ownRun(run) || at < Date.parse(run.enteredAt)) return true;
    const rule = policy.exits.find((candidate) => candidate.eventName === event.name && matchesAll(candidate.propertyEquals, event.properties) &&
      (candidate.matchCorrelationKey === undefined || correlates(candidate.matchCorrelationKey, run.correlation, event.properties)));
    if (rule) exits.push({ action: "exit", runId: run.runId, ruleId: rule.id });
    return !rule;
  });
  exits.sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));

  const skip = (reason: EntrySkipReason, extra: { retryAfterSec?: number; frequencyCap?: FrequencyCapBlocked } = {}): EventEntryExitResult =>
    ({ exits, entry: { entered: false, reason, ...extra }, activeRuns: remaining });
  const { entry } = policy;
  if (event.name !== entry.eventName) return skip("not_entry_event");
  if (!matchesAll(entry.propertyEquals, event.properties)) return skip("filter_mismatch");
  const runId = `${policy.journeyId}:${event.eventId}`;
  if (runs.some((run) => run.runId === runId)) return skip("duplicate_event");
  const mine = remaining.filter(ownRun);
  if (mine.length >= entry.maxConcurrentRuns) return skip("max_concurrent_runs");
  const latest = Math.max(lastEnteredAt ?? -Infinity, ...mine.map((run) => Date.parse(run.enteredAt)));
  const ready = latest + entry.reentryCooldownSec * 1000;
  if (entry.reentryCooldownSec > 0 && ready > at) return skip("reentry_cooldown", { retryAfterSec: waitSec(ready - at) });
  if (entry.frequencyCap) {
    const { policy: capPolicy, channel: capChannel, transactional } = entry.frequencyCap;
    const verdict = evaluateParsed(capPolicy, sendsOf(context.priorSends ?? []), { channel: capChannel, at, transactional });
    if (!verdict.allowed) return skip("frequency_cap", { retryAfterSec: verdict.retryAfterSec, frequencyCap: verdict });
  }
  const keys = new Set(policy.exits.flatMap((rule) => (rule.matchCorrelationKey === undefined ? [] : [rule.matchCorrelationKey])));
  const correlation = Object.fromEntries(Object.entries(event.properties).filter(([key, value]) => keys.has(key) && value !== null));
  const run: ActiveRun = { runId, journeyId: policy.journeyId, profileId: event.profileId, enteredAt: event.occurredAt, correlation };
  return { exits, entry: { entered: true, run }, activeRuns: [...remaining, run] };
}

/** A missing or null value on either side never correlates, so an exit cannot end an unrelated run. */
function correlates(key: string, runValues: Properties, eventValues: Properties): boolean {
  const runValue = Object.hasOwn(runValues, key) ? runValues[key] : null;
  const eventValue = Object.hasOwn(eventValues, key) ? eventValues[key] : null;
  return runValue !== null && runValue !== undefined && runValue === eventValue;
}
