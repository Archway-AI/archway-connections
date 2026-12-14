// Declarative Action Kit & machine-readable Destination Manifests (clean-room Apache-2.0).
// One Zod-typed action definition drives:
//   - runtime mapping, subscription filter matching, and batch delivery via standard DestinationAdapter;
//   - JSON Schema catalog manifests for Admin API, CLI, MCP servers, and Base Layer Decision Cards;
//   - live `dynamicFields` resolvers (e.g. fetching Slack channels or Klaviyo lists with CredentialSource).
import { effectiveScope, satisfies } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentCategory } from "@archwayai/connections-spec";
import { z } from "zod";
import { evaluateFilter, parseFilterExpression } from "./filter.ts";
import type { FilterNode } from "./filter.ts";
import type { AdapterLimits, DeliveryError, DestinationAdapter, ErrorClass, MapContext, MappedItem, MapResult, SendContext, SendResult } from "./types.ts";

export type DynamicFieldChoice = { label: string; value: string; description?: string };
export type DynamicFieldContext<C> = {
  config: C;
  credentials: Record<string, string>;
  fetch: typeof fetch;
  signal?: AbortSignal;
};
export type DynamicFieldResolver<C> = (ctx: DynamicFieldContext<C>) => Promise<DynamicFieldChoice[]>;

export type ActionMappedItem<P> = {
  eventId: string;
  payload: P;
  matchInputs: string[];
  vendorEventName: string;
};

export type ActionMapResult<P> =
  | { kind: "item"; payload: P; matchInputs: string[]; vendorEventName: string }
  | { kind: "skip"; reason: string };

export interface ActionDefinition<C = Record<string, unknown>, P = unknown> {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  /** Optional action-level consent category (must be equal or stricter than the destination's category). */
  readonly category?: ConsentCategory;
  /** Default subscription filter DSL expression (e.g. `event_name == "purchase"`). */
  readonly defaultTrigger?: string;
  /** Zod schema for the mapped payload this action sends. Automatically emitted as JSON Schema in manifests. */
  readonly fieldsSchema: z.ZodType<P>;
  /** Live lookup resolvers for UI/CLI/MCP choice fields (e.g. list IDs, channels, pixels). */
  readonly dynamicFields?: Record<string, DynamicFieldResolver<C>>;
  /**
   * Whether retried delivery after an ambiguous failure is safe without vendor double-counting.
   * Defaults to `true`. Set `false` (or a predicate) for actions without a vendor deduplication key.
   */
  readonly idempotent?: boolean | ((item: ActionMappedItem<P>) => boolean);
  /**
   * When `true`, each mapped item gets its own `groupKey` (`<actionKey>:<eventId>`) so the worker
   * dispatches one item per `send()` call and enforces per-request rate limiting.
   */
  readonly singleRequestPerItem?: boolean;
  map(event: ArchwayEvent, ctx: MapContext<C>): ActionMapResult<P>;
  perform(items: ActionMappedItem<P>[], ctx: SendContext<C>): Promise<SendResult>;
}

export type ActionManifest = {
  key: string;
  name: string;
  description: string;
  category?: ConsentCategory;
  default_trigger?: string;
  fields_schema: Record<string, unknown>;
  dynamic_fields: string[];
};

export type DestinationManifest = {
  type: string;
  label: string;
  category: ConsentCategory;
  limits: AdapterLimits;
  ordering?: "person";
  credential_keys: readonly string[];
  config_schema: Record<string, unknown>;
  actions: ActionManifest[];
};

