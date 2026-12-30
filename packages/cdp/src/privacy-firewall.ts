// Schema Graph, 5-level Column Privacy Firewall, and 10-hop Lineage Impact Analyzer.
import { canExposeColumnInAnalytics, canSyncColumn } from "@archwayai/connections-spec";
import type { ColumnPrivacy } from "@archwayai/connections-spec";

export type SchemaModelKind = "parent" | "related" | "event" | "general";

export interface SchemaColumn {
  readonly name: string;
  readonly valueType: "string" | "number" | "integer" | "boolean" | "timestamp" | "jsonb" | "uuid";
  readonly privacy?: ColumnPrivacy;
  readonly sensitivity?: "public" | "internal" | "pii" | "secret";
  readonly allowed_uses?: readonly DataGraphUse[];
  readonly description?: string;
}

export interface SchemaRelation {
  readonly name: string;
  readonly targetModel: string;
  readonly foreignKey: string;
  readonly parentKey: string;
  readonly cardinality: "one_to_many" | "many_to_one" | "one_to_one" | "many_to_many";
  readonly through?: { readonly model: string; readonly sourceKey: string; readonly targetKey: string };
}

export interface SchemaModel {
  readonly name: string;
  readonly kind: SchemaModelKind;
  readonly tableName: string;
  readonly primaryKey: string;
  readonly isGeneralModel?: boolean;
  readonly columns: Readonly<Record<string, SchemaColumn>>;
  readonly relations?: readonly SchemaRelation[];
}

export interface SchemaGraph {
  readonly parentModel: string;
  readonly models: Readonly<Record<string, SchemaModel>>;
  /** Registered computed traits and their Privacy Firewall classification (fail-closed if omitted). */
  readonly traits?: Readonly<Record<string, SchemaColumn>>;
  /** Optional per-event-property Privacy Firewall overrides (blocks sensitive event properties from external syncs). */
  readonly eventProperties?: Readonly<Record<string, SchemaColumn>>;
}

type DataGraphUse = "segmentation" | "personalization" | "warehouse_export" | "external_destination";
export type ColumnAccessContext = "analytics" | "internal_personalization" | "external_sync" | DataGraphUse;

export interface ColumnAccessVerdict {
  readonly allowed: boolean;
  readonly privacy: ColumnPrivacy | "unknown_column";
  readonly reason?: string;
}

const useForContext = {
  analytics: "segmentation", internal_personalization: "personalization", external_sync: "external_destination",
  segmentation: "segmentation", personalization: "personalization", warehouse_export: "warehouse_export", external_destination: "external_destination",
} as const;

function evaluateField(col: SchemaColumn, context: ColumnAccessContext, label: string, baseline?: ColumnPrivacy): ColumnAccessVerdict {
  const use = useForContext[context];
  const external = use === "external_destination" || use === "warehouse_export";
  const legacyAllows = external ? canSyncColumn : canExposeColumnInAnalytics;
  if (col.sensitivity !== undefined || col.allowed_uses !== undefined) {
    const allowed = col.allowed_uses?.includes(use) === true && (
      col.sensitivity === "public" ||
      (col.sensitivity === "internal" && use !== "external_destination") ||
      (col.sensitivity === "pii" && use === "personalization")
    ) && (!baseline || legacyAllows(baseline)) && (!col.privacy || legacyAllows(col.privacy));
    return allowed
      ? { allowed: true, privacy: col.privacy ?? "approved" }
      : { allowed: false, privacy: col.privacy ?? "blocked", reason: `${label} is blocked from ${use} by its Data Graph privacy classification.` };
  }
  const privacy = col.privacy ?? "blocked";
  return legacyAllows(privacy)
    ? { allowed: true, privacy }
    : { allowed: false, privacy, reason: `${label} has privacy="${privacy}" and is ${external ? "blocked from external syncs" : `blocked from ${context}`}.` };
}

/**
 * Evaluates the 5-level Column Privacy Firewall (`approved | redacted | sync_only | sync_blocked | blocked`):
 *   - `analytics`: allows `approved`, `sync_blocked` (denies `sync_only`, `redacted`, `blocked`).
 *   - `internal_personalization` (e.g. first-party email/in-app rendering): allows `approved`, `sync_blocked`.
 *   - `external_sync` (ad platforms, rETL destinations): allows `approved`, `sync_only` (STRUCTURALLY DENIES `sync_blocked`, `redacted`, `blocked`).
 */
