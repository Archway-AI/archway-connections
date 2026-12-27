// Segment Tracking Plan + source/destination catalog export -> archway.connections.config.v1.
// Offline and deterministic. Secrets in the export are dropped and replaced by `$secretRef` placeholders.
import { z } from "zod";
import {
  addObservePlan, canonicalEventName, collectSecretPaths, compareCodePoints, directConfig, failure, isRecord,
  MigrationDraft, moneyFromIncumbentSetting, pick, propertyName, propertyRule, SEGMENT_RELAY_TARGETS, str,
  trackingPlanName,
} from "./types.ts";
import type {
  ArchwayDestinationType, CutoverTarget, MigrationImportOptions, MigrationImportResult, TrackingEventRules,
} from "./types.ts";

export type SegmentImportInput = MigrationImportOptions & {
  /** Segment Public API tracking plan with rules (`{ trackingPlan, rules }`, optionally under `data`). */
  readonly tracking_plan?: unknown;
  /** Segment Public API `{ sources, destinations }` export. */
  readonly catalog?: unknown;
  /** Region of the dedicated Segment relay source. Defaults to `us`. */
  readonly region?: "us" | "eu";
};

const SegmentRule = z.looseObject({
  type: z.string(),
  key: z.string().nullish(),
  jsonSchema: z.unknown().optional(),
});
const SegmentPlan = z.looseObject({
  name: z.string().optional(),
  trackingPlan: z.looseObject({ name: z.string().optional() }).optional(),
  rules: z.array(SegmentRule).default([]),
});
const SegmentSource = z.looseObject({
  id: z.string().optional(),
  name: z.string().min(1),
  enabled: z.boolean().optional(),
  slug: z.string().optional(),
  metadata: z.looseObject({ slug: z.string().optional(), name: z.string().optional() }).optional(),
});
const SegmentDestination = z.looseObject({
  id: z.string().optional(),
  name: z.string().min(1),
  enabled: z.boolean().optional(),
  sourceId: z.string().optional(),
  metadata: z.looseObject({ name: z.string().optional(), slug: z.string().optional() }).optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});
const SegmentCatalog = z.looseObject({
  sources: z.array(SegmentSource).default([]),
  destinations: z.array(SegmentDestination).default([]),
});

/** Segment catalog names (lower case) with a direct Archway adapter. */
const SEGMENT_DIRECT: Readonly<Record<string, Exclude<ArchwayDestinationType, "segment">>> = {
  "facebook conversions api (actions)": "meta",
  "facebook conversions api": "meta",
  "facebook pixel": "meta",
  "google analytics 4": "ga4",
  "google analytics 4 cloud": "ga4",
  "google analytics 4 web": "ga4",
  "google ads conversions": "google_ads",
  klaviyo: "klaviyo",
  "klaviyo (actions)": "klaviyo",
  hubspot: "hubspot",
  "hubspot cloud mode (actions)": "hubspot",
  posthog: "posthog",
  webhooks: "webhook",
  "webhooks (actions)": "webhook",
};

type SourceKind = "pixel" | "http" | "shopify" | "stripe" | "zendesk";

function segmentSourceKind(slug: string): SourceKind | null {
  const s = slug.toLowerCase();
  if (/javascript|analytics-?js|ios|swift|android|kotlin|react-native|flutter|xamarin/.test(s)) return "pixel";
  if (/^(?:node|nodejs|python|ruby|go|java|php|net|dotnet|clojure|rust|http|http-api|http-tracking-api|pixel-tracking-api)$/.test(s.replace(/[^a-z-]/g, ""))) return "http";
  if (s === "shopify" || s === "stripe" || s === "zendesk") return s;
  return null;
}

function unwrap(raw: unknown): unknown {
  return isRecord(raw) && isRecord(raw.data) ? raw.data : raw;
}

function issuesOf(error: z.ZodError, root: string) {
  return error.issues.map((i) => ({ path: [root, ...i.path].join("."), code: "invalid_export", message: i.message }));
}

function revenueField(settings: Record<string, unknown> | undefined, raw: Record<string, unknown>): string | undefined {
  const text = JSON.stringify([settings ?? {}, raw.subscriptions ?? raw.mappings ?? null]);
  if (text.includes("properties.total")) return "total";
  if (text.includes("properties.revenue")) return "revenue";
  return undefined;
}

function webhookUrl(settings: Record<string, unknown>): string | undefined {
  const hooks = Array.isArray(settings.hooks) ? settings.hooks : [];
  const first = hooks.find(isRecord);
  return (first && pick(first, "hook", "url")) ?? pick(settings, "url", "webhookUrl");
}

