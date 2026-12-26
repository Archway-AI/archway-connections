"use client";

import { Fragment, Suspense, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  KeyRound,
  RefreshCw,
  Search,
  ShieldAlert,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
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
} from "@archwayai/ui/ui";
import {
  CopyButton,
  MAX_RATE_LIMIT_PER_MINUTE,
  MIN_SIGNING_SECRET_LENGTH,
  OneTimeSecret,
  SOURCE_CONSENT_OPTIONS,
  SOURCE_ENVIRONMENT_OPTIONS,
  buildIngestInstructions,
  connectorProviderOf,
  isSystemSource,
  sourceCredentialMode,
  type SourceConsentScope,
  type SourceEnvironment,
} from "../../../components/AddSourceModal.tsx";
import {
  EVENT_KIND_LABEL,
  EVENT_KIND_UPPER,
  EventPayloadInspector,
  formatDebuggerEventTitle,
  formatDebuggerTimestamp,
  inferEventKind,
  type EventKind,
} from "../../../components/EventPayloadInspector.tsx";
import {
  destinationRouting,
  routingIncludesSource as routingHas,
  type DestinationRouting,
} from "../../../components/PipelineTopologyMap.tsx";
import { MiniSparkline, SparklineChart, type SparklinePoint } from "../../../components/SparklineChart.tsx";
import { ConsentPill, StatusPill } from "../../../components/StatusPill.tsx";
import { useStudio } from "../../../components/StudioProvider.tsx";
import {
  prependStreamEvents,
  subscribeStudioEventStream,
  type StreamTransportMode,
} from "../../../lib/studio-sse.ts";
import { formatCsvCell } from "../../../lib/studio-ui-helpers.ts";
import {
  formatCount,
  formatRate,
  formatRelativeTime,
  humanizeDestinationType,
  humanizeSourceKind,
  humanizeSourceName,
} from "../../../lib/format.ts";
import type {
  DeliveryLogEntry,
  DeliveryLogResponse,
  DestinationRecord,
  EventRecord,
  RotateSourceCredentialsPayload,
  RotateSourceCredentialsResponse,
  SchemasResponse,
  SourceConnectorsResponse,
  SourceMetricsResponse,
  SourceRecord,
  StudioDestinationSummary,
  StudioSourceSummary,
  TrackingViolationRecord,
  UpdateDestinationPayload,
  UpdateSourcePayload,
} from "../../../lib/types.ts";

const TABS = ["overview", "debugger", "schema", "settings"] as const;
type WorkspaceTab = (typeof TABS)[number];
const TAB_LABELS: Readonly<Record<WorkspaceTab, string>> = {
  overview: "Overview",
  debugger: "Debugger",
  schema: "Schema",
  settings: "Settings",
};

const SOURCE_DEBUGGER_KINDS: readonly ("all" | EventKind)[] = [
  "all",
  "track",
  "page",
  "identify",
  "screen",
  "group",
  "order",
];

function parseTab(raw: string | null): WorkspaceTab {
  return TABS.find((t) => t === raw) ?? "overview";
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

const READ_ONLY_HINT = "Read-only console role";

export default function SourceWorkspacePage() {
  return (
    <Suspense fallback={<WorkspaceSkeleton />}>
      <SourceWorkspace />
    </Suspense>
  );
}

function WorkspaceSkeleton() {
  return (
    <div className="space-y-4" aria-label="Loading source">
      <div className="h-6 w-56 rounded bg-ds-surface-strong" />
      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="h-16 rounded-ds-md border border-ds-line bg-ds-card" />
        ))}
      </div>
      <div className="h-64 rounded-ds-md border border-ds-line bg-ds-card" />
    </div>
  );
}