export function evaluateColumnAccess(
  graph: SchemaGraph,
  modelName: string,
  columnName: string,
  context: ColumnAccessContext,
): ColumnAccessVerdict {
  const model = Object.hasOwn(graph.models, modelName) ? graph.models[modelName] : undefined;
  if (!model) {
    return { allowed: false, privacy: "unknown_column", reason: `Model "${modelName}" not found in SchemaGraph.` };
  }
  if (useForContext[context] === "external_destination" && (model.isGeneralModel || model.kind === "general")) {
    return {
      allowed: false,
      privacy: "blocked",
      reason: `General model "${modelName}" cannot be synced externally as customer PII.`,
    };
  }
  const col = Object.hasOwn(model.columns, columnName) ? model.columns[columnName] : undefined;
  if (!col) {
    return {
      allowed: false,
      privacy: "unknown_column",
      reason: `Column "${modelName}.${columnName}" not registered in SchemaGraph.`,
    };
  }
  const builtinName = model.tableName === "cdp_profiles" ? "customers" : modelName;
  const baseline = DEFAULT_COMMERCE_SCHEMA_GRAPH.models[builtinName]?.columns[columnName]?.privacy;
  return evaluateField(col, context, `Column "${modelName}.${columnName}"`, baseline);
}

/** Evaluates Privacy Firewall access for a computed trait on `traits_cache` (fails closed for unregistered traits). */
export function evaluateTraitAccess(
  graph: SchemaGraph,
  modelName: string,
  traitName: string,
  context: ColumnAccessContext,
): ColumnAccessVerdict {
  const fromTraits = graph.traits && Object.hasOwn(graph.traits, traitName) ? graph.traits[traitName] : undefined;
  const model = Object.hasOwn(graph.models, modelName) ? graph.models[modelName] : undefined;
  const col = fromTraits ?? (model && Object.hasOwn(model.columns, traitName) ? model.columns[traitName] : undefined);
  if (!col) {
    return {
      allowed: false,
      privacy: "unknown_column",
      reason: `Trait "${traitName}" is not registered in SchemaGraph.`,
    };
  }
  const baseline = DEFAULT_COMMERCE_SCHEMA_GRAPH.traits?.[traitName]?.privacy ??
    DEFAULT_COMMERCE_SCHEMA_GRAPH.models.customers?.columns[traitName]?.privacy;
  return evaluateField(col, context, `Trait "${traitName}"`, baseline);
}

export function filterTraitsByPrivacy(graph: SchemaGraph, traits: Record<string, unknown>, context: ColumnAccessContext): Record<string, unknown> {
  return Object.fromEntries(Object.entries(traits).filter(([key, value]) =>
    (value === null || typeof value !== "object") && evaluateTraitAccess(graph, graph.parentModel, key, context).allowed));
}

const SENSITIVE_UNREGISTERED_EVENT_PROP_RE =
  /(?:^|_)(?:email|phone|mobile|ssn|tax_id|national_id|password|passwd|secret|token|api_key|address|street|first_name|last_name|full_name|birthdate|dob|ip|ip_address|credit_card|card_number|cvv)(?:$|_)/i;

/** Evaluates Privacy Firewall access for an event property filter (fails closed on unregistered keys in `external_sync` and on PII-like keys in every context). */
export function evaluateEventPropertyAccess(
  graph: SchemaGraph,
  propertyKey: string,
  context: ColumnAccessContext,
): ColumnAccessVerdict {
  const colVerdict = evaluateColumnAccess(graph, "events", "properties", context);
  if (!colVerdict.allowed) return colVerdict;
  const propMeta = graph.eventProperties && Object.hasOwn(graph.eventProperties, propertyKey)
    ? graph.eventProperties[propertyKey]
    : undefined;
  if (!propMeta) {
    if (useForContext[context] === "external_destination" || useForContext[context] === "warehouse_export" || graph.models.events?.columns.properties?.sensitivity !== undefined) {
      return {
        allowed: false,
        privacy: "unknown_column",
        reason: `Event property "${propertyKey}" is not registered in SchemaGraph and is blocked from external syncs.`,
      };
    }
    if (SENSITIVE_UNREGISTERED_EVENT_PROP_RE.test(propertyKey)) {
      return {
        allowed: false,
        privacy: "redacted",
        reason: `Unregistered sensitive event property "${propertyKey}" is refused by the privacy firewall.`,
      };
    }
    return { allowed: true, privacy: colVerdict.privacy };
  }
  return evaluateField(propMeta, context, `Event property "${propertyKey}"`, DEFAULT_COMMERCE_SCHEMA_GRAPH.eventProperties?.[propertyKey]?.privacy);
}

