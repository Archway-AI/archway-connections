import { MAX_IMPORT_BYTES, parseSegmentImport } from "./segment-import.ts";

export const platforms = ["Segment", "Hightouch", "RudderStack"] as const;
export type Platform = typeof platforms[number];
const collections = {
  sources: "Source", destinations: "Destination", subscriptions: "Subscription", models: "Model",
  syncs: "Sync", transformations: "Transformation", functions: "Function", trackingPlans: "Tracking plan",
  rules: "Rule", filters: "Filter", audiences: "Audience", activations: "Activation", audienceSchedules: "Schedule",
  consent: "Consent", policies: "Policy", identity: "Identity", schedules: "Schedule", syncTemplates: "Template",
} as const;
type Kind = typeof collections[keyof typeof collections] | "Other";
const children: Partial<Record<Kind, (keyof typeof collections)[]>> = {
  Source: ["destinations", "transformations"],
  Destination: ["transformations", "subscriptions", "filters"],
  "Tracking plan": ["rules"],
  Audience: ["activations", "audienceSchedules"],
};
type Entry = Record<string, unknown>;
type Pagination = "single" | "partial" | "unknown";
type SnapshotRow = {
  kind: Kind;
  ordinal: number;
  parent?: string;
  intent: "Enabled" | "Disabled" | "Unknown";
  status: "Translated" | "Review" | "Unsupported" | "Unknown";
  reason: string;
};
export type Snapshot =
  | { ok: true; rows: SnapshotRow[]; missing: Kind[]; pagination: Pagination }
  | { ok: false; error: string };

function record(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  let members = 0;
  const input: unknown = JSON.parse(text, (_key, value: unknown) => {
    if (record(value)) members += Object.keys(value).length;
    return value;
  });
  const written = text.replace(/"(?:[^"\\]|\\.)*"/g, "").match(/:/g)?.length ?? 0;
  if (written !== members) throw new Error("Duplicate keys");
  return input;
}

function pagination(root: Entry, data: Entry, count: number): Pagination {
  const more = root.hasMore ?? data.hasMore;
  if (more !== undefined && more !== false) return "partial";
  if (root.next != null || data.next != null || root.previous != null || data.previous != null) return "partial";
  const page = data.pagination ?? root.pagination;
  if (page === undefined) return more === false ? "single" : "unknown";
  if (!record(page) || !page.current || typeof page.current !== "string" ||
      page.next != null || page.previous != null || (page.totalEntries != null && page.totalEntries !== count) ||
      Object.keys(page).some(key => !["current", "previous", "next", "totalEntries"].includes(key))) return "partial";
  return "single";
}

function hightouchKind(row: Entry): Kind {
  if ("overrideConfig" in row && "schedulePaused" in row) return "Template";
  if ("modelId" in row && "destinationId" in row) return "Sync";
  if ("queryType" in row && "primaryKey" in row) return "Model";
  if ("type" in row && "configuration" in row) return "redactedFields" in row ? "Destination" : "Source";
  return "Other";
}

function originalIntent(row: Entry): SnapshotRow["intent"] {
  if ("enabled" in row && "disabled" in row && row.enabled !== !row.disabled) return "Unknown";
  if ("disabled" in row) return typeof row.disabled !== "boolean" ? "Unknown" : row.disabled ? "Disabled" : "Enabled";
  return typeof row.enabled !== "boolean" ? "Unknown" : row.enabled ? "Enabled" : "Disabled";
}

const review: Record<Kind, string> = {
  Source: "Check collection mode and create a new source key.",
  Destination: "Reconnect the account and check field mappings. Credentials stay out of this review.",
  Subscription: "Check the action and trigger together. This file cannot be translated as a single Website setup.",
  Model: "Verify the model query and unique primary key.",
  Sync: "Check destination match, write mode and removal behavior before scheduling.",
  Schedule: "Verify timezone, frequency and the first run.",
  Template: "Compare inherited settings and local overrides.",
  Transformation: "Rebuild this transformation manually. Its code never runs here.",
  Function: "Review and replace this function manually.",
  "Tracking plan": "Check event rules and enforcement mode.",
  Rule: "Review validation and failure handling.",
  Filter: "Compare route selection and exclusions.",
  Audience: "Verify membership and exclusion rules.",
  Activation: "Check channel, audience and consent requirements.",
  Consent: "Verify the purpose and consent policy independently.",
  Policy: "Review access and retention settings.",
  Identity: "Confirm matching rules and merge priority.",
  Other: "Unrecognized resource. Check the original export.",
};

