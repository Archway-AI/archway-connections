"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Label,
  SelectField,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  type BadgeTone,
} from "@archwayai/ui/ui";
import { StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import { StudioApiError } from "../../lib/studio-client.ts";
import {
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
  covered: { label: "Covered", tone: "ok" },
  unlisted: { label: "Unlisted", tone: "neutral" },
  violating: { label: "Violating", tone: "err" },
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
  return plans.filter((p) => p.status !== "disabled");
}

function buildCatalog(
  events: readonly EventRecord[],
  plans: readonly TrackingPlanRecord[],
  violations: readonly TrackingViolationRecord[],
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
  const violating = new Set(violations.map((v) => v.event_name));
  const live = enforcedPlans(plans);
  return [...groups.entries()]
    .map(([name, g]) => {
      const coveringPlan = live.find((p) => Object.hasOwn(p.rules?.events ?? {}, name)) ?? null;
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

function planToDraft(plan: TrackingPlanRecord): PlanDraft {
  const { allowUnlisted, events } = rulesToEventDrafts(plan.rules);
  return {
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
    let maxPerMinute: number | undefined;
    if (ev.maxPerMinute.trim()) {
      const n = Number(ev.maxPerMinute.trim());
      if (!Number.isSafeInteger(n) || n < 1) {
        return { ok: false, error: `Event "${evName}": max per minute must be a whole number of 1 or more.` };
      }
      maxPerMinute = n;
    }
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
  readonly key: number;
  readonly draft: PlanDraft;
  readonly isNew: boolean;
}

const textareaClass =
  "aui-mono min-h-[18rem] w-full rounded-ds-sm border border-ds-line bg-ds-card p-3 text-[0.75rem] leading-relaxed text-ds-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ds-accent";

function SchemasInner() {
  const searchParams = useSearchParams();
  const { fetchJson, mutateJson, canWrite, refreshOverview, overview } = useStudio();
  const [activeTab, setActiveTab] = useState<string>(parseTab(searchParams.get("tab")));
  const [data, setData] = useState<SchemasResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [events, setEvents] = useState<readonly EventRecord[]>([]);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [catalogSearch, setCatalogSearch] = useState("");
  const [catalogStatus, setCatalogStatus] = useState<"all" | CoverageStatus>("all");
  const [expandedPlanId, setExpandedPlanId] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorSeed | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setActiveTab(parseTab(searchParams.get("tab")));
  }, [searchParams]);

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
  const violations = data?.violations ?? [];

  const sourceNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const src of overview?.sources_summary ?? []) {
      map.set(src.id, humanizeSourceName(src.name, src.kind));
    }
    return map;
  }, [overview?.sources_summary]);

  const catalog = useMemo(() => buildCatalog(events, plans, violations), [events, plans, violations]);

  const catalogCounts = useMemo(() => {
    const counts = { all: catalog.length, covered: 0, unlisted: 0, violating: 0 };
    for (const row of catalog) counts[row.status] += 1;
    return counts;
  }, [catalog]);

  const visibleCatalog = useMemo(() => {
    const needle = catalogSearch.trim().toLowerCase();
    return catalog.filter(
      (row) =>
        (catalogStatus === "all" || row.status === catalogStatus) &&
        (!needle ||
          row.name.toLowerCase().includes(needle) ||
          row.properties.some((p) => p.key.toLowerCase().includes(needle))),
    );
  }, [catalog, catalogSearch, catalogStatus]);

  const openEditor = (draft: PlanDraft, isNew: boolean) => {
    setNotice(null);
    setEditor({ key: Date.now(), draft, isNew });
  };

  const openRuleEditor = (row: CatalogRow) => {
    if (row.coveringPlan) {
      openEditor(planToDraft(row.coveringPlan), false);
      return;
    }
    const target = enforcedPlans(plans)[0] ?? null;
    const base = target ? planToDraft(target) : emptyPlanDraft();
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
    openEditor({ ...base, events: [...base.events, rule] }, target === null);
  };

  const handleSaved = (saved: TrackingPlanRecord | null, name: string) => {
    setEditor(null);
    setNotice(
      saved && typeof saved.version === "number"
        ? `Saved tracking plan "${saved.name}" as version ${saved.version}.`
        : `Submitted tracking plan "${name}".`,
    );
    void loadSchemas();
    void refreshOverview();
  };

  const tabCount = (n: number) => <span className="aui-num">{formatCount(n)}</span>;

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 max-w-full overflow-x-auto">
          <TabsList>
            <TabsTrigger value="catalog">Event catalog ({tabCount(catalog.length)})</TabsTrigger>
            <TabsTrigger value="plans">Tracking plans ({tabCount(plans.length)})</TabsTrigger>
            <TabsTrigger value="violations">
              Contract violations ({tabCount(violations.length)})
            </TabsTrigger>
            <TabsTrigger value="rejections">
              Engine rejections ({tabCount(data?.engine_rejections.length ?? 0)})
            </TabsTrigger>
            <TabsTrigger value="erasures">
              Privacy erasures ({tabCount(data?.erasures.length ?? 0)})
            </TabsTrigger>
          </TabsList>
        </div>
        <Button
          variant="secondary"
          size="sm"
          disabled={loading || eventsLoading}
          onClick={() => {
            void loadSchemas();
            void loadEvents();
          }}
          className="gap-1.5"
        >
          <RefreshCw
            className={`size-3.5 ${loading || eventsLoading ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          <span>Refresh</span>
        </Button>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3.5 py-2.5 text-xs text-ds-danger"
        >
          {error}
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
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Event catalog</CardTitle>
            <CardDescription>
              Events observed in the latest <span className="aui-num">200</span> workspace events,
              with inferred property types and tracking plan coverage.
            </CardDescription>
          </CardHeader>
          <CardContent className="min-w-0 space-y-4">
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <div className="relative min-w-0 flex-1 basis-56">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
                  aria-hidden="true"
                />
                <Input
                  value={catalogSearch}
                  onChange={(e) => setCatalogSearch(e.target.value)}
                  placeholder="Search event names or property keys…"
                  aria-label="Search event catalog"
                  className="pl-8"
                />
              </div>
              <div role="group" aria-label="Filter by plan status" className="flex flex-wrap gap-1.5">
                {(["all", "covered", "unlisted", "violating"] as const).map((s) => (
                  <button
                    key={s}
                    type="button"
                    aria-pressed={catalogStatus === s}
                    onClick={() => setCatalogStatus(s)}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                      catalogStatus === s
                        ? "border-ds-accent bg-ds-accent-soft text-ds-accent"
                        : "border-ds-line bg-ds-card text-ds-muted hover:text-ds-foreground"
                    }`}
                  >
                    <span>{s === "all" ? "All" : COVERAGE_META[s].label}</span>
                    <span className="aui-num text-[0.6875rem]">{formatCount(catalogCounts[s])}</span>
                  </button>
                ))}
              </div>
            </div>

            {eventsError ? (
              <p role="alert" className="text-xs text-ds-danger">
                {eventsError}
              </p>
            ) : null}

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
              <div className="overflow-x-auto">
                <table className="w-full min-w-[60rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Event</th>
                      <th className="py-2 pr-3 text-right font-medium">Observed</th>
                      <th className="py-2 pr-3 font-medium">Sources</th>
                      <th className="py-2 pr-3 font-medium">Properties</th>
                      <th className="py-2 pr-3 text-right font-medium">Last seen</th>
                      <th className="py-2 pr-3 font-medium">Plan status</th>
                      <th className="py-2 text-right font-medium">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {visibleCatalog.map((row) => (
                      <tr key={row.name} className="align-top">
                        <td className="py-2.5 pr-3 font-medium text-ds-foreground">{row.name}</td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                          {formatCount(row.count)}
                        </td>
                        <td className="py-2.5 pr-3 text-ds-muted">
                          {row.sourceIds.map((id) => sourceNames.get(id) ?? id).join(", ")}
                        </td>
                        <td className="max-w-[22rem] py-2.5 pr-3">
                          {row.properties.length === 0 ? (
                            <span className="text-ds-dim">-</span>
                          ) : (
                            <div className="flex flex-wrap gap-1">
                              {row.properties.slice(0, 10).map((p) => (
                                <span
                                  key={p.key}
                                  className="aui-mono rounded bg-ds-subtle px-1.5 py-0.5 text-[0.6875rem] text-ds-foreground"
                                >
                                  {p.key}
                                  <span className="text-ds-muted">: {p.types.join(" | ")}</span>
                                </span>
                              ))}
                              {row.properties.length > 10 ? (
                                <span className="text-[0.6875rem] text-ds-muted">
                                  +<span className="aui-num">{row.properties.length - 10}</span> more
                                </span>
                              ) : null}
                            </div>
                          )}
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                          {formatRelativeTime(row.lastSeen)}
                        </td>
                        <td className="py-2.5 pr-3">
                          <Badge tone={COVERAGE_META[row.status].tone}>
                            {COVERAGE_META[row.status].label}
                          </Badge>
                        </td>
                        <td className="py-2.5 text-right">
                          <div className="flex flex-wrap items-center justify-end gap-2">
                            <Link
                              href={`/debugger?event=${encodeURIComponent(row.name)}`}
                              className="font-medium text-ds-accent hover:underline"
                            >
                              Inspect in Debugger
                            </Link>
                            {canWrite ? (
                              <Button variant="secondary" size="sm" onClick={() => openRuleEditor(row)}>
                                {row.coveringPlan ? "Edit rule" : "Add rule to plan"}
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
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="plans" className="m-0 min-w-0">
        <Card className="min-w-0">
          <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <CardTitle>Tracking plans</CardTitle>
              <CardDescription>
                Versioned event contracts enforced at ingress before events route to destinations.
              </CardDescription>
            </div>
            {canWrite ? (
              <Button
                variant="primary"
                size="sm"
                className="gap-1.5"
                onClick={() => openEditor(emptyPlanDraft(), true)}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                New tracking plan
              </Button>
            ) : (
              <ReadOnlyHint />
            )}
          </CardHeader>
          <CardContent className="min-w-0">
            {!loading && plans.length === 0 ? (
              <EmptyState
                icon={<CheckCircle2 className="size-5 text-ds-muted" aria-hidden="true" />}
                title="No tracking plans configured"
                description={
                  canWrite
                    ? "Create a tracking plan here, or define one through the Connections config-as-code CLI."
                    : "Define a tracking plan via the Connections config-as-code CLI to enforce event schemas."
                }
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[46rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Plan name</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 font-medium">Enforcement</th>
                      <th className="py-2 pr-3 text-right font-medium">Event rules</th>
                      <th className="py-2 pr-3 text-right font-medium">Version</th>
                      <th className="py-2 pr-3 text-right font-medium">Updated</th>
                      <th className="py-2 text-right font-medium">Actions</th>
                    </tr>
                  </thead>
                  {plans.map((plan) => {
                    const expanded = expandedPlanId === plan.id;
                    return (
                      <tbody key={plan.id} className="border-b border-ds-line-soft">
                        <tr className="hover:bg-ds-subtle">
                          <td className="py-2.5 pr-3 font-medium text-ds-foreground">
                            <button
                              type="button"
                              aria-expanded={expanded}
                              onClick={() => setExpandedPlanId(expanded ? null : plan.id)}
                              className="inline-flex cursor-pointer items-center gap-1 text-left hover:text-ds-accent"
                            >
                              {expanded ? (
                                <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
                              ) : (
                                <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
                              )}
                              {plan.name}
                            </button>
                          </td>
                          <td className="py-2.5 pr-3">
                            <StatusPill status={plan.status} />
                          </td>
                          <td className="py-2.5 pr-3">
                            <Badge tone="neutral">{plan.enforcement_mode}</Badge>
                          </td>
                          <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                            {formatCount(Object.keys(plan.rules?.events ?? {}).length)}
                          </td>
                          <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                            v{plan.version}
                          </td>
                          <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                            {formatRelativeTime(plan.updated_at)}
                          </td>
                          <td className="py-2.5 text-right">
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={!canWrite}
                              title={canWrite ? undefined : "Read-only console role"}
                              onClick={() => openEditor(planToDraft(plan), false)}
                            >
                              Edit plan
                            </Button>
                          </td>
                        </tr>
                        {expanded ? (
                          <tr>
                            <td colSpan={7} className="pb-4">
                              <PlanRulesPreview plan={plan} />
                            </td>
                          </tr>
                        ) : null}
                      </tbody>
                    );
                  })}
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="violations" className="m-0 min-w-0">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Contract violations</CardTitle>
            <CardDescription>
              Recent events flagged or blocked by an active tracking plan.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!loading && violations.length === 0 ? (
              <EmptyState
                title="No contract violations"
                description="Incoming events are complying with your active tracking plans."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[50rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Event</th>
                      <th className="py-2 pr-3 font-medium">Rule code</th>
                      <th className="py-2 pr-3 font-medium">Action</th>
                      <th className="py-2 pr-3 font-medium">Sample path</th>
                      <th className="py-2 pr-3 text-right font-medium">Occurred</th>
                      <th className="py-2 text-right font-medium">Debugger</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {violations.map((v) => (
                      <tr key={String(v.id)}>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-ds-foreground">{v.event_name}</div>
                          <div className="aui-mono text-[0.6875rem] text-ds-muted">
                            {v.event_id}
                          </div>
                        </td>
                        <td className="aui-mono py-2.5 pr-3 text-ds-danger">{v.rule_code}</td>
                        <td className="py-2.5 pr-3">
                          <Badge tone={v.action_taken === "block" ? "err" : "warn"}>
                            {v.action_taken}
                          </Badge>
                        </td>
                        <td className="aui-mono py-2.5 pr-3 text-ds-muted">
                          {v.sample_path ?? "-"}
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                          {formatTimestamp(v.occurred_at)}
                        </td>
                        <td className="py-2.5 text-right">
                          <Link
                            href={`/debugger?event=${encodeURIComponent(v.event_name)}`}
                            className="font-medium text-ds-accent hover:underline"
                          >
                            Inspect in Debugger
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="rejections" className="m-0 min-w-0">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Engine rejections</CardTitle>
            <CardDescription>
              Commerce engine webhooks rejected during HMAC, replay window, or schema validation.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!loading && (data?.engine_rejections.length ?? 0) === 0 ? (
              <EmptyState
                icon={<ShieldAlert className="size-5 text-ds-muted" aria-hidden="true" />}
                title="No engine rejections"
                description="All verified commerce webhooks passed signature and schema verification."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[42rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Topic</th>
                      <th className="py-2 pr-3 font-medium">Code</th>
                      <th className="py-2 pr-3 font-medium">Order / Refund</th>
                      <th className="py-2 pr-3 font-medium">Error</th>
                      <th className="py-2 text-right font-medium">Time</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {(data?.engine_rejections ?? []).map((rej) => (
                      <tr key={String(rej.id)}>
                        <td className="py-2.5 pr-3 font-medium text-ds-foreground">{rej.topic}</td>
                        <td className="aui-mono py-2.5 pr-3 text-ds-danger">{rej.code}</td>
                        <td className="aui-mono py-2.5 pr-3 text-ds-muted">
                          {rej.order_id ?? rej.refund_id ?? "-"}
                        </td>
                        <td className="max-w-xs py-2.5 pr-3 text-ds-muted">{rej.error}</td>
                        <td className="aui-num py-2.5 text-right text-ds-muted">
                          {formatTimestamp(rej.created_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="erasures" className="m-0 min-w-0">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Privacy erasures</CardTitle>
            <CardDescription>
              Completed and in-progress GDPR / CCPA right-to-erasure requests and tombstone audits.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!loading && (data?.erasures.length ?? 0) === 0 ? (
              <EmptyState
                title="No erasure requests recorded"
                description="Privacy erasure requests submitted for this workspace will appear here."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[42rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Reference / ID</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 text-right font-medium">Keys</th>
                      <th className="py-2 pr-3 text-right font-medium">Events deleted</th>
                      <th className="py-2 pr-3 text-right font-medium">Deliveries cancelled</th>
                      <th className="py-2 text-right font-medium">Requested</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {(data?.erasures ?? []).map((er) => (
                      <tr key={er.id}>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-ds-foreground">
                            {er.reference ?? "Erasure request"}
                          </div>
                          <div className="aui-mono text-[0.6875rem] text-ds-muted">{er.id}</div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <StatusPill status={er.status} />
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                          {formatCount(er.key_count)}
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                          {formatCount(er.events_deleted)}
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                          {formatCount(er.deliveries_cancelled)}
                        </td>
                        <td className="aui-num py-2.5 text-right text-ds-muted">
                          {formatTimestamp(er.requested_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </TabsContent>

      {editor ? (
        <TrackingPlanEditor
          key={editor.key}
          seed={editor}
          canWrite={canWrite}
          onClose={() => setEditor(null)}
          onSave={(payload) =>
            mutateJson<TrackingPlanRecord | null>("/api/studio/schemas/plans", {
              method: "PUT",
              body: payload,
            })
          }
          onSaved={handleSaved}
        />
      ) : null}
    </Tabs>
  );
}

function ReadOnlyHint() {
  return <p className="text-xs text-ds-muted">Read-only console role</p>;
}

function PlanRulesPreview({ plan }: { readonly plan: TrackingPlanRecord }) {
  const { allowUnlisted, events } = rulesToEventDrafts(plan.rules);
  return (
    <div className="min-w-0 space-y-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="aui-mono text-ds-muted">allow_unlisted_events</span>
        <Badge tone={allowUnlisted ? "ok" : "warn"}>{allowUnlisted ? "true" : "false"}</Badge>
      </div>
      {events.length === 0 ? (
        <p className="text-xs text-ds-muted">This plan has no event rules.</p>
      ) : (
        events.map((ev) => (
          <div key={ev.id} className="min-w-0 space-y-1.5 rounded-ds-sm border border-ds-line bg-ds-card p-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
              <span className="aui-mono font-semibold text-ds-foreground">{ev.name}</span>
              <span className="text-ds-muted">
                Max per minute:{" "}
                <span className="aui-num text-ds-foreground">{ev.maxPerMinute || "-"}</span>
              </span>
              <span className="text-ds-muted">
                Strip unknown properties:{" "}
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
                      <td className="aui-mono py-1 pr-3 text-ds-foreground">{p.name}</td>
                      <td className="aui-mono py-1 pr-3 text-ds-muted">{p.type}</td>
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
    </div>
  );
}

function TrackingPlanEditor({
  seed,
  canWrite,
  onClose,
  onSave,
  onSaved,
}: {
  readonly seed: EditorSeed;
  readonly canWrite: boolean;
  readonly onClose: () => void;
  readonly onSave: (payload: TrackingPlanPutPayload) => Promise<TrackingPlanRecord | null>;
  readonly onSaved: (saved: TrackingPlanRecord | null, name: string) => void;
}) {
  const [draft, setDraft] = useState<PlanDraft>(seed.draft);
  const [mode, setMode] = useState<"visual" | "raw">("visual");
  const [rawText, setRawText] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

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

  /** Parses the raw tab back into the draft. Returns null when the JSON is unusable. */
  const draftFromRaw = (): PlanDraft | null => {
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (!isPlainObject(parsed) || !isPlainObject(parsed["events"])) {
        setFormError('Rules JSON must be an object with an "events" object.');
        return null;
      }
      const { allowUnlisted, events } = rulesToEventDrafts(parsed);
      return { ...draft, allowUnlisted, events };
    } catch (err) {
      setFormError(`Rules JSON is not valid JSON: ${err instanceof Error ? err.message : "parse error"}`);
      return null;
    }
  };

  const switchMode = (next: string) => {
    setFormError(null);
    if (next === "raw" && mode === "visual") {
      setRawText(JSON.stringify(draftToLooseRules(draft), null, 2));
      setMode("raw");
    } else if (next === "visual" && mode === "raw") {
      const parsed = draftFromRaw();
      if (!parsed) return;
      setDraft(parsed);
      setMode("visual");
    }
  };

  const save = async () => {
    setFormError(null);
    const current = mode === "raw" ? draftFromRaw() : draft;
    if (!current) return;
    const checked = draftToPayload(current);
    if (!checked.ok) {
      setFormError(checked.error);
      return;
    }
    setSaving(true);
    try {
      const saved = await onSave(checked.payload);
      onSaved(saved, checked.payload.name);
    } catch (err) {
      setFormError(describeSaveError(err));
    } finally {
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

  return (
    <Dialog open onOpenChange={(open) => (!open && !saving ? onClose() : undefined)}>
      <DialogContent className="max-h-[90vh] w-[calc(100%-2rem)] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{seed.isNew ? "New tracking plan" : `Edit ${seed.draft.name}`}</DialogTitle>
          <DialogDescription>
            Event rules are checked at ingress. Observe logs violations, quarantine holds events,
            and drop discards them.
          </DialogDescription>
        </DialogHeader>

        <div className="mt-4 min-w-0 space-y-4">
          <div className="grid min-w-0 gap-3 sm:grid-cols-3">
            <div className="min-w-0 space-y-1.5 sm:col-span-3">
              <Label htmlFor="plan-name">Plan name</Label>
              <Input
                id="plan-name"
                value={draft.name}
                maxLength={80}
                disabled={!seed.isNew}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder="Storefront events"
              />
              {!seed.isNew ? (
                <p className="text-[0.6875rem] text-ds-muted">
                  The plan name is its key. Create a new plan to use a different name.
                </p>
              ) : null}
            </div>
            <div className="min-w-0 space-y-1.5">
              <Label>Status</Label>
              <SelectField
                aria-label="Plan status"
                value={draft.status}
                onValueChange={(v) => setDraft((d) => ({ ...d, status: pickOne(PLAN_STATUSES, v, d.status) }))}
                options={PLAN_STATUSES.map((s) => ({ value: s, label: s }))}
              />
            </div>
            <div className="min-w-0 space-y-1.5">
              <Label>Enforcement mode</Label>
              <SelectField
                aria-label="Enforcement mode"
                value={draft.enforcement}
                onValueChange={(v) =>
                  setDraft((d) => ({ ...d, enforcement: pickOne(ENFORCEMENT_MODES, v, d.enforcement) }))
                }
                options={ENFORCEMENT_MODES.map((m) => ({ value: m, label: m }))}
              />
            </div>
            <div className="flex min-w-0 items-end gap-2 pb-2">
              <Switch
                id="plan-allow-unlisted"
                checked={draft.allowUnlisted}
                disabled={mode === "raw"}
                onCheckedChange={(v) => setDraft((d) => ({ ...d, allowUnlisted: v }))}
              />
              <Label htmlFor="plan-allow-unlisted" className="aui-mono text-xs">
                allow_unlisted_events
              </Label>
            </div>
          </div>

          <Tabs value={mode} onValueChange={switchMode} className="min-w-0">
            <TabsList>
              <TabsTrigger value="visual">Event rules</TabsTrigger>
              <TabsTrigger value="raw">Raw rules JSON</TabsTrigger>
            </TabsList>

            <TabsContent value="visual" className="mt-3 min-w-0 space-y-3">
              {draft.events.length === 0 ? (
                <p className="text-xs text-ds-muted">No event rules yet. Add one to start the contract.</p>
              ) : null}
              {draft.events.map((ev) => (
                <div key={ev.id} className="min-w-0 space-y-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
                  <div className="flex min-w-0 flex-wrap items-end gap-3">
                    <div className="min-w-0 flex-1 basis-48 space-y-1">
                      <Label htmlFor={`ev-${ev.id}`} className="text-xs">
                        Canonical event name
                      </Label>
                      <Input
                        id={`ev-${ev.id}`}
                        value={ev.name}
                        onChange={(e) => updateEvent(ev.id, { name: e.target.value })}
                        placeholder="purchase"
                        className="aui-mono"
                      />
                    </div>
                    <div className="w-32 space-y-1">
                      <Label htmlFor={`max-${ev.id}`} className="text-xs">
                        Max per minute
                      </Label>
                      <Input
                        id={`max-${ev.id}`}
                        inputMode="numeric"
                        value={ev.maxPerMinute}
                        onChange={(e) => updateEvent(ev.id, { maxPerMinute: e.target.value })}
                        placeholder="-"
                        className="aui-num"
                      />
                    </div>
                    <div className="flex items-center gap-2 pb-2">
                      <Switch
                        id={`strip-${ev.id}`}
                        checked={ev.stripUnknown}
                        onCheckedChange={(v) => updateEvent(ev.id, { stripUnknown: v })}
                      />
                      <Label htmlFor={`strip-${ev.id}`} className="text-xs">
                        Strip unknown properties
                      </Label>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove event rule ${ev.name}`}
                      onClick={() => setDraft((d) => ({ ...d, events: d.events.filter((e) => e.id !== ev.id) }))}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>

                  {ev.properties.length > 0 ? (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[34rem] text-left text-xs">
                        <thead>
                          <tr className="text-ds-muted">
                            <th className="py-1 pr-2 font-medium">Property</th>
                            <th className="py-1 pr-2 font-medium">Type</th>
                            <th className="py-1 pr-2 font-medium">Required</th>
                            <th className="py-1 pr-2 font-medium">Enum (comma-separated)</th>
                            <th className="py-1" aria-label="Remove" />
                          </tr>
                        </thead>
                        <tbody>
                          {ev.properties.map((p) => (
                            <tr key={p.id}>
                              <td className="py-1 pr-2">
                                <Input
                                  aria-label="Property name"
                                  value={p.name}
                                  onChange={(e) => updateProperty(ev.id, p.id, { name: e.target.value })}
                                  placeholder="order_id"
                                  className="aui-mono"
                                />
                              </td>
                              <td className="w-32 py-1 pr-2">
                                <SelectField
                                  aria-label="Property type"
                                  value={p.type}
                                  onValueChange={(v) =>
                                    updateProperty(ev.id, p.id, { type: pickOne(PROPERTY_TYPES, v, p.type) })
                                  }
                                  options={PROPERTY_TYPES.map((t) => ({ value: t, label: t }))}
                                />
                              </td>
                              <td className="py-1 pr-2 text-center">
                                <Checkbox
                                  aria-label="Required"
                                  checked={p.required}
                                  onCheckedChange={(v) => updateProperty(ev.id, p.id, { required: v === true })}
                                />
                              </td>
                              <td className="py-1 pr-2">
                                <Input
                                  aria-label="Enum values"
                                  value={p.enumText}
                                  onChange={(e) => updateProperty(ev.id, p.id, { enumText: e.target.value })}
                                  placeholder="optional"
                                  className="aui-mono"
                                />
                              </td>
                              <td className="py-1 text-right">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  aria-label={`Remove property ${p.name}`}
                                  onClick={() =>
                                    updateEvent(ev.id, {
                                      properties: ev.properties.filter((x) => x.id !== p.id),
                                    })
                                  }
                                >
                                  <Trash2 className="size-3.5" aria-hidden="true" />
                                </Button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="sm"
                    className="gap-1.5"
                    onClick={() =>
                      updateEvent(ev.id, {
                        properties: [
                          ...ev.properties,
                          { id: nextDraftId(), name: "", type: "any", required: false, enumText: "" },
                        ],
                      })
                    }
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    Add property rule
                  </Button>
                </div>
              ))}
              <Button variant="secondary" size="sm" className="gap-1.5" onClick={addEvent}>
                <Plus className="size-3.5" aria-hidden="true" />
                Add event rule
              </Button>
            </TabsContent>

            <TabsContent value="raw" className="mt-3 min-w-0 space-y-2">
              <p className="text-xs text-ds-muted">
                Edit <span className="aui-mono">allow_unlisted_events</span> and{" "}
                <span className="aui-mono">events</span> in bulk. Switching back checks the JSON.
              </p>
              <textarea
                aria-label="Raw rules JSON"
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                spellCheck={false}
                className={textareaClass}
              />
            </TabsContent>
          </Tabs>

          {formError ? (
            <div
              role="alert"
              className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3.5 py-2.5 text-xs text-ds-danger"
            >
              {formError}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-ds-line pt-4">
            {!canWrite ? <ReadOnlyHint /> : null}
            <Button variant="secondary" size="sm" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" disabled={saving || !canWrite} onClick={() => void save()}>
              {saving ? "Saving…" : "Save plan"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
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