/** Filters a record through the Privacy Firewall, stripping disallowed columns (and nested `events.properties` keys) before preview, render, or external sync. */
export function filterRowByPrivacy(
  graph: SchemaGraph,
  modelName: string,
  row: Record<string, unknown>,
  context: ColumnAccessContext,
): { readonly row: Record<string, unknown>; readonly stripped: readonly string[] } {
  const out: Record<string, unknown> = {};
  const stripped: string[] = [];
  const external = useForContext[context] === "external_destination" || useForContext[context] === "warehouse_export";
  const blockedStructure = (value: unknown, column?: SchemaColumn) => {
    if (value === null || typeof value !== "object") return false;
    if (column?.sensitivity !== undefined) return true;
    const timestamp = column?.valueType === "timestamp" && value instanceof Date && Number.isFinite(value.getTime());
    return external && !timestamp;
  };
  for (const [key, value] of Object.entries(row)) {
    const verdict = evaluateColumnAccess(graph, modelName, key, context);
    if (!verdict.allowed) {
      stripped.push(key);
      continue;
    }
    if (graph.models[modelName]?.kind === "event" && key === "properties" && value !== null && value !== undefined) {
      let parsedObj: Record<string, unknown> | null = null;
      let wasString = false;
      if (typeof value === "object" && !Array.isArray(value)) {
        parsedObj = value as Record<string, unknown>;
      } else if (typeof value === "string") {
        try {
          const parsed = JSON.parse(value) as unknown;
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            parsedObj = parsed as Record<string, unknown>;
            wasString = true;
          }
        } catch {
          // Malformed JSON properties cannot be verified against event property privacy; strip fail-closed.
        }
      }
      if (!parsedObj) {
        stripped.push(key);
        continue;
      }
      const nestedOut: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(parsedObj)) {
        const propVerdict = evaluateEventPropertyAccess(graph, propKey, context);
        if (propVerdict.allowed && !blockedStructure(propVal, graph.eventProperties?.[propKey])) {
          Object.defineProperty(nestedOut, propKey, { value: propVal, enumerable: true });
        }
        else stripped.push(`properties.${propKey}`);
      }
      out[key] = wasString ? JSON.stringify(nestedOut) : nestedOut;
    } else {
      const col = graph.models[modelName]?.columns[key];
      if (blockedStructure(value, col)) stripped.push(key);
      else Object.defineProperty(out, key, { value, enumerable: true });
    }
  }
  return { row: out, stripped };
}

/** Validates a requested external sync column list, returning all privacy violations. */
export function validateExternalSyncColumns(
  graph: SchemaGraph,
  modelName: string,
  columns: readonly string[],
): { readonly ok: boolean; readonly violations: readonly { column: string; privacy: string; reason: string }[] } {
  const violations: { column: string; privacy: string; reason: string }[] = [];
  for (const column of columns) {
    const v = evaluateColumnAccess(graph, modelName, column, "external_sync");
    if (!v.allowed) {
      violations.push({ column, privacy: v.privacy, reason: v.reason ?? "blocked by privacy firewall" });
    }
  }
  return { ok: violations.length === 0, violations };
}

export interface LineageNode {
  readonly id: string;
  readonly kind: "column" | "model" | "trait" | "audience" | "journey" | "campaign" | "retl_sync" | "exclusion_set";
  readonly label: string;
}

export interface LineageEdge {
  readonly fromId: string;
  readonly toId: string;
  readonly relation: string;
}

export interface LineageImpactReport {
  readonly rootId: string;
  readonly maxHops: number;
  readonly impacted: readonly { readonly node: LineageNode; readonly depth: number; readonly path: readonly string[] }[];
  readonly truncated: boolean;
}

/** Computes up to 10-hop downstream blast radius for destructive schema/segment/exclusion changes. */
export function computeLineageImpact(
  nodes: readonly LineageNode[],
  edges: readonly LineageEdge[],
  rootId: string,
  maxHops = 10,
): LineageImpactReport {
  const byId = new Map<string, LineageNode>();
  for (const n of nodes) byId.set(n.id, n);

  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.fromId) ?? [];
    list.push(e.toId);
    adj.set(e.fromId, list);
  }

  const visited = new Set<string>([rootId]);
  const queue: { id: string; depth: number; path: string[] }[] = [{ id: rootId, depth: 0, path: [rootId] }];
  const impacted: { node: LineageNode; depth: number; path: string[] }[] = [];
  let truncated = false;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const neighbors = adj.get(cur.id) ?? [];
    for (const nextId of neighbors) {
      if (visited.has(nextId)) continue;
      if (cur.depth + 1 > maxHops) {
        truncated = true;
        continue;
      }
      visited.add(nextId);
      const nextPath = [...cur.path, nextId];
      const node = byId.get(nextId) ?? { id: nextId, kind: "audience" as const, label: nextId };
      impacted.push({ node, depth: cur.depth + 1, path: nextPath });
      queue.push({ id: nextId, depth: cur.depth + 1, path: nextPath });
    }
  }

  return { rootId, maxHops, impacted, truncated };
}

