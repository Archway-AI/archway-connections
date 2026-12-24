// Client-side tracking plan check. Mirrors parseTrackingPlan in packages/server/src/contracts/rules.ts so the editor
// names every problem before the PUT, which answers only `invalid_tracking_plan`. The server stays the authority.

import type { EnforcementMode, PlanStatus, TrackingPlanInput } from "../api-client.ts";

export const ENFORCEMENT_MODES: readonly EnforcementMode[] = ["observe", "quarantine", "drop"];
export const PLAN_STATUSES: readonly PlanStatus[] = ["draft", "active", "disabled"];
const PROPERTY_TYPES = ["string", "boolean", "number", "integer", "null"] as const;
const PLAN_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;
const EVENT_NAME = /^[a-z][a-z0-9_]*$/;
const PROPERTY_NAME = /^[a-z_][a-z0-9_]{0,63}$/i;
const MAX_RULE_BYTES = 64 * 1024;
const MAX_EVENTS = 100;
const MAX_PROPERTIES = 50;
const MAX_PER_MINUTE = 10_000_000;

export interface PlanIssue { readonly path: string; readonly message: string }
export type PlanCheck = { readonly ok: true; readonly plan: TrackingPlanInput } | { readonly ok: false; readonly issues: readonly PlanIssue[] };

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const inherited = (key: string) => Object.hasOwn(Object.prototype, key);

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "null": return value === null;
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return Number.isSafeInteger(value);
    default: return typeof value === type;
  }
}

function unknownKeys(rec: Record<string, unknown>, allowed: readonly string[], path: string, issues: PlanIssue[]) {
  for (const key of Object.keys(rec)) if (!allowed.includes(key)) issues.push({ path: path ? `${path}.${key}` : key, message: "Unknown field." });
}

/** Checks a whole plan document: `{ name, status, enforcement_mode, rules }`. */
export function validateTrackingPlan(input: unknown): PlanCheck {
  const issues: PlanIssue[] = [];
  if (!isRecord(input)) return { ok: false, issues: [{ path: "", message: "A tracking plan is a JSON object." }] };
  let size: number;
  try {
    size = new TextEncoder().encode(JSON.stringify(input, (key, value: unknown) => {
      if (key === "__proto__") throw new Error("proto");
      return value;
    })).length;
  } catch {
    return { ok: false, issues: [{ path: "", message: "The plan has a forbidden __proto__ key." }] };
  }
  if (size > MAX_RULE_BYTES) issues.push({ path: "", message: "The plan is larger than 64 KiB." });
  unknownKeys(input, ["name", "status", "enforcement_mode", "rules"], "", issues);

  const { name, enforcement_mode: mode, rules } = input;
  const status = input.status ?? "active";
  if (typeof name !== "string" || name.length < 1 || name.length > 80 || !PLAN_NAME.test(name)) {
    issues.push({ path: "name", message: "Name is 1 to 80 letters, digits, spaces, dots, dashes or underscores, starting with a letter or digit." });
  }
  if (!PLAN_STATUSES.includes(status as PlanStatus)) issues.push({ path: "status", message: "Status is draft, active or disabled." });
  if (!ENFORCEMENT_MODES.includes(mode as EnforcementMode)) issues.push({ path: "enforcement_mode", message: "Enforcement is observe, quarantine or drop." });

  if (!isRecord(rules)) {
    issues.push({ path: "rules", message: "Rules are a JSON object with an events map." });
  } else {
    unknownKeys(rules, ["allow_unlisted_events", "events"], "rules", issues);
    if (rules.allow_unlisted_events !== undefined && typeof rules.allow_unlisted_events !== "boolean") {
      issues.push({ path: "rules.allow_unlisted_events", message: "Must be true or false." });
    }
    if (!isRecord(rules.events)) {
      issues.push({ path: "rules.events", message: "Events are a map from event name to rule." });
    } else {
      const events = Object.entries(rules.events);
      if (events.length > MAX_EVENTS) issues.push({ path: "rules.events", message: `At most ${MAX_EVENTS} events.` });
      for (const [event, rule] of events) {
        const at = `rules.events.${event}`;
        if (!EVENT_NAME.test(event) || event.length > 128 || inherited(event)) issues.push({ path: at, message: "Event names are lower_snake_case." });
        if (!isRecord(rule)) {
          issues.push({ path: at, message: "An event rule is an object." });
          continue;
        }
        unknownKeys(rule, ["max_per_minute", "strip_unknown_properties", "properties"], at, issues);
        const limit = rule.max_per_minute;
        if (limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_PER_MINUTE)) {
          issues.push({ path: `${at}.max_per_minute`, message: `A whole number from 1 to ${MAX_PER_MINUTE}.` });
        }
        if (rule.strip_unknown_properties !== undefined && typeof rule.strip_unknown_properties !== "boolean") {
          issues.push({ path: `${at}.strip_unknown_properties`, message: "Must be true or false." });
        }
        if (rule.properties === undefined) continue;
        if (!isRecord(rule.properties)) {
          issues.push({ path: `${at}.properties`, message: "Properties are a map from property name to rule." });
          continue;
        }
        const props = Object.entries(rule.properties);
        if (props.length > MAX_PROPERTIES) issues.push({ path: `${at}.properties`, message: `At most ${MAX_PROPERTIES} properties.` });
        for (const [prop, spec] of props) {
          const pat = `${at}.properties.${prop}`;
          if (!PROPERTY_NAME.test(prop) || inherited(prop)) issues.push({ path: pat, message: "Property names are letters, digits and underscores, up to 64." });
          if (!isRecord(spec)) {
            issues.push({ path: pat, message: "A property rule is an object." });
            continue;
          }
          unknownKeys(spec, ["type", "required", "enum"], pat, issues);
          const type = spec.type;
          if (type !== undefined && !PROPERTY_TYPES.includes(type as (typeof PROPERTY_TYPES)[number])) issues.push({ path: `${pat}.type`, message: "Type is string, boolean, number, integer or null." });
          if (spec.required !== undefined && typeof spec.required !== "boolean") issues.push({ path: `${pat}.required`, message: "Must be true or false." });
          if (spec.enum !== undefined) {
            const values = spec.enum;
            const primitive = (v: unknown) => v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 128);
            if (!Array.isArray(values) || values.length < 1 || values.length > 20 || !values.every(primitive)) {
              issues.push({ path: `${pat}.enum`, message: "Enum is 1 to 20 strings, numbers, booleans or null." });
            } else if (typeof type === "string" && !values.every((v) => matchesType(v, type))) {
              issues.push({ path: `${pat}.enum`, message: `Every enum value must be a ${type}.` });
            }
          }
        }
      }
    }
  }
  if (issues.length) return { ok: false, issues };
  return { ok: true, plan: { name: name as string, status: status as PlanStatus, enforcement_mode: mode as EnforcementMode, rules: rules as TrackingPlanInput["rules"] } };
}

/** Parses editor text, then validates. A JSON syntax error is one issue at the root. */
export function checkPlanText(text: string): PlanCheck {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, issues: [{ path: "", message: `Not valid JSON: ${err instanceof Error ? err.message : "syntax error"}` }] };
  }
  return validateTrackingPlan(parsed);
}

export const STARTER_PLAN: TrackingPlanInput = {
  name: "Storefront",
  status: "draft",
  enforcement_mode: "observe",
  rules: {
    allow_unlisted_events: true,
    events: {
      purchase: { strip_unknown_properties: false, properties: { order_id: { type: "string", required: true }, currency: { type: "string", required: true } } },
    },
  },
};
