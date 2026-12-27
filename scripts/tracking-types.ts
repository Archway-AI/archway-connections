import { readFileSync } from "node:fs";
import { contractForSource, parseTrackingPlan } from "../packages/server/src/contracts/rules.ts";
import type { TrackingRules } from "../packages/server/src/contracts/rules.ts";

type EventRule = TrackingRules["events"][string];
type Property = EventRule["properties"][string];

function fieldType(rule: Property): string {
  if (rule.enum) return rule.enum.map((value) => JSON.stringify(value)).join(" | ");
  return rule.type === "integer" ? "number" : rule.type ?? "unknown";
}

function propertiesType(event: EventRule): string {
  const fields: string[] = [];
  const conditions: string[] = [];
  for (const name of Object.keys(event.properties).sort()) {
    const rule = event.properties[name]!;
    fields.push(`${JSON.stringify(name)}${rule.required ? "" : "?"}: ${fieldType(rule)}`);
    const when = rule.required_if;
    if (!when) continue;
    const key = JSON.stringify(when.property);
    const alternatives = event.properties[when.property]!.enum!.filter((v) => v !== when.equals);
    const other = alternatives.length ? alternatives.map((v) => JSON.stringify(v)).join(" | ") : "never";
    conditions.push(`({ ${key}: ${JSON.stringify(when.equals)}; ${JSON.stringify(name)}: ${fieldType(rule)} } | { ${key}?: ${other} })`);
  }
  if (!event.strip_unknown_properties || !fields.length) fields.push("[name: string]: unknown");
  return [`{ ${fields.join("; ")} }`, ...conditions].join(" & ");
}

function generate() {
  const [source, ...extra] = process.argv.slice(2);
  if (extra.length || source === "") throw new Error("Expected at most one source name");
  const doc = JSON.parse(readFileSync(0, "utf8"));
  const { id: _id, workspace_id: _workspace, version: _version, created_at: _created, updated_at: _updated, ...input } = doc;
  const plan = parseTrackingPlan(input);
  if (!plan) throw new Error("Invalid tracking plan");
  const selected = source === undefined ? { rules: plan.rules } : contractForSource(plan.rules, source);
  if (source !== undefined && !selected.mode) throw new Error("Unknown source binding");
  const events = selected.rules.events;
  const pairs = Object.keys(events).sort().map(name =>
    `  | [event: ${JSON.stringify(name)}, properties: ${propertiesType(events[name]!)}]`);
  if (!pairs.length) throw new Error("No declared events");
  return `export type Track = (...args:\n${pairs.join("\n")}\n) => string | undefined;\n`;
}

try {
  process.stdout.write(generate());
} catch {
  console.error("Provide one valid tracking plan on stdin and an optional bound source name. At least one event must be declared.");
  process.exitCode = 1;
}
