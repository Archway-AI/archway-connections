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
  if ("overrideConfig" in row && "schedulePaused" in row) {
    return record(row.overrideConfig) && typeof row.schedulePaused === "boolean" ? "Template" : "Other";
  }
  if ("modelId" in row && "destinationId" in row) {
    return identifier(row.modelId) && identifier(row.destinationId) ? "Sync" : "Other";
  }
  if ("queryType" in row && "primaryKey" in row) {
    return nonempty(row.queryType) && (row.primaryKey === null || nonempty(row.primaryKey)) ? "Model" : "Other";
  }
  if (nonempty(row.type) && record(row.configuration)) return "redactedFields" in row ? "Destination" : "Source";
  return "Other";
}

function originalIntent(row: Entry): SnapshotRow["intent"] {
  if ("enabled" in row && "disabled" in row && row.enabled !== !row.disabled) return "Unknown";
  if ("disabled" in row) return typeof row.disabled !== "boolean" ? "Unknown" : row.disabled ? "Disabled" : "Enabled";
  return typeof row.enabled !== "boolean" ? "Unknown" : row.enabled ? "Enabled" : "Disabled";
}

const review: Record<Kind, string> = {
  Source: "Check collection mode and create a new source key.",
  Destination: "Credential required. Reconnect the account and check field mappings. Credentials are never imported.",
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

const invalid = { ok: false, error: "Check the platform and JSON format. Use unique keys and valid resource lists." } as const;

export function reviewSnapshot(platform: Platform, text: string): Snapshot {
  if (text.length > MAX_IMPORT_BYTES || new TextEncoder().encode(text).length > MAX_IMPORT_BYTES) {
    return { ok: false, error: "Use a JSON file of 256 KiB or less." };
  }
  let root: unknown;
  try {
    root = parseJson(text);
  } catch {
    return invalid;
  }
  if (!record(root)) return invalid;
  return inventory(platform, root);
}

function inventory(platform: Platform, root: Entry, index?: (entry: SnapshotRow, row: Entry, implicit: boolean) => void): Snapshot {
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
  const canTranslate = platform === "Segment" && page === "single" && parseSegmentImport(JSON.stringify(root)).ok;

  function append(kind: Kind, row: Entry, parent?: string, implicit = false) {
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
    index?.(rows[rows.length - 1]!, row, implicit);
    return kind + " " + ordinal;
  }

  function visit(kind: Kind, row: Entry, parent?: string): boolean {
    const label = append(kind, row, parent);
    if (kind === "Sync" || kind === "Subscription" || kind === "Template") {
      const schedule = row.schedule ?? row.reverseETLSchedule;
      if (schedule != null && !record(schedule)) return false;
      if ("schedulePaused" in row) {
        append("Schedule", { disabled: row.schedulePaused }, label, true);
      } else if (record(schedule)) {
        append("Schedule", schedule, label, true);
      }
      if (row.syncTemplateId != null || row.syncTemplateOverrides != null) append("Template", {}, label, true);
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

type PageFile = { name: string; text: string };
type IndexRow = Pick<SnapshotRow, "intent" | "status"> & { label: string; key: string; binding: string };
export type Baseline = { ready: true; scope: string; items: IndexRow[] };
export type FileReview = Extract<Snapshot, { ok: false }> | (Extract<Snapshot, { ok: true }> & {
  comparison: Baseline | { ready: false; reason: string };
});

type Complete = { root: Entry; scope: string[] };

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

// Segment cursors are opaque and local to one resource list. Check both links,
// including the terminal page, before presenting any joined list as complete.
function segmentPages(pages: Entry[]): Complete | null {
  type Page = { meta: Entry; rows: Entry[] };
  const lists = new Map<string, Map<string, Page>>();
  for (const root of pages) {
    if (Object.keys(root).length !== 1 || !record(root.data)) return null;
    const { pagination: meta, ...list } = root.data;
    const [key] = Object.keys(list);
    if (!key || !Object.hasOwn(collections, key) || Object.keys(list).length !== 1 ||
        !Array.isArray(list[key]) || !list[key].every(record) || !record(meta) ||
        !nonempty(meta.current) || (meta.next != null && !nonempty(meta.next)) ||
        (meta.previous != null && !nonempty(meta.previous)) ||
        Object.keys(meta).some(k => !["current", "previous", "next", "totalEntries"].includes(k))) return null;
    const group = lists.get(key) ?? new Map<string, Page>();
    if (group.has(meta.current)) return null;
    group.set(meta.current, { meta, rows: list[key] });
    lists.set(key, group);
  }
  const data: Entry = {};
  for (const [key, pagesByCursor] of lists) {
    const all = [...pagesByCursor.values()];
    const starts = all.filter(p => p.meta.previous == null);
    if (starts.length !== 1) return null;
    let current = starts[0]!;
    const joined: Entry[] = [];
    while (true) {
      pagesByCursor.delete(current.meta.current as string);
      joined.push(...current.rows);
      if (current.meta.next == null) break;
      const next = pagesByCursor.get(current.meta.next as string);
      if (!current.rows.length || !next || next.meta.previous !== current.meta.current) return null;
      current = next;
    }
    if (pagesByCursor.size || all.some(p => p.meta.totalEntries !== undefined && p.meta.totalEntries !== joined.length)) return null;
    data[key] = joined;
  }
  return { root: { data: { ...data, pagination: { current: "joined" } } }, scope: [...lists.keys()].sort() };
}

export function importSegmentFiles(files: string[]): ReturnType<typeof parseSegmentImport> {
  if (files.length === 1) return parseSegmentImport(files[0]!);
  if (!files.length || files.length > 100 ||
      files.reduce((sum, text) => sum + new TextEncoder().encode(text).length, 0) > MAX_IMPORT_BYTES) {
    return { ok: false, error: "Choose up to 100 JSON files with a combined size of 256 KiB or less." };
  }
  const incomplete = { ok: false, error: "Choose all pages of one complete Segment subscriptions export." } as const;
  let pages: unknown[];
  try {
    pages = files.map(parseJson);
  } catch {
    return { ok: false, error: "Check the JSON in each file and remove duplicate keys." };
  }
  if (!pages.every(record)) return incomplete;
  const joined = segmentPages(pages);
  if (joined?.scope.length !== 1 || joined.scope[0] !== "subscriptions") return incomplete;
  return parseSegmentImport(JSON.stringify(joined.root));
}

// Hightouch returns hasMore but the offset exists only on the request. Operators
// supply that number in each filename. Never infer it from file selection order.
function hightouchPages(pages: Entry[], files: PageFile[]): Complete | null {
  type Page = { offset: number; data: Entry[]; hasMore: boolean };
  const lists = new Map<string, Page[]>();
  for (const [i, page] of pages.entries()) {
    const match = /^(?:([a-z]+)-)?offset-(0|[1-9]\d*)\.json$/i.exec(files[i]!.name);
    if (!match || !Array.isArray(page.data) || !page.data.length || !page.data.every(record) ||
        Object.keys(page).some(k => k !== "data" && k !== "hasMore") || typeof page.hasMore !== "boolean") return null;
    const label = match[1]?.toLowerCase() ?? "";
    const group = lists.get(label) ?? [];
    group.push({ offset: Number(match[2]), data: page.data, hasMore: page.hasMore });
    lists.set(label, group);
  }
  if (lists.size > 1 && lists.has("")) return null;
  const scope: Kind[] = [];
  const rows: Entry[] = [];
  for (const label of [...lists.keys()].sort()) {
    const group = lists.get(label)!.sort((a, b) => a.offset - b.offset);
    const kind = hightouchKind(group[0]!.data[0]!);
    if (kind === "Other" || (label && label !== kind.toLowerCase() + "s")) return null;
    scope.push(kind);
    let next = 0;
    for (const [i, page] of group.entries()) {
      if (page.offset !== next || page.hasMore !== (i < group.length - 1) ||
          page.data.some(row => hightouchKind(row) !== kind)) return null;
      rows.push(...page.data);
      next += page.data.length;
    }
  }
  const workspace = rows[0]!.workspaceId;
  if ((workspace !== undefined && !identifier(workspace)) || rows.some(row => row.workspaceId !== workspace)) return null;
  return { root: { data: rows, hasMore: false }, scope };
}

function identifier(value: unknown): value is string | number {
  return (nonempty(value) && value.length <= 256) || (typeof value === "number" && Number.isSafeInteger(value));
}

async function fingerprint(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
}

export async function reviewFiles(platform: Platform, files: PageFile[]): Promise<FileReview> {
  if (!files.length || files.length > 100 || files.reduce((size, f) => size + f.text.length, 0) > MAX_IMPORT_BYTES ||
      files.reduce((size, f) => size + new TextEncoder().encode(f.text).length, 0) > MAX_IMPORT_BYTES) {
    return { ok: false, error: "Choose up to 100 JSON files with a combined size of 256 KiB or less." };
  }
  let pages: unknown[];
  try {
    pages = files.map(f => parseJson(f.text));
  } catch {
    return invalid;
  }
  if (!pages.every(record)) return invalid;
  const root = pages[0]!;
  let complete: Complete | null = null;
  if (platform === "Segment") complete = segmentPages(pages);
  if (platform === "Hightouch") complete = hightouchPages(pages, files);
  if (platform === "RudderStack" && pages.length === 1 && Array.isArray(root.sources) &&
      !["pagination", "hasMore", "next", "previous", "data"].some(k => k in root)) {
    complete = { root, scope: ["workspace"] };
  }
  if (!complete) {
    const reason = "Comparison unavailable. Check page links, offsets and the selected platform.";
    if (files.length > 1) return { ok: false, error: "Incomplete or conflicting pages. " + reason };
    const single = inventory(platform, root);
    return single.ok ? { ...single, comparison: { ready: false, reason } } : single;
  }

  const keys = new Map<string, string>();
  const bindings = new Map<string, string>();
  const unique = new Set<string>();
  const workspaces = new Set<unknown>();
  if (root.workspaceId != null) workspaces.add(root.workspaceId);
  const destinations = new Set<unknown>();
  let ambiguous = false;
  const snapshot = inventory(platform, complete.root, (entry, row, implicit) => {
    if (row.workspaceId != null) workspaces.add(row.workspaceId);
    if (entry.kind === "Subscription" && !entry.parent && row.destinationId != null) destinations.add(row.destinationId);
    if (entry.kind === "Other" || (!implicit && !identifier(row.id)) ||
        (("enabled" in row || "disabled" in row) && entry.intent === "Unknown")) ambiguous = true;
    if (ambiguous) return;
    const key = JSON.stringify([entry.parent && keys.get(entry.parent), entry.kind, implicit ? null : row.id]);
    if (unique.has(key)) ambiguous = true;
    unique.add(key);
    const label = entry.kind + " " + entry.ordinal;
    keys.set(label, key);
    const references = [row.sourceId, row.modelId, row.destinationId, row.actionId, row.actionSlug, row.syncTemplateId];
    if (references.some(value => value != null && value !== "" && !identifier(value))) ambiguous = true;
    if (platform === "Hightouch" && (entry.kind === "Source" || entry.kind === "Destination")) {
      references.push(row.type);
    }
    if (platform === "RudderStack") {
      const definition = entry.kind === "Source" ? row.sourceDefinition
        : entry.kind === "Destination" ? row.destinationDefinition : undefined;
      if (definition !== undefined) {
        if (!record(definition) || !("id" in definition || "name" in definition) ||
            ("id" in definition && !identifier(definition.id)) ||
            ("name" in definition && (!nonempty(definition.name) || definition.name.length > 256))) {
          ambiguous = true;
          return;
        }
        references.push(definition.id, definition.name);
      }
    }
    bindings.set(label, JSON.stringify(references));
  });
  if (!snapshot.ok) return snapshot;
  if (ambiguous || workspaces.size > 1 || destinations.size > 1 ||
      [...workspaces, ...destinations].some(id => !identifier(id))) {
    return { ...snapshot, comparison: { ready: false, reason: "Comparison unavailable. Check for missing or duplicate IDs, conflicting switches, unknown resources or mixed accounts." } };
  }
  const scope = await fingerprint(JSON.stringify([platform, complete.scope, [...workspaces], [...destinations]]));
  const items = await Promise.all(snapshot.rows.map(async row => {
    const label = row.kind + " " + row.ordinal;
    const [key, binding] = await Promise.all([fingerprint(keys.get(label)!), fingerprint(bindings.get(label)!)]);
    return { label, intent: row.intent, status: row.status, key, binding };
  }));
  return { ...snapshot, comparison: { ready: true, scope, items } };
}

export function compareInventory(before: Baseline, after: Baseline) {
  if (before.scope !== after.scope) return { ok: false, error: "Comparison unavailable. Use the same workspace and resource lists." } as const;
  const remaining = new Map(before.items.map(row => [row.key, row]));
  const changes: string[] = [];
  for (const row of after.items) {
    const previous = remaining.get(row.key);
    if (!previous) changes.push(row.label + " · Added");
    else {
      if (previous.binding !== row.binding) changes.push(row.label + " · Binding changed");
      if (previous.intent !== row.intent) changes.push(row.label + " · " + previous.intent + " → " + row.intent);
      if (previous.status !== row.status) changes.push(row.label + " · " + previous.status + " → " + row.status);
    }
    remaining.delete(row.key);
  }
  for (const row of remaining.values()) changes.push("Baseline " + row.label + " · Removed");
  return { ok: true, changes } as const;
}
