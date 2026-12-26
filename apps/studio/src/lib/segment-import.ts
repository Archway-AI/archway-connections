// Only the five trigger switches can leave the browser. Never pass provider data or
// JSON parser messages through to the review API or operator-facing diagnostics.
export const MAX_IMPORT_BYTES = 262_144;
const triggers = ["Identify", "Product Added", "Product Viewed", "Checkout Started", "Order Completed"];
type Subscription = { trigger: string; enabled: boolean };
type Manifest = { schema_version: "1"; destination: "Klaviyo"; subscriptions: Subscription[] };
type ImportResult =
  | { ok: true; source: "manifest" | "segment"; imported: number; missing: string[]; manifest: Manifest }
  | { ok: false; error: string };

function fields(value: unknown, ...allowed: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key));
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function path(value: unknown, ...allowed: string[]) {
  return fields(value, "@path") && typeof value["@path"] === "string" && allowed.includes(value["@path"]);
}

function profileSettings(settings: unknown) {
  return fields(settings, "external_id", "email", "first_name", "last_name") &&
    path(settings.external_id, "$.userId") &&
    (settings.email === undefined || path(settings.email, "$.traits.email")) &&
    (settings.first_name === undefined || path(settings.first_name, "$.traits.firstName")) &&
    (settings.last_name === undefined || path(settings.last_name, "$.traits.lastName"));
}

function eventSettings(settings: unknown) {
  if (!fields(settings, "metric_name", "properties", "time", "unique_id", "profile")) return false;
  const { profile } = settings;
  return path(settings.metric_name, "$.event") && path(settings.properties, "$.properties") &&
    path(settings.time, "$.timestamp") && path(settings.unique_id, "$.messageId") &&
    fields(profile, "external_id", "email", "anonymous_id") && path(profile.external_id, "$.userId") &&
    (profile.email === undefined || path(profile.email, "$.properties.email", "$.context.traits.email")) &&
    (profile.anonymous_id === undefined || path(profile.anonymous_id, "$.anonymousId"));
}

function readTrigger(slug: unknown, rule: string) {
  if (slug === "upsertProfile" && /^type\s*=\s*"identify"$/.test(rule.trim())) return "Identify";
  if (slug !== "trackEvent") return;
  const match = /^type\s*=\s*"track"\s+and\s+event\s*=\s*"([^"]+)"$/.exec(rule.trim());
  const event = match?.[1];
  if (event && event !== "Identify" && triggers.includes(event)) return event;
}

function readManifest(input: unknown): ImportResult {
  const error = "Use the five version 1 Klaviyo triggers with only an enabled switch for each.";
  if (!fields(input, "schema_version", "destination", "subscriptions") ||
      input.schema_version !== "1" || input.destination !== "Klaviyo" ||
      !Array.isArray(input.subscriptions) || input.subscriptions.length !== triggers.length) {
    return { ok: false, error };
  }
  const subscriptions: Subscription[] = [];
  for (const row of input.subscriptions) {
    if (!fields(row, "trigger", "enabled") || typeof row.trigger !== "string" ||
        !triggers.includes(row.trigger) || typeof row.enabled !== "boolean") return { ok: false, error };
    subscriptions.push({ trigger: row.trigger, enabled: row.enabled });
  }
  // The existing review endpoint checks activation rules for manual manifests.
  return { ok: true, source: "manifest", imported: subscriptions.length, missing: [],
    manifest: { schema_version: "1", destination: "Klaviyo", subscriptions } };
}

function readExport(input: unknown): ImportResult {
  if (!fields(input, "data") || !fields(input.data, "subscriptions", "pagination") ||
      !Array.isArray(input.data.subscriptions)) {
    return { ok: false, error: "Use a Segment destination subscriptions response or a version 1 mapping manifest." };
  }
  const { subscriptions, pagination } = input.data;
  if (pagination !== undefined && (
    !fields(pagination, "current", "next", "previous", "totalEntries") || !nonempty(pagination.current) ||
    pagination.next != null || pagination.previous != null ||
    (pagination.totalEntries !== undefined && pagination.totalEntries !== subscriptions.length)
  )) {
    return { ok: false, error: "Import the complete destination in one page with no remaining page cursors." };
  }
  const ids = new Set<string>();
  const switches = new Map<string, boolean>();
  let destination: string | undefined;
  for (const [index, row] of subscriptions.entries()) {
    const prefix = "Subscription " + (index + 1) + ". ";
    if (!fields(row, "id", "name", "actionId", "actionSlug", "destinationId", "enabled", "trigger", "settings", "modelId") ||
        !nonempty(row.id) || !nonempty(row.name) || !nonempty(row.actionId) || !nonempty(row.destinationId) ||
        typeof row.enabled !== "boolean" || (row.modelId !== undefined && row.modelId !== "")) {
      return { ok: false, error: prefix + "Use a Website subscription without model, schedule or extra fields." };
    }
    destination ??= row.destinationId;
    if (destination !== row.destinationId) {
      return { ok: false, error: prefix + "Import one Klaviyo destination at a time." };
    }
    const trigger = typeof row.trigger === "string" && readTrigger(row.actionSlug, row.trigger);
    if (!trigger) {
      return { ok: false, error: prefix + "Unsupported action or trigger. Use an Identify profile update or a single named Track event." };
    }
    if (ids.has(row.id) || switches.has(trigger)) {
      return { ok: false, error: prefix + "Duplicate subscription ID or trigger. Include each subscription once." };
    }
    if (row.enabled && (trigger === "Checkout Started" || trigger === "Order Completed")) {
      return { ok: false, error: prefix + "Keep checkout and order triggers disabled in the test export." };
    }
    const emptyDisabled = !row.enabled && fields(row.settings);
    const supported = trigger === "Identify" ? profileSettings(row.settings) : eventSettings(row.settings);
    if (!emptyDisabled && !supported) {
      return { ok: false, error: prefix + "Unsupported settings. Check the Klaviyo field paths and remove custom or batched mappings from the test export." };
    }
    ids.add(row.id);
    switches.set(trigger, row.enabled);
  }
  if (![...switches.values()].some(Boolean)) {
    return { ok: false, error: "Enable at least one supported subscription in the test export." };
  }
  return {
    ok: true, source: "segment", imported: switches.size,
    missing: triggers.filter(trigger => !switches.has(trigger)),
    manifest: {
      schema_version: "1", destination: "Klaviyo",
      subscriptions: triggers.map(trigger => ({ trigger, enabled: switches.get(trigger) ?? false })),
    },
  };
}

export function parseSegmentImport(text: string): ImportResult {
  if (text.length > MAX_IMPORT_BYTES || new TextEncoder().encode(text).length > MAX_IMPORT_BYTES) {
    return { ok: false, error: "Use a JSON file of 256 KiB or less." };
  }
  let input: unknown;
  try {
    // Count member names before and after JSON.parse collapses duplicate keys.
    let members = 0;
    input = JSON.parse(text, (_key, item: unknown) => {
      if (typeof item === "object" && item !== null && !Array.isArray(item)) members += Object.keys(item).length;
      return item;
    });
    const written = text.replace(/"(?:[^"\\]|\\.)*"/g, "").match(/:/g)?.length ?? 0;
    if (members !== written) return { ok: false, error: "Remove duplicate JSON keys before reviewing the import." };
  } catch {
    return { ok: false, error: "Check the JSON in Segment mappings." };
  }
  return typeof input === "object" && input !== null && "data" in input ? readExport(input) : readManifest(input);
}