export interface ActionDestinationDefinition<C = Record<string, unknown>> {
  readonly type: string;
  readonly label: string;
  readonly category: ConsentCategory;
  readonly limits: AdapterLimits;
  readonly credentialKeys: readonly string[];
  readonly configSchema: z.ZodType<C>;
  readonly ordering?: "person";
  configProblem?(config: C): string | undefined;
  /** Ordered map of action key -> ActionDefinition. First matching action handles the event. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly actions: Record<string, ActionDefinition<C, any>>;
  classify(error: DeliveryError): ErrorClass;
}

export interface ActionDestinationAdapter<C = Record<string, unknown>> extends DestinationAdapter<C> {
  readonly actions: ActionManifest[];
  resolveDynamicField?(actionKey: string, fieldKey: string, ctx: DynamicFieldContext<C>): Promise<DynamicFieldChoice[]>;
}

type ActionEnvelope = { actionKey: string; payload: unknown };

/**
 * Compiles a declarative multi-action destination definition into a standard `DestinationAdapter`
 * with built-in subscription trigger filtering, per-action grouping, JSON Schema manifests, and `dynamicFields`.
 */
export function defineActionDestination<C>(def: ActionDestinationDefinition<C>): ActionDestinationAdapter<C> {
  const entries = Object.entries(def.actions);
  const compiled = entries.map(([key, action]) => ({
    key,
    action,
    trigger: action.defaultTrigger ? parseFilterExpression(action.defaultTrigger) : undefined,
  }));

  const manifests: ActionManifest[] = compiled.map(({ key, action }) => ({
    key,
    name: action.name,
    description: action.description,
    ...(action.category ? { category: action.category } : {}),
    ...(action.defaultTrigger ? { default_trigger: action.defaultTrigger } : {}),
    fields_schema: z.toJSONSchema(action.fieldsSchema, { unrepresentable: "any" }) as Record<string, unknown>,
    dynamic_fields: Object.keys(action.dynamicFields ?? {}),
  }));

  return {
    type: def.type,
    label: def.label,
    category: def.category,
    limits: def.limits,
    credentialKeys: def.credentialKeys,
    configSchema: def.configSchema,
    ordering: def.ordering,
    configProblem: def.configProblem,
    actions: manifests,

    map(event: ArchwayEvent, ctx: MapContext<C>): MapResult {
      let lastSkipReason: string | undefined;
      const scope = effectiveScope(event.consent);
      for (const { key, action, trigger } of compiled) {
        if (trigger && !evaluateFilter(trigger, event)) continue;
        if (action.category && !satisfies(scope, action.category)) {
          lastSkipReason = `action ${key} requires ${action.category} consent (event scope is ${scope})`;
          continue;
        }
        const mapped = action.map(event, ctx);
        if (mapped.kind === "skip") {
          lastSkipReason = mapped.reason;
          continue;
        }
        const checked = action.fieldsSchema.safeParse(mapped.payload);
        if (!checked.success) {
          lastSkipReason = `action ${key} payload invalid: ${checked.error.issues[0]?.message ?? "schema error"}`;
          continue;
        }
        const envelope: ActionEnvelope = { actionKey: key, payload: checked.data };
        return { kind: "item", vendorEventName: mapped.vendorEventName, matchInputs: mapped.matchInputs, item: envelope };
      }
      return { kind: "skip", reason: lastSkipReason ?? `no action matched ${event.event_name}` };
    },

    idempotent(item: MappedItem): boolean {
      const env = item.item as ActionEnvelope;
      const action = Object.hasOwn(def.actions, env.actionKey) ? def.actions[env.actionKey] : undefined;
      if (!action || action.idempotent === undefined) return true;
      if (typeof action.idempotent === "boolean") return action.idempotent;
      return action.idempotent({
        eventId: item.eventId,
        payload: env.payload,
        matchInputs: item.matchInputs,
        vendorEventName: item.vendorEventName,
      });
    },

    groupKey(item: MappedItem): string {
      const env = item.item as ActionEnvelope;
      const action = Object.hasOwn(def.actions, env.actionKey) ? def.actions[env.actionKey] : undefined;
      return action?.singleRequestPerItem ? `${env.actionKey}:${item.eventId}` : env.actionKey;
    },

    async send(items: MappedItem[], ctx: SendContext<C>): Promise<SendResult> {
      if (items.length === 0) return { http: [], outcomes: [] };
      const groups = new Map<string, { index: number; item: ActionMappedItem<unknown> }[]>();
      for (const [index, i] of items.entries()) {
        const env = i.item as ActionEnvelope;
        const list = groups.get(env.actionKey) ?? [];
        list.push({ index, item: { eventId: i.eventId, payload: env.payload, matchInputs: i.matchInputs, vendorEventName: i.vendorEventName } });
        groups.set(env.actionKey, list);
      }
      const http: SendResult["http"] = [];
      const outcomes: SendResult["outcomes"] = new Array(items.length);
      let dryRun = true;
      for (const [key, list] of groups.entries()) {
        const action = Object.hasOwn(def.actions, key) ? def.actions[key] : undefined;
        if (!action) {
          dryRun = false;
          for (const entry of list) outcomes[entry.index] = { ok: false, error: { message: `unknown action ${key}`, code: "unknown_action" } };
          continue;
        }
        const res = await action.perform(list.map((e) => e.item), ctx);
        http.push(...res.http);
        if (!res.dryRun) dryRun = false;
        for (const [i, entry] of list.entries()) {
          outcomes[entry.index] = res.outcomes[i] ?? { ok: false, error: { message: `action ${key} returned missing outcome` } };
        }
      }
      return { http, outcomes, ...(dryRun ? { dryRun: true } : {}) };
    },

    classify: def.classify,

    async resolveDynamicField(actionKey: string, fieldKey: string, ctx: DynamicFieldContext<C>): Promise<DynamicFieldChoice[]> {
      if (!Object.hasOwn(def.actions, actionKey)) {
        throw new Error(`unknown dynamic field ${actionKey}.${fieldKey} for destination ${def.type}`);
      }
      const dynamicFields = def.actions[actionKey]?.dynamicFields;
      if (!dynamicFields || !Object.hasOwn(dynamicFields, fieldKey)) {
        throw new Error(`unknown dynamic field ${actionKey}.${fieldKey} for destination ${def.type}`);
      }
      const resolver = dynamicFields[fieldKey];
      if (typeof resolver !== "function") {
        throw new Error(`unknown dynamic field ${actionKey}.${fieldKey} for destination ${def.type}`);
      }
      return resolver(ctx);
    },
  };
}

/** Returns a standardized, machine-readable manifest for any DestinationAdapter (drives API catalog, CLI, MCP, and Decision Cards). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function describeAdapter(adapter: DestinationAdapter<any> & { actions?: ActionManifest[] }): DestinationManifest {
  return {
    type: adapter.type,
    label: adapter.label,
    category: adapter.category,
    limits: adapter.limits,
    ...(adapter.ordering ? { ordering: adapter.ordering } : {}),
    credential_keys: adapter.credentialKeys,
    config_schema: z.toJSONSchema(adapter.configSchema, { unrepresentable: "any" }) as Record<string, unknown>,
    actions: adapter.actions ?? [],
  };
}

export type { FilterNode };
