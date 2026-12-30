import type { DestinationHealthResponse } from "./types.ts";

export const MAX_TRACKING_PLAN_PER_MINUTE = 100_000;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_KEY_SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export interface VisualTriggerRow {
  readonly id: string;
  readonly fieldType: "event_name" | "property" | "trait" | "consent_scope";
  readonly fieldKey: string;
  readonly op: "eq" | "neq" | "exists" | "not_exists" | "contains" | "gt" | "gte" | "lte";
  readonly value: string;
}

export const DEFAULT_VISUAL_TRIGGER_ROWS: readonly VisualTriggerRow[] = [
  { id: "r1", fieldType: "event_name", fieldKey: "", op: "eq", value: "checkout_started" },
  { id: "r2", fieldType: "property", fieldKey: "email", op: "exists", value: "" },
];

export type VisualTriggerHydration =
  | { readonly kind: "empty" }
  | {
      readonly kind: "hydrated";
      readonly combinator: "and" | "or";
      readonly rows: readonly VisualTriggerRow[];
    }
  | { readonly kind: "complex"; readonly reason: string };

function isSafeFieldKey(key: string): boolean {
  if (!key) return false;
  const segments = key.split(".");
  return (
    segments.length >= 1 &&
    segments.length <= 7 &&
    segments.every((seg) => SAFE_KEY_SEGMENT_RE.test(seg) && !FORBIDDEN_KEYS.has(seg))
  );
}

/** Compiles visual trigger builder rows into a valid Connections FilterNode AST. */
export function buildAstFromTriggerRows(
  combinator: "and" | "or",
  rows: readonly VisualTriggerRow[],
): Record<string, unknown> | null {
  const nodes: Record<string, unknown>[] = [];
  for (const row of rows) {
    const key = row.fieldKey.trim();
    let path = "";
    if (row.fieldType === "event_name") {
      path = "event_name";
    } else if (row.fieldType === "consent_scope") {
      path = "consent.scope";
    } else if (row.fieldType === "property") {
      if (!isSafeFieldKey(key)) continue;
      path = `properties.${key}`;
    } else if (row.fieldType === "trait") {
      if (!isSafeFieldKey(key)) continue;
      path = `traits.${key}`;
    }
    if (!path) continue;
    if (row.op === "exists") {
      nodes.push({ op: "exists", path, value: true });
      continue;
    }
    if (row.op === "not_exists") {
      nodes.push({ op: "exists", path, value: false });
      continue;
    }
    const rawVal = row.value.trim();
    if (!rawVal) continue;
    if (row.op === "gt" || row.op === "gte" || row.op === "lte") {
      const num = Number(rawVal);
      if (!Number.isFinite(num)) continue;
      nodes.push({ op: row.op, path, value: num });
      continue;
    }
    if (row.op === "contains") {
      nodes.push({ op: "contains", path, value: rawVal });
      continue;
    }
    const parsedScalar =
      rawVal === "true"
        ? true
        : rawVal === "false"
          ? false
          : rawVal === "null"
            ? null
            : /^-?\d+(?:\.\d+)?$/.test(rawVal)
              ? Number(rawVal)
              : rawVal;
    nodes.push({ op: row.op, path, value: parsedScalar });
  }
  if (nodes.length === 0) return null;
  if (nodes.length === 1) return nodes[0]!;
  return { op: combinator, children: nodes };
}

function hydrateLeafNode(node: unknown, id: string): VisualTriggerRow | null {
  if (!node || typeof node !== "object" || Array.isArray(node)) return null;
  const rec = node as Record<string, unknown>;
  const op = rec["op"];
  const path = rec["path"];
  if (typeof op !== "string" || typeof path !== "string") return null;

  let fieldType: VisualTriggerRow["fieldType"];
  let fieldKey = "";
  if (path === "event_name") {
    fieldType = "event_name";
  } else if (path === "consent.scope") {
    fieldType = "consent_scope";
  } else if (path.startsWith("properties.")) {
    fieldType = "property";
    fieldKey = path.slice("properties.".length);
    if (!isSafeFieldKey(fieldKey)) return null;
  } else if (path.startsWith("traits.")) {
    fieldType = "trait";
    fieldKey = path.slice("traits.".length);
    if (!isSafeFieldKey(fieldKey)) return null;
  } else {
    return null;
  }

  if (op === "exists") {
    if (typeof rec["value"] !== "boolean") return null;
    return { id, fieldType, fieldKey, op: rec["value"] ? "exists" : "not_exists", value: "" };
  }
  if (op === "eq" || op === "neq") {
    const val = rec["value"];
    if (
      typeof val !== "string" &&
      typeof val !== "number" &&
      typeof val !== "boolean" &&
      val !== null
    ) {
      return null;
    }
    return { id, fieldType, fieldKey, op, value: val === null ? "null" : String(val) };
  }
  if (op === "contains") {
    if (typeof rec["value"] !== "string" || rec["caseInsensitive"] === true) return null;
    return { id, fieldType, fieldKey, op: "contains", value: rec["value"] };
  }
  if (op === "gt" || op === "gte" || op === "lte") {
    if (typeof rec["value"] !== "number" || !Number.isFinite(rec["value"])) return null;
    return { id, fieldType, fieldKey, op, value: String(rec["value"]) };
  }
  return null;
}