export function reviewSnapshot(platform: Platform, text: string): Snapshot {
  if (text.length > MAX_IMPORT_BYTES || new TextEncoder().encode(text).length > MAX_IMPORT_BYTES) {
    return { ok: false, error: "Use a JSON file of 256 KiB or less." };
  }
  const invalid = { ok: false, error: "Check the platform and JSON format. Use one export with unique keys and valid resource lists." } as const;
  let root: unknown;
  try {
    root = parseJson(text);
  } catch {
    return invalid;
  }
  if (!record(root)) return invalid;
  const data = record(root.data) ? root.data : root;
  const rows: SnapshotRow[] = [];
  const counts = new Map<Kind, number>();
  const seen = new Set<Kind>();
  const lists: [Kind, Entry[]][] = [];
  const emptyList = platform === "Hightouch" && Array.isArray(root.data) && root.data.length === 0;
  if (platform === "Hightouch" && Array.isArray(root.data)) {
    if (!root.data.every(record)) return invalid;
    for (const row of root.data) lists.push([hightouchKind(row), [row]]);
  } else {
    if (platform === "RudderStack" && !Array.isArray(data.sources)) return invalid;
    for (const [key, value] of Object.entries(data)) {
      const kind = Object.hasOwn(collections, key) ? collections[key as keyof typeof collections] : "Other";
      if (key === "pagination") continue;
      if (record(value) && (kind === "Identity" || kind === "Consent" || kind === "Policy" || kind === "Other")) {
        lists.push([kind, [value]]);
        continue;
      }
      if (kind === "Other" && !Array.isArray(value)) continue;
      if (!Array.isArray(value) || !value.every(record)) return invalid;
      lists.push([kind, value]);
    }
  }
  if (!emptyList && !lists.some(([kind]) => kind !== "Other")) return invalid;
  const page = pagination(root, data, lists.reduce((total, [, entries]) => total + entries.length, 0));
  const canTranslate = platform === "Segment" && page === "single" && parseSegmentImport(text).ok;

  function append(kind: Kind, row: Entry, parent?: string) {
    const ordinal = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, ordinal);
    seen.add(kind);
    const translated = kind === "Subscription" && canTranslate;
    const status = translated ? "Translated"
      : kind === "Transformation" || kind === "Function" ? "Unsupported"
      : kind === "Other" ? "Unknown" : "Review";
    rows.push({
      kind, ordinal, parent, intent: originalIntent(row), status,
      reason: translated ? "Only the trigger switch carries over. Review Archway field mappings separately." : review[kind],
    });
    return kind + " " + ordinal;
  }

  function visit(kind: Kind, row: Entry, parent?: string): boolean {
    const label = append(kind, row, parent);
    if (kind === "Sync" || kind === "Subscription" || kind === "Template") {
      const schedule = row.schedule ?? row.reverseETLSchedule;
      if (schedule != null && !record(schedule)) return false;
      if ("schedulePaused" in row) {
        append("Schedule", { disabled: row.schedulePaused }, label);
      } else if (record(schedule)) {
        append("Schedule", schedule, label);
      }
      if (row.syncTemplateId != null || row.syncTemplateOverrides != null) append("Template", {}, label);
    }
    for (const key of children[kind] ?? []) {
      if (!Object.hasOwn(row, key)) continue;
      const values = row[key];
      if (!Array.isArray(values)) return false;
      seen.add(collections[key]);
      for (const value of values) if (!record(value) || !visit(collections[key], value, label)) return false;
    }
    return true;
  }

  for (const [kind, entries] of lists) {
    seen.add(kind);
    for (const row of entries) if (!visit(kind, row)) return invalid;
  }
  const expected: Kind[] = ["Source", "Destination", "Model", "Sync", "Subscription", "Schedule", "Transformation",
    "Function", "Tracking plan", "Consent", "Policy", "Activation", "Identity"];
  return { ok: true, rows, missing: expected.filter(kind => !seen.has(kind)), pagination: page };
}
