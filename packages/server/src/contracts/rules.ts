import { firstUnstorable, PROPERTY_SCHEMAS } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { matchesTrackingPropertyType, MAX_SOURCE_RATE_LIMIT_PER_MINUTE, TrackingRulesDocumentSchema } from "@archwayai/connections-sdk";
import { z } from "zod";

export const MAX_MINUTE_LIMIT = MAX_SOURCE_RATE_LIMIT_PER_MINUTE;
const MAX_RULE_BYTES = 64 * 1024;
export const TrackingRules = TrackingRulesDocumentSchema;
export type TrackingRules = z.infer<typeof TrackingRules>;

const trackingPlanInput = z.strictObject({
  name: z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/),
  status: z.enum(["draft", "active", "disabled"]).default("active"),
  enforcement_mode: z.enum(["observe", "quarantine", "drop"]),
  rules: z.unknown().optional(),
  rules_json: z.unknown().optional(),
});

export function parseTrackingPlan(input: unknown) {
  try {
    const document = JSON.stringify(input, (key, value: unknown) => {
      if (key === "__proto__") throw new Error("Invalid tracking plan key");
      return value;
    });
    if (Buffer.byteLength(document) > MAX_RULE_BYTES) return undefined;
  } catch {
    return undefined;
  }
  const plan = trackingPlanInput.safeParse(input);
  if (!plan.success) return undefined;
  const { rules, rules_json, ...fields } = plan.data;
  if ((rules === undefined) === (rules_json === undefined)) return undefined;
  const raw = rules ?? rules_json;
  const parsed = TrackingRules.safeParse(raw);
  if (!parsed.success || firstUnstorable(parsed.data)) return undefined;
  const result = { ...fields, rules: parsed.data };
  // Published versions must fit on the next read/write, including expanded defaults.
  if (result.rules.versions && Buffer.byteLength(JSON.stringify(result)) > MAX_RULE_BYTES) return undefined;
  return result;
}

export function contractForSource(rules: TrackingRules, sourceName: string) {
  const binding = rules.sources?.find((entry) => entry.name === sourceName);
  return binding ? { rules: rules.versions![binding.version]!, mode: binding.enforcement_mode } : { rules };
}

export type RuleCode = keyof typeof SAMPLE_PATH;
export const SAMPLE_PATH = {
  unlisted_event: "event_name",
  missing_property: "properties",
  invalid_property_type: "properties",
  invalid_property_enum: "properties",
  unlisted_property: "properties",
  invalid_stripped_event: "properties",
  event_rate_cap: "event_name",
} as const;

/** `removable` names properties that are removed when they break their rule, so that they never block the event. */
export function evaluateProperties(event: ArchwayEvent, rules: TrackingRules, removable: readonly string[] = []) {
  const rule = Object.hasOwn(rules.events, event.event_name) ? rules.events[event.event_name] : undefined;
  const problems = new Set<RuleCode>();
  if (!rule) {
    if (!rules.allow_unlisted_events) problems.add("unlisted_event");
    return { event, problems };
  }

  let current = event;
  for (const [key, check] of Object.entries(rule.properties)) {
    if (!Object.hasOwn(event.properties, key)) {
      const when = check.required_if;
      if (check.required || (when && Object.hasOwn(event.properties, when.property) && event.properties[when.property] === when.equals)) {
        problems.add("missing_property");
      }
      continue;
    }
    const value = event.properties[key];
    const problem = check.type && !matchesTrackingPropertyType(value, check.type) ? "invalid_property_type"
      : check.enum && !check.enum.some((allowed) => allowed === value) ? "invalid_property_enum" : undefined;
    if (problem && removable.includes(key)) {
      const { [key]: _removed, ...properties } = current.properties;
      current = { ...current, properties };
      problems.add("unlisted_property");
    } else if (problem) problems.add(problem);
  }

  if (!rule.strip_unknown_properties) return { event: current, problems };
  // Keep the canonical link for alias and group messages. Other group fields are subject to the allowlist.
  const group = event.type === "group" || event.event_name === "group";
  const linkKey = event.type === "alias" ? "previous_id" : group
    ? (typeof event.properties.account_id === "string" && event.properties.account_id.trim() ? "account_id" : "group_id")
    : undefined;
  const entries = Object.entries(current.properties);
  const allowed = entries.filter(([key]) => Object.hasOwn(rule.properties, key) || key === linkKey);
  if (allowed.length === entries.length) return { event: current, problems };
  problems.add("unlisted_property");
  const properties = Object.fromEntries(allowed);
  const canonical = Object.hasOwn(PROPERTY_SCHEMAS, event.event_name) ? PROPERTY_SCHEMAS[event.event_name] : undefined;
  // Stripping a protocol-required field must not send a broken canonical event to consumers.
  if (canonical && !canonical.safeParse(properties).success) problems.add("invalid_stripped_event");
  return { event: { ...event, properties }, problems };
}