/** Hydrates an existing destination `event_filter.when` AST into editable visual trigger rows when lossless. */
export function hydrateVisualTriggerFromAst(when: unknown): VisualTriggerHydration {
  if (when === undefined || when === null) return { kind: "empty" };
  if (typeof when === "string") {
    const trimmed = when.trim();
    if (!trimmed) return { kind: "empty" };
    return {
      kind: "complex",
      reason: "Existing filter uses a custom expression. Generating a visual AST will replace it.",
    };
  }
  if (typeof when !== "object" || Array.isArray(when)) {
    return {
      kind: "complex",
      reason: "Existing filter uses a custom AST shape. Generating a visual AST will replace it.",
    };
  }
  const rec = when as Record<string, unknown>;
  if (rec["op"] === "and" || rec["op"] === "or") {
    const children = rec["children"];
    if (!Array.isArray(children) || children.length === 0 || children.length > 8) {
      return {
        kind: "complex",
        reason: "Existing filter exceeds the visual builder row limit. Edit the AST directly below.",
      };
    }
    const rows: VisualTriggerRow[] = [];
    for (let i = 0; i < children.length; i += 1) {
      const row = hydrateLeafNode(children[i], `h${i + 1}`);
      if (!row) {
        return {
          kind: "complex",
          reason: "Existing filter uses advanced operators or nested groups. Edit the AST directly below.",
        };
      }
      rows.push(row);
    }
    return { kind: "hydrated", combinator: rec["op"], rows };
  }
  const single = hydrateLeafNode(rec, "h1");
  if (!single) {
    return {
      kind: "complex",
      reason: "Existing filter uses advanced operators or paths. Edit the AST directly below.",
    };
  }
  return { kind: "hydrated", combinator: "and", rows: [single] };
}

export interface DeliveryFunnelCounts {
  readonly totalEligible: number;
  readonly filtered: number;
  readonly blockedConsent: number;
  readonly skipped: number;
  readonly pendingOrFailed: number;
  readonly queued: number;
  readonly failed: number;
  readonly maybeDelivered: number;
  readonly dryRun: number;
  readonly delivered: number;
}

/** Reconciles 24h destination health counts into a strict additive delivery funnel waterfall. */
export function computeDeliveryFunnel(
  health: Pick<DestinationHealthResponse, "counts" | "queue">,
): DeliveryFunnelCounts {
  const c = (key: string) => health.counts[key] ?? 0;
  const delivered = c("delivered");
  const maybeDelivered = c("maybe_delivered");
  const blockedConsent = c("blocked_consent");
  const skipped = c("skipped");
  const failed = c("dead") + c("dropped");
  const queued = health.queue.pending + health.queue.in_flight;
  const dryRun = c("dry_run");
  const filtered = blockedConsent + skipped + dryRun;
  const pendingOrFailed = queued + failed + maybeDelivered;
  const totalEligible = delivered + filtered + pendingOrFailed;
  return {
    totalEligible,
    filtered,
    blockedConsent,
    skipped,
    pendingOrFailed,
    queued,
    failed,
    maybeDelivered,
    dryRun,
    delivered,
  };
}

/** Escapes a CSV cell and neutralizes spreadsheet formula injection prefixes. */
export function formatCsvCell(val: string | number): string {
  const raw = String(val);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replaceAll('"', '""')}"`;
}

/** Validates an optional tracking-plan event rate limit against the server bound (1..100,000). */
export function parseTrackingPlanRateLimit(
  raw: string,
): { readonly ok: true; readonly value: number | undefined } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_TRACKING_PLAN_PER_MINUTE) {
    return {
      ok: false,
      error: `max per minute must be a whole number from 1 to ${MAX_TRACKING_PLAN_PER_MINUTE.toLocaleString("en-US")}`,
    };
  }
  return { ok: true, value: n };
}

/**
 * Shows the read-only role notice only when the write-access check succeeded and denied writes.
 * When the check failed (e.g. 503 csrf_unconfigured), ErrorAlert renders the failure instead
 * so owners and admins are never falsely told their role is read-only.
 */
export function shouldShowReadOnlyBanner(access: {
  readonly canWrite: boolean;
  readonly loading: boolean;
  readonly error?: string | null;
}): boolean {
  return !access.canWrite && !access.loading && !(access.error && access.error.trim().length > 0);
}

/** Copies a plain config object while excluding managed and prototype-polluting keys. */
export function sanitizeConfigRecord(
  source: Readonly<Record<string, unknown>>,
  managedKeys: ReadonlySet<string> = new Set(["money"]),
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!managedKeys.has(key) && !FORBIDDEN_KEYS.has(key)) {
      out[key] = value;
    }
  }
  return out;
}
