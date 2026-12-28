"use client";
import { LoadingList } from "../../../components/LoadingList.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "@archwayai/ui/ui";
import { DraftGuard } from "../../../components/DraftGuard.tsx";
import { useDialogFocus } from "../../../components/useDialogFocus.ts";
import { ProviderName } from "../../../components/ProviderMark.tsx";

import { PageActions } from "@archwayai/ui/frame";
import { DestinationStatus } from "../../../components/StatusPill.tsx";
import { LINK_BUTTON } from "../../../components/AddDestinationModal.tsx";
import { useRef, Suspense, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowUp,
  ChevronLeft,
  Lock,
  ArrowUpRight,
  RefreshCw,
  Search,
} from "lucide-react";
import {
  Chart,
  DataTable,
  Toast,
  Disclosure,
  MetricStrip,
  SettingRow,
  type UnsavedChangesHandle,
  Badge,
  FilterChips,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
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
  SourceRateInput,
  parseRate,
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
  EventPayloadInspector,
  formatDebuggerEventTitle,
  inferEventKind,
  type EventKind,
} from "../../../components/EventPayloadInspector.tsx";
import { ListDetailSplit } from "../../../components/ListDetailSplit.tsx";
import {
  destinationRouting,
  routingIncludesSource as routingHas,
  type DestinationRouting,
} from "../../../lib/routing.ts";
import { useStudio } from "../../../components/StudioProvider.tsx";
import { useEventFeed } from "../../../lib/use-event-feed.ts";
import { formatCsvCell } from "../../../lib/studio-ui-helpers.ts";
import {
  eventLabel,
  formatTimestamp,
  formatCount,
  formatRate,
  formatRelativeTime,
  humanizeDestinationType,
  humanizeSourceName,
} from "../../../lib/format.ts";
import type {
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
  debugger: "Events",
  schema: "Event rules",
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

function SourceStateHeader({ name, tab = "overview" }: { readonly name?: string; readonly tab?: WorkspaceTab }) {
  return (
    <>
      <PageActions title={name ?? "Source"} back={{ label: "Sources", href: "/sources" }}>
        <Button variant="secondary" size="sm" disabled><Lock aria-hidden className="size-3" />Settings</Button>
        <Button variant="secondary" size="sm" disabled title="Source tests are unavailable"><Lock aria-hidden className="size-3" />Send a test</Button>
      </PageActions>
      <Tabs value={tab}>
        <div className="min-w-0 overflow-x-auto">
          <TabsList variant="page">
            {TABS.map((value) => <TabsTrigger key={value} value={value} className={value === "overview" ? "data-[state=active]:font-semibold!" : ""} disabled>{TAB_LABELS[value]}</TabsTrigger>)}
          </TabsList>
        </div>
      </Tabs>
    </>
  );
}

function WorkspaceSkeleton({ name, tab }: { readonly name?: string; readonly tab?: WorkspaceTab } = {}) {
  return (
    <div className="grid min-w-0 gap-4" aria-label="Loading source">
      <SourceStateHeader name={name} tab={tab} />

      <LoadingList label="Connected destinations" rows={4} />
    </div>
  );
}

function SourceWorkspace() {
  const guard = useRef<UnsavedChangesHandle>(null);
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
  const [schemas, setSchemas] = useState<SchemasResponse | null>(null);
  const [schemaFocusEvent, setSchemaFocusEvent] = useState<string>(initialSchemaEvent);
  const [recentOpen, setRecentOpen] = useState(false);

  const loadSources = useCallback(async () => {
    setSourcesError(null);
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
    try {
      setSchemas(await fetchJson<SchemasResponse>("/api/studio/schemas"));
    } catch {
      setSchemas(null);
    }
  }, [fetchJson]);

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

  const knownName = summary ? humanizeSourceName(summary.name, summary.kind) : undefined;
  if (!sources && !sourcesError) return <WorkspaceSkeleton name={knownName} tab={tab} />;

  if (!source) {
    return (
      <div className="grid min-w-0 gap-4">
        <SourceStateHeader name={knownName} tab={tab} />
        <EmptyState
          title={sourcesError ? "Could not load source" : "Source not found"}
          icon={sourcesError ? <AlertTriangle /> : <Search />}
          description={sourcesError ? `Try loading ${knownName ?? "this source"} again.` :
            `${knownName ?? "This source"} is unavailable in this workspace.`}
        >
          {sourcesError && !["unavailable", "The request failed. Try again.", "Failed to load sources."].includes(sourcesError) &&
            <p role="alert" className="max-w-sm text-sm text-ds-danger">{sourcesError}</p>}
          <div className="flex flex-wrap items-center justify-center gap-4 pt-3">
            {sourcesError && <Button variant="primary" size="sm" onClick={() => void loadSources()}>Try again</Button>}
            <Link className="inline-flex items-center gap-1 text-[13px] font-medium text-ds-muted hover:underline" href="/sources"><ChevronLeft aria-hidden className="size-3.5" />Back to Sources</Link>
          </div>
        </EmptyState>
      </div>
    );
  }

  const displayName = humanizeSourceName(source.name, source.kind);

  function navigate(go: () => void) {
    if (guard.current) guard.current.requestLeave(go);
    else go();
  }
  return (
    <div className="grid min-w-0 gap-4">
      {tab === "overview" && (
        <PageActions
          title={displayName}
          back={{ label: "Sources", href: "/sources" }}
          titleBadge={source.disabled ? <Badge tone="idle">Off</Badge> : undefined}
        >
          <Button variant="secondary" size="sm" onClick={() => setTab("settings")}>Settings</Button>
          <Button variant="secondary" size="sm" disabled title="Source tests are unavailable">Send a test</Button>
        </PageActions>
      )}
      {sourcesError && (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          {sourcesError}
          <Button variant="secondary" size="sm" onClick={() => void loadSources()}>Try again</Button>
        </div>
      )}
      <Tabs
        activationMode="manual"
        value={tab}
        onValueChange={(next) => navigate(() => setTab(next))}
        className="flex min-w-0 flex-col gap-4"
      >
        <div className="min-w-0 overflow-x-auto">
          <TabsList variant="page">
            {TABS.map((t) => (
              <TabsTrigger key={t} value={t} className={t === "overview" ? "data-[state=active]:font-semibold!" : ""}>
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
            connectedCount={connectedCount}
            canWrite={canWrite}
            reloadDestinations={loadDestinations}
          />
        </TabsContent>

        <TabsContent value="debugger" className="m-0">
          <SchemaTab source={source} showDailyCounts onRecent={() => setRecentOpen(true)} sourceId={source.id} connectedDestinationsCount={connectedCount} initialEventFilter="" />
          <Dialog open={recentOpen} onOpenChange={setRecentOpen}>
            <DialogContent className="flex max-h-[90vh] w-[calc(100vw-1.5rem)] max-w-[50rem] has-[aside]:max-w-[67.5rem] flex-col overflow-y-auto">
              <DialogHeader>
                <DialogTitle>Recent events</DialogTitle>
                <DialogDescription>{displayName}</DialogDescription>
              </DialogHeader>
              <DebuggerTab source={source} destinations={destinations ?? []} violations={sourceViolations} rulesAvailable={schemas !== null}
                onClose={() => setRecentOpen(false)}
                onViewInSchema={(eventName) => { setRecentOpen(false); setTab("schema", eventName); }} />
            </DialogContent>
          </Dialog>
        </TabsContent>

        <TabsContent value="schema" className="m-0">
          <SchemaTab source={source}
            sourceId={source.id}
            connectedDestinationsCount={connectedCount}
            initialEventFilter={schemaFocusEvent}
          />
        </TabsContent>

        <TabsContent value="settings" className="m-0 max-w-3xl">
          <SettingsTab
            guard={guard}
            source={source}
            schemas={schemas}
            canWrite={canWrite}
            onSourceChanged={replaceSource}
            onOpenSchema={() => navigate(() => setTab("schema"))}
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
        reason:
          "This is the only source in the workspace. A destination needs at least one source, so disable the destination instead.",
      };
    }
    return { kind: "patch", sourceIds: others };
  }
  if (connect) {
    return routing.ids.includes(sourceId)
      ? { kind: "noop" }
      : { kind: "patch", sourceIds: [...routing.ids, sourceId] };
  }
  const remaining = routing.ids.filter((sid) => sid !== sourceId);
  if (remaining.length === 0) {
    return {
      kind: "blocked",
      reason:
        "This destination only receives this source. Route another source to it first, or disable the destination.",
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
  readonly connectedCount: number | null;
  readonly canWrite: boolean;
  readonly reloadDestinations: () => Promise<void>;
}) {
  const { fetchJson, mutateJson } = useStudio();
  const [breakdownMode, setBreakdownMode] = useState<"type" | "name">("name");
  const [metrics, setMetrics] = useState<SourceMetricsResponse | null>(null);
  const [metricsUnavailable, setMetricsUnavailable] = useState(false);
  const [metricsRevision, setMetricsRevision] = useState(0);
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
      .then((result) => {
        if (!controller.signal.aborted) setMetrics(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setMetrics(null);
          setMetricsUnavailable(true);
        }
      });
    return () => controller.abort();
  }, [fetchJson, source.id, metricsRevision]);

  const mode = sourceCredentialMode(source);
  const instructions = mode === "system" ? null : buildIngestInstructions(source.kind, source.id);

  const latest = summary?.last_event_at ? metrics?.by_name?.filter(row => row.last_received_at === summary.last_event_at) : undefined;
  const activeRows = (breakdownMode === "type" ? metrics?.by_type : metrics?.by_name) ?? [];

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
    <div className="flex min-w-0 flex-col gap-4">
      {metricsUnavailable ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-ds-md border border-ds-line bg-ds-subtle px-4 py-3 text-sm">
          <AlertTriangle className="size-4 shrink-0 text-ds-danger" aria-hidden="true" />
          <span className="flex-1 font-medium">Could not load source figures</span>
          <Button variant="secondary" size="sm" onClick={() => {
            setMetricsUnavailable(false);
            setMetricsRevision((revision) => revision + 1);
          }}>Try again</Button>
        </div>
      ) : <MetricStrip
        label="Source"
        className="[&_dd>.aui-num]:text-[18px] [&_dd>.aui-num]:leading-6 [&>div]:gap-0.5 [&>div]:px-4"
        items={[
          {
            label: "Received, 24 h",
            value: summary?.events_24h ?? metrics?.total_24h,
            caption: summary ? formatCount(summary.events_total) + " total" : undefined,
          },
          { label: "Did not match the rules", value: metrics?.did_not_match, caption: metrics?.did_not_match == null ? undefined : formatCount(metrics.did_not_match) + " reported rule misses in 24 h" },
          {
            label: "Last event",
            caption: latest?.length === 1 && latest[0] ? eventLabel(latest[0].label) : undefined,
            value: summary
              ? summary.last_event_at
                ? formatRelativeTime(summary.last_event_at)
                : "Never"
              : null,
          },
        ]}
      />}
      {destinationsError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          {destinationsError}
          <Button variant="secondary" size="sm" onClick={() => void reloadDestinations()}>Try again</Button>
        </div>
      ) : (
        <>
          <DataTable
            label="Destinations"
            rows={destinations ?? []}
            rowId={(d) => d.id}
            rowLabel={(d) => d.name}
            rowHref={(d) => "/destinations/" + encodeURIComponent(d.id)}
            state={!destinations ? "loading" : destinations.length ? "ready" : "empty"}
            columns={[
              {
                id: "name",
                phone: "primary",
                label: "Sends to",
                width: "48%",
                cell: (d) => <ProviderName kind={d.type} name={d.name} description={humanizeDestinationType(d.type) + (destinationRouting(d).kind === "all" ? " · All sources" : "")} />,
              },
              {
                id: "delivered",
                phone: "value",
                label: "Success¹",
                align: "right",
                cell: (d) => formatRate(destSummaryById.get(d.id)?.success_rate_24h),
              },
              {
                id: "failed",
                phone: "secondary",
                label: "Failed¹",
                align: "right",
                cell: (d) =>
                  destSummaryById.has(d.id) ? (
                    <>
                      {formatCount(destSummaryById.get(d.id)?.failed_24h)}
                      <span className="lg:hidden"> failed</span>
                    </>
                  ) : (
                    "—"
                  ),
              },
              {
                id: "status",
                phone: "state",
                label: "Status",
                cell: (d) => <DestinationStatus destination={d} />,
              },
              {
                id: "routing",
                label: "From " + humanizeSourceName(source.name, source.kind),
                phone: "extra",
                align: "right",
                width: "11rem",
                cell: (d) => (
                  <div className="grid justify-items-end gap-1">
                    <Switch
                      aria-label={"Sends from this source to " + d.name}
                      checked={routingHas(destinationRouting(d), source.id)}
                      disabled={!canWrite || pending.has(d.id)}
                      title={canWrite ? undefined : READ_ONLY_HINT}
                      onCheckedChange={(v) => void toggle(d, v)}
                    />
                    {rowErrors[d.id] && <span role="alert">{rowErrors[d.id]}</span>}
                  </div>
                ),
              },
            ]}
            compactColumns={["name", "failed", "status", "routing"]}
          />
          <p className="text-[13px] text-ds-muted">
            ¹ Destination success and failures cover all sources in the last 24 hours.
          </p>
        </>
      )}
      {metricsUnavailable ? (
        <div className="flex justify-end gap-5 rounded-ds-sm border border-ds-line px-3 py-2 text-xs font-medium text-ds-muted [&>span:first-child]:mr-auto" aria-hidden="true">
          <span>Event</span><span>Received, 24 h</span><span>Did not match</span><span>Last received</span>
        </div>
      ) : <>
      {!destinations?.length && <Link className="text-sm hover:underline" href={canWrite ? "/destinations?add=1" : "/destinations"}>
          {canWrite ? "Add destination" : "Destinations"}
        </Link>}
      <DataTable
        label="Received events"
        rows={activeRows}
        rowId={(row) => row.label}
        state={!metrics ? "loading" : activeRows.length ? "ready" : "empty"}
        message={
          !metrics?.by_name ? "Event counts by name are not available." : "No events received in this period."}
        columns={[
          { id: "event", width: "57%", phone: "primary", label: breakdownMode === "type" ? "Type" : "Event",
            cell: (row) => <span className="block truncate font-medium" title={eventLabel(row.label)} tabIndex={0}>{eventLabel(row.label)}</span> },
          { id: "count", phone: "value", label: "Received, 24 h", align: "right",
            cell: (row) => formatCount(row.received) },
          { id: "misses", phone: "state", label: "Did not match", align: "right",
            cell: (row) => formatCount(row.did_not_match) },
          { id: "last", phone: "secondary", label: "Last received",
            cell: (row) => <span className="text-ds-muted">{formatRelativeTime(row.last_received_at)}</span> },
        ]}
      />
      </>}
      <Disclosure summary="For developers">
        <div className="space-y-3">
          <label className="grid gap-1">Group events
            <SelectField value={breakdownMode} options={[
              { value: "name", label: "By name" }, { value: "type", label: "By type" },
            ]} onValueChange={(value) => setBreakdownMode(value === "type" ? "type" : "name")} />
          </label>
          {connectedCount !== null && <p>{formatCount(connectedCount)} connected destinations, {enabledConnected} on and {disabledConnected} off</p>}
          <CopyRow label="Source ID" value={source.id} />
          {instructions && (
            <>
              <CopyRow label="Endpoint" value={instructions.endpoint} />
              <CopyButton value={instructions.snippet} label="Copy install code" />
              <pre className="whitespace-pre-wrap break-all text-xs">{instructions.snippet}</pre>
              <p>{instructions.note}</p>
            </>
          )}
          {metrics?.hourly_24h.length ? (
            <Chart
              kind="bars"
              label="Events by hour"
              data={metrics.hourly_24h.map((b) => ({ label: b.hour, value: b.received }))}
            />
          ) : null}
        </div>
      </Disclosure>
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