/** Builds the observe-only tracking plan from Segment TRACK, PAGE and SCREEN rules. */
function importPlan(draft: MigrationDraft, plan: z.output<typeof SegmentPlan>, hasServer: boolean): void {
  const events: TrackingEventRules = {};
  const rules = [...plan.rules].sort((a, b) => compareCodePoints(`${a.type}:${a.key ?? ""}`, `${b.type}:${b.key ?? ""}`));
  for (const rule of rules) {
    const type = rule.type.toUpperCase();
    const rawName = type === "TRACK" ? str(rule.key) : type === "PAGE" ? "page_view" : type === "SCREEN" ? "screen_view" : undefined;
    if (!rawName) {
      if (type !== "COMMON") draft.warnings.push(`Segment ${type} rules describe traits, not event properties; review them by hand.`);
      continue;
    }
    const name = canonicalEventName(rawName);
    if (!name) {
      draft.gaps.push({
        kind: "tracking_plan", incumbent_name: rawName, incumbent_type: type, reason: "invalid_event_name",
        recommendation: "manual_review", detail: "No valid Archway event name can be derived from this Segment event.",
      });
      continue;
    }
    draft.mapEvent(rawName, name);
    const schema = isRecord(rule.jsonSchema) && isRecord(rule.jsonSchema.properties) ? rule.jsonSchema.properties : {};
    const props = isRecord(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(props.required) ? props.required.filter((r): r is string => typeof r === "string") : []);
    const properties: TrackingEventRules[string]["properties"] = {};
    for (const [rawProp, def] of Object.entries(isRecord(props.properties) ? props.properties : {}).sort(([a], [b]) => compareCodePoints(a, b))) {
      const prop = propertyName(rawProp);
      if (!prop) {
        draft.warnings.push(`Segment property "${rawProp}" on "${rawName}" has no valid tracking-plan name and was left out.`);
        continue;
      }
      properties[prop] ??= propertyRule(def, required.has(rawProp));
    }
    const targets = name === "purchase_observed" && hasServer ? [name, "purchase"] : [name];
    for (const target of targets) {
      if (events[target]) draft.warnings.push(`Segment events "${rawName}" and another rule both map to "${target}"; the first rule wins.`);
      else events[target] = { strip_unknown_properties: false, properties };
    }
  }
  const planName = plan.trackingPlan?.name ?? plan.name;
  addObservePlan(draft, trackingPlanName(planName, "Segment migration"), events);
}

/**
 * Imports a Segment Tracking Plan and source/destination catalog. Every destination is created disabled and in
 * test mode. Destinations Segment can still serve go through one temporary `segment` relay per source, so the
 * switch to the direct adapter later is a `segment-handoff` with rollback.
 */