function SourceWorkspace() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const tab = parseTab(searchParams.get("tab"));
  const initialSchemaEvent = searchParams.get("event") ?? "";
  const { overview, fetchJson, canWrite } = useStudio();

  const [sources, setSources] = useState<readonly SourceRecord[] | null>(null);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [destinations, setDestinations] = useState<readonly DestinationRecord[] | null>(null);
  const [destinationsError, setDestinationsError] = useState<string | null>(null);
  const [recentEvents, setRecentEvents] = useState<readonly EventRecord[] | null>(null);
  const [schemas, setSchemas] = useState<SchemasResponse | null>(null);
  const [schemaFocusEvent, setSchemaFocusEvent] = useState<string>(initialSchemaEvent);

  const loadSources = useCallback(async () => {
    try {
      const data = await fetchJson<readonly SourceRecord[]>("/api/studio/sources");
      setSources(Array.isArray(data) ? data : []);
      setSourcesError(null);
    } catch (err) {
      setSourcesError(errorMessage(err, "Failed to load sources."));
    }
  }, [fetchJson]);

  const loadDestinations = useCallback(async () => {
    try {
      const data = await fetchJson<readonly DestinationRecord[]>("/api/studio/destinations");
      setDestinations(Array.isArray(data) ? data : []);
      setDestinationsError(null);
    } catch (err) {
      setDestinationsError(errorMessage(err, "Failed to load destinations."));
    }
  }, [fetchJson]);

  const loadSourceTelemetry = useCallback(async () => {
    const [evRes, schemaRes] = await Promise.allSettled([
      fetchJson<readonly EventRecord[]>(`/api/studio/events?source_id=${encodeURIComponent(id)}&limit=150`),
      fetchJson<SchemasResponse>("/api/studio/schemas"),
    ]);
    if (evRes.status === "fulfilled") {
      setRecentEvents(Array.isArray(evRes.value) ? evRes.value : []);
    }
    if (schemaRes.status === "fulfilled") {
      setSchemas(schemaRes.value);
    }
  }, [fetchJson, id]);

  useEffect(() => {
    void loadSources();
    void loadDestinations();
    void loadSourceTelemetry();
  }, [loadSources, loadDestinations, loadSourceTelemetry]);

  const source = useMemo(() => sources?.find((s) => s.id === id) ?? null, [sources, id]);
  const summary: StudioSourceSummary | null = useMemo(
    () => overview?.sources_summary.find((s) => s.id === id) ?? null,
    [overview?.sources_summary, id],
  );
  const destSummaryById = useMemo(
    () => new Map((overview?.destinations_summary ?? []).map((d) => [d.id, d] as const)),
    [overview?.destinations_summary],
  );
  const connectedCount = useMemo(() => {
    if (!destinations) return null;
    return destinations.filter((d) => routingHas(destinationRouting(d), id)).length;
  }, [destinations, id]);

  const sourceViolations = useMemo(
    () => (schemas?.violations ?? []).filter((v) => v.source_id === id || !v.source_id),
    [schemas, id],
  );

  const replaceSource = useCallback((next: Pick<SourceRecord, "id"> & Partial<SourceRecord>) => {
    setSources((prev) => prev?.map((s) => (s.id === next.id ? { ...s, ...next } : s)) ?? prev);
  }, []);

  const setTab = useCallback(
    (next: string, eventName?: string) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set("tab", parseTab(next));
      if (eventName) {
        params.set("event", eventName);
        setSchemaFocusEvent(eventName);
      } else {
        params.delete("event");
      }
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
    },
    [pathname, router, searchParams],
  );

  if (!sources && !sourcesError) return <WorkspaceSkeleton />;

  if (!source) {
    return (
      <EmptyState
        eyebrow="Sources"
        title={sourcesError ? "Source unavailable" : "Source not found"}
        description={
          sourcesError ?? "This source does not exist in the selected workspace, or it was removed."
        }
        primaryLabel="Back to sources"
        primaryHref="/sources"
        {...(sourcesError ? { secondaryLabel: "Retry", onSecondary: () => void loadSources() } : {})}
      />
    );
  }

  const displayName = humanizeSourceName(source.name, source.kind);
  const system = isSystemSource(source);

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {/* Segment-style breadcrumb with inline Source Switcher */}
      <nav aria-label="Breadcrumb" className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-ds-muted">
        <Link href="/sources" className="hover:text-ds-accent hover:underline">
          Sources
        </Link>
        <ChevronRight className="size-3.5 shrink-0 text-ds-dim" aria-hidden="true" />
        {sources && sources.length > 1 ? (
          <SelectField
            aria-label="Switch source"
            value={source.id}
            onValueChange={(nextId) => {
              if (nextId !== source.id) {
                router.push(`/sources/${encodeURIComponent(nextId)}?tab=${tab}`);
              }
            }}
            options={sources.map((s) => ({
              value: s.id,
              label: humanizeSourceName(s.name, s.kind),
            }))}
            className="w-60"
          />
        ) : (
          <span className="truncate font-medium text-ds-foreground">{displayName}</span>
        )}
      </nav>

      {/* Source Title + Status + Environment */}
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <h1 className="truncate text-xl font-semibold tracking-tight text-ds-foreground">{displayName}</h1>
          {source.disabled ? (
            <StatusPill status="disabled" label="Disabled" />
          ) : summary && summary.events_24h === 0 ? (
            <StatusPill status="warning" label="No Recent Data" />
          ) : (
            <StatusPill status="active" label="Enabled" />
          )}
          <Badge tone="neutral" className="uppercase">
            ENV: {source.environment}
          </Badge>
          <Badge tone="neutral">{humanizeSourceKind(source.kind)}</Badge>
          <ConsentPill scope={source.default_consent_scope} />
          {system ? <Badge tone="agent">System source</Badge> : null}
        </div>
      </div>

      {/* 4-Tab Segment Workspace Navigation */}
      <Tabs value={tab} onValueChange={(next) => setTab(next)} className="flex min-w-0 flex-col gap-5">
        <div className="min-w-0 overflow-x-auto">
          <TabsList>
            {TABS.map((t) => (
              <TabsTrigger key={t} value={t}>
                {TAB_LABELS[t]}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

        <TabsContent value="overview" className="m-0">
          <OverviewTab
            source={source}
            summary={summary}
            sources={sources ?? []}
            destinations={destinations}
            destSummaryById={destSummaryById}
            destinationsError={destinationsError}
            recentEvents={recentEvents}
            violationsCount={sourceViolations.length}
            connectedCount={connectedCount}
            canWrite={canWrite}
            reloadDestinations={loadDestinations}
          />
        </TabsContent>

        <TabsContent value="debugger" className="m-0">
          <DebuggerTab
            source={source}
            destinations={destinations ?? []}
            violations={sourceViolations}
            onViewInSchema={(eventName) => setTab("schema", eventName)}
          />
        </TabsContent>

        <TabsContent value="schema" className="m-0">
          <SchemaTab
            sourceId={source.id}
            connectedDestinationsCount={connectedCount}
            initialEventFilter={schemaFocusEvent}
          />
        </TabsContent>

        <TabsContent value="settings" className="m-0">
          <SettingsTab
            source={source}
            schemas={schemas}
            canWrite={canWrite}
            onSourceChanged={replaceSource}
            onOpenSchema={() => setTab("schema")}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}

/* ── Overview tab (Segment-style ingest funnel, event-type breakdown, collapsible setup, connected destinations) ── */

type TogglePlan =
  | { readonly kind: "noop" }
  | { readonly kind: "blocked"; readonly reason: string }
  | { readonly kind: "patch"; readonly sourceIds: readonly string[] };

function planRoutingToggle(
  routing: DestinationRouting,
  sourceId: string,
  workspaceSourceIds: readonly string[],
  connect: boolean,
): TogglePlan {
  if (routing.kind === "unknown") return { kind: "blocked", reason: "Routing filter unavailable." };
  if (routing.kind === "all") {
    if (connect) return { kind: "noop" };
    const others = workspaceSourceIds.filter((sid) => sid !== sourceId);
    if (others.length === 0) {
      return {
        kind: "blocked",
        reason: "This is the only source in the workspace. A destination needs at least one source, so disable the destination instead.",
      };
    }
    return { kind: "patch", sourceIds: others };
  }
  if (connect) {
    return routing.ids.includes(sourceId) ? { kind: "noop" } : { kind: "patch", sourceIds: [...routing.ids, sourceId] };
  }
  const remaining = routing.ids.filter((sid) => sid !== sourceId);
  if (remaining.length === 0) {
    return {
      kind: "blocked",
      reason: "This destination only receives this source. Route another source to it first, or disable the destination.",
    };
  }
  return { kind: "patch", sourceIds: remaining };
}

function routingPatch(dest: DestinationRecord, sourceIds: readonly string[]): UpdateDestinationPayload {
  const filter = dest.event_filter ?? {};
  const include = filter["include"];
  const exclude = filter["exclude"];
  const when = filter["when"];
  return {
    event_filter: {
      ...(Array.isArray(include) ? { include: include as readonly string[] } : {}),
      ...(Array.isArray(exclude) ? { exclude: exclude as readonly string[] } : {}),
      ...(when !== undefined && when !== null ? { when } : {}),
      source_ids: sourceIds,
    },
    expected_updated_at: dest.updated_at,
  };
}

function OverviewTab({
  source,
  summary,
  sources,
  destinations,
  destSummaryById,
  destinationsError,
  recentEvents,
  violationsCount,
  connectedCount,
  canWrite,
  reloadDestinations,
}: {
  readonly source: SourceRecord;
  readonly summary: StudioSourceSummary | null;
  readonly sources: readonly SourceRecord[];
  readonly destinations: readonly DestinationRecord[] | null;
  readonly destSummaryById: ReadonlyMap<string, StudioDestinationSummary>;
  readonly destinationsError: string | null;
  readonly recentEvents: readonly EventRecord[] | null;
  readonly violationsCount: number;
  readonly connectedCount: number | null;
  readonly canWrite: boolean;
  readonly reloadDestinations: () => Promise<void>;
}) {
  const { fetchJson, mutateJson } = useStudio();
  const [setupOpen, setSetupOpen] = useState(false);
  const [breakdownMode, setBreakdownMode] = useState<"type" | "name">("type");
  const [metrics, setMetrics] = useState<SourceMetricsResponse | null>(null);
  const [metricsUnavailable, setMetricsUnavailable] = useState(false);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [rowErrors, setRowErrors] = useState<Readonly<Record<string, string>>>({});
  const workspaceSourceIds = useMemo(() => sources.map((s) => s.id), [sources]);

  useEffect(() => {
    const controller = new AbortController();
    setMetricsUnavailable(false);
    fetchJson<SourceMetricsResponse>(
      `/api/studio/sources/${encodeURIComponent(source.id)}/metrics?hours=24`,
      controller.signal,
    )
      .then(setMetrics)
      .catch(() => {
        if (!controller.signal.aborted) {
          setMetrics(null);
          setMetricsUnavailable(true);
        }
      });
    return () => controller.abort();
  }, [fetchJson, source.id]);

  const hourlyPoints: readonly SparklinePoint[] | null = useMemo(
    () =>
      metrics
        ? metrics.hourly_24h.map((bucket) => ({
            label: bucket.hour,
            value: bucket.received,
          }))
        : null,
    [metrics],
  );

  const hourlyByKind = useMemo(() => {
    if (!metrics) return new Map<string, readonly number[]>();
    return new Map<string, readonly number[]>([
      [EVENT_KIND_LABEL.track, metrics.hourly_24h.map((b) => b.track)],
      [EVENT_KIND_LABEL.page, metrics.hourly_24h.map((b) => b.page)],
      [EVENT_KIND_LABEL.identify, metrics.hourly_24h.map((b) => b.identify)],
      [EVENT_KIND_LABEL.screen, metrics.hourly_24h.map((b) => b.screen)],
      [EVENT_KIND_LABEL.order, metrics.hourly_24h.map((b) => b.order)],
    ]);
  }, [metrics]);

  const mode = sourceCredentialMode(source);
  const instructions = mode === "system" ? null : buildIngestInstructions(source.kind, source.id);

  const eventTypeBreakdown = useMemo(() => {
    const counts = new Map<EventKind, number>();
    const list = recentEvents ?? [];
    for (const ev of list) {
      const k = inferEventKind(ev);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([kind, count]) => ({
        label: EVENT_KIND_LABEL[kind],
        count,
        share: list.length > 0 ? count / list.length : null,
      }));
  }, [recentEvents]);

  const eventNameBreakdown = useMemo(() => {
    const counts = new Map<string, number>();
    const list = recentEvents ?? [];
    for (const ev of list) {
      counts.set(ev.event_name, (counts.get(ev.event_name) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([name, count]) => ({
        label: name,
        count,
        share: list.length > 0 ? count / list.length : null,
      }));
  }, [recentEvents]);

  const activeRows = breakdownMode === "type" ? eventTypeBreakdown : eventNameBreakdown;

  const connectedDestinations = useMemo(
    () => (destinations ?? []).filter((d) => routingHas(destinationRouting(d), source.id)),
    [destinations, source.id],
  );
  const enabledConnected = connectedDestinations.filter((d) => d.enabled).length;
  const disabledConnected = connectedDestinations.length - enabledConnected;

  const toggle = async (dest: DestinationRecord, connect: boolean) => {
    const plan = planRoutingToggle(destinationRouting(dest), source.id, workspaceSourceIds, connect);
    if (plan.kind === "noop") return;
    if (plan.kind === "blocked") {
      setRowErrors((prev) => ({ ...prev, [dest.id]: plan.reason }));
      return;
    }
    setPending((prev) => new Set(prev).add(dest.id));
    setRowErrors(({ [dest.id]: _dropped, ...rest }) => rest);
    try {
      await mutateJson<DestinationRecord>(`/api/studio/destinations/${encodeURIComponent(dest.id)}`, {
        method: "PATCH",
        body: routingPatch(dest, plan.sourceIds),
      });
    } catch (err) {
      setRowErrors((prev) => ({ ...prev, [dest.id]: errorMessage(err, "Could not update routing.") }));
    } finally {
      await reloadDestinations();
      setPending((prev) => {
        const next = new Set(prev);
        next.delete(dest.id);
        return next;
      });
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {/* Collapsible quick-install snippet */}
      {instructions ? (
        <div className="rounded-ds-md border border-ds-line bg-ds-card">
          <button
            type="button"
            aria-expanded={setupOpen}
            onClick={() => setSetupOpen((v) => !v)}
            className="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-2.5 text-left text-xs font-medium text-ds-foreground hover:bg-ds-subtle/60"
          >
            <span className="flex items-center gap-1.5">
              {setupOpen ? (
                <ChevronDown className="size-3.5 text-ds-muted" aria-hidden="true" />
              ) : (
                <ChevronRight className="size-3.5 text-ds-muted" aria-hidden="true" />
              )}
              <span>Add Connections to {humanizeSourceName(source.name, source.kind)}</span>
            </span>
            <span className="aui-mono hidden text-[0.6875rem] text-ds-muted sm:inline">
              {instructions.endpoint}
            </span>
          </button>
          {setupOpen ? (
            <div className="space-y-3 border-t border-ds-line p-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <CopyRow label="Source ID" value={source.id} />
                <CopyRow label="Endpoint" value={instructions.endpoint} />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[0.6875rem] font-medium text-ds-muted">Ingest snippet</span>
                  <CopyButton value={instructions.snippet} label="Copy snippet" />
                </div>
                <pre className="aui-mono overflow-x-auto rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-[0.75rem] leading-relaxed text-ds-foreground">
                  {instructions.snippet}
                </pre>
                <p className="text-[0.6875rem] text-ds-muted">{instructions.note}</p>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Segment-style Ingest Funnel Flow Strip */}
      <section aria-label="Source ingest flow" className="grid min-w-0 items-center gap-3 md:grid-cols-[1fr_auto_1fr_auto_1fr]">
        <div className="min-w-0 rounded-ds-md border border-ds-accent bg-ds-card p-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="text-xs font-medium text-ds-muted">Successfully received (24h)</div>
              <div className="aui-num mt-1 text-2xl font-semibold tracking-tight text-ds-foreground">
                {summary ? formatCount(summary.events_24h) : metrics ? formatCount(metrics.total_24h) : "-"}
              </div>
            </div>
            {metrics ? (
              <MiniSparkline
                values={metrics.hourly_24h.map((b) => b.received)}
                label="24-hour received events"
                className="mt-1 h-6 w-20"
              />
            ) : null}
          </div>
          <div className="aui-num mt-1 text-[0.6875rem] text-ds-muted">
            {summary ? `${formatCount(summary.events_total)} total · last ${formatRelativeTime(summary.last_event_at)}` : "-"}
          </div>
        </div>

        <div className="hidden justify-center text-ds-dim md:flex" aria-hidden="true">
          <ArrowRight className="size-4" />
        </div>

        <div className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-4">
          <div className="text-xs font-medium text-ds-muted">Contract violations</div>
          <div className={`aui-num mt-1 text-2xl font-semibold tracking-tight ${violationsCount > 0 ? "text-ds-danger" : "text-ds-foreground"}`}>
            {formatCount(violationsCount)}
          </div>
          <div className="aui-num mt-1 text-[0.6875rem] text-ds-muted">
            Rate limit: {formatCount(source.rate_limit_per_minute)}/min
          </div>
        </div>

        <div className="hidden justify-center text-ds-dim md:flex" aria-hidden="true">
          <ArrowRight className="size-4" />
        </div>

        <div className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-4">
          <div className="text-xs font-medium text-ds-muted">Eligible routes</div>
          <div className="aui-num mt-1 text-2xl font-semibold tracking-tight text-ds-foreground">
            {formatCount(connectedCount)}
          </div>
          <div className="aui-num mt-1 text-[0.6875rem] text-ds-muted">
            {formatCount(enabledConnected)} enabled · {formatCount(disabledConnected)} disabled
          </div>
        </div>
      </section>

      {/* Event Breakdown Card (Event type | Event name) */}
      <Card className="min-w-0">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>Events received from {humanizeSourceName(source.name, source.kind)}</CardTitle>
            <CardDescription>
              Distribution across the latest <span className="aui-num">{formatCount(recentEvents?.length ?? 0)}</span> events from this source.
            </CardDescription>
          </div>
          <div role="tablist" aria-label="Breakdown dimension" className="inline-flex rounded-ds-sm border border-ds-line bg-ds-subtle p-0.5">
            {(
              [
                { id: "type", label: "Event type" },
                { id: "name", label: "Event name" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={breakdownMode === opt.id}
                onClick={() => setBreakdownMode(opt.id)}
                className={`cursor-pointer rounded-ds-sm px-2.5 py-1 text-xs font-medium transition-colors ${
                  breakdownMode === opt.id
                    ? "bg-ds-card text-ds-foreground shadow-sm"
                    : "text-ds-muted hover:text-ds-foreground"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          {!metricsUnavailable ? (
            <div className="rounded-ds-sm border border-ds-line bg-ds-subtle/30 p-3.5">
              <SparklineChart
                data={hourlyPoints}
                primaryLabel="Received events"
                emptyText="No hourly ingest recorded for this source in the last 24 hours."
              />
            </div>
          ) : null}
          {recentEvents === null ? (
            <p className="text-xs text-ds-muted">Loading recent event distribution…</p>
          ) : activeRows.length === 0 ? (
            <p className="text-xs text-ds-muted">No recent events recorded for this source yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[28rem] text-left text-xs">
                <thead>
                  <tr className="border-b border-ds-line text-ds-muted">
                    <th className="py-2 pr-3 font-medium">
                      {breakdownMode === "type" ? "Event type" : "Event name"}
                    </th>
                    <th className="py-2 pr-3 font-medium">
                      {breakdownMode === "type" ? "24h trend & share" : "Share of recent events"}
                    </th>
                    <th className="py-2 text-right font-medium">Event count</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ds-line-soft">
                  {activeRows.map((row) => {
                    const trendSeries = breakdownMode === "type" ? hourlyByKind.get(row.label) : undefined;
                    return (
                      <tr key={row.label}>
                        <td className="py-2.5 pr-3 font-medium text-ds-foreground">{row.label}</td>
                        <td className="py-2.5 pr-3">
                          <div className="flex items-center gap-3">
                            {trendSeries ? (
                              <MiniSparkline
                                values={trendSeries}
                                label={`${row.label} 24-hour trend`}
                                className="h-4 w-20"
                              />
                            ) : (
                              <div className="h-1.5 w-32 overflow-hidden rounded-full bg-ds-subtle">
                                <div
                                  className="h-full rounded-full bg-ds-accent"
                                  style={{ width: `${row.share !== null ? Math.max(4, Math.round(row.share * 100)) : 0}%` }}
                                />
                              </div>
                            )}
                            <span className="aui-num text-[0.6875rem] text-ds-muted">
                              {formatRate(row.share)} of events
                            </span>
                          </div>
                        </td>
                        <td className="aui-num py-2.5 text-right font-medium text-ds-foreground">
                          {formatCount(row.count)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Bottom Destinations Table with 24h Delivery Metrics + Connect/Disconnect Switch */}
      <Card className="min-w-0">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <CardTitle>Destinations</CardTitle>
            <CardDescription className="aui-num">
              {formatCount(enabledConnected)} Enabled, {formatCount(disabledConnected)} Disabled connected to this source
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!canWrite ? <span className="text-xs text-ds-muted">{READ_ONLY_HINT}</span> : null}
            <Link
              href="/destinations?add=1"
              className="inline-flex items-center gap-1 rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-1.5 text-xs font-medium text-ds-accent hover:bg-ds-subtle"
            >
              <span>Add Destination</span>
            </Link>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {destinationsError ? (
            <p role="alert" className="text-xs text-ds-danger">
              {destinationsError}
            </p>
          ) : null}
          {destinations === null && !destinationsError ? (
            <p className="text-xs text-ds-muted">Loading destinations…</p>
          ) : destinations && destinations.length === 0 ? (
            <p className="text-xs text-ds-muted">No destinations in this workspace yet.</p>
          ) : destinations ? (
            <div className="overflow-x-auto rounded-ds-sm border border-ds-line">
              <table className="w-full min-w-[44rem] text-left text-xs">
                <thead>
                  <tr className="border-b border-ds-line bg-ds-subtle/60 text-[0.6875rem] font-medium tracking-wide text-ds-muted uppercase">
                    <th className="py-2.5 pl-4 pr-3">Name</th>
                    <th className="py-2.5 pr-3">Delivery metrics (24h)</th>
                    <th className="py-2.5 pr-3">Status</th>
                    <th className="py-2.5 pr-4 text-right">Route this source</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ds-line-soft bg-ds-card">
                  {destinations.map((dest) => {
                    const routing = destinationRouting(dest);
                    const connected = routingHas(routing, source.id);
                    const destSum = destSummaryById.get(dest.id);
                    const busy = pending.has(dest.id);
                    const rowError = rowErrors[dest.id];
                    return (
                      <Fragment key={dest.id}>
                        <tr className="hover:bg-ds-subtle/40">
                          <td className="py-3 pl-4 pr-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Link
                                href={`/destinations/${encodeURIComponent(dest.id)}`}
                                className="font-medium text-ds-accent hover:underline"
                              >
                                {dest.name}
                              </Link>
                              {routing.kind === "all" ? <Badge tone="neutral">All sources</Badge> : null}
                              {dest.test_mode ? <Badge tone="warn">Test mode</Badge> : null}
                            </div>
                            <div className="text-[0.6875rem] text-ds-muted">
                              {humanizeDestinationType(dest.type)}
                            </div>
                          </td>
                          <td className="py-3 pr-3">
                            {!dest.enabled ? (
                              <span className="text-ds-muted">Destination is disabled</span>
                            ) : destSum ? (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge tone="ok" className="aui-num">
                                  {formatCount(destSum.delivered_24h)} delivered
                                </Badge>
                                <Badge tone={destSum.failed_24h > 0 ? "err" : "neutral"} className="aui-num">
                                  {formatCount(destSum.failed_24h)} failed
                                </Badge>
                              </div>
                            ) : (
                              <span className="text-ds-muted">-</span>
                            )}
                          </td>
                          <td className="py-3 pr-3 whitespace-nowrap">
                            <StatusPill
                              status={
                                dest.needs_reauth
                                  ? "reauth"
                                  : dest.paused_reason
                                    ? "paused"
                                    : dest.enabled
                                      ? "active"
                                      : "disabled"
                              }
                              label={
                                dest.needs_reauth
                                  ? "Needs reauth"
                                  : dest.paused_reason
                                    ? "Paused"
                                    : dest.enabled
                                      ? "Enabled"
                                      : "Disabled"
                              }
                            />
                          </td>
                          <td className="py-3 pr-4 text-right whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-2">
                              <span className="text-[0.6875rem] text-ds-muted">
                                {busy ? "Saving…" : connected ? "Connected" : "Off"}
                              </span>
                              <Switch
                                checked={connected}
                                disabled={!canWrite || busy}
                                aria-label={`${connected ? "Disconnect" : "Connect"} ${dest.name}`}
                                title={canWrite ? undefined : READ_ONLY_HINT}
                                onCheckedChange={(next) => void toggle(dest, next)}
                              />
                            </div>
                          </td>
                        </tr>
                        {rowError ? (
                          <tr>
                            <td colSpan={4} className="bg-ds-danger-soft px-4 py-1.5 text-[0.6875rem] text-ds-danger">
                              {rowError}
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

function CopyRow({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-[0.6875rem] font-medium text-ds-muted">{label}</span>
      <div className="flex min-w-0 items-center gap-2">
        <code className="aui-mono min-w-0 flex-1 break-all rounded-ds-sm border border-ds-line bg-ds-subtle px-2.5 py-1.5 text-[0.75rem] text-ds-foreground">
          {value}
        </code>
        <CopyButton value={value} />
      </div>
    </div>
  );
}

/* ── Debugger tab (Real-time by default, Live|Pause, Track/Page/Identify/Screen/Order, Pretty/Raw/Violations) ── */

const LIVE_POLL_MS = 4000;

function DebuggerTab({
  source,
  destinations,
  violations,
  onViewInSchema,
}: {
  readonly source: SourceRecord;
  readonly destinations: readonly DestinationRecord[];
  readonly violations: readonly TrackingViolationRecord[];
  readonly onViewInSchema: (eventName: string) => void;
}) {
  const { activeWorkspaceId, fetchJson, refreshOverview } = useStudio();
  const [events, setEvents] = useState<readonly EventRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [live, setLive] = useState(true);
  const [streamMode, setStreamMode] = useState<StreamTransportMode>("connecting");
  const [kindFilter, setKindFilter] = useState<"all" | EventKind>("all");
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const data = await fetchJson<readonly EventRecord[]>(
          `/api/studio/events?source_id=${encodeURIComponent(source.id)}&limit=150`,
        );
        const list = Array.isArray(data) ? data : [];
        setEvents(list);
        setSelectedKey((prev) => {
          if (prev && list.some((e) => String(e.id) === prev)) return prev;
          return list[0] ? String(list[0].id) : null;
        });
        setError(null);
      } catch (err) {
        setError(errorMessage(err, "Failed to load events."));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [fetchJson, source.id],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Real-time Server-Sent Events stream with Bearer auth + automatic fallback to polling
  useEffect(() => {
    if (!live) {
      setStreamMode("paused");
      return;
    }
    const controller = new AbortController();
    setStreamMode("connecting");
    subscribeStudioEventStream({
      path: `/api/studio/events/stream?source_id=${encodeURIComponent(source.id)}&poll_ms=1000`,
      workspaceId: activeWorkspaceId,
      signal: controller.signal,
      onModeChange: setStreamMode,
      onUnauthorized: () => {
        void refreshOverview();
      },
      onEvent: (incoming) => {
        setEvents((prev) => prependStreamEvents(prev ?? [], [incoming], 150));
        setSelectedKey((prev) => prev ?? String(incoming.id));
      },
    });
    return () => controller.abort();
  }, [live, source.id, activeWorkspaceId, refreshOverview]);

  useEffect(() => {
    if (!live || streamMode !== "polling") return;
    const timer = window.setInterval(() => void load(true), LIVE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [live, streamMode, load]);

  const destinationMap = useMemo(
    () =>
      new Map(
        destinations.map((d) => [d.id, { name: d.name, type: d.type }] as const),
      ),
    [destinations],
  );

  const violationsByEventId = useMemo(() => {
    const map = new Map<string, TrackingViolationRecord[]>();
    for (const v of violations) {
      if (v.source_id !== source.id) continue;
      const arr = map.get(v.event_id);
      if (arr) arr.push(v);
      else map.set(v.event_id, [v]);
    }
    return map;
  }, [violations, source.id]);

  const fetchEventLog = useCallback(
    async (rowId: string): Promise<readonly DeliveryLogEntry[]> => {
      const res = await fetchJson<DeliveryLogResponse>(
        `/api/studio/log?event_row_id=${encodeURIComponent(rowId)}&limit=30`,
      );
      return res.entries ?? [];
    },
    [fetchJson],
  );

  const kindCounts = useMemo(() => {
    const counts: Record<"all" | EventKind, number> = {
      all: 0,
      track: 0,
      page: 0,
      identify: 0,
      screen: 0,
      group: 0,
      order: 0,
    };
    for (const ev of events ?? []) {
      counts.all += 1;
      counts[inferEventKind(ev)] += 1;
    }
    return counts;
  }, [events]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (events ?? []).filter((ev) => {
      if (kindFilter !== "all" && inferEventKind(ev) !== kindFilter) return false;
      if (!needle) return true;
      return `${ev.event_name} ${formatDebuggerEventTitle(ev)} ${ev.event_id} ${JSON.stringify(ev.payload)}`
        .toLowerCase()
        .includes(needle);
    });
  }, [events, kindFilter, search]);

  const selected = useMemo(
    () => filtered.find((ev) => String(ev.id) === selectedKey) ?? filtered[0] ?? null,
    [filtered, selectedKey],
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {/* Toolbar: Live | Pause + Search + Event Type chips + Full Debugger link */}
      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
        <div
          role="group"
          aria-label="Live stream toggle"
          className="inline-flex rounded-ds-sm border border-ds-line bg-ds-subtle p-0.5"
        >
          <button
            type="button"
            aria-pressed={live}
            onClick={() => setLive(true)}
            className={`inline-flex cursor-pointer items-center gap-1.5 rounded-ds-sm px-2.5 py-1 text-xs font-medium transition-colors ${
              live
                ? "bg-ds-card text-ds-foreground shadow-sm"
                : "text-ds-muted hover:text-ds-foreground"
            }`}
          >
            <span className="relative flex size-2" aria-hidden="true">
              {live ? (
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-ds-success opacity-60" />
              ) : null}
              <span className={`relative inline-flex size-2 rounded-full ${live ? "bg-ds-success" : "bg-ds-dim"}`} />
            </span>
            <span>
              {live
                ? streamMode === "sse"
                  ? "Live · SSE"
                  : streamMode === "polling"
                    ? "Live · Polling"
                    : "Live"
                : "Live"}
            </span>
          </button>
          <button
            type="button"
            aria-pressed={!live}
            onClick={() => setLive(false)}
            className={`cursor-pointer rounded-ds-sm px-2.5 py-1 text-xs font-medium transition-colors ${
              !live
                ? "bg-ds-card text-ds-foreground shadow-sm"
                : "text-ds-muted hover:text-ds-foreground"
            }`}
          >
            Pause
          </button>
        </div>

        <div className="relative min-w-0 flex-1 basis-56">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
            aria-hidden="true"
          />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Type to search events, paths, users, or payload…"
            aria-label="Search source events"
            className="pl-8"
          />
        </div>

        <Button size="sm" variant="secondary" onClick={() => void load()} disabled={loading} className="gap-1.5">
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          <span>Refresh</span>
        </Button>

        <Link
          href={`/debugger?source=${encodeURIComponent(source.id)}`}
          className="inline-flex items-center gap-1 text-xs font-medium text-ds-accent hover:underline"
        >
          <span>Full Debugger</span>
          <ArrowUpRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>

      {/* Event Type Chips: All | Track | Page | Identify | Screen | Group | Order */}
      <div role="group" aria-label="Filter by event type" className="flex min-w-0 flex-wrap items-center gap-1.5">
        {SOURCE_DEBUGGER_KINDS.map((k) => {
          const active = kindFilter === k;
          return (
            <button
              key={k}
              type="button"
              aria-pressed={active}
              onClick={() => setKindFilter(k)}
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                active
                  ? "border-ds-accent bg-ds-accent-soft text-ds-accent"
                  : "border-ds-line bg-ds-card text-ds-muted hover:text-ds-foreground"
              }`}
            >
              <span>{k === "all" ? "All" : EVENT_KIND_LABEL[k]}</span>
              <span className="aui-num text-[0.6875rem]">{formatCount(kindCounts[k])}</span>
            </button>
          );
        })}
      </div>

      {error ? (
        <p role="alert" className="text-xs text-ds-danger">
          {error}
        </p>
      ) : null}

      <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
        {/* Left Pane: Dense Segment-style Event Stream */}
        <Card className="min-w-0 overflow-hidden">
          <CardHeader className="border-b border-ds-line py-3">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-sm">Real-time event stream</CardTitle>
              <span className="aui-num text-xs text-ds-muted">
                {formatCount(filtered.length)} events
              </span>
            </div>
          </CardHeader>
          {events === null ? (
            <CardContent className="py-8 text-xs text-ds-muted">Loading live events…</CardContent>
          ) : filtered.length === 0 ? (
            <CardContent className="py-10 text-center text-xs text-ds-muted">
              {events.length === 0
                ? "Waiting for events to flow through this source…"
                : "No events match your search or type filter."}
            </CardContent>
          ) : (
            <ul className="max-h-[42rem] divide-y divide-ds-line-soft overflow-y-auto">
              {filtered.map((ev) => {
                const key = String(ev.id);
                const active = selected !== null && String(selected.id) === key;
                const kind = inferEventKind(ev);
                const vCount = violationsByEventId.get(ev.event_id)?.length ?? 0;
                const failed = ev.deliveries.some(
                  (d) => d.status === "dead" || d.status === "dropped" || d.status === "failed",
                );
                return (
                  <li key={key}>
                    <button
                      type="button"
                      onClick={() => setSelectedKey(key)}
                      aria-pressed={active}
                      className={`flex w-full min-w-0 cursor-pointer items-center justify-between gap-2.5 px-3.5 py-2.5 text-left text-xs transition-colors ${
                        active ? "bg-ds-accent-soft" : "hover:bg-ds-subtle"
                      }`}
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        {vCount > 0 || failed ? (
                          <AlertTriangle
                            className="size-3.5 shrink-0 text-ds-danger"
                            aria-label={vCount > 0 ? "Violation" : "Delivery failed"}
                          />
                        ) : (
                          <CheckCircle2
                            className="size-3.5 shrink-0 text-ds-accent"
                            aria-label="Allowed"
                          />
                        )}
                        <span className="w-16 shrink-0 text-[0.6875rem] font-semibold tracking-wide text-ds-muted">
                          {EVENT_KIND_UPPER[kind]}
                        </span>
                        <span className="truncate font-medium text-ds-foreground">
                          {formatDebuggerEventTitle(ev)}
                        </span>
                      </span>
                      <span className="aui-num shrink-0 text-[0.6875rem] text-ds-muted">
                        {formatDebuggerTimestamp(ev.received_at)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        {/* Right Pane: Shared Segment-grade Pretty | Raw | Violations Inspector */}
        {selected ? (
          <EventPayloadInspector
            key={String(selected.id)}
            event={selected}
            sourceName={humanizeSourceName(source.name, source.kind)}
            sourceKind={source.kind}
            destinationMap={destinationMap}
            violations={violationsByEventId.get(selected.event_id)}
            onViewInSchema={onViewInSchema}
            fetchEventLog={fetchEventLog}
          />
        ) : (
          <Card className="min-w-0">
            <CardContent className="py-16 text-center text-xs text-ds-muted">
              Select an event on the left to inspect its Pretty call, Raw JSON, violations, and destination deliveries.
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}

/* ── Schema tab (Segment-style Track/Identify/Page/Screen/Group sub-tabs + expandable field-shape tree table + CSV) ── */

interface ObservedPropertyShape {
  readonly name: string;
  readonly types: readonly string[];
  readonly count: number;
}

interface ObservedEventShape {
  readonly name: string;
  readonly kind: EventKind;
  readonly count: number;
  readonly lastSeen: string;
  readonly deliveredDestinations: number;
  readonly properties: readonly ObservedPropertyShape[];
}

function jsTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function observeEventShapes(events: readonly EventRecord[]): readonly ObservedEventShape[] {
  const byName = new Map<
    string,
    {
      kind: EventKind;
      count: number;
      lastSeen: string;
      destIds: Set<string>;
      props: Map<string, { count: number; types: Set<string> }>;
    }
  >();

  for (const ev of events) {
    const kind = inferEventKind(ev);
    const entry = byName.get(ev.event_name) ?? {
      kind,
      count: 0,
      lastSeen: ev.received_at,
      destIds: new Set<string>(),
      props: new Map(),
    };
    entry.count += 1;
    if (Date.parse(ev.received_at) > Date.parse(entry.lastSeen)) entry.lastSeen = ev.received_at;
    for (const del of ev.deliveries) {
      entry.destIds.add(del.destination_id);
    }
    const bag =
      kind === "identify" &&
      ev.payload["traits"] &&
      typeof ev.payload["traits"] === "object" &&
      !Array.isArray(ev.payload["traits"])
        ? (ev.payload["traits"] as Record<string, unknown>)
        : ev.payload["properties"] &&
            typeof ev.payload["properties"] === "object" &&
            !Array.isArray(ev.payload["properties"])
          ? (ev.payload["properties"] as Record<string, unknown>)
          : null;
    if (bag) {
      for (const [key, val] of Object.entries(bag)) {
        const prop = entry.props.get(key) ?? { count: 0, types: new Set<string>() };
        prop.count += 1;
        prop.types.add(jsTypeOf(val));
        entry.props.set(key, prop);
      }
    }
    byName.set(ev.event_name, entry);
  }

  return [...byName.entries()]
    .map(([name, e]) => ({
      name,
      kind: e.kind,
      count: e.count,
      lastSeen: e.lastSeen,
      deliveredDestinations: e.destIds.size,
      properties: [...e.props.entries()]
        .map(([propName, p]) => ({
          name: propName,
          types: [...p.types].sort(),
          count: p.count,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function SchemaTab({
  sourceId,
  connectedDestinationsCount,
  initialEventFilter,
}: {
  readonly sourceId: string;
  readonly connectedDestinationsCount: number | null;
  readonly initialEventFilter: string;
}) {
  const { fetchJson } = useStudio();
  const [events, setEvents] = useState<readonly EventRecord[] | null>(null);
  const [schemas, setSchemas] = useState<SchemasResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [schemasError, setSchemasError] = useState<string | null>(null);
  const [kindTab, setKindTab] = useState<"all" | "track" | "identify" | "page" | "screen" | "group">("all");
  const [search, setSearch] = useState(initialEventFilter);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => (initialEventFilter ? new Set([initialEventFilter]) : new Set()),
  );

  useEffect(() => {
    if (initialEventFilter) {
      setSearch(initialEventFilter);
      setExpanded(new Set([initialEventFilter]));
    }
  }, [initialEventFilter]);

  useEffect(() => {
    const controller = new AbortController();
    fetchJson<readonly EventRecord[]>(
      `/api/studio/events?source_id=${encodeURIComponent(sourceId)}&limit=200`,
      controller.signal,
    )
      .then((data) => setEvents(Array.isArray(data) ? data : []))
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(err, "Failed to load events."));
      });
    fetchJson<SchemasResponse>("/api/studio/schemas", controller.signal)
      .then(setSchemas)
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setSchemasError(errorMessage(err, "Failed to load tracking plans."));
      });
    return () => controller.abort();
  }, [fetchJson, sourceId]);

  const observed = useMemo(() => observeEventShapes(events ?? []), [events]);
  const activePlans = useMemo(
    () => (schemas?.tracking_plans ?? []).filter((plan) => plan.status === "active"),
    [schemas],
  );
  const plannedNames = useMemo(() => {
    const names = new Set<string>();
    for (const plan of activePlans) for (const name of Object.keys(plan.rules.events ?? {})) names.add(name);
    return names;
  }, [activePlans]);
  const violationsByName = useMemo(() => {
    const map = new Map<string, number>();
    for (const v of schemas?.violations ?? []) {
      if (v.source_id && v.source_id !== sourceId) continue;
      map.set(v.event_name, (map.get(v.event_name) ?? 0) + 1);
    }
    return map;
  }, [schemas, sourceId]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return observed.filter((row) => {
      if (kindTab !== "all") {
        if (kindTab === "track" && row.kind !== "track" && row.kind !== "order") return false;
        if (kindTab !== "track" && row.kind !== kindTab) return false;
      }
      if (!needle) return true;
      return (
        row.name.toLowerCase().includes(needle) ||
        row.properties.some((p) => p.name.toLowerCase().includes(needle))
      );
    });
  }, [observed, kindTab, search]);

  const toggleExpand = (name: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const downloadCsv = () => {
    const rows = [
      ["event_name", "type", "property_name", "observed_types", "allowed_count", "blocked_count", "last_seen"].join(","),
    ];
    for (const ev of filtered) {
      const blocked = violationsByName.get(ev.name) ?? 0;
      rows.push([formatCsvCell(ev.name), formatCsvCell(ev.kind), formatCsvCell(""), formatCsvCell(""), ev.count, blocked, formatCsvCell(ev.lastSeen)].join(","));
      for (const prop of ev.properties) {
        rows.push(
          [formatCsvCell(ev.name), formatCsvCell(ev.kind), formatCsvCell(prop.name), formatCsvCell(prop.types.join("|")), prop.count, 0, formatCsvCell(ev.lastSeen)].join(","),
        );
      }
    }
    const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `source-schema-${sourceId.slice(0, 8)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const coverageKnown = schemas !== null && activePlans.length > 0;
  const totalAllowed = filtered.reduce((sum, r) => sum + r.count, 0);
  const totalBlocked = filtered.reduce((sum, r) => sum + (violationsByName.get(r.name) ?? 0), 0);

  return (
    <Card className="min-w-0">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <CardTitle>Source Schema</CardTitle>
          <CardDescription>
            Observed events and property shapes from the latest <span className="aui-num">200</span> events.
            Click any event row to inspect its field schema.
          </CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            disabled={filtered.length === 0}
            onClick={downloadCsv}
            className="gap-1.5"
          >
            <Download className="size-3.5" aria-hidden="true" />
            <span>Download CSV</span>
          </Button>
          <Link
            href="/schemas"
            className="inline-flex items-center gap-1 rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-1.5 text-xs font-medium text-ds-accent hover:bg-ds-subtle"
          >
            <span>Manage Tracking Plans</span>
          </Link>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {/* Sub-tabs: All | Track | Identify | Page | Screen | Group + summary totals */}
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-ds-line pb-3">
          <div role="tablist" aria-label="Schema event category" className="inline-flex flex-wrap gap-1 rounded-ds-sm border border-ds-line bg-ds-subtle p-0.5">
            {(
              [
                { id: "all", label: "All" },
                { id: "track", label: "Track" },
                { id: "identify", label: "Identify" },
                { id: "page", label: "Page" },
                { id: "screen", label: "Screen" },
                { id: "group", label: "Group" },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={kindTab === t.id}
                onClick={() => setKindTab(t.id)}
                className={`cursor-pointer rounded-ds-sm px-2.5 py-1 text-xs font-medium transition-colors ${
                  kindTab === t.id
                    ? "bg-ds-card text-ds-foreground shadow-sm"
                    : "text-ds-muted hover:text-ds-foreground"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs">
            <div>
              <span className="text-ds-muted">Allowed </span>
              <span className="aui-num font-semibold text-ds-foreground">{formatCount(totalAllowed)}</span>
            </div>
            <div>
              <span className="text-ds-muted">Blocked </span>
              <span className={`aui-num font-semibold ${totalBlocked > 0 ? "text-ds-danger" : "text-ds-foreground"}`}>
                {formatCount(totalBlocked)}
              </span>
            </div>
            <div>
              <span className="text-ds-muted">Distinct events </span>
              <span className="aui-num font-semibold text-ds-foreground">{formatCount(filtered.length)}</span>
            </div>
          </div>
        </div>

        <div className="relative max-w-md">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
            aria-hidden="true"
          />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={`Search ${formatCount(observed.length)} event or property names…`}
            aria-label="Search schema events"
            className="pl-8"
          />
        </div>

        {error ? (
          <p role="alert" className="text-xs text-ds-danger">
            {error}
          </p>
        ) : null}
        {schemasError ? (
          <p role="alert" className="text-xs text-ds-warning">
            Tracking plans unavailable: {schemasError}
          </p>
        ) : null}

        {events === null && !error ? (
          <p className="text-xs text-ds-muted">Loading schema…</p>
        ) : filtered.length === 0 ? (
          <p className="text-xs text-ds-muted">
            {observed.length === 0
              ? "No events received from this source yet."
              : "No observed events match the active filter."}
          </p>
        ) : (
          <div className="overflow-x-auto rounded-ds-sm border border-ds-line">
            <table className="w-full min-w-[46rem] text-left text-xs">
              <thead>
                <tr className="border-b border-ds-line bg-ds-subtle/60 text-[0.6875rem] font-medium tracking-wide text-ds-muted uppercase">
                  <th className="py-2.5 pl-4 pr-3">Event name / Field shape</th>
                  <th className="py-2.5 pr-3">Type / Plan</th>
                  <th className="py-2.5 pr-3 text-right">Last seen</th>
                  <th className="py-2.5 pr-3 text-right">Allowed</th>
                  <th className="py-2.5 pr-3 text-right">Blocked</th>
                  <th className="py-2.5 pr-4 text-right">Integrations</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ds-line-soft bg-ds-card">
                {filtered.map((row) => {
                  const isOpen = expanded.has(row.name);
                  const blocked = violationsByName.get(row.name) ?? 0;
                  return (
                    <Fragment key={row.name}>
                      <tr className="hover:bg-ds-subtle/50">
                        <td className="py-2.5 pl-3 pr-3">
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            onClick={() => toggleExpand(row.name)}
                            className="inline-flex cursor-pointer items-center gap-1.5 font-medium text-ds-foreground hover:text-ds-accent"
                          >
                            {isOpen ? (
                              <ChevronDown className="size-3.5 text-ds-muted" aria-hidden="true" />
                            ) : (
                              <ChevronRight className="size-3.5 text-ds-muted" aria-hidden="true" />
                            )}
                            <span>{row.name}</span>
                            <span className="aui-num text-[0.6875rem] font-normal text-ds-muted">
                              ({formatCount(row.properties.length)} {row.properties.length === 1 ? "field" : "fields"})
                            </span>
                          </button>
                        </td>
                        <td className="py-2.5 pr-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone="neutral">{EVENT_KIND_LABEL[row.kind]}</Badge>
                            {coverageKnown ? (
                              plannedNames.has(row.name) ? (
                                <Badge tone="ok">Covered</Badge>
                              ) : (
                                <Badge tone="warn">Unlisted</Badge>
                              )
                            ) : null}
                          </div>
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-muted whitespace-nowrap">
                          {formatRelativeTime(row.lastSeen)}
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right font-medium text-ds-foreground">
                          {formatCount(row.count)}
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right">
                          <span className={blocked > 0 ? "font-medium text-ds-danger" : "text-ds-muted"}>
                            {formatCount(blocked)}
                          </span>
                        </td>
                        <td className="aui-num py-2.5 pr-4 text-right text-ds-muted whitespace-nowrap">
                          {connectedDestinationsCount !== null && connectedDestinationsCount > 0
                            ? `${formatCount(row.deliveredDestinations)} out of ${formatCount(connectedDestinationsCount)}`
                            : formatCount(row.deliveredDestinations)}
                        </td>
                      </tr>
                      {isOpen
                        ? row.properties.length === 0
                          ? (
                            <tr className="bg-ds-subtle/30">
                              <td colSpan={6} className="py-2 pl-10 pr-4 text-[0.75rem] text-ds-muted">
                                No properties or traits observed on recent instances of this event.
                              </td>
                            </tr>
                          )
                          : row.properties.map((prop) => (
                            <tr key={`${row.name}:${prop.name}`} className="bg-ds-subtle/30">
                              <td className="aui-mono py-2 pl-10 pr-3 text-[0.75rem] text-ds-foreground">
                                {prop.name}
                              </td>
                              <td className="py-2 pr-3">
                                <div className="flex flex-wrap gap-1">
                                  {prop.types.map((tp) => (
                                    <span
                                      key={tp}
                                      className="aui-mono rounded border border-ds-line bg-ds-card px-1.5 py-0.5 text-[0.6875rem] text-ds-muted"
                                    >
                                      {tp}
                                    </span>
                                  ))}
                                </div>
                              </td>
                              <td className="aui-num py-2 pr-3 text-right text-ds-dim">-</td>
                              <td className="aui-num py-2 pr-3 text-right text-ds-muted">
                                {formatCount(prop.count)}
                              </td>
                              <td className="aui-num py-2 pr-3 text-right text-ds-dim">0</td>
                              <td className="aui-num py-2 pr-4 text-right text-ds-dim">
                                {row.count > 0 ? formatRate(prop.count / row.count) : "-"}
                              </td>
                            </tr>
                          ))
                        : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/* ── Settings tab (Segment-style two-column left sub-nav: Basic, API Keys, Schema Configuration, Rate Limits) ── */

type SettingsSection = "basic" | "api_keys" | "schema_config" | "rate_limits";

interface SettingsForm {
  readonly active: boolean;
  readonly environment: SourceEnvironment;
  readonly consent: SourceConsentScope;
  readonly rateLimit: string;
}

function formFromSource(source: SourceRecord): SettingsForm {
  return {
    active: !source.disabled,
    environment: SOURCE_ENVIRONMENT_OPTIONS.find((o) => o.value === source.environment)?.value ?? "production",
    consent: SOURCE_CONSENT_OPTIONS.find((o) => o.value === source.default_consent_scope)?.value ?? "unknown",
    rateLimit: String(source.rate_limit_per_minute),
  };
}

function SettingsTab({
  source,
  schemas,
  canWrite,
  onSourceChanged,
  onOpenSchema,
}: {
  readonly source: SourceRecord;
  readonly schemas: SchemasResponse | null;
  readonly canWrite: boolean;
  readonly onSourceChanged: (next: Pick<SourceRecord, "id"> & Partial<SourceRecord>) => void;
  readonly onOpenSchema: () => void;
}) {
  const { mutateJson, refreshOverview } = useStudio();
  const [section, setSection] = useState<SettingsSection>("api_keys");
  const system = isSystemSource(source);
  const editable = canWrite && !system;
  const [form, setForm] = useState<SettingsForm>(() => formFromSource(source));
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ readonly tone: "ok" | "err"; readonly text: string } | null>(null);

  useEffect(() => {
    setForm(formFromSource(source));
  }, [source]);

  const patch = useMemo<UpdateSourcePayload>(() => {
    const base = formFromSource(source);
    const rate = Number(form.rateLimit);
    return {
      ...(form.active !== base.active ? { disabled: !form.active } : {}),
      ...(form.environment !== base.environment ? { environment: form.environment } : {}),
      ...(form.consent !== base.consent ? { default_consent_scope: form.consent } : {}),
      ...(form.rateLimit !== base.rateLimit ? { rate_limit_per_minute: rate } : {}),
    };
  }, [form, source]);

  const rateValid = (() => {
    if (form.rateLimit === String(source.rate_limit_per_minute)) return true;
    const rate = Number(form.rateLimit);
    return Number.isInteger(rate) && rate >= 1 && rate <= MAX_RATE_LIMIT_PER_MINUTE;
  })();
  const dirty = Object.keys(patch).length > 0;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!editable || !dirty || !rateValid) return;
    setSaving(true);
    setFeedback(null);
    try {
      const updated = await mutateJson<SourceRecord>(`/api/studio/sources/${encodeURIComponent(source.id)}`, {
        method: "PATCH",
        body: patch,
      });
      onSourceChanged(updated);
      setFeedback({ tone: "ok", text: "Settings saved." });
      void refreshOverview();
    } catch (err) {
      setFeedback({ tone: "err", text: errorMessage(err, "Could not save settings.") });
    } finally {
      setSaving(false);
    }
  };

  const navItems: ReadonlyArray<{ readonly id: SettingsSection; readonly label: string }> = [
    { id: "basic", label: "Basic" },
    { id: "api_keys", label: "API Keys" },
    { id: "schema_config", label: "Schema Configuration" },
    { id: "rate_limits", label: "Rate Limits & Consent" },
  ];

  return (
    <div className="grid min-w-0 gap-6 md:grid-cols-[12.5rem_minmax(0,1fr)]">
      {/* Segment-style Settings left sub-nav */}
      <nav aria-label="Source settings sections" className="flex flex-row gap-1 overflow-x-auto md:flex-col">
        {navItems.map((item) => {
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              className={`shrink-0 cursor-pointer rounded-ds-sm px-3 py-2 text-left text-xs font-medium transition-colors ${
                active
                  ? "bg-ds-accent-soft text-ds-accent"
                  : "text-ds-muted hover:bg-ds-subtle hover:text-ds-foreground"
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </nav>

      {/* Right Settings Content Pane */}
      <div className="min-w-0">
        {section === "api_keys" ? (
          <ApiKeysCard source={source} canWrite={canWrite} onSourceChanged={onSourceChanged} />
        ) : section === "schema_config" ? (
          <Card className="min-w-0">
            <CardHeader>
              <CardTitle>Schema Configuration</CardTitle>
              <CardDescription>
                Active tracking plans governing events ingested through this source.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3.5 text-xs">
                <div className="space-y-0.5">
                  <div className="font-medium text-ds-foreground">Active tracking plans</div>
                  <div className="aui-num text-ds-muted">
                    {schemas
                      ? `${formatCount(schemas.tracking_plans.filter((p) => p.status === "active").length)} active of ${formatCount(schemas.tracking_plans.length)} workspace plans`
                      : "Loading tracking plan status…"}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="secondary" onClick={onOpenSchema}>
                    View Source Schema
                  </Button>
                  <Link
                    href="/schemas"
                    className="inline-flex items-center rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-1.5 text-xs font-medium text-ds-accent hover:bg-ds-subtle"
                  >
                    Edit Tracking Plans
                  </Link>
                </div>
              </div>
            </CardContent>
          </Card>
        ) : (
          <Card className="min-w-0">
            <CardHeader>
              <CardTitle>{section === "basic" ? "Basic Settings" : "Rate Limits & Consent"}</CardTitle>
              <CardDescription>
                {section === "basic"
                  ? "Identify, label, and control whether this source accepts new events."
                  : "Configure default consent enforcement and per-minute ingestion rate limits."}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {system ? (
                <div className="mb-4 flex items-start gap-2 rounded-ds-sm border border-ds-line bg-ds-subtle px-3 py-2 text-xs text-ds-muted">
                  <ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span>Archway manages this system source. Its settings are read-only here.</span>
                </div>
              ) : !canWrite ? (
                <p className="mb-4 text-xs text-ds-muted">{READ_ONLY_HINT}</p>
              ) : null}

              <form onSubmit={(e) => void save(e)} className="flex min-w-0 max-w-xl flex-col gap-4">
                {section === "basic" ? (
                  <>
                    <div className="flex min-w-0 flex-col gap-1.5">
                      <Label htmlFor="source-display-name">Name</Label>
                      <Input
                        id="source-display-name"
                        value={humanizeSourceName(source.name, source.kind)}
                        disabled
                      />
                      <p className="text-[0.6875rem] text-ds-muted">
                        Source names are set at creation or via config-as-code.
                      </p>
                    </div>

                    <div className="flex min-w-0 flex-col gap-1.5">
                      <Label htmlFor="source-env">Environment</Label>
                      <SelectField
                        id="source-env"
                        aria-label="Environment"
                        value={form.environment}
                        disabled={!editable}
                        onValueChange={(v) => setForm({ ...form, environment: v as SourceEnvironment })}
                        options={SOURCE_ENVIRONMENT_OPTIONS}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-ds-sm border border-ds-line px-3.5 py-3">
                      <div className="min-w-0">
                        <Label htmlFor="source-active">Enable source</Label>
                        <p className="text-[0.6875rem] text-ds-muted">
                          Enabling this source allows it to send data into Connections and any connected enabled destinations.
                        </p>
                      </div>
                      <Switch
                        id="source-active"
                        checked={form.active}
                        disabled={!editable}
                        onCheckedChange={(checked) => setForm({ ...form, active: checked })}
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex min-w-0 flex-col gap-1.5">
                      <Label htmlFor="source-consent">Default consent scope</Label>
                      <SelectField
                        id="source-consent"
                        aria-label="Default consent scope"
                        value={form.consent}
                        disabled={!editable}
                        onValueChange={(v) => setForm({ ...form, consent: v as SourceConsentScope })}
                        options={SOURCE_CONSENT_OPTIONS}
                      />
                      <p className="text-[0.6875rem] text-ds-muted">
                        Applied when an incoming event does not explicitly declare a consent scope.
                      </p>
                    </div>

                    <div className="flex min-w-0 flex-col gap-1.5">
                      <Label htmlFor="source-rate">Rate limit per minute</Label>
                      <Input
                        id="source-rate"
                        className="aui-num"
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={MAX_RATE_LIMIT_PER_MINUTE}
                        step={1}
                        value={form.rateLimit}
                        disabled={!editable}
                        onChange={(e) => setForm({ ...form, rateLimit: e.target.value })}
                      />
                      {!rateValid ? (
                        <p className="text-[0.6875rem] text-ds-danger">
                          Enter a whole number from <span className="aui-num">1</span> to{" "}
                          <span className="aui-num">{formatCount(MAX_RATE_LIMIT_PER_MINUTE)}</span>.
                        </p>
                      ) : null}
                    </div>
                  </>
                )}

                {feedback ? (
                  <p
                    role={feedback.tone === "err" ? "alert" : "status"}
                    className={`text-xs ${feedback.tone === "ok" ? "text-ds-success" : "text-ds-danger"}`}
                  >
                    {feedback.text}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button type="submit" size="sm" disabled={!editable || !dirty || !rateValid || saving}>
                    {saving ? "Saving…" : "Save Changes"}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={!dirty || saving}
                    onClick={() => setForm(formFromSource(source))}
                  >
                    Reset
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}

function ApiKeysCard({
  source,
  canWrite,
  onSourceChanged,
}: {
  readonly source: SourceRecord;
  readonly canWrite: boolean;
  readonly onSourceChanged: (next: Pick<SourceRecord, "id"> & Partial<SourceRecord>) => void;
}) {
  const { fetchJson } = useStudio();
  const mode = sourceCredentialMode(source);
  const provider = connectorProviderOf(source.kind);
  const instructions = mode === "system" ? null : buildIngestInstructions(source.kind, source.id);
  const [connectorScheme, setConnectorScheme] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!provider) return;
    const controller = new AbortController();
    fetchJson<SourceConnectorsResponse>("/api/studio/connectors", controller.signal)
      .then((data) => {
        const spec = data.connectors.find((c) => c.provider === provider);
        setConnectorScheme(spec ? `${spec.signature.scheme} · ${spec.signature.headers.join(", ")}` : null);
      })
      .catch(() => setConnectorScheme(null));
    return () => controller.abort();
  }, [fetchJson, provider]);

  const scheme =
    mode === "write_key"
      ? null
      : mode === "engine"
        ? "HMAC-SHA256 · X-Shopify-Hmac-Sha256"
        : provider
          ? (connectorScheme ?? "Connector signature")
          : "Provider webhook signature";

  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>API Keys</CardTitle>
        <CardDescription>
          Use Source ID and your Write Key or signing secret to authenticate incoming events.
        </CardDescription>
      </CardHeader>
      <CardContent className="max-w-xl space-y-5">
        <div className="space-y-1">
          <CopyRow label="Source ID" value={source.id} />
          <p className="text-[0.6875rem] text-ds-muted">
            For webhooks, connectors, and warehouse integrations, differentiate sources by Source ID.
          </p>
        </div>

        {mode === "system" ? (
          <p className="text-xs text-ds-muted">System sources have no rotatable API keys.</p>
        ) : (
          <>
            {mode === "write_key" ? (
              <div className="space-y-1.5">
                <span className="text-[0.6875rem] font-medium text-ds-muted">Write Key</span>
                <div className="flex min-w-0 items-center gap-2">
                  <code className="aui-mono min-w-0 flex-1 rounded-ds-sm border border-ds-line bg-ds-subtle px-2.5 py-1.5 text-[0.75rem] text-ds-foreground">
                    {source.key_prefix ? `${source.key_prefix}••••••••••••••••` : "Not issued"}
                  </code>
                </div>
                <p className="text-[0.6875rem] text-ds-muted">
                  Use this write key to send data to this source from SDKs, pixels, or the HTTP API. Full keys are hashed at rest and shown once when generated.
                </p>
              </div>
            ) : (
              <div className="space-y-1.5">
                <span className="text-[0.6875rem] font-medium text-ds-muted">Signing Secret Scheme</span>
                <code className="aui-mono block break-all rounded-ds-sm border border-ds-line bg-ds-subtle px-2.5 py-1.5 text-[0.75rem] text-ds-foreground">
                  {scheme}
                </code>
                <p className="text-[0.6875rem] text-ds-muted">
                  Signing secrets are stored sealed with workspace AAD and never displayed in plaintext after saving.
                </p>
              </div>
            )}

            {instructions ? <CopyRow label="Ingest Endpoint" value={instructions.endpoint} /> : null}

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Button
                size="sm"
                variant="primary"
                disabled={!canWrite}
                onClick={() => setOpen(true)}
                className="gap-1.5"
              >
                <KeyRound className="size-3.5" aria-hidden="true" />
                <span>{mode === "write_key" ? "Generate New Key" : "Rotate Signing Secret"}</span>
              </Button>
              {!canWrite ? <span className="text-xs text-ds-muted">{READ_ONLY_HINT}</span> : null}
            </div>
          </>
        )}
      </CardContent>

      <RotateDialog
        open={open}
        onOpenChange={setOpen}
        source={source}
        onRotated={(res) => onSourceChanged({ id: res.id, key_prefix: res.key_prefix })}
      />
    </Card>
  );
}

function RotateDialog({
  open,
  onOpenChange,
  source,
  onRotated,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly source: SourceRecord;
  readonly onRotated: (res: RotateSourceCredentialsResponse) => void;
}) {
  const { mutateJson, canWrite } = useStudio();
  const mode = sourceCredentialMode(source);
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RotateSourceCredentialsResponse | null>(null);

  useEffect(() => {
    if (!open) {
      setSecret("");
      setError(null);
      setResult(null);
      setBusy(false);
    }
  }, [open]);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setSecret("");
      setError(null);
      setResult(null);
      setBusy(false);
    }
    onOpenChange(next);
  };

  const trimmed = secret.trim();
  const invalid =
    mode === "signing_secret"
      ? trimmed.length < MIN_SIGNING_SECRET_LENGTH
      : mode === "engine"
        ? trimmed.length > 0 && trimmed.length < MIN_SIGNING_SECRET_LENGTH
        : false;

  const rotate = async (event: FormEvent) => {
    event.preventDefault();
    if (invalid || !canWrite) return;
    setBusy(true);
    setError(null);
    const body: RotateSourceCredentialsPayload = mode !== "write_key" && trimmed ? { hmac_secret: trimmed } : {};
    try {
      const res = await mutateJson<RotateSourceCredentialsResponse>(
        `/api/studio/sources/${encodeURIComponent(source.id)}/credentials`,
        { method: "POST", body },
      );
      setSecret("");
      setResult(res);
      onRotated(res);
    } catch (err) {
      setError(errorMessage(err, "Could not rotate credentials."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[90vh] w-[calc(100vw-2rem)] overflow-y-auto">
        {result ? (
          <div className="flex min-w-0 flex-col gap-4">
            <DialogHeader>
              <DialogTitle>Credentials rotated</DialogTitle>
              <DialogDescription>The previous credential no longer authenticates.</DialogDescription>
            </DialogHeader>
            {result.write_key ? <OneTimeSecret label="Write key" value={result.write_key} /> : null}
            {result.hmac_secret ? <OneTimeSecret label="HMAC secret" value={result.hmac_secret} /> : null}
            {!result.write_key && !result.hmac_secret ? (
              <p className="text-xs text-ds-muted">
                The new signing secret is stored sealed. Connections never shows it again.
              </p>
            ) : null}
            <div className="flex justify-end">
              <Button size="sm" onClick={() => handleOpenChange(false)}>
                Done
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void rotate(e)} className="flex min-w-0 flex-col gap-4">
            <DialogHeader>
              <DialogTitle>{mode === "write_key" ? "Generate new Write Key?" : "Rotate signing secret?"}</DialogTitle>
              <DialogDescription>
                {mode === "write_key"
                  ? "Connections generates a new write key. Senders using the old key stop authenticating immediately."
                  : mode === "engine"
                    ? "Enter a new HMAC secret, or leave it blank to generate one. The old secret stops verifying right away."
                    : "Enter the new signing secret from the provider. The old secret stops verifying right away."}
              </DialogDescription>
            </DialogHeader>
            {mode === "engine" || mode === "signing_secret" ? (
              <div className="flex min-w-0 flex-col gap-1.5">
                <Label htmlFor="rotate-secret">
                  {mode === "engine" ? "New HMAC secret (optional)" : "New signing secret"}
                </Label>
                <Input
                  id="rotate-secret"
                  type="password"
                  autoComplete="off"
                  className="aui-mono"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  required={mode === "signing_secret"}
                  maxLength={4096}
                />
                <p className="text-[0.6875rem] text-ds-muted">
                  At least <span className="aui-num">{MIN_SIGNING_SECRET_LENGTH}</span> characters.
                </p>
              </div>
            ) : null}
            {error ? (
              <p role="alert" className="text-xs text-ds-danger">
                {error}
              </p>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => handleOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="danger" size="sm" disabled={busy || invalid || !canWrite}>
                {busy ? "Generating…" : mode === "write_key" ? "Generate New Key" : "Rotate secret"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