function DebuggerTab({
  source,
  destinations,
  violations,
  rulesAvailable,
  onClose,
  onViewInSchema,
}: {
  readonly source: SourceRecord;
  readonly destinations: readonly DestinationRecord[];
  readonly violations: readonly TrackingViolationRecord[];
  readonly rulesAvailable: boolean;
  readonly onClose: () => void;
  readonly onViewInSchema: (eventName: string) => void;
}) {
  const [live, setLive] = useState(true);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const { events, loading, error,
    refresh: load, fetchEventLog, streamMode, notice } = useEventFeed({ sourceId: source.id, limit: 150, live });
  const [kindFilter, setKindFilter] = useState<"all" | EventKind>("all");
  const [search, setSearch] = useState("");
  const destinationMap = useMemo(
    () => new Map(destinations.map((d) => [d.id, { name: d.name, type: d.type, needsReauth: d.needs_reauth }] as const)),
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
    () => filtered.find((ev) => String(ev.id) === selectedKey) ?? null,
    [filtered, selectedKey],
  );

  return (
    <>
      {notice && <p role="status" className="text-[13px] text-ds-muted">{notice}</p>}
      {error ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-ds-danger">{error}</p>
          <Button size="sm" variant="secondary" onClick={() => void load()}>Try again</Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
        <div role="group" aria-label="Filter by event type" className="flex flex-wrap gap-1">
          {SOURCE_DEBUGGER_KINDS.slice(0, 4).map(k => (
            <button key={k} type="button" aria-pressed={kindFilter === k} onClick={() => setKindFilter(k)}
              className="cursor-pointer rounded-ds-sm px-2.5 py-1 text-[13px] text-ds-muted aria-pressed:bg-ds-subtle aria-pressed:font-medium aria-pressed:text-ds-foreground">
              {k === "all" ? "All" : k === "track" ? "Actions" : k === "page" ? "Page views" : "People"}
            </button>
          ))}
        </div>
              <div className="relative min-w-0 w-70 max-w-full">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
                  aria-hidden="true"
                />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search recent events"
                  aria-label="Search source events"
                  className="border-ds-line! pl-8"
                />
              </div>

      </div>
            {search.trim() && events !== null ? (
              <p role="status" className="text-xs text-ds-muted">
                {formatCount(filtered.length)} {filtered.length === 1 ? "event matches" : "events match"}
              </p>
            ) : null}
      <ListDetailSplit label="Events"
        list={
          <div className="grid overflow-hidden rounded-ds-md border border-ds-line [&>div]:rounded-none! [&>div]:border-0!">
            <DataTable<EventRecord>
              label="Recent events"
              state={loading ? "loading" : !filtered.length ? "empty" : "ready"}
              message={events?.length ? "No events match these filters." : "Waiting for events from this source."}
              loadingRows={5}
              rows={filtered}
              rowId={(event) => String(event.id)}
              rowLabel={(event) => eventLabel(event.event_name)}
              currentId={selected ? String(selected.id) : undefined}
              onOpen={(event) => setSelectedKey(String(event.id))}
              columns={[
                { id: "event", width: selected ? "26%" : "34%", label: "Event", phone: "primary", cell: (event) => <>
                  {eventLabel(event.event_name)}
                  {event.deliveries.some((d) => ["dead", "dropped", "failed"].includes(d.status)) &&
                    <span className="ml-2 text-xs text-ds-muted">Delivery failed</span>}
                </> },
                { id: "type", width: selected ? "19%" : "17%", label: "Type", phone: "secondary", cell: (event) => { const kind = inferEventKind(event); return kind === "track" ? "Action" : kind === "page" ? "Page view" : kind === "identify" ? "Person" : EVENT_KIND_LABEL[kind]; } },
                { id: "received", label: "Received", phone: "value", cell: (event) => formatTimestamp(event.received_at) },
                { id: "rule", label: "Rule", phone: "state", cell: (event) => {
                  if (!rulesAvailable) return <Badge tone="warn">Rules unavailable</Badge>;
                  const issues = violationsByEventId.get(event.event_id) ?? [];
                  if (issues.some((row) => row.action_taken === "quarantine" || row.action_taken === "quarantined")) return <Badge tone="warn">Held by a rule</Badge>;
                  if (issues.some((row) => ["block", "blocked", "dropped"].includes(row.action_taken))) return <Badge tone="err">Blocked by a rule</Badge>;
                  return issues.length ? <Badge tone="warn">Rule issue noted</Badge> : <Badge tone="ok">Received</Badge>;
                } },
              ]}
            />
            {!!events?.length && <p className="border-t border-ds-line px-4 py-3.5 text-[13px] text-ds-muted">
              Up to 150 recent events from {humanizeSourceName(source.name, source.kind)}
            </p>}
          </div>
        }
        detail={
          selected ? (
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
          ) : null
        }
      />
      <DialogFooter>
        <Popover>
          <PopoverTrigger asChild><Button size="sm" variant="ghost" className="mr-auto">{kindFilter === "order" || kindFilter === "screen" || kindFilter === "group" ? EVENT_KIND_LABEL[kindFilter] : live ? "More" : "Paused"}</Button></PopoverTrigger>
          <PopoverContent className="grid gap-2 p-3">
            {SOURCE_DEBUGGER_KINDS.slice(4).map(k => k !== "all" && <Button key={k} size="sm" variant="ghost" aria-pressed={kindFilter === k} onClick={() => setKindFilter(k)}>{EVENT_KIND_LABEL[k]}</Button>)}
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
                    <span
                      className={`relative inline-flex size-2 rounded-full ${live ? "bg-ds-success" : "bg-ds-dim"}`}
                    />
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

              <Button
                size="sm"
                variant="secondary"
                onClick={() => void load()}
                disabled={loading}
                className="gap-1.5"
              >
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
          </PopoverContent>
        </Popover>
        <Button size="sm" variant="secondary" onClick={onClose}>Close</Button>
        {selected && <Link className={LINK_BUTTON.primary}
          href={`/debugger?source=${encodeURIComponent(source.id)}&event_id=${encodeURIComponent(selected.event_id)}`}>Open in Activity</Link>}
      </DialogFooter>
    </>
  );
}

/* Observed event and field samples */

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
  source,
  showDailyCounts = false,
  onRecent,
  sourceId,
  connectedDestinationsCount,
  initialEventFilter,
}: {
  readonly sourceId: string;
  readonly connectedDestinationsCount: number | null;
  readonly initialEventFilter: string;
  readonly source: SourceRecord;
  readonly showDailyCounts?: boolean;
  readonly onRecent?: () => void;
}) {
  const { fetchJson } = useStudio();
  const [events, setEvents] = useState<readonly EventRecord[] | null>(null);
  const [schemas, setSchemas] = useState<SchemasResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [schemasError, setSchemasError] = useState<string | null>(null);
  const [daily, setDaily] = useState<SourceMetricsResponse | null>(null);
  const [revision, setRevision] = useState(0);
  const [dailyFailed, setDailyFailed] = useState(false);
  const retry = () => setRevision((current) => current + 1);
  const [kindTab, setKindTab] = useState<"all" | "track" | "identify" | "page" | "screen" | "group">("all");
  const [search, setSearch] = useState(initialEventFilter);
  const [selection, setSelection] = useState(initialEventFilter);
  useEffect(() => {
    setSearch(initialEventFilter);
    setSelection(initialEventFilter);
  }, [initialEventFilter]);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    setSchemasError(null);
    setDailyFailed(false);
    if (showDailyCounts) {
      void fetchJson<SourceMetricsResponse>(
        `/api/studio/sources/${encodeURIComponent(sourceId)}/metrics?hours=24`, controller.signal,
      ).then((result) => {
        if (!controller.signal.aborted) setDaily(result);
      }).catch(() => {
        if (!controller.signal.aborted) {
          setDaily(null);
          setDailyFailed(true);
        }
      });
    }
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
  }, [fetchJson, sourceId, showDailyCounts, revision]);

  const byName = new Map(daily?.source_id === sourceId && daily.window_hours === 24
    ? daily.by_name?.map((entry) => [entry.label, entry]) : []);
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
      if (!["block", "blocked", "drop", "dropped"].includes(v.action_taken)) continue;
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

  const selected = filtered.find((row) => row.name === selection) ?? filtered[0];

  const downloadCsv = () => {
    const rows = [
      [
        "event_name",
        "type",
        "property_name",
        "observed_types",
        "allowed_count",
        "blocked_count",
        "last_seen",
      ].join(","),
    ];
    for (const ev of filtered) {
      const blocked = schemas ? violationsByName.get(ev.name) ?? 0 : "";
      rows.push(
        [
          formatCsvCell(ev.name),
          formatCsvCell(ev.kind),
          formatCsvCell(""),
          formatCsvCell(""),
          ev.count,
          blocked,
          formatCsvCell(ev.lastSeen),
        ].join(","),
      );
      for (const prop of ev.properties) {
        rows.push(
          [
            formatCsvCell(ev.name),
            formatCsvCell(ev.kind),
            formatCsvCell(prop.name),
            formatCsvCell(prop.types.join("|")),
            prop.count,
            "",
            formatCsvCell(ev.lastSeen),
          ].join(","),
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

  return (
    <div className="grid gap-5">
      <PageActions
        title={humanizeSourceName(source.name, source.kind)}
        back={{ label: "Sources", href: "/sources" }}
        titleBadge={source.disabled ? <Badge tone="idle">Off</Badge> : undefined}
      >
        {onRecent && <Button variant="secondary" size="sm" onClick={onRecent}>Recent events</Button>}
        <Button variant="secondary" size="sm" disabled={!filtered.length} onClick={downloadCsv}>Download CSV</Button>
      </PageActions>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FilterChips label="Event category" value={kindTab} onValueChange={setKindTab}
          options={([
            { value: "all", label: "All" },
            { value: "track", label: "Actions" },
            { value: "page", label: "Page views" },
            { value: "identify", label: "People" },
            { value: "screen", label: "Screen" },
            { value: "group", label: "Group" },
          ] as const).filter(({ value }) => value !== "screen" && value !== "group" ||
            value === kindTab || observed.some((row) => row.kind === value))} />
        <div className="relative w-full sm:w-[300px]">
          <Search aria-hidden className="absolute left-3 top-3 size-3.5 text-ds-muted" />
          <Input className="w-full pl-9" type="search" value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Search events and fields" aria-label="Search schema events" />
        </div>
      </div>
      {(schemasError || dailyFailed) && <div role="alert" className="flex flex-wrap items-center gap-2">
        {schemasError} {dailyFailed && "Could not load daily counts."}
        <Button size="sm" variant="secondary" onClick={retry}>Try again</Button>
      </div>}
      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_min(40%,420px)]">
        <DataTable label="Observed events" onRetry={retry} rows={filtered} rowId={(row) => row.name}
          state={error ? "failed" : !events ? "loading" : filtered.length ? "ready" : "empty"}
          message={error ?? "No observed events match."} currentId={selected?.name} onOpen={(row) => setSelection(row.name)}
          columns={[
            { id: "event", label: "Event", width: "38%", phone: "primary", cell: (row) => eventLabel(row.name) },
            { id: "count", align: "right", label: showDailyCounts ? "Count, 24 h" : "Count in sample", phone: "value", cell: (row) => {
              const count = showDailyCounts ? byName.get(row.name)?.received : row.count;
              return count == null ? "—" : formatCount(count);
            } },
            { id: "last", label: "Last seen", phone: "secondary", cell: (row) => formatRelativeTime(row.lastSeen) },
            ...(!showDailyCounts ? [{ id: "blocked", label: "Blocked", phone: "secondary" as const, cell: (row: ObservedEventShape) =>
              schemas ? formatCount(violationsByName.get(row.name) ?? 0) : "—" }] : []),
            { id: "rule", label: "Rule", phone: "state", cell: (row) => !schemas ? "—" :
              violationsByName.has(row.name) || (byName.get(row.name)?.did_not_match ?? 0) > 0 ?
                <Badge tone="warn">Breaks rule</Badge> : plannedNames.has(row.name) ? <Badge tone="ok">Has a rule</Badge> : <Badge tone="idle">No rule</Badge> },
          ]} />
        {selected && <section className="grid min-w-0 gap-3">
          <Card>
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle>{eventLabel(selected.name)}</CardTitle>
            {schemas && <Link href={`/schemas?rule=${encodeURIComponent(selected.name)}`} className={LINK_BUTTON.secondary}>
              {violationsByName.has(selected.name) || (byName.get(selected.name)?.did_not_match ?? 0) > 0 || plannedNames.has(selected.name) ? "Edit rule" : "Add rule"}
            </Link>}
          </CardHeader>
          <ul className="divide-y divide-ds-line text-sm">
            {selected.properties.map((prop) => (
              <li key={prop.name} className="grid grid-cols-[minmax(0,1fr)_5rem_5rem] gap-3 px-4 py-2.5">
                <span className="break-words">{eventLabel(prop.name)}</span>
                <span className="text-right text-[13px] text-ds-muted">{prop.types.map((type) => type === "string" ? "Text" : type === "array" ? "List" : eventLabel(type)).join(", ")}</span>
                <span className="text-right text-[13px] text-ds-muted">{prop.count === selected.count ? "Always" : `${prop.count} of ${selected.count}`}</span>
              </li>
            ))}
          </ul>
          </Card>
          <Disclosure summary="For developers">
            <p>{selected.name} · {selected.deliveredDestinations} destinations {connectedDestinationsCount !== null ? `of ${connectedDestinationsCount}` : ""}</p>
            <Link href="/schemas" className="underline">Manage rule sets</Link>
            {selected.properties.map((prop) => <p key={prop.name}>{prop.name} · {prop.types.join(", ")} · {prop.count}</p>)}
          </Disclosure>
        </section>}
      </div>
      <p className="text-xs text-ds-muted">{showDailyCounts ? "Fields reflect up to 200 recent events from this source." : "Counts use the latest event and rule samples."}</p>
    </div>
  );
}

interface SettingsForm {
  readonly active: boolean;
  readonly environment: SourceEnvironment;
  readonly consent: SourceConsentScope;
  readonly rateLimit: string;
}

function formFromSource(source: SourceRecord): SettingsForm {
  return {
    active: !source.disabled,
    environment:
      SOURCE_ENVIRONMENT_OPTIONS.find((o) => o.value === source.environment)?.value ?? "production",
    consent: SOURCE_CONSENT_OPTIONS.find((o) => o.value === source.default_consent_scope)?.value ?? "unknown",
    rateLimit: source.rate_limit_per_minute.toLocaleString("en-US"),
  };
}

function SettingsTab({
  guard,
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
  readonly guard: React.RefObject<UnsavedChangesHandle | null>;
  readonly onOpenSchema: () => void;
}) {
  const { mutateJson, refreshOverview } = useStudio();
  const system = isSystemSource(source);
  const editable = canWrite && !system;
  const [form, setForm] = useState<SettingsForm>(() => formFromSource(source));
  const [saving, setSaving] = useState(false);
  const [previousSettings, setPreviousSettings] = useState<SettingsForm | null>(null);
  const [feedback, setFeedback] = useState<{ readonly tone: "ok" | "err"; readonly text: string } | null>(
    null,
  );

  useEffect(() => {
    setForm(formFromSource(source));
  }, [
    source.id,
    source.disabled,
    source.default_consent_scope,
    source.rate_limit_per_minute,
    source.environment,
  ]);

  const patch = useMemo<UpdateSourcePayload>(() => {
    const base = formFromSource(source);
    const rate = parseRate(form.rateLimit);
    return {
      ...(form.active !== base.active ? { disabled: !form.active } : {}),
      ...(form.environment !== base.environment ? { environment: form.environment } : {}),
      ...(form.consent !== base.consent ? { default_consent_scope: form.consent } : {}),
      ...(rate !== source.rate_limit_per_minute ? { rate_limit_per_minute: rate } : {}),
    };
  }, [form, source]);

  const rateValid = (() => {
    if (parseRate(form.rateLimit) === source.rate_limit_per_minute) return true;
    const rate = parseRate(form.rateLimit);
    return Number.isInteger(rate) && rate >= 1 && rate <= MAX_RATE_LIMIT_PER_MINUTE;
  })();
  const dirty = Object.keys(patch).length > 0;

  const save = async () => {
    if (saving || !editable || !dirty || !rateValid) return;
    setSaving(true);
    setFeedback(null);
    try {
      const updated = await mutateJson<SourceRecord>(`/api/studio/sources/${encodeURIComponent(source.id)}`, {
        method: "PATCH",
        body: patch,
      });
      setPreviousSettings(formFromSource(source));
      onSourceChanged(updated);
      setFeedback({ tone: "ok", text: "Settings saved." });
      void refreshOverview();
    } catch (err) {
      setFeedback({ tone: "err", text: errorMessage(err, "Could not save settings.") });
    } finally {
      setSaving(false);
    }
  };

  const base = formFromSource(source);
  const labels = {
    active: "On",
    environment: "Environment",
    consent: "Default consent",
    rateLimit: "Requests a minute",
  };
  const focus = useDialogFocus();
  const [review, setReview] = useState(false);
  const disabling = base.active && !form.active;
  function display(settings: SettingsForm, key: keyof SettingsForm) {
    switch (key) {
      case "active":
        return settings.active ? "On" : "Off";
      case "consent":
        return SOURCE_CONSENT_OPTIONS.find((o) => o.value === settings.consent)!.label;
      case "environment":
        return SOURCE_ENVIRONMENT_OPTIONS.find((o) => o.value === settings.environment)!.label;
      case "rateLimit":
        return formatCount(parseRate(settings.rateLimit));
    }
  }
  const activeRules = schemas?.tracking_plans.filter((plan) => plan.status === "active").length;
  const changes = (Object.keys(base) as (keyof SettingsForm)[])
    .filter((key) => key === "rateLimit" ? parseRate(form.rateLimit) !== source.rate_limit_per_minute : form[key] !== base[key])
    .map((key) => ({ label: labels[key], before: display(base, key), after: display(form, key) }));
  return (
    <div data-source-settings className="grid max-w-[760px] gap-4" onChange={() => setFeedback(null)}>
      <PageActions
        title={humanizeSourceName(source.name, source.kind)}
        back={{ label: "Sources", href: "/sources" }}
      >
        {editable ? (
          <>
            {dirty && (
              <Button variant="ghost" disabled={saving} onClick={() => setForm(base)}>
                Discard
              </Button>
            )}
            <Button
              variant="primary"
              size="sm"
              disabled={!dirty || !rateValid || saving}
              onClick={() => setReview(true)}
            >
              Save
            </Button>
          </>
        ) : (
          <Badge tone="idle">Read only</Badge>
        )}
      </PageActions>
      {system && <p>Archway manages this system source. Its settings are read only.</p>}
      <DraftGuard guard={guard} dirty={dirty} discard={() => setForm(base)} />
      <Dialog open={review} onOpenChange={setReview}>
        <DialogContent {...focus} className={disabling ? undefined : "max-w-[620px]"}>
          <DialogHeader>
            <DialogTitle>{disabling ? `Turn off ${humanizeSourceName(source.name, source.kind)}?` : "Review source settings"}</DialogTitle>
            <DialogDescription>
              {disabling ? "Events from this source will be refused" : `Save the changes to ${humanizeSourceName(source.name, source.kind)}.`}
            </DialogDescription>
          </DialogHeader>
          {(!disabling || changes.length > 1) && <DataTable label="Settings changes" rows={changes} rowId={(change) => change.label}
            columns={[
              { id: "field", label: "Field", width: "44%", phone: "primary", cell: (change) => change.label },
              { id: "before", label: "Before", phone: "secondary", cell: (change) => change.before },
              { id: "after", label: "After", phone: "value", cell: (change) => change.after },
            ]} />}
          <DialogFooter>
            <Button variant="secondary" onClick={() => setReview(false)}>
              {disabling ? "Keep on" : "Cancel"}
            </Button>
            <Button
              variant={disabling ? "danger" : "primary"}
              onClick={() => {
                setReview(false);
                void save();
              }}
            >
              {disabling ? "Turn off" : "Save settings"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {feedback && <Toast tone={feedback.tone} title={feedback.text} onDismiss={() => setFeedback(null)} />}
      {previousSettings && !dirty && editable && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-ds-muted">
          <Button variant="secondary" size="sm" disabled={saving} onClick={() => {
            setForm(previousSettings);
            setReview(true);
            setFeedback(null);
          }}>Restore previous settings</Button>
          <span>Review before saving. Events refused while the source was off cannot be recovered here.</span>
        </div>
      )}
      <Card>
        <CardHeader>
          <CardTitle>General</CardTitle>
        </CardHeader>
        <div className="flex items-center justify-between gap-3 border-b border-ds-line px-4 py-3.5 text-sm">
          <div>
            <span className="font-medium">Name</span>
            <p className="text-[13px] text-ds-muted">Set when the source was added</p>
          </div>
          <span>{humanizeSourceName(source.name, source.kind)}</span>
        </div>
        <SettingRow label="On" htmlFor="source-active" description="Turn off to stop taking events">
          <Switch
            id="source-active"
            checked={form.active}
            disabled={!editable || saving}
            onCheckedChange={(active) => setForm({ ...form, active })}
          />
        </SettingRow>
      </Card>
      <ApiKeysCard source={source} canWrite={canWrite} onSourceChanged={onSourceChanged} />
      <Card>
        <CardHeader>
          <CardTitle>Limits and consent</CardTitle>
        </CardHeader>
        <SettingRow
          label="Consent when an event says nothing"
          htmlFor="source-consent"
          description="Events keep their own consent when they have one"
        >
          <SelectField
            id="source-consent"
            triggerClassName="text-[13px]! font-medium!"
            value={form.consent}
            disabled={!editable || saving}
            onValueChange={(v) => setForm({ ...form, consent: v as SourceConsentScope })}
            options={SOURCE_CONSENT_OPTIONS}
          />
        </SettingRow>
        <SettingRow
          label="Most requests a minute"
          htmlFor="source-rate"
          description="1 to 100,000. A batch counts as one request. Requests over this limit are refused."
        >
          <div className="w-[120px]">
            <SourceRateInput id="source-rate" value={form.rateLimit} disabled={!editable || saving}
              onChange={(rateLimit) => setForm({ ...form, rateLimit })} />
          </div>
        </SettingRow>
        {!rateValid && (
          <p role="alert">Enter a whole number from 1 to {formatCount(MAX_RATE_LIMIT_PER_MINUTE)}.</p>
        )}
      </Card>
      <Card>
        <details className="group">
          <summary className="flex cursor-pointer items-center justify-between px-4 py-3 text-sm font-medium group-open:border-b group-open:border-ds-line">
            For developers
            <ArrowUp aria-hidden="true" className="size-4 rotate-180 group-open:rotate-0" />
          </summary>
          <CardContent className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="source-env">Environment</Label>
              <SelectField id="source-env" value={form.environment} disabled={!editable || saving}
                options={SOURCE_ENVIRONMENT_OPTIONS}
                onValueChange={(v) => setForm({ ...form, environment: v as SourceEnvironment })} />
            </div>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              {activeRules !== undefined && `${formatCount(activeRules)} active rule ${activeRules === 1 ? "set" : "sets"}`}
              <Button size="sm" variant="secondary" onClick={onOpenSchema}>View events</Button>
              <Link className={LINK_BUTTON.secondary} href="/schemas">Edit event rules</Link>
            </div>
            <SourceConnectionFacts source={source} />
          </CardContent>
        </details>
      </Card>
    </div>
  );
}

function SourceConnectionFacts({ source }: { readonly source: SourceRecord }) {
  const { fetchJson } = useStudio();
  const mode = sourceCredentialMode(source);
  const provider = connectorProviderOf(source.kind);
  const instructions = mode === "system" ? null : buildIngestInstructions(source.kind, source.id);
  const [connectorScheme, setConnectorScheme] = useState<string | null>(null);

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
    <div className="grid gap-2 text-sm">
      <CopyRow label="Source ID" value={source.id} />
      {source.key_prefix && <p>Key prefix {source.key_prefix.slice(0, 6)}••••</p>}
      {scheme && <p>{scheme}</p>}
      {instructions && <CopyRow label="Endpoint" value={instructions.endpoint} />}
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
  const mode = sourceCredentialMode(source);
  const [open, setOpen] = useState(false);
  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>Keys</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          {mode === "system" ? (
            "System sources have no keys to rotate."
          ) : (
            <>
              <span className="font-medium">{mode === "write_key" ? "Key" : "Verification key"}</span>
              <Button variant="secondary" size="sm" disabled={!canWrite} onClick={() => setOpen(true)}>
                {mode === "write_key" ? "Make a new key" : "Replace key"}
              </Button>
            </>
          )}
        </div>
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
  const focus = useDialogFocus();
  const { mutateJson, canWrite } = useStudio();
  const mode = sourceCredentialMode(source);
  const [secret, setSecret] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RotateSourceCredentialsResponse | null>(null);

  useEffect(() => {
    if (!open) {
      setSecret("");
      setConfirmation("");
      setError(null);
      setResult(null);
      setBusy(false);
    }
  }, [open]);

  const handleOpenChange = (next: boolean) => {
    if (!next && pending.current) return;
    if (!next) {
      setSecret("");
      setConfirmation("");
      setError(null);
      setResult(null);
      setBusy(false);
    }
    onOpenChange(next);
  };

  const trimmed = secret.trim();
  const sourceName = humanizeSourceName(source.name, source.kind);
  const invalid =
    mode === "signing_secret"
      ? trimmed.length < MIN_SIGNING_SECRET_LENGTH
      : mode === "engine"
        ? trimmed.length > 0 && trimmed.length < MIN_SIGNING_SECRET_LENGTH
        : confirmation.trim() !== sourceName;

  const rotate = async (event: FormEvent) => {
    event.preventDefault();
    if (invalid || !canWrite || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    const body: RotateSourceCredentialsPayload =
      mode !== "write_key" && trimmed ? { hmac_secret: trimmed } : {};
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
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent {...focus} className="max-h-[90vh] max-w-[480px]! overflow-y-auto">
        {result ? (
          <>
            <div className="flex min-w-0 flex-col gap-4">
              <DialogHeader>
                <DialogTitle>Credentials rotated</DialogTitle>
                <DialogDescription>The previous credential no longer authenticates.</DialogDescription>
              </DialogHeader>
              {result.write_key ? <OneTimeSecret label="Write key" value={result.write_key} /> : null}
              {result.hmac_secret ? <OneTimeSecret label="Verification key" value={result.hmac_secret} /> : null}
              {!result.write_key && !result.hmac_secret ? (
                <p className="text-xs text-ds-muted">
                  The new signing secret is stored sealed. Connections never shows it again.
                </p>
              ) : null}
            </div>
            <DialogFooter>
              <Button size="sm" onClick={() => handleOpenChange(false)}>
                Done
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={(e) => void rotate(e)} className="grid min-w-0 gap-3">
            {mode !== "write_key" && (
              <div className="mx-[calc(-1*var(--aui-dialog-pad))] mt-[calc(-1*var(--aui-dialog-pad))] mb-3 border-b border-ds-line bg-ds-subtle px-[var(--aui-dialog-pad)] py-2.5 text-[13px] text-ds-muted">
                {mode === "engine" ? "Generate or supply a key" : "Key required"}
              </div>
            )}
            <DialogHeader className="pb-0">
              <DialogTitle>{mode === "write_key" ? "Make a new key?" : `Replace the ${eventLabel(connectorProviderOf(source.kind) ?? (mode === "engine" ? "Shopify" : sourceName))} key?`}</DialogTitle>
              <DialogDescription>
                {mode === "write_key"
                  ? source.kind === "pixel"
                    ? "The old key stops working at once. Your website sends nothing until you add the new one."
                    : "The old key stops working at once. Senders cannot authenticate until you add the new one."
                  : "Senders using the old key will stop working immediately."}
              </DialogDescription>
            </DialogHeader>
            {mode === "write_key" && (
              <div className="grid gap-1.5">
                <Label htmlFor="rotate-confirmation">Type {sourceName} to confirm</Label>
                <Input id="rotate-confirmation" value={confirmation} disabled={busy}
                  autoComplete="off" onChange={(event) => setConfirmation(event.target.value)} />
              </div>
            )}
            {mode === "engine" || mode === "signing_secret" ? (
              <div className="flex min-w-0 flex-col gap-1.5">
                <Label htmlFor="rotate-secret">
                  New verification key
                </Label>
                <Input
                  id="rotate-secret"
                  placeholder={mode === "engine" ? "Leave blank to generate" : "Paste the key"}
                  type="password"
                  autoComplete="off"
                  value={secret}
                  disabled={busy}
                  onChange={(e) => setSecret(e.target.value)}
                  required={mode === "signing_secret"}
                  maxLength={4096}
                />
                <p className="text-[13px] text-ds-muted">
                  {mode === "engine" ? "Or paste a key of at least" : "At least"}{" "}
                  <span className="aui-num">{MIN_SIGNING_SECRET_LENGTH}</span> characters. Saved keys cannot be shown again.
                </p>
              </div>
            ) : null}
            {error ? (
              <p role="alert" className="text-xs text-ds-danger">
                {error}
              </p>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => handleOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="danger" size="sm" className={invalid && canWrite && !busy ? "disabled:opacity-100!" : undefined} disabled={busy || invalid || !canWrite}>
                {busy ? "Replacing…" : mode === "write_key" ? "Make new key" : "Replace key"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