export function importSegmentPlan(input: SegmentImportInput): MigrationImportResult {
  if (input.tracking_plan === undefined && input.catalog === undefined) {
    return failure("segment", "input", "Supply tracking_plan, catalog, or both.");
  }
  const plan = input.tracking_plan === undefined ? undefined : SegmentPlan.safeParse(unwrap(input.tracking_plan));
  if (plan && !plan.success) return { ok: false, incumbent: "segment", issues: issuesOf(plan.error, "tracking_plan") };
  const catalog = SegmentCatalog.safeParse(unwrap(input.catalog ?? {}));
  if (!catalog.success) return { ok: false, incumbent: "segment", issues: issuesOf(catalog.error, "catalog") };

  const draft = new MigrationDraft("segment", input);
  draft.strippedSecrets.push(...collectSecretPaths(input.tracking_plan, "tracking_plan"), ...collectSecretPaths(input.catalog, "catalog"));
  const region = input.region ?? "us";

  const sourceById = new Map<string, string>();
  let hasServer = false;
  const sources = [...catalog.data.sources].sort((a, b) => compareCodePoints(`${a.name}\u0000${a.id ?? ""}`, `${b.name}\u0000${b.id ?? ""}`));
  for (const source of sources) {
    const slug = source.metadata?.slug ?? source.slug ?? "";
    const kind = segmentSourceKind(slug);
    if (!kind) {
      draft.gaps.push({
        kind: "source", incumbent_name: source.name, incumbent_type: slug || "unknown", reason: "unsupported_source",
        recommendation: "keep_incumbent", detail: "Archway has no collector for this Segment source type. Keep it on Segment.",
      });
      continue;
    }
    hasServer ||= kind === "http";
    const name = draft.addSource(kind, source.name);
    if (source.id) sourceById.set(source.id, name);
  }
  const onlySource = draft.sources.length === 1 ? draft.sources[0]!.name : undefined;

  type Pending = Omit<CutoverTarget, "relay_destination"> & { readonly source?: string };
  const pending: Pending[] = [];
  const relays = new Map<string, Map<string, string>>();
  const destinations = [...catalog.data.destinations].sort((a, b) => compareCodePoints(`${a.name}\u0000${a.id ?? ""}`, `${b.name}\u0000${b.id ?? ""}`));
  for (const dest of destinations) {
    if (dest.enabled === false) {
      draft.warnings.push(`Segment destination "${dest.name}" is disabled in Segment and was not imported.`);
      continue;
    }
    const vendor = dest.metadata?.name ?? dest.name;
    const sourceName = (dest.sourceId && sourceById.get(dest.sourceId)) || onlySource;
    const type = SEGMENT_DIRECT[vendor.toLowerCase()];
    const settings = dest.settings ?? {};

    let archwayName: string | null = null;
    if (type) {
      const built = directConfig(type, {
        pixelId: pick(settings, "pixelId", "pixel_id", "datasetId"),
        measurementId: pick(settings, "measurementId", "measurement_id", "measurementID"),
        customerId: pick(settings, "customerId", "customer_id"),
        host: pick(settings, "apiHost", "host"),
        url: webhookUrl(settings),
      });
      if ("config" in built) {
        const { money, basis } = moneyFromIncumbentSetting(revenueField(dest.settings, dest));
        archwayName = draft.addDestination({
          name: dest.name, type, config: built.config, sourceNames: sourceName ? [sourceName] : [], money, moneyBasis: basis,
        });
        if (type === "google_ads") {
          draft.checklist.push({
            id: `conversion_actions:${archwayName}`,
            title: `Map conversion actions for "${archwayName}"`,
            detail: "Google Ads skips events without a conversionActions entry. Add the purchase conversion action ID.",
          });
        }
      } else {
        draft.gaps.push({
          kind: "destination", incumbent_name: dest.name, incumbent_type: vendor, reason: `missing_setting:${built.missing}`,
          recommendation: "manual_review", detail: `The export has no usable ${built.missing}. Add it, then import again.`,
        });
      }
    }

    let relayTarget: string | null = null;
    if (Object.hasOwn(SEGMENT_RELAY_TARGETS, vendor) && sourceName) {
      const targets = relays.get(sourceName) ?? new Map<string, string>();
      const vendorKey = SEGMENT_RELAY_TARGETS[vendor]!;
      if (targets.has(vendorKey)) {
        draft.gaps.push({
          kind: "destination", incumbent_name: dest.name, incumbent_type: vendor, reason: "duplicate_relay_vendor",
          recommendation: "manual_review", segment_target: vendor,
          detail: `A relay carries one integration per vendor. "${targets.get(vendorKey)}" already covers this vendor on "${sourceName}".`,
        });
      } else {
        targets.set(vendorKey, vendor);
        relays.set(sourceName, targets);
        relayTarget = vendor;
      }
    }

    const mode = archwayName ? (relayTarget ? "segment_handoff" : "direct_enable") : relayTarget ? "relay_only" : "keep_incumbent";
    if (!type && relayTarget) {
      draft.gaps.push({
        kind: "destination", incumbent_name: dest.name, incumbent_type: vendor, reason: "no_direct_adapter",
        recommendation: "segment_relay", segment_target: relayTarget,
        detail: "Archway has no direct adapter. Forward it through the temporary Segment relay.",
      });
    } else if (!type) {
      draft.gaps.push({
        kind: "destination", incumbent_name: dest.name, incumbent_type: vendor, reason: "no_direct_adapter",
        recommendation: "keep_incumbent",
        detail: "Neither a direct adapter nor the Segment relay can carry it. Keep it on Segment.",
      });
    }
    pending.push({
      incumbent_destination: dest.name, mode, archway_destination: archwayName, archway_type: type ?? null,
      segment_target: relayTarget, ...(sourceName ? { source: sourceName } : {}),
    });
  }

  const relayBySource = new Map<string, string>();
  for (const [sourceName, targets] of [...relays].sort(([a], [b]) => compareCodePoints(a, b))) {
    const relayName = draft.addDestination({
      name: `Segment relay ${sourceName}`, type: "segment",
      config: { region, targets: [...targets.values()].sort(compareCodePoints) }, sourceNames: [sourceName],
    });
    relayBySource.set(sourceName, relayName);
    draft.checklist.push({
      id: `relay_source:${relayName}`,
      title: `Create a dedicated Segment source in region ${region} for "${relayName}"`,
      detail: "Use a new Segment source with only the relay targets enabled. Its write key goes in the env var listed in required_secrets.",
    });
  }
  for (const { source, ...target } of pending) {
    const relay = target.segment_target && source ? relayBySource.get(source) ?? null : null;
    draft.cutover.push({ ...target, relay_destination: relay });
  }

  if (plan?.success) importPlan(draft, plan.data, hasServer);
  return draft.finish();
}
