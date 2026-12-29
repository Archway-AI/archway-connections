const RULE_LABELS: Readonly<Record<string, string>> = {
  unlisted_event: "This event is not listed in the rule set",
  missing_property: "A required field is missing",
  missing_field: "A required field is missing",
  invalid_property_type: "A field has the wrong type",
  invalid_property_enum: "A field has a value the rule does not allow",
  unlisted_property: "A field is not listed in the rule set",
  invalid_stripped_event: "Removing fields would make the event invalid",
  event_rate_cap: "This event exceeded the rate limit",
};

export function brokenRuleLabel(code: string): string {
  return Object.hasOwn(RULE_LABELS, code) ? RULE_LABELS[code]! : "This event did not match a rule";
}

export function eventLabel(name: string): string {
  if (name === "page_viewed" || name === "page_view") return "Page view";
  if (name === "signed_up") return "Sign up";
  const words = name.replace(/[_-]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function ruleOutcomeLabel(action: string): string {
  switch (action) {
    case "stripped": return "Removed extra fields";
    case "dropped":
    case "drop": return "Dropped";
    case "blocked":
    case "block": return "Blocked";
    case "quarantined":
    case "quarantine":
    case "held": return "Held";
    case "observe":
    case "observed": return "Kept and noted";
    default: return "Recorded";
  }
}