/** Default Commerce + Connections SchemaGraph auto-seeded on single-node Postgres 18 install. */
export const DEFAULT_COMMERCE_SCHEMA_GRAPH: SchemaGraph = {
  parentModel: "customers",
  models: {
    customers: {
      name: "customers",
      kind: "parent",
      tableName: "cdp_profiles",
      primaryKey: "profile_id",
      columns: {
        profile_id: { name: "profile_id", valueType: "uuid", privacy: "approved" },
        country: { name: "country", valueType: "string", privacy: "approved" },
        locale: { name: "locale", valueType: "string", privacy: "approved" },
        preferred_language: { name: "preferred_language", valueType: "string", privacy: "sync_blocked", sensitivity: "internal", allowed_uses: ["segmentation", "personalization"] },
        language: { name: "language", valueType: "string", privacy: "sync_blocked", sensitivity: "internal", allowed_uses: ["segmentation", "personalization"] },
        timezone: { name: "timezone", valueType: "string", privacy: "approved" },
        tier: { name: "tier", valueType: "string", privacy: "approved" },
        ltv_minor: { name: "ltv_minor", valueType: "integer", privacy: "approved" },
        orders_count: { name: "orders_count", valueType: "integer", privacy: "approved" },
        email_hash: { name: "email_hash", valueType: "string", privacy: "sync_only" },
        phone_hash: { name: "phone_hash", valueType: "string", privacy: "sync_only" },
        first_name: { name: "first_name", valueType: "string", privacy: "sync_blocked", description: "Internal personalization only; never synced to ad platforms." },
        last_name: { name: "last_name", valueType: "string", privacy: "sync_blocked", description: "Internal personalization only; never synced to ad platforms." },
        child_name: { name: "child_name", valueType: "string", privacy: "sync_blocked", description: "Internal personalization only; never synced to ad platforms." },
        ssn_last4: { name: "ssn_last4", valueType: "string", privacy: "blocked" },
        raw_email: { name: "raw_email", valueType: "string", privacy: "redacted" },
      },
      relations: [
        { name: "orders", targetModel: "orders", foreignKey: "profile_id", parentKey: "profile_id", cardinality: "one_to_many" },
        { name: "events", targetModel: "events", foreignKey: "profile_id", parentKey: "profile_id", cardinality: "one_to_many" },
      ],
    },
    orders: {
      name: "orders",
      kind: "related",
      tableName: "commerce_orders",
      primaryKey: "order_id",
      columns: {
        order_id: { name: "order_id", valueType: "string", privacy: "approved" },
        profile_id: { name: "profile_id", valueType: "uuid", privacy: "approved" },
        total_minor: { name: "total_minor", valueType: "integer", privacy: "approved" },
        currency: { name: "currency", valueType: "string", privacy: "approved" },
        status: { name: "status", valueType: "string", privacy: "approved" },
        created_at: { name: "created_at", valueType: "timestamp", privacy: "approved" },
      },
    },
    events: {
      name: "events",
      kind: "event",
      tableName: "cdp_events",
      primaryKey: "event_id",
      columns: {
        event_id: { name: "event_id", valueType: "string", privacy: "approved" },
        profile_id: { name: "profile_id", valueType: "uuid", privacy: "approved" },
        event_name: { name: "event_name", valueType: "string", privacy: "approved" },
        effective_at: { name: "effective_at", valueType: "timestamp", privacy: "approved" },
        properties: { name: "properties", valueType: "jsonb", privacy: "approved" },
      },
    },
    catalog: {
      name: "catalog",
      kind: "general",
      tableName: "commerce_products",
      primaryKey: "product_id",
      isGeneralModel: true,
      columns: {
        product_id: { name: "product_id", valueType: "string", privacy: "approved" },
        title: { name: "title", valueType: "string", privacy: "approved" },
        price_minor: { name: "price_minor", valueType: "integer", privacy: "approved" },
      },
    },
  },
  traits: {
    ltv_90d_minor: { name: "ltv_90d_minor", valueType: "integer", privacy: "approved" },
    vip_score: { name: "vip_score", valueType: "integer", privacy: "approved" },
    orders_30d: { name: "orders_30d", valueType: "integer", privacy: "approved" },
    email_subscribed: { name: "email_subscribed", valueType: "boolean", privacy: "approved" },
    child_birthday_month: { name: "child_birthday_month", valueType: "string", privacy: "sync_blocked" },
  },
  eventProperties: {
    product_id: { name: "product_id", valueType: "string", privacy: "approved" },
    category: { name: "category", valueType: "string", privacy: "approved" },
    value_minor: { name: "value_minor", valueType: "integer", privacy: "approved" },
    currency: { name: "currency", valueType: "string", privacy: "approved" },
    coupon: { name: "coupon", valueType: "string", privacy: "approved" },
    child_name: { name: "child_name", valueType: "string", privacy: "sync_blocked" },
    raw_email: { name: "raw_email", valueType: "string", privacy: "redacted" },
  },
};
