"use client";

import { brokenRuleLabel, eventLabel, ruleOutcomeLabel } from "../../../../../packages/studio/src/model/operator-labels.ts";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { MoreActions } from "../../components/MoreActions.tsx";
import { PageActions } from "@archwayai/ui/frame";
import { FilterPopover } from "../../components/InventoryControls.tsx";

import { useRouter, useSearchParams } from "next/navigation";
import {
  CheckCircle2,
  Trash2,
  Search,

} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Checkbox,
  DataTable,
  Disclosure,
  Dialog,
  DialogFooter,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Label,
  SelectField,
  RadioGroup,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type BadgeTone,
} from "@archwayai/ui/ui";
import { DraftGuard, type DraftRef } from "../../components/DraftGuard.tsx";
import { StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import { MAX_TRACKING_PLAN_PER_MINUTE, parseTrackingPlanRateLimit } from "../../lib/studio-ui-helpers.ts";
import { StudioApiError } from "../../lib/studio-client.ts";
import {
  formatCalendarDate,
  formatCount,
  formatRelativeTime,
  formatTimestamp,
  humanizeSourceName,
} from "../../lib/format.ts";
import type {
  EventRecord,
  SchemasResponse,
  TrackingPlanPutPayload,
  TrackingPlanRecord,
  TrackingPlanRules,
  TrackingPropertyRule,
  TrackingViolationRecord,
} from "../../lib/types.ts";

/* ── Tabs ── */

const SCHEMA_TABS = ["catalog", "plans", "violations", "rejections", "erasures"] as const;
type SchemasTab = (typeof SCHEMA_TABS)[number];

function parseTab(value: string | null): SchemasTab {
  return SCHEMA_TABS.find((t) => t === value) ?? "catalog";
}

/* ── Event catalog ── */

type CoverageStatus = "covered" | "unlisted" | "violating";

const COVERAGE_META: Readonly<Record<CoverageStatus, { readonly label: string; readonly tone: BadgeTone }>> = {
  covered: { label: "Has a rule", tone: "ok" },
  unlisted: { label: "No rule", tone: "neutral" },
  violating: { label: "Breaks a rule", tone: "warn" },
};

type ObservedType = "string" | "number" | "boolean" | "object" | "array" | "null";

interface CatalogRow {
  readonly name: string;
  readonly count: number;
  readonly sourceIds: readonly string[];
  readonly properties: ReadonlyArray<{ readonly key: string; readonly types: readonly ObservedType[] }>;
  readonly lastSeen: string;
  readonly status: CoverageStatus;
  readonly coveringPlan: TrackingPlanRecord | null;
}

function observedTypeOf(value: unknown): ObservedType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  if (t === "string" || t === "number" || t === "boolean") return t;
  return "object";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function enforcedPlans(plans: readonly TrackingPlanRecord[]): readonly TrackingPlanRecord[] {
  return plans.filter((p) => p.status === "active");
}

function buildCatalog(
  events: readonly EventRecord[],
  plans: readonly TrackingPlanRecord[],
  violations: readonly TrackingViolationRecord[],
  sources: ReadonlyMap<string, string>,
): readonly CatalogRow[] {
  const groups = new Map<
    string,
    { count: number; sources: Set<string>; props: Map<string, Set<ObservedType>>; lastSeen: string }
  >();
  for (const ev of events) {
    let g = groups.get(ev.event_name);
    if (!g) {
      g = { count: 0, sources: new Set(), props: new Map(), lastSeen: ev.received_at };
      groups.set(ev.event_name, g);
    }
    g.count += 1;
    g.sources.add(ev.source_id);
    if (Date.parse(ev.received_at) > Date.parse(g.lastSeen)) g.lastSeen = ev.received_at;
    const props = ev.payload["properties"];
    if (isPlainObject(props)) {
      for (const [key, value] of Object.entries(props)) {
        let types = g.props.get(key);
        if (!types) {
          types = new Set();
          g.props.set(key, types);
        }
        types.add(observedTypeOf(value));
      }
    }
  }
  const violating = new Set(violations.filter((v) => !v.resolved_at).map((v) => v.event_name));
  const live = enforcedPlans(plans);
  return [...groups.entries()]
    .map(([name, g]) => {
      const coveringPlan = live.find(({ rules }) => [...g.sources].every((id) => {
        const binding = rules.sources?.find((entry) => entry.name === sources.get(id));
        const contract = binding ? rules.versions?.[binding.version] : rules;
        return Object.hasOwn(contract?.events ?? {}, name);
      })) ?? null;
      const status: CoverageStatus = violating.has(name)
        ? "violating"
        : coveringPlan
          ? "covered"
          : "unlisted";
      return {
        name,
        count: g.count,
        sourceIds: [...g.sources],
        properties: [...g.props.entries()]
          .map(([key, types]) => ({ key, types: [...types].sort() }))
          .sort((a, b) => a.key.localeCompare(b.key)),
        lastSeen: g.lastSeen,
        status,
        coveringPlan,
      };
    })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/* ── Tracking plan draft model ── */

const PROPERTY_TYPES = ["any", "string", "number", "integer", "boolean", "null"] as const;
type PropertyType = (typeof PROPERTY_TYPES)[number];
type RuleType = Exclude<PropertyType, "any">;
type EnumValue = string | number | boolean | null;

const PLAN_STATUSES = ["active", "draft", "disabled"] as const;
const ENFORCEMENT_MODES = ["observe", "quarantine", "drop"] as const;
const ENFORCEMENT_LABELS = {
  observe: "Keep it and note it",
  quarantine: "Hold it for review",
  drop: "Drop it",
} as const;

const PROPERTY_LABELS: Readonly<Record<PropertyType, string>> = {
  any: "Any kind", string: "Text", number: "Number", integer: "Whole number",
  boolean: "Yes or no", null: "Empty",
};

const PLAN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;
const EVENT_NAME_RE = /^[a-z][a-z0-9_]*$/;
const PROPERTY_NAME_RE = /^[a-z_][a-z0-9_]{0,63}$/i;
const MAX_EVENT_RULES = 100;
const MAX_PROPERTY_RULES = 50;
const MAX_ENUM_VALUES = 20;

interface PropertyDraft {
  readonly id: string;
  readonly name: string;
  readonly type: PropertyType;
  readonly required: boolean;
  readonly enumText: string;
}

interface EventRuleDraft {
  readonly id: string;
  readonly name: string;
  readonly stripUnknown: boolean;
  readonly maxPerMinute: string;
  readonly properties: readonly PropertyDraft[];
}

interface PlanDraft {
  readonly rawRules?: Readonly<Record<string, unknown>>;
  readonly name: string;
  readonly status: TrackingPlanPutPayload["status"];
  readonly enforcement: TrackingPlanPutPayload["enforcement_mode"];
  readonly allowUnlisted: boolean;
  readonly events: readonly EventRuleDraft[];
}

let draftIdSeq = 0;
function nextDraftId(): string {
  draftIdSeq += 1;
  return `d${draftIdSeq}`;
}

function emptyPlanDraft(): PlanDraft {
  return { name: "", status: "draft", enforcement: "observe", allowUnlisted: true, events: [] };
}

function pickOne<T extends string>(options: readonly T[], value: unknown, fallback: T): T {
  return options.find((o) => o === value) ?? fallback;
}

function formatEnum(values: readonly EnumValue[]): string {
  return values.map((v) => (v === null ? "null" : String(v))).join(", ");
}

/** Lenient read of stored or hand-edited rules into editable drafts. */
function rulesToEventDrafts(rules: unknown): {
  readonly allowUnlisted: boolean;
  readonly events: readonly EventRuleDraft[];
} {
  const rec = isPlainObject(rules) ? rules : {};
  const events = isPlainObject(rec["events"]) ? rec["events"] : {};
  return {
    allowUnlisted: rec["allow_unlisted_events"] !== false,
    events: Object.entries(events).map(([name, raw]) => {
      const rule = isPlainObject(raw) ? raw : {};
      const props = isPlainObject(rule["properties"]) ? rule["properties"] : {};
      const max = rule["max_per_minute"];
      return {
        id: nextDraftId(),
        name,
        stripUnknown: rule["strip_unknown_properties"] === true,
        maxPerMinute: typeof max === "number" ? String(max) : "",
        properties: Object.entries(props).map(([propName, rawProp]) => {
          const prop = isPlainObject(rawProp) ? rawProp : {};
          const enumValues = Array.isArray(prop["enum"]) ? (prop["enum"] as EnumValue[]) : [];
          return {
            id: nextDraftId(),
            name: propName,
            type: pickOne(PROPERTY_TYPES, prop["type"], "any"),
            required: prop["required"] === true,
            enumText: formatEnum(enumValues),
          };
        }),
      };
    }),
  };
}

// A visual edit must never silently narrow a versioned contract.
function needsRawEditor(rules: Record<string, unknown>): boolean {
  if (Object.keys(rules).some((key) => !["events", "allow_unlisted_events"].includes(key))) return true;
  if (!isPlainObject(rules.events)) return true;
  return Object.values(rules.events).some((event) => {
    if (!isPlainObject(event) || Object.keys(event).some((key) => !["properties", "max_per_minute", "strip_unknown_properties"].includes(key))) return true;
    if (event.properties === undefined) return false;
    if (!isPlainObject(event.properties)) return true;
    return Object.values(event.properties).some((p) =>
      !isPlainObject(p) || Object.keys(p).some((key) => !["type", "required", "enum"].includes(key)) ||
      (Array.isArray(p.enum) && p.enum.some((v) => typeof v === "string" && (
        !v || v.includes(",") || v.trim() !== v || (!p.type && parseEnumValue(v, "any") !== v)
      ))));
  });
}

function planToDraft(plan: TrackingPlanRecord): PlanDraft {
  const { allowUnlisted, events } = rulesToEventDrafts(plan.rules);
  return {
    ...(needsRawEditor(plan.rules) ? { rawRules: plan.rules } : {}),
    name: plan.name,
    status: pickOne(PLAN_STATUSES, plan.status, "draft"),
    enforcement: pickOne(ENFORCEMENT_MODES, plan.enforcement_mode, "observe"),
    allowUnlisted,
    events,
  };
}

function inferredRuleType(types: readonly ObservedType[]): PropertyType {
  const [only, ...rest] = types;
  if (rest.length > 0 || !only) return "any";
  return only === "object" || only === "array" ? "any" : only;
}

function parseEnumValue(token: string, type: PropertyType): EnumValue | { readonly error: string } {
  switch (type) {
    case "string":
      return token;
    case "number": {
      const n = Number(token);
      return Number.isFinite(n) ? n : { error: `"${token}" is not a number` };
    }
    case "integer": {
      const n = Number(token);
      return Number.isSafeInteger(n) ? n : { error: `"${token}" is not an integer` };
    }
    case "boolean":
      if (token === "true") return true;
      if (token === "false") return false;
      return { error: `"${token}" is not true or false` };
    case "null":
      return token === "null" ? null : { error: `"${token}" is not null` };
    case "any": {
      if (token === "true") return true;
      if (token === "false") return false;
      if (token === "null") return null;
      const n = Number(token);
      return token !== "" && Number.isFinite(n) ? n : token;
    }
  }
}

type DraftResult =
  | { readonly ok: true; readonly payload: TrackingPlanPutPayload }
  | { readonly ok: false; readonly error: string };

/** Mirrors the server's tracking plan schema so a rejection names the exact field. */
function draftToPayload(draft: PlanDraft): DraftResult {
  const name = draft.name.trim();
  if (!name) return { ok: false, error: "Plan name is required." };
  if (name.length > 80) return { ok: false, error: "Plan name must be 80 characters or fewer." };
  if (!PLAN_NAME_RE.test(name)) {
    return {
      ok: false,
      error: "Plan name must start with a letter or digit and use only letters, digits, spaces, _ . or -.",
    };
  }
  if (draft.events.length > MAX_EVENT_RULES) {
    return { ok: false, error: `A plan can hold at most ${MAX_EVENT_RULES} event rules.` };
  }
  const events: Record<string, TrackingPlanRules["events"][string]> = {};
  for (const ev of draft.events) {
    const evName = ev.name.trim();
    if (!evName) return { ok: false, error: "Every event rule needs an event name." };
    if (evName.length > 128 || !EVENT_NAME_RE.test(evName) || Object.hasOwn(Object.prototype, evName)) {
      return {
        ok: false,
        error: `Event "${evName}": use a canonical name (lowercase letters, digits and _, starting with a letter).`,
      };
    }
    if (Object.hasOwn(events, evName)) return { ok: false, error: `Event "${evName}" is listed twice.` };
    const parsedRate = parseTrackingPlanRateLimit(ev.maxPerMinute);
    if (!parsedRate.ok) {
      return { ok: false, error: `Event "${evName}": ${parsedRate.error}.` };
    }
    const maxPerMinute = parsedRate.value;
    if (ev.properties.length > MAX_PROPERTY_RULES) {
      return { ok: false, error: `Event "${evName}": at most ${MAX_PROPERTY_RULES} property rules.` };
    }
    const properties: Record<string, TrackingPropertyRule> = {};
    for (const prop of ev.properties) {
      const propName = prop.name.trim();
      const where = `Event "${evName}", property "${propName}"`;
      if (!PROPERTY_NAME_RE.test(propName) || Object.hasOwn(Object.prototype, propName)) {
        return {
          ok: false,
          error: `Event "${evName}": property name "${propName}" must start with a letter or _ and use letters, digits or _ (max 64).`,
        };
      }
      if (Object.hasOwn(properties, propName)) return { ok: false, error: `${where} is listed twice.` };
      const tokens = prop.enumText
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0);
      if (tokens.length > MAX_ENUM_VALUES) {
        return { ok: false, error: `${where}: at most ${MAX_ENUM_VALUES} enum values.` };
      }
      const enumValues: EnumValue[] = [];
      for (const token of tokens) {
        const parsed = parseEnumValue(token, prop.type);
        if (isPlainObject(parsed)) return { ok: false, error: `${where}: ${parsed.error}.` };
        if (typeof parsed === "string" && parsed.length > 128) {
          return { ok: false, error: `${where}: enum values must be 128 characters or fewer.` };
        }
        enumValues.push(parsed);
      }
      properties[propName] = {
        ...(prop.type !== "any" ? { type: prop.type satisfies RuleType } : {}),
        required: prop.required,
        ...(enumValues.length > 0 ? { enum: enumValues } : {}),
      };
    }
    events[evName] = {
      ...(maxPerMinute !== undefined ? { max_per_minute: maxPerMinute } : {}),
      strip_unknown_properties: ev.stripUnknown,
      properties,
    };
  }
  return {
    ok: true,
    payload: {
      name,
      status: draft.status,
      enforcement_mode: draft.enforcement,
      rules: { allow_unlisted_events: draft.allowUnlisted, events },
    },
  };
}

/** Best-effort rules JSON for the raw tab, even while the visual form is incomplete. */
function draftToLooseRules(draft: PlanDraft): unknown {
  const checked = draftToPayload(draft);
  if (checked.ok) return checked.payload.rules;
  return {
    allow_unlisted_events: draft.allowUnlisted,
    events: Object.fromEntries(
      draft.events.map((ev) => [
        ev.name.trim(),
        {
          ...(ev.maxPerMinute.trim() ? { max_per_minute: Number(ev.maxPerMinute) } : {}),
          strip_unknown_properties: ev.stripUnknown,
          properties: Object.fromEntries(
            ev.properties.map((p) => [
              p.name.trim(),
              {
                ...(p.type !== "any" ? { type: p.type } : {}),
                required: p.required,
                ...(p.enumText.trim()
                  ? { enum: p.enumText.split(",").map((t) => t.trim()).filter(Boolean) }
                  : {}),
              },
            ]),
          ),
        },
      ]),
    ),
  };
}

function describeSaveError(err: unknown): string {
  if (err instanceof StudioApiError) {
    if (err.status === 403) return "Your console role cannot change tracking plans.";
    if (err.code === "tracking_plan_version_conflict") return "Published rules are immutable. Add a new version and update its source binding.";
    if (err.code === "invalid_tracking_plan") {
      return "The server rejected this tracking plan. Check event names, property rules, and enum values.";
    }
    if (err.code === "tracking_plan_limit") {
      return "This workspace has reached its tracking plan limit. Disable or reuse an existing plan.";
    }
    return err.message === err.code ? `Save failed (${err.code}).` : err.message;
  }
  return err instanceof Error ? err.message : "Save failed.";
}

/* ── Page ── */

interface EditorSeed {
  readonly draft: PlanDraft;
  readonly isNew: boolean;
}

const textareaClass =
  "min-h-20 w-full rounded-ds-sm border border-ds-line bg-ds-card p-3 text-sm leading-relaxed text-ds-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ds-accent";

function SchemasInner() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { fetchJson, mutateJson, canWrite, refreshOverview, overview } = useStudio();
  const [activeTab, setActiveTab] = useState<string>(parseTab(searchParams.get("tab")));
  const [data, setData] = useState<SchemasResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [events, setEvents] = useState<readonly EventRecord[]>([]);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const eventQuery = searchParams.get("event") ?? "";
  const [catalogSource, setCatalogSource] = useState("all");
  const [catalogSearch, setCatalogSearch] = useState(eventQuery);
  const [catalogStatus, setCatalogStatus] = useState<"all" | CoverageStatus>("all");
  const edit = searchParams.get("edit");
  const ruleName = searchParams.get("rule");
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setActiveTab(parseTab(searchParams.get("tab")));
  }, [searchParams]);
  useEffect(() => setCatalogSearch(eventQuery), [eventQuery]);

  const loadSchemas = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJson<SchemasResponse>("/api/studio/schemas");
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load governance data.");
    } finally {
      setLoading(false);
    }
  }, [fetchJson]);

  const loadEvents = useCallback(async () => {
    setEventsLoading(true);
    setEventsError(null);
    try {
      const res = await fetchJson<readonly EventRecord[]>("/api/studio/events?limit=200");
      setEvents(Array.isArray(res) ? res : []);
    } catch (err) {
      setEventsError(err instanceof Error ? err.message : "Failed to load observed events.");
    } finally {
      setEventsLoading(false);
    }
  }, [fetchJson]);

  useEffect(() => {
    void loadSchemas();
    void loadEvents();
  }, [loadSchemas, loadEvents]);

  const plans = data?.tracking_plans ?? [];
  const [limit, setLimit] = useState(6);
  const violations = data?.violations ?? [];
  const [showOpen, setShowOpen] = useState(true);
  const quarantine = error || loading ? null : data?.quarantine;
  const reviewing = showOpen && quarantine !== null && quarantine !== undefined && quarantine.open_events > 0;
  const rows = reviewing ? quarantine.violations : violations;

  const sourceNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const src of overview?.sources_summary ?? []) {
      map.set(src.id, humanizeSourceName(src.name, src.kind));
    }
    return map;
  }, [overview?.sources_summary]);

  const catalog = useMemo(() => {
    const names = new Map(overview?.sources_summary.map((source) => [source.id, source.name]));
    return buildCatalog(events, plans, violations, names);
  }, [events, plans, violations, overview?.sources_summary]);



  const visibleCatalog = useMemo(() => {
    const needle = catalogSearch.trim().toLowerCase();
    const sample = catalogSource === "all" ? catalog :
      buildCatalog(events.filter(event => event.source_id === catalogSource), plans, violations.filter(v => v.source_id === catalogSource), new Map(overview?.sources_summary.map(source => [source.id, source.name])));
    return sample.filter(
      (row) =>
        (catalogStatus === "all" || row.status === catalogStatus) &&
        (!needle ||
          row.name.toLowerCase().includes(needle) ||
          row.properties.some((p) => p.key.toLowerCase().includes(needle))),
    );
  }, [catalog, catalogSearch, catalogSource, catalogStatus, events, plans, violations, overview?.sources_summary]);

  const editorBack = activeTab === "catalog"
    ? `/schemas${eventQuery ? `?event=${encodeURIComponent(eventQuery)}` : ""}`
    : `/schemas?tab=${encodeURIComponent(activeTab)}`;
  const openEditor = (params: Record<string, string>) => {
    setNotice(null);
    router.push(`/schemas?${new URLSearchParams({ tab: activeTab, ...(eventQuery ? { event: eventQuery } : {}), ...params })}`);
  };

  function editorSeed(): EditorSeed | null {
    if (edit === "new") return { draft: emptyPlanDraft(), isNew: true };
    if (edit) {
      const plan = plans.find((item) => item.id === edit);
      return plan ? { draft: planToDraft(plan), isNew: false } : null;
    }
    const row = catalog.find((item) => item.name === ruleName);
    if (!row) return null;
    if (row.coveringPlan) return { draft: planToDraft(row.coveringPlan), isNew: false };
    const target = enforcedPlans(plans)[0] ?? null;
    const base = target ? planToDraft(target) : emptyPlanDraft();
    if (base.rawRules) {
      return { draft: base, isNew: false };
    }
    const rule: EventRuleDraft = {
      id: nextDraftId(),
      name: row.name,
      stripUnknown: false,
      maxPerMinute: "",
      properties: row.properties
        .filter((p) => PROPERTY_NAME_RE.test(p.key))
        .slice(0, MAX_PROPERTY_RULES)
        .map((p) => ({
          id: nextDraftId(),
          name: p.key,
          type: inferredRuleType(p.types),
          required: false,
          enumText: "",
        })),
    };
    return { draft: { ...base, events: [...base.events, rule] }, isNew: target === null };
  }

  const handleSaved = (saved: TrackingPlanRecord | null, name: string) => {
    router.replace(editorBack);
    setNotice(
      saved && typeof saved.version === "number"
        ? `Saved tracking plan "${saved.name}" as version ${saved.version}.`
        : `Submitted tracking plan "${name}".`,
    );
    void loadSchemas();
    void refreshOverview();
  };


  if (edit || ruleName) {
    const editor = editorSeed();
    if (!editor) {
      return (
        <>
          <PageActions title="Rule set" back={{ label: "Event rules", href: editorBack }} />
          {loading || (ruleName && eventsLoading) ? <p role="status">Loading rules…</p> : (
            <EmptyState title="Could not open this rule set" description={error ?? eventsError ?? "The rule set is no longer available."}
              secondaryLabel="Back to event rules" secondaryHref={editorBack} />
          )}
        </>
      );
    }
    return (
      <TrackingPlanEditor
        key={edit ?? ruleName}
        seed={editor}
        canWrite={canWrite}
        backHref={editorBack}
        onClose={() => router.replace(editorBack)}
        onSave={(payload) => mutateJson<TrackingPlanRecord | null>("/api/studio/schemas/plans", {
          method: "PUT", body: payload,
        })}
        onSaved={handleSaved}
      />
    );
  }

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      <PageActions>
        <MoreActions refreshing={loading || eventsLoading} onRefresh={() => {
          void loadSchemas();
          void loadEvents();
        }} />
        {(activeTab === "plans" || activeTab === "catalog") && canWrite && (
          <Button variant="primary" size="sm" onClick={() => openEditor({ edit: "new" })}>New rule set</Button>
        )}
      </PageActions>
      <TabsList variant="page">
        <TabsTrigger value="catalog" count={eventsError || eventsLoading ? undefined : catalog.length}>Events</TabsTrigger>
        <TabsTrigger value="plans" count={data?.tracking_plans.length}>Rule sets</TabsTrigger>
        <TabsTrigger value="violations" count={data?.violations.length}>Did not match</TabsTrigger>
        <TabsTrigger value="rejections" count={data?.engine_rejections.length}>Rejected</TabsTrigger>
        <TabsTrigger value="erasures" count={data?.erasures.length}>Deletion requests</TabsTrigger>
      </TabsList>

      {error ? (
        <div
          role="alert"
          className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3.5 py-2.5 text-xs text-ds-danger"
        >
          {error} <Button variant="secondary" size="sm" onClick={() => void loadSchemas()}>Try again</Button>
        </div>
      ) : null}

      {notice ? (
        <div
          role="status"
          className="flex items-center gap-2 rounded-ds-sm border border-ds-line bg-ds-accent-soft px-3.5 py-2.5 text-xs text-ds-foreground"
        >
          <CheckCircle2 className="size-3.5 shrink-0 text-ds-success" aria-hidden="true" />
          {notice}
        </div>
      ) : null}

      <TabsContent value="catalog" className="m-0 min-w-0">
        {eventsError && <p role="alert">
          {eventsError} <Button variant="secondary" size="sm" onClick={() => void loadEvents()}>Try again</Button>
        </p>}
        {data && !eventsError && <section className="min-w-0 space-y-5">
            <h2 className="sr-only">Event catalog</h2>
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <div className="relative order-last ml-auto w-full min-w-0 sm:w-[300px]">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
                  aria-hidden="true"
                />
                <Input
                  value={catalogSearch}
                  onChange={(e) => setCatalogSearch(e.target.value)}
                  placeholder="Search events or fields"
                  aria-label="Search event catalog"
                  className="pl-8"
                />
              </div>
              <div className="order-last flex items-center gap-2">
                {catalogSource !== "all" && <span className="text-sm">{sourceNames.get(catalogSource) ?? "Not known"}</span>}
                <FilterPopover title="Filter events" onClear={() => setCatalogSource("all")}>
                  <SelectField aria-label="Source" value={catalogSource} onValueChange={setCatalogSource}
                    options={[{ value: "all", label: "All sources" },
                      ...Array.from(sourceNames, ([value, label]) => ({ value, label }))]} />
                </FilterPopover>
              </div>
              <div role="group" aria-label="Filter by plan status" className="flex flex-wrap gap-1.5">
                {(["all", "covered", "unlisted", "violating"] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    aria-pressed={catalogStatus === s}
                    onClick={() => setCatalogStatus(s)}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-ds-sm px-2.5 py-1 text-[13px] transition-colors ${
                      catalogStatus === s
                        ? "bg-ds-subtle font-medium text-ds-foreground"
                        : "border-ds-line bg-ds-card text-ds-muted hover:text-ds-foreground"
                    }`}
                  >
                    <span>{s === "all" ? "All" : COVERAGE_META[s].label}</span>

                  </button>
                ))}
              </div>
            </div>

            {!eventsLoading && visibleCatalog.length === 0 ? (
              <EmptyState
                title={catalog.length === 0 ? "No events observed yet" : "No events match these filters"}
                description={
                  catalog.length === 0
                    ? "Events appear here as soon as a connected source sends them."
                    : "Clear the search or pick another plan status."
                }
              />
            ) : (
              <div className="relative overflow-x-auto rounded-ds-md border border-ds-line">
                <table className="event-catalog w-full sm:min-w-[44rem] text-left text-sm [&_td]:h-12 [&_td]:px-2 [&_td:first-child]:pl-4 [&_td:last-child]:pr-4">
                  <thead className="text-xs text-ds-dim [&_th]:h-9 [&_th]:px-2 [&_th]:font-normal">
                    <tr className="border-b border-ds-line">
                      <th className="w-[25%] pl-4!">Event</th>
                      <th className="w-[7.5%] text-right">Seen</th>
                      <th>Sources</th>
                      <th className="w-[8%] text-right">Fields</th>
                      <th className="w-[11%]">Last seen</th>
                      <th className="w-[15%]">Rule</th>
                      <th className="w-[10%]"><span className="sr-only">Actions</span></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {visibleCatalog.map((row) => (
                      <tr key={row.name} className="align-middle">
                        <td className="py-1 font-medium text-ds-foreground">
                          <Link href={`/debugger?event=${encodeURIComponent(row.name)}`} className="hover:underline"
                            aria-label={`Open ${eventLabel(row.name)} in Activity`}>{eventLabel(row.name)}</Link>
                        </td>
                        <td className="aui-num py-1 text-right"><span className="sm:hidden">Seen </span>{formatCount(row.count)}</td>
                        <td className="py-1">
                          <span className="sm:hidden">Sources </span>{row.sourceIds.map((id) => sourceNames.get(id) ?? "Not known").join(", ")}
                        </td>
                        <td className="aui-num py-1 text-right">
                          <span className="sm:hidden">Fields </span>{row.properties.length === 0 && "0"}
                          {row.properties.length > 0 && <Disclosure className="[&_summary]:text-sm! [&_summary]:text-ds-foreground! [&_summary]:justify-end [&_summary_svg]:hidden" summary={String(row.properties.length)}>
                            {row.properties.slice(0, 10).map((p) => (
                              <p className="break-all" key={p.key}>{p.key}: {p.types.join(" | ")}</p>
                            ))}
                            {row.properties.length > 10 && <p>+{row.properties.length - 10} more</p>}
                          </Disclosure>}
                        </td>
                        <td className="aui-num py-1">
                          {formatRelativeTime(row.lastSeen)}
                        </td>
                        <td className="py-1">
                          <span className="inline-flex items-center gap-1.5 text-[13px] text-ds-muted">
                            <span aria-hidden className={`size-1.5 rounded-full ${row.status === "covered" ? "bg-ds-success" : row.status === "violating" ? "bg-ds-warning" : "bg-ds-dim"}`} />
                            {COVERAGE_META[row.status].label}
                          </span>
                        </td>
                        <td className="py-1 text-right">
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            {canWrite ? (
                              <Button variant="ghost" size="sm" onClick={() => openEditor({ rule: row.name })}>
                                {row.coveringPlan ? "Edit rule" : "Add rule"}
                              </Button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {!canWrite ? <ReadOnlyHint /> : null}
          <p className="text-[13px] text-ds-muted">Counts are from the last 200 events.</p>
        </section>}
      </TabsContent>

      <TabsContent value="plans" className="m-0 min-w-0">
        <DataTable<TrackingPlanRecord>
          label="Rule sets"
          rows={plans}
          rowId={(plan) => plan.id}
          state={error && !data ? "failed" : loading && !data ? "loading" : "ready"}
          loadingRows={3}
          keyboardNavigation
          onRetry={loadSchemas}
          columns={[
            { id: "name", label: "Rule set", width: "26%", phone: "primary", cell: (plan) => plan.name },
            { id: "state", label: "Status", width: "12%", phone: "state", cell: (plan) => plan.status === "draft" ? <Badge tone="idle">Draft</Badge> : <StatusPill status={plan.status} label={plan.status === "active" ? "On" : eventLabel(plan.status)} /> },
            { id: "enforcement", label: "When an event breaks a rule", width: "23%", phone: "secondary", cell: (plan) =>
              plan.enforcement_mode === "observe" ? "Keep it and note it" :
                plan.enforcement_mode === "quarantine" ? "Hold it for review" :
                  plan.enforcement_mode === "drop" ? "Drop it" : plan.enforcement_mode },
            { id: "rules", label: "Events", align: "right", cell: (plan) => formatCount(Object.keys(plan.rules?.events ?? {}).length) },
            { id: "version", label: "Version", align: "right", cell: (plan) => plan.version },
            { id: "updated", label: "Updated", phone: "value", cell: (plan) => formatCalendarDate(plan.updated_at, new Date(plan.updated_at).getFullYear() !== new Date().getFullYear()) },
          ]}
          rowExpansion={(plan) => ({ content: <PlanRulesPreview plan={plan} /> })}
          {...(canWrite ? { rowActions: (plan) => (
            <Button variant="secondary" size="sm" onClick={() => openEditor({ edit: plan.id })}>Edit</Button>
          ) } : {})}
        />
      </TabsContent>

      <TabsContent value="violations" className="m-0 min-w-0 [--aui-table-actions-width:7rem] [&_td]:h-12!">
            <p className="text-[13px] text-ds-muted">
              {loading ? "Checking quarantine…" : !quarantine ? "Quarantine status unavailable." :
                quarantine.open_events === 0 ? "No open events in the tracked quarantine." :
                  `${formatCount(quarantine.open_events)} ${quarantine.open_events === 1 ? "event needs" : "events need"} correction.`}
              {" "}Resubmit through the original source with the same event ID and plan revision. Only a newly accepted correction closes the review.
            </p>

            <div className="mb-3 flex flex-wrap items-center gap-2">
              {quarantine && quarantine.open_events > 0 && (
                <Button size="sm" variant="secondary" onClick={() => setShowOpen(!showOpen)}>
                  {reviewing ? "Show recent history" : "Show open violations"}
                </Button>
              )}
              <span className="text-xs text-ds-muted">{reviewing ? "Open rules" : "Recent history"} · Up to 100 rows</span>
            </div>
        <DataTable label="Did not match" rows={rows.slice(0, limit)} total={rows.length}
          onShowMore={limit < rows.length ? () => setLimit(limit + 6) : undefined} rowId={(row) => String(row.id)}
          state={error && !data ? "failed" : loading && !data ? "loading" : rows.length ? "ready" : "empty"}
          onRetry={loadSchemas} message={error ?? "No rule misses recorded."}
          columns={[
            { id: "event", width: "23%", label: "Event", phone: "primary", cell: (row) => <><span className="font-medium">{row.event_name.startsWith("custom:") ? "Custom event" : eventLabel(row.event_name)}</span>
              {row.source_id && <div className="text-[13px] text-ds-muted">{sourceNames.get(row.source_id) ?? row.source_id}</div>}</> },
            { id: "reason", width: "27%", label: "What was wrong", phone: "secondary", cell: (row) => brokenRuleLabel(row.rule_code) },
            { id: "field", width: "12%", label: "Field", cell: (row) => row.sample_path ? <code className="text-[13px]">{row.sample_path.replace(/^properties\./, "")}</code> : "—" },
            { id: "outcome", width: "17%", label: "What happened", phone: "state", cell: (row) => (
              <>{row.resolved_at ? <span>Corrected {formatTimestamp(row.resolved_at)}</span> : <Badge className="text-[13px]! font-normal!" tone={["block", "blocked", "drop", "dropped"].includes(row.action_taken) ? "err" : "warn"}>{ruleOutcomeLabel(row.action_taken)}</Badge>}{row.plan_version != null && <span> Revision {row.plan_version}</span>}</>
            ) },
            { id: "time", label: "When", align: "right", phone: "value", cell: (row) => formatRelativeTime(row.occurred_at) },
          ]}
          rowActions={(row) => row.event_name.startsWith("custom:") ? null : <Link href={`/debugger?source=${encodeURIComponent(row.source_id ?? "")}&event_id=${encodeURIComponent(row.event_id)}`}
            className="text-[13px] font-medium text-ds-muted hover:underline">Open event</Link>}
        />
        {rows.length > 0 && <Disclosure summary="For developers">
          <ul className="grid gap-2 break-all">
            {rows.map((row) => <li key={row.id}>{row.event_name} · {row.event_id} · {row.rule_code}
              {row.sample_path ? ` · ${row.sample_path}` : ""}</li>)}
          </ul>
        </Disclosure>}
      </TabsContent>

      <TabsContent value="rejections" className="m-0 min-w-0 sm:[&_td]:h-[60px]!">
        <DataTable label="Rejected" rows={data?.engine_rejections ?? []} rowId={(row) => String(row.id)}
          state={error && !data ? "failed" : !data ? "loading" : data.engine_rejections.length ? "ready" : "empty"}
          message={error ?? "No rejected events recorded."} onRetry={loadSchemas}
          columns={[
            { id: "topic", width: "45%", label: "From your store", phone: "primary", cell: (row) => <><span className="font-medium">{eventLabel(row.topic)}</span><span className="block text-[13px] text-ds-muted">{row.source_id && sourceNames.get(row.source_id) || "Not known"}</span></> },
            { id: "error", width: "29%", label: "Why it was refused", phone: "secondary", cell: (row) => row.error },
            { id: "reference", width: "12%", label: "Order", phone: "state", cell: (row) => row.order_id ?? (row.refund_id ? `Refund ${row.refund_id}` : "—") },
            { id: "time", label: "When", align: "right", phone: "value", cell: (row) => formatTimestamp(row.created_at) },
          ]} />
        {!!data?.engine_rejections.length && <Disclosure summary="For developers">
          {data.engine_rejections.map((row) => <p key={row.id}>{row.topic} · {row.id} · {row.code}</p>)}
        </Disclosure>}
      </TabsContent>
      <TabsContent value="erasures" className="m-0 min-w-0">
        <DataTable label="Deletion requests" rows={data?.erasures ?? []} rowId={(row) => row.id}
          state={error && !data ? "failed" : !data ? "loading" : data.erasures.length ? "ready" : "empty"}
          message={error ?? "No deletion requests recorded."} onRetry={loadSchemas}
          columns={[
            { id: "request", label: "Request", phone: "primary", cell: (row) => row.reference ?? row.id },
            { id: "keys", label: "For", phone: "extra", cell: (row) => row.key_count === 1 ? "One key" : `${formatCount(row.key_count)} keys` },
            { id: "events", label: "Events deleted", align: "right", phone: "extra", cell: (row) => formatCount(row.events_deleted) },
            { id: "deliveries", label: "Sends stopped", align: "right", phone: "extra", cell: (row) => formatCount(row.deliveries_cancelled) },
            { id: "time", label: "Asked", phone: "secondary", cell: (row) => formatTimestamp(row.requested_at) },
            { id: "status", label: "Status", phone: "state", cell: (row) => <StatusPill status={row.status} label={row.status === "completed" ? "Done" : eventLabel(row.status)} /> },
          ]} />
        {!!data?.erasures.length && <Disclosure summary="For developers">
          {data.erasures.map((row) => <p key={row.id}>{row.reference} · {row.id}</p>)}
        </Disclosure>}
      </TabsContent>
    </Tabs>
  );
}

function ReadOnlyHint() {
  return <p className="text-xs text-ds-muted">Read-only console role</p>;
}

function PlanRulesPreview({ plan }: { readonly plan: TrackingPlanRecord }) {
  const { allowUnlisted, events } = rulesToEventDrafts(plan.rules);
  if (needsRawEditor(plan.rules)) {
    return (
      <div className="space-y-3 rounded-ds-sm border border-ds-line p-3 text-xs">
        <div className="font-medium">Default for other sources · {plan.enforcement_mode}</div>
        {plan.rules.sources?.map((binding) => (
          <div key={binding.name} className="flex flex-wrap items-center gap-2">
            <strong>{binding.name}</strong>
            <span>{binding.version} · {binding.enforcement_mode}</span>
            <span className="text-ds-muted">
              {Object.keys(plan.rules.versions?.[binding.version]?.events ?? {}).join(", ") || "No event rules"}
            </span>
          </div>
        ))}
        <details>
          <summary className="cursor-pointer text-ds-accent">View all rules and conditions</summary>
          <pre className="aui-mono mt-2 max-h-72 max-w-xl overflow-auto rounded-ds-sm bg-ds-subtle p-3">
            {JSON.stringify(plan.rules, null, 2)}
          </pre>
        </details>
      </div>
    );
  }
  return (
    <div className="min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-card p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-ds-muted">Allow events with no rule</span>
        <Badge tone={allowUnlisted ? "ok" : "warn"}>{allowUnlisted ? "Yes" : "No"}</Badge>
      </div>
      {events.length === 0 ? (
        <p className="text-xs text-ds-muted">This plan has no event rules.</p>
      ) : (
        events.map((ev) => (
          <div key={ev.id} className="min-w-0 space-y-1.5 rounded-ds-sm border border-ds-line bg-ds-card p-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
              <span className="font-semibold text-ds-foreground">{eventLabel(ev.name)}</span>
              <span className="text-ds-muted">
                Max per minute:{" "}
                <span className="aui-num text-ds-foreground">{ev.maxPerMinute || "-"}</span>
              </span>
              <span className="text-ds-muted">
                Remove fields outside the rule:{" "}
                <span className="text-ds-foreground">{ev.stripUnknown ? "Yes" : "No"}</span>
              </span>
            </div>
            {ev.properties.length === 0 ? (
              <p className="text-[0.6875rem] text-ds-muted">No property rules.</p>
            ) : (
              <table className="w-full text-left text-[0.75rem]">
                <thead>
                  <tr className="text-ds-muted">
                    <th className="py-1 pr-3 font-medium">Property</th>
                    <th className="py-1 pr-3 font-medium">Type</th>
                    <th className="py-1 pr-3 font-medium">Required</th>
                    <th className="py-1 font-medium">Enum</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ds-line-soft">
                  {ev.properties.map((p) => (
                    <tr key={p.id}>
                      <td className="py-1 pr-3 text-ds-foreground">{eventLabel(p.name)}</td>
                      <td className="aui-mono py-1 pr-3 text-ds-muted">{PROPERTY_LABELS[p.type]}</td>
                      <td className="py-1 pr-3 text-ds-foreground">{p.required ? "Yes" : "No"}</td>
                      <td className="aui-mono py-1 text-ds-muted">{p.enumText || "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        ))
      )}
      <Disclosure summary="For developers"><pre className="whitespace-pre-wrap break-all">{JSON.stringify(plan.rules, null, 2)}</pre></Disclosure>
    </div>
  );
}

function TrackingPlanEditor({
  seed,
  canWrite,
  backHref,
  onClose,
  onSave,
  onSaved,
}: {
  readonly seed: EditorSeed;
  readonly canWrite: boolean;
  readonly backHref: string;
  readonly onClose: () => void;
  readonly onSave: (payload: Omit<TrackingPlanPutPayload, "rules"> & { rules: unknown }) => Promise<TrackingPlanRecord | null>;
  readonly onSaved: (saved: TrackingPlanRecord | null, name: string) => void;
}) {
  const [draft, setDraft] = useState<PlanDraft>(seed.draft);
  const [mode, setMode] = useState<"visual" | "raw">(seed.draft.rawRules ? "raw" : "visual");
  const [rawText, setRawText] = useState(() => JSON.stringify(seed.draft.rawRules ?? {}, null, 2));
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDrop, setConfirmDrop] = useState(false);
  const pending = useRef(false);
  const guard: DraftRef = useRef(null);
  const initialDraft = useRef(seed.draft);
  const rawBaseline = useRef(rawText);
  const dirty = draft !== initialDraft.current || (mode === "raw" && rawText !== rawBaseline.current);

  const updateEvent = (id: string, patch: Partial<EventRuleDraft>) =>
    setDraft((d) => ({ ...d, events: d.events.map((e) => (e.id === id ? { ...e, ...patch } : e)) }));

  const updateProperty = (eventId: string, propId: string, patch: Partial<PropertyDraft>) =>
    setDraft((d) => ({
      ...d,
      events: d.events.map((e) =>
        e.id === eventId
          ? { ...e, properties: e.properties.map((p) => (p.id === propId ? { ...p, ...patch } : p)) }
          : e,
      ),
    }));

  const readRaw = (): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (!isPlainObject(parsed) || !isPlainObject(parsed["events"])) {
        setFormError("Rules JSON must contain an object with the event definitions.");
        return null;
      }
      return parsed;
    } catch {
      setFormError(/[[{]\s*$/.test(rawText) ? "Check the closing bracket." : "Check the brackets, commas and double quotes in the rules JSON.");
      return null;
    }
  };

  const switchMode = (next: string) => {
    setFormError(null);
    if (next === "raw" && mode === "visual") {
      rawBaseline.current = JSON.stringify(draftToLooseRules(draft), null, 2);
      setRawText(rawBaseline.current);
      setMode("raw");
    } else if (next === "visual" && mode === "raw") {
      const parsed = readRaw();
      if (!parsed) return;
      if (needsRawEditor(parsed)) {
        setFormError("Cannot switch editors. Keep editing in Raw rules JSON to preserve source bindings, versions and advanced property rules.");
        return;
      }
      setDraft({ ...draft, ...rulesToEventDrafts(parsed) });
      setMode("visual");
    }
  };

  const save = async (confirmed = false) => {
    if (!canWrite || pending.current) return;
    setFormError(null);
    const raw = mode === "raw" ? readRaw() : null;
    if (mode === "raw" && !raw) return;
    const checked = draftToPayload(raw ? { ...draft, events: [] } : draft);
    if (!checked.ok) {
      setFormError(checked.error);
      return;
    }
    if (checked.payload.status === "active" && checked.payload.enforcement_mode === "drop" && !confirmed) {
      setConfirmDrop(true);
      return;
    }
    setConfirmDrop(false);
    pending.current = true;
    setSaving(true);
    try {
      const saved = await onSave(raw ? { ...checked.payload, rules: raw } : checked.payload);
      onSaved(saved, checked.payload.name);
    } catch (err) {
      const refused = err instanceof StudioApiError && err.status >= 400 && err.status < 500;
      setFormError((refused ? "Rules were not saved. " : "Save could not be confirmed. ") + describeSaveError(err));
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const addEvent = () =>
    setDraft((d) => ({
      ...d,
      events: [
        ...d.events,
        { id: nextDraftId(), name: "", stripUnknown: false, maxPerMinute: "", properties: [] },
      ],
    }));

  const title = seed.isNew ? "New rule set" : seed.draft.name;
  return (
    <section className="grid min-w-0 gap-4">
      <PageActions title={title} back={{ label: "Event rules", href: backHref }}>
        <Button variant="secondary" size="sm" disabled={saving} onClick={() => {
          if (guard.current) guard.current.requestLeave(onClose);
          else onClose();
        }}>Cancel</Button>
        <Button variant="primary" size="sm" disabled={saving || !canWrite} onClick={() => void save()}>
          {saving ? "Saving…" : formError?.startsWith("Rules were not saved.") ? "Try again" : "Save rules"}
        </Button>
      </PageActions>
      <DraftGuard guard={guard} dirty={dirty && !saving} discard={() => {}} />
      {!canWrite && <ReadOnlyHint />}
      {mode === "visual" && formError && <p role="alert" className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft p-3 text-sm text-ds-danger">{formError}</p>}
      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_min(33%,360px)]">
        <fieldset className="grid min-w-0 gap-3" disabled={saving || mode === "raw"}>
          {mode === "raw" && <p className="text-[13px] text-ds-muted">The field editor is read-only while you edit rules as JSON.</p>}
          {draft.events.length === 0 ? (
            <p className="text-xs text-ds-muted">No event rules yet. Add one to start the contract.</p>
          ) : null}
          {draft.events.map((ev) => (
            <div key={ev.id} className="min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-card p-4">
              <div className="-mx-4 flex items-center justify-between border-b border-ds-line px-4 pb-2">
              <h2 className="font-medium">{ev.name ? eventLabel(ev.name) : "New event"}</h2>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove event rule ${ev.name}`}
                  onClick={() => setDraft((d) => ({ ...d, events: d.events.filter((e) => e.id !== ev.id) }))}
                >
                  Remove
                </Button>
              </div>
              <div className="flex min-w-0 flex-wrap items-start gap-3">
                <div className="min-w-0 flex-1 basis-48 space-y-1.5">
                  <Label htmlFor={`ev-${ev.id}`} className="text-[13px]">
                    Event name
                  </Label>
                  <Input
                    id={`ev-${ev.id}`}
                    value={ev.name}
                    onChange={(e) => updateEvent(ev.id, { name: e.target.value })}
                    placeholder="purchase"
                    className="font-sans"
                  />
                </div>
                <div className="min-w-0 flex-1 basis-48 space-y-1.5">
                  <Label htmlFor={`max-${ev.id}`} className="text-[13px]">
                    Most a minute
                  </Label>
                  <Input
                    id={`max-${ev.id}`}
                    inputMode="numeric"
                    aria-describedby={`rate-hint-${ev.id}`}
                    value={ev.maxPerMinute}
                    onChange={(e) => updateEvent(ev.id, { maxPerMinute: e.target.value })}
                    placeholder="No limit"
                    className="aui-num"
                  />
                  <p id={`rate-hint-${ev.id}`} className="text-[13px] text-ds-dim">
                    Blank or 1 to {formatCount(MAX_TRACKING_PLAN_PER_MINUTE)}
                  </p>
                </div>
              </div>

              {ev.properties.length > 0 ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="sr-only">
                      <tr className="text-ds-muted">
                        <th className="py-1 pr-2 font-medium">Name</th>
                        <th className="py-1 pr-2 font-medium">Kind</th>
                        <th className="py-1 pr-2 font-medium">Allowed values</th>
                        <th className="py-1 pr-2 font-medium"><span className="sr-only">Required</span></th>
                        <th className="py-1" aria-label="Remove" />
                      </tr>
                    </thead>
                    <tbody className="max-sm:grid max-sm:gap-2 sm:[&_td]:h-[50px]">
                      {ev.properties.map((p) => (
                        <tr key={p.id} className="max-sm:grid max-sm:grid-cols-2 max-sm:gap-x-2 max-sm:border-t max-sm:border-ds-line">
                          <td className="py-1 pr-2">
                            <span aria-hidden="true" className="block pb-1 text-ds-muted sm:hidden">Name</span>
                            <Input
                              aria-label="Property name"
                              value={p.name}
                              onChange={(e) => updateProperty(ev.id, p.id, { name: e.target.value })}
                              placeholder="order_id"
                              className="font-sans"
                            />
                          </td>
                          <td className="py-1 pr-2 sm:w-32">
                            <span aria-hidden="true" className="block pb-1 text-ds-muted sm:hidden">Kind</span>
                            <SelectField
                              aria-label="Field kind"
                              value={p.type}
                              onValueChange={(v) =>
                                updateProperty(ev.id, p.id, { type: pickOne(PROPERTY_TYPES, v, p.type) })
                              }
                              options={PROPERTY_TYPES.map((t) => ({ value: t, label: PROPERTY_LABELS[t] }))}
                            />
                          </td>
                          <td className="py-1 pr-2">
                            <span aria-hidden="true" className="block pb-1 text-ds-muted sm:hidden">Allowed values</span>
                            <Input
                              aria-label="Allowed values"
                              value={p.enumText}
                              onChange={(e) => updateProperty(ev.id, p.id, { enumText: e.target.value })}
                              placeholder="Any value"
                              className="font-sans"
                            />
                          </td>
                          <td className="py-1 pr-2 sm:text-center">
                            <Checkbox
                              aria-label="Required"
                              checked={p.required}
                              onCheckedChange={(v) => updateProperty(ev.id, p.id, { required: v === true })}
                            />
                            <span aria-hidden="true" className="ml-2 text-[13px] text-ds-muted">Required</span>
                          </td>
                          <td className="py-1 text-right max-sm:col-span-2">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="size-8 px-0!"
                              title="Remove field"
                              aria-label={`Remove property ${p.name}`}
                              onClick={() =>
                                updateEvent(ev.id, {
                                  properties: ev.properties.filter((x) => x.id !== p.id),
                                })
                              }
                            >
                              <Trash2 aria-hidden className="size-4" />
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  updateEvent(ev.id, {
                    properties: [
                      ...ev.properties,
                      { id: nextDraftId(), name: "", type: "any", required: false, enumText: "" },
                    ],
                  })
                }
              >
                Add field
              </Button>
                <div className="flex items-center gap-2 pb-2">
                  <Switch
                    id={`strip-${ev.id}`}
                    checked={ev.stripUnknown}
                    onCheckedChange={(v) => updateEvent(ev.id, { stripUnknown: v })}
                  />
                  <Label htmlFor={`strip-${ev.id}`} className="text-xs">
                    Remove fields outside the rule
                  </Label>
                </div>

            </div>
          ))}
          <Button variant="ghost" size="sm" className="justify-self-start" onClick={addEvent}>
            Add event rule
          </Button>
        </fieldset>
        <div className={mode === "raw" ? "contents" : "grid min-w-0 gap-3 max-lg:order-first"}>
          <Card>
            <CardContent className="grid gap-4 p-4 [&_legend]:text-[13px]!">
              <div className="grid gap-1.5">
                <Label htmlFor="plan-name">Name</Label>
                <Input id="plan-name" value={draft.name} maxLength={80} disabled={!seed.isNew}
                  onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} placeholder="Storefront events" />
                {!seed.isNew && <p className="text-xs text-ds-muted">Create a new rule set to use a different name.</p>}
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="plan-status">Status</Label>
                <SelectField id="plan-status" value={draft.status}
                  onValueChange={(v) => setDraft((d) => ({ ...d, status: pickOne(PLAN_STATUSES, v, d.status) }))}
                  options={[{ value: "draft", label: "Draft" }, { value: "active", label: "On" }, { value: "disabled", label: "Off" }]} />
              </div>
              <RadioGroup legend="When an event breaks a rule" name="plan-enforcement" value={draft.enforcement}
                options={ENFORCEMENT_MODES.map((value) => ({ value, label: ENFORCEMENT_LABELS[value] }))}
                onValueChange={(v) => setDraft((d) => ({ ...d, enforcement: pickOne(ENFORCEMENT_MODES, v, d.enforcement) }))} />
              <div className="flex items-center gap-2">
                <Checkbox id="plan-allow-unlisted" checked={draft.allowUnlisted} disabled={mode === "raw"}
                  onCheckedChange={(value) => setDraft((d) => ({ ...d, allowUnlisted: value === true }))} />
                <Label htmlFor="plan-allow-unlisted" className="text-sm! font-normal!">Allow events with no rule</Label>
              </div>
            </CardContent>
          </Card>

          <Disclosure open={mode === "raw" || undefined} openOnError summary="For developers" className={mode === "raw" ? "min-w-0 lg:col-start-1" : "min-w-0"}>
            {mode === "visual" ? (
              <Button variant="secondary" size="sm" onClick={() => switchMode("raw")}>Edit rules JSON</Button>
            ) : (
              <div className="grid gap-2 pt-4">
                <Label htmlFor="raw-rules">Rules JSON</Label>
                <textarea id="raw-rules" aria-label="Raw rules JSON" value={rawText} aria-invalid={!!formError} aria-describedby={formError ? "raw-rule-error" : undefined} onChange={(e) => { setRawText(e.target.value); setFormError(null); }}
                  spellCheck={false} className={textareaClass + (formError ? " border-ds-danger!" : "")} />
                {formError && <p id="raw-rule-error" role="alert" className="text-[13px] text-ds-danger">
                  {formError.startsWith("Cannot switch editors.") ? <>
                    <strong className="block">Cannot switch editors</strong>
                    {formError.slice("Cannot switch editors. ".length)}
                  </> : formError}
                </p>}
                <Button variant="secondary" size="sm" className="justify-self-start" onClick={() => switchMode("visual")}>Use field editor</Button>
              </div>
            )}
          </Disclosure>
        </div>
      </div>
      <Dialog open={confirmDrop} onOpenChange={setConfirmDrop}>
        <DialogContent className="sm:max-w-[480px]! gap-3">
          <DialogHeader>
            <DialogTitle>Drop events that break these rules?</DialogTitle>
            <DialogDescription>Events that break this active rule set will be dropped and will never be sent to destinations.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" size="sm" onClick={() => setConfirmDrop(false)}>Keep editing</Button>
            <Button variant="danger" size="sm" onClick={() => void save(true)}>Save and drop events</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

export default function SchemasPage() {
  return (
    <Suspense
      fallback={
        <div className="h-64 rounded-ds-md border border-ds-line bg-ds-card p-6 text-xs text-ds-muted">
          Loading schemas…
        </div>
      }
    >
      <SchemasInner />
    </Suspense>
  );
}
