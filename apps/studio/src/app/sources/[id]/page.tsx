"use client";

import { Suspense, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { ArrowUpRight, ChevronRight, KeyRound, Pause, Play, RefreshCw, Search, ShieldAlert } from "lucide-react";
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
  destinationRouting,
  routingIncludesSource as routingHas,
  type DestinationRouting,
} from "../../../components/PipelineTopologyMap.tsx";
import { ConsentPill, StatusPill, deliveryStatusTone } from "../../../components/StatusPill.tsx";
import { useStudio } from "../../../components/StudioProvider.tsx";
import {
  formatCount,
  formatRelativeTime,
  formatTimestamp,
  humanizeDestinationType,
  humanizeSourceKind,
  humanizeSourceName,
} from "../../../lib/format.ts";
import type {
  DestinationRecord,
  EventRecord,
  RotateSourceCredentialsPayload,
  RotateSourceCredentialsResponse,
  SchemasResponse,
  SourceConnectorsResponse,
  SourceRecord,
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
  const { overview, fetchJson, canWrite } = useStudio();

  const [sources, setSources] = useState<readonly SourceRecord[] | null>(null);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [destinations, setDestinations] = useState<readonly DestinationRecord[] | null>(null);
  const [destinationsError, setDestinationsError] = useState<string | null>(null);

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

  useEffect(() => {
    void loadSources();
    void loadDestinations();
  }, [loadSources, loadDestinations]);

  const source = useMemo(() => sources?.find((s) => s.id === id) ?? null, [sources, id]);
  const summary = useMemo(
    () => overview?.sources_summary.find((s) => s.id === id) ?? null,
    [overview?.sources_summary, id],
  );
  const connectedCount = useMemo(() => {
    if (!destinations) return null;
    return destinations.filter((d) => routingHas(destinationRouting(d), id)).length;
  }, [destinations, id]);

  const replaceSource = useCallback((next: Pick<SourceRecord, "id"> & Partial<SourceRecord>) => {
    setSources((prev) => prev?.map((s) => (s.id === next.id ? { ...s, ...next } : s)) ?? prev);
  }, []);

  const setTab = (next: string) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set("tab", parseTab(next));
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };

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
      <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-xs text-ds-muted">
        <Link href="/sources" className="hover:text-ds-accent hover:underline">
          Sources
        </Link>
        <ChevronRight className="size-3.5 shrink-0 text-ds-dim" aria-hidden="true" />
        <span className="truncate font-medium text-ds-foreground">{displayName}</span>
      </nav>

      <div className="flex min-w-0 flex-col gap-2">
        <h1 className="truncate text-xl font-semibold tracking-tight text-ds-foreground">{displayName}</h1>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {source.disabled ? (
            <StatusPill status="disabled" label="Disabled" />
          ) : (
            <StatusPill status="active" label="Active" />
          )}
          <Badge tone="neutral">{humanizeSourceKind(source.kind)}</Badge>
          <Badge tone="neutral">
            <span className="capitalize">{source.environment}</span>
          </Badge>
          <ConsentPill scope={source.default_consent_scope} />
          {system ? <Badge tone="agent">System source</Badge> : null}
          <span className="aui-mono truncate text-[0.6875rem] text-ds-muted">{source.id}</span>
        </div>
      </div>

      <section aria-label="Source metrics" className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <StatTile label="Events 24h" value={summary ? formatCount(summary.events_24h) : "-"} />
        <StatTile label="Total Events" value={summary ? formatCount(summary.events_total) : "-"} />
        <StatTile label="Connected Destinations" value={formatCount(connectedCount)} />
        <StatTile label="Rate Limit" value={`${formatCount(source.rate_limit_per_minute)}/min`} />
        <StatTile label="Last Event" value={formatRelativeTime(summary?.last_event_at ?? null)} />
      </section>

      <Tabs value={tab} onValueChange={setTab} className="flex min-w-0 flex-col gap-4">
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
            sources={sources ?? []}
            destinations={destinations}
            destinationsError={destinationsError}
            canWrite={canWrite}
            reloadDestinations={loadDestinations}
          />
        </TabsContent>
        <TabsContent value="debugger" className="m-0">
          <DebuggerTab sourceId={source.id} destinations={destinations ?? []} />
        </TabsContent>
        <TabsContent value="schema" className="m-0">
          <SchemaTab sourceId={source.id} />
        </TabsContent>
        <TabsContent value="settings" className="m-0">
          <SettingsTab source={source} canWrite={canWrite} onSourceChanged={replaceSource} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function StatTile({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card px-3.5 py-3">
      <div className="truncate text-[0.6875rem] font-medium text-ds-muted">{label}</div>
      <div className="aui-num mt-1 truncate text-lg font-semibold text-ds-foreground">{value}</div>
    </div>
  );
}

/* ── Overview tab ── */

type TogglePlan =
  | { readonly kind: "noop" }
  | { readonly kind: "blocked"; readonly reason: string }
  | { readonly kind: "patch"; readonly sourceIds: readonly string[] };

/**
 * The server rejects an empty `source_ids` list (min 1), and an absent list means "all sources".
 * So unwiring from an all-sources destination pins it to every other source, and the last explicit source cannot be removed.
 */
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

/** The PATCH schema is strict and replaces predicates, so resend only the user-editable predicates plus the new source list. */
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
  };
}

function OverviewTab({
  source,
  sources,
  destinations,
  destinationsError,
  canWrite,
  reloadDestinations,
}: {
  readonly source: SourceRecord;
  readonly sources: readonly SourceRecord[];
  readonly destinations: readonly DestinationRecord[] | null;
  readonly destinationsError: string | null;
  readonly canWrite: boolean;
  readonly reloadDestinations: () => Promise<void>;
}) {
  const { mutateJson } = useStudio();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [rowErrors, setRowErrors] = useState<Readonly<Record<string, string>>>({});
  const workspaceSourceIds = useMemo(() => sources.map((s) => s.id), [sources]);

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
    <div className="grid min-w-0 gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
      <Card className="min-w-0">
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>Connected destinations</CardTitle>
            <CardDescription>Choose which destinations receive events from this source.</CardDescription>
          </div>
          <Link href="/destinations?add=1" className="text-xs font-medium text-ds-accent hover:underline">
            Add destination
          </Link>
        </CardHeader>
        <CardContent className="space-y-3">
          {!canWrite ? <p className="text-xs text-ds-muted">{READ_ONLY_HINT}</p> : null}
          {destinationsError ? (
            <p role="alert" className="text-xs text-ds-danger">
              {destinationsError}
            </p>
          ) : null}
          {destinations === null && !destinationsError ? (
            <p className="text-xs text-ds-muted">Loading destinations…</p>
          ) : null}
          {destinations && destinations.length === 0 ? (
            <p className="text-xs text-ds-muted">No destinations in this workspace yet.</p>
          ) : null}
          {destinations && destinations.length > 0 ? (
            <ul className="divide-y divide-ds-line-soft rounded-ds-sm border border-ds-line">
              {destinations.map((dest) => {
                const routing = destinationRouting(dest);
                const connected = routingHas(routing, source.id);
                const busy = pending.has(dest.id);
                const rowError = rowErrors[dest.id];
                return (
                  <li key={dest.id} className="flex min-w-0 flex-col gap-1.5 px-3 py-2.5">
                    <div className="flex min-w-0 items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <Link
                            href={`/destinations/${encodeURIComponent(dest.id)}`}
                            className="truncate text-xs font-medium text-ds-foreground hover:text-ds-accent hover:underline"
                          >
                            {dest.name}
                          </Link>
                          {routing.kind === "all" ? <Badge tone="accent">All sources</Badge> : null}
                          {!dest.enabled ? <Badge tone="neutral">Disabled</Badge> : null}
                          {dest.paused_reason ? <Badge tone="warn">Paused</Badge> : null}
                          {dest.needs_reauth ? <Badge tone="err">Needs reauth</Badge> : null}
                          {dest.test_mode ? <Badge tone="neutral">Test mode</Badge> : null}
                        </div>
                        <div className="truncate text-[0.6875rem] text-ds-muted">
                          {humanizeDestinationType(dest.type)}
                          {routing.kind === "sources" ? (
                            <>
                              {" · "}
                              <span className="aui-num">{formatCount(routing.ids.length)}</span>{" "}
                              {routing.ids.length === 1 ? "source" : "sources"}
                            </>
                          ) : null}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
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
                    </div>
                    {rowError ? (
                      <p role="alert" className="text-[0.6875rem] text-ds-danger">
                        {rowError}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </CardContent>
      </Card>

      <SetupCard source={source} />
    </div>
  );
}

function SetupCard({ source }: { readonly source: SourceRecord }) {
  const mode = sourceCredentialMode(source);
  const instructions = mode === "system" ? null : buildIngestInstructions(source.kind, source.id);
  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>Setup &amp; ingest</CardTitle>
        <CardDescription>Endpoint and identifiers for sending events to this source.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <CopyRow label="Source ID" value={source.id} />
        {mode === "write_key" ? (
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-[0.6875rem] font-medium text-ds-muted">Key prefix</span>
            <span className="aui-mono text-xs text-ds-foreground">
              {source.key_prefix ? `${source.key_prefix}…` : "-"}
            </span>
          </div>
        ) : null}
        {instructions ? (
          <>
            <CopyRow label="Endpoint" value={instructions.endpoint} />
            <div className="flex min-w-0 flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[0.6875rem] font-medium text-ds-muted">Snippet</span>
                <CopyButton value={instructions.snippet} label="Copy snippet" />
              </div>
              <pre className="aui-mono overflow-x-auto rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-[0.75rem] leading-relaxed text-ds-foreground">
                {instructions.snippet}
              </pre>
              <p className="text-[0.6875rem] text-ds-muted">{instructions.note}</p>
            </div>
          </>
        ) : (
          <p className="text-xs text-ds-muted">
            Archway manages this system source. It needs no ingest setup.
          </p>
        )}
      </CardContent>
    </Card>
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

/* ── Debugger tab ── */

const LIVE_POLL_MS = 5000;

function DebuggerTab({
  sourceId,
  destinations,
}: {
  readonly sourceId: string;
  readonly destinations: readonly DestinationRecord[];
}) {
  const { fetchJson } = useStudio();
  const [events, setEvents] = useState<readonly EventRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [live, setLive] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await fetchJson<readonly EventRecord[]>(
        `/api/studio/events?source_id=${encodeURIComponent(sourceId)}&limit=75`,
      );
      setEvents(Array.isArray(data) ? data : []);
      setError(null);
    } catch (err) {
      setError(errorMessage(err, "Failed to load events."));
    } finally {
      setLoading(false);
    }
  }, [fetchJson, sourceId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => void load(), LIVE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [live, load]);

  const destinationNames = useMemo(
    () => new Map(destinations.map((d) => [d.id, d.name] as const)),
    [destinations],
  );

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const list = events ?? [];
    if (!needle) return list;
    return list.filter((ev) =>
      `${ev.event_name} ${ev.event_id} ${JSON.stringify(ev.payload)}`.toLowerCase().includes(needle),
    );
  }, [events, search]);

  const selected = useMemo(
    () => (events ?? []).find((ev) => String(ev.id) === selectedKey) ?? null,
    [events, selectedKey],
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 basis-56">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
            aria-hidden="true"
          />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search event names, IDs, or masked payload text…"
            aria-label="Search events"
            className="pl-8"
          />
        </div>
        <Button
          size="sm"
          variant={live ? "primary" : "secondary"}
          aria-pressed={live}
          onClick={() => setLive((v) => !v)}
          className="gap-1.5"
        >
          {live ? <Pause className="size-3.5" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
          <span>{live ? "Pause live" : "Go live"}</span>
        </Button>
        <Button size="sm" variant="secondary" onClick={() => void load()} disabled={loading} className="gap-1.5">
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          <span>Refresh</span>
        </Button>
        <Link
          href={`/debugger?source=${encodeURIComponent(sourceId)}`}
          className="inline-flex items-center gap-1 text-xs font-medium text-ds-accent hover:underline"
        >
          <span>Open full Debugger</span>
          <ArrowUpRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>
      {live ? (
        <p className="text-[0.6875rem] text-ds-muted">
          Live: refreshing every <span className="aui-num">5</span>s.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-ds-danger">
          {error}
        </p>
      ) : null}

      <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Recent events</CardTitle>
            <CardDescription>
              <span className="aui-num">{formatCount(filtered.length)}</span> of the latest{" "}
              <span className="aui-num">75</span> events from this source.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {events === null ? (
              <p className="text-xs text-ds-muted">Loading events…</p>
            ) : filtered.length === 0 ? (
              <p className="text-xs text-ds-muted">
                {events.length === 0 ? "No events received from this source yet." : "No events match your search."}
              </p>
            ) : (
              <ul className="max-h-[32rem] divide-y divide-ds-line-soft overflow-y-auto rounded-ds-sm border border-ds-line">
                {filtered.map((ev) => {
                  const key = String(ev.id);
                  const active = key === selectedKey;
                  return (
                    <li key={key}>
                      <button
                        type="button"
                        onClick={() => setSelectedKey(active ? null : key)}
                        aria-pressed={active}
                        className={`flex w-full min-w-0 items-center justify-between gap-3 px-3 py-2 text-left text-xs ${
                          active ? "bg-ds-accent-soft" : "hover:bg-ds-subtle"
                        }`}
                      >
                        <span className="min-w-0">
                          <span className="block truncate font-medium text-ds-foreground">{ev.event_name}</span>
                          <span className="aui-mono block truncate text-[0.6875rem] text-ds-muted">{ev.event_id}</span>
                        </span>
                        <span className="flex shrink-0 flex-col items-end gap-0.5">
                          <span className="aui-num text-[0.6875rem] text-ds-muted">
                            {formatRelativeTime(ev.received_at)}
                          </span>
                          <span className="text-[0.6875rem] text-ds-muted">
                            <span className="aui-num">{ev.deliveries.length}</span>{" "}
                            {ev.deliveries.length === 1 ? "delivery" : "deliveries"}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card className="min-w-0">
          {selected ? (
            <>
              <CardHeader>
                <CardTitle className="truncate">{selected.event_name}</CardTitle>
                <CardDescription>
                  <span className="aui-num">{formatTimestamp(selected.occurred_at)}</span> occurred ·{" "}
                  <span className="aui-num">{formatTimestamp(selected.received_at)}</span> received
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <ConsentPill scope={selected.consent_scope} />
                  <span className="aui-mono truncate text-[0.6875rem] text-ds-muted">{selected.event_id}</span>
                </div>
                <div className="space-y-1.5">
                  <h3 className="text-xs font-semibold text-ds-foreground">Deliveries</h3>
                  {selected.deliveries.length === 0 ? (
                    <p className="text-xs text-ds-muted">No destinations matched this event.</p>
                  ) : (
                    <div className="flex min-w-0 flex-wrap gap-1.5">
                      {selected.deliveries.map((del, idx) => (
                        <Badge
                          key={`${del.destination_id}-${idx}`}
                          tone={deliveryStatusTone(del.status)}
                          title={del.last_error ?? undefined}
                        >
                          {destinationNames.get(del.destination_id) ?? del.destination_id}:{" "}
                          {del.status.replaceAll("_", " ")}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-ds-foreground">Masked payload</h3>
                    <CopyButton value={JSON.stringify(selected.payload, null, 2)} label="Copy JSON" />
                  </div>
                  <pre className="aui-mono max-h-[26rem] overflow-auto rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-[0.75rem] leading-relaxed text-ds-foreground">
                    {JSON.stringify(selected.payload, null, 2)}
                  </pre>
                  <p className="text-[0.6875rem] text-ds-muted">PII masked server-side.</p>
                </div>
              </CardContent>
            </>
          ) : (
            <CardContent className="py-12 text-center text-xs text-ds-muted">
              Select an event to inspect its masked payload and deliveries.
            </CardContent>
          )}
        </Card>
      </div>
    </div>
  );
}

/* ── Schema tab ── */

interface ObservedEvent {
  readonly name: string;
  readonly count: number;
  readonly lastSeen: string;
  readonly sampleProperties: readonly string[];
}

const MAX_SAMPLE_PROPERTIES = 6;

function observeEvents(events: readonly EventRecord[]): readonly ObservedEvent[] {
  const byName = new Map<string, { count: number; lastSeen: string; props: Set<string> }>();
  for (const ev of events) {
    const entry = byName.get(ev.event_name) ?? { count: 0, lastSeen: ev.received_at, props: new Set<string>() };
    entry.count += 1;
    if (Date.parse(ev.received_at) > Date.parse(entry.lastSeen)) entry.lastSeen = ev.received_at;
    const props = ev.payload["properties"];
    if (props && typeof props === "object" && !Array.isArray(props)) {
      for (const key of Object.keys(props)) {
        if (entry.props.size >= MAX_SAMPLE_PROPERTIES) break;
        entry.props.add(key);
      }
    }
    byName.set(ev.event_name, entry);
  }
  return [...byName.entries()]
    .map(([name, e]) => ({ name, count: e.count, lastSeen: e.lastSeen, sampleProperties: [...e.props] }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function SchemaTab({ sourceId }: { readonly sourceId: string }) {
  const { fetchJson } = useStudio();
  const [events, setEvents] = useState<readonly EventRecord[] | null>(null);
  const [schemas, setSchemas] = useState<SchemasResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [schemasError, setSchemasError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchJson<readonly EventRecord[]>(
      `/api/studio/events?source_id=${encodeURIComponent(sourceId)}&limit=100`,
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

  const observed = useMemo(() => observeEvents(events ?? []), [events]);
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
      if (v.source_id !== sourceId) continue;
      map.set(v.event_name, (map.get(v.event_name) ?? 0) + 1);
    }
    return map;
  }, [schemas, sourceId]);

  const coverageKnown = schemas !== null && activePlans.length > 0;
  const coveredCount = observed.filter((o) => plannedNames.has(o.name)).length;

  return (
    <Card className="min-w-0">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <CardTitle>Observed schema</CardTitle>
          <CardDescription>
            Event names seen in the latest <span className="aui-num">100</span> events from this source,
            checked against active tracking plans.
          </CardDescription>
        </div>
        <Link href="/schemas" className="text-xs font-medium text-ds-accent hover:underline">
          Manage tracking plans
        </Link>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-4">
          <StatTile label="Event names" value={events ? formatCount(observed.length) : "-"} />
          <StatTile label="Active plans" value={schemas ? formatCount(activePlans.length) : "-"} />
          <StatTile label="Covered" value={coverageKnown && events ? formatCount(coveredCount) : "-"} />
          <StatTile
            label="Recent violations"
            value={schemas ? formatCount([...violationsByName.values()].reduce((a, b) => a + b, 0)) : "-"}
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
        {schemas && activePlans.length === 0 ? (
          <p className="text-xs text-ds-muted">No active tracking plan. Coverage shows as -.</p>
        ) : null}
        {events === null && !error ? <p className="text-xs text-ds-muted">Loading events…</p> : null}
        {events && observed.length === 0 ? (
          <p className="text-xs text-ds-muted">No events received from this source yet.</p>
        ) : null}
        {observed.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[40rem] text-left text-xs">
              <thead>
                <tr className="border-b border-ds-line text-ds-muted">
                  <th className="py-2 pr-3 font-medium">Event name</th>
                  <th className="py-2 pr-3 font-medium">Plan</th>
                  <th className="py-2 pr-3 text-right font-medium">Observed</th>
                  <th className="py-2 pr-3 font-medium">Sample properties</th>
                  <th className="py-2 pr-3 text-right font-medium">Violations</th>
                  <th className="py-2 text-right font-medium">Last seen</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ds-line-soft">
                {observed.map((row) => (
                  <tr key={row.name}>
                    <td className="py-2.5 pr-3 font-medium text-ds-foreground">{row.name}</td>
                    <td className="py-2.5 pr-3">
                      {coverageKnown ? (
                        plannedNames.has(row.name) ? (
                          <Badge tone="ok">Covered</Badge>
                        ) : (
                          <Badge tone="warn">Unlisted</Badge>
                        )
                      ) : (
                        <span className="text-ds-muted">-</span>
                      )}
                    </td>
                    <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">{formatCount(row.count)}</td>
                    <td className="py-2.5 pr-3">
                      {row.sampleProperties.length === 0 ? (
                        <span className="text-ds-muted">-</span>
                      ) : (
                        <span className="flex flex-wrap gap-1">
                          {row.sampleProperties.map((prop) => (
                            <span
                              key={prop}
                              className="aui-mono rounded-ds-sm border border-ds-line bg-ds-subtle px-1.5 py-0.5 text-[0.6875rem] text-ds-muted"
                            >
                              {prop}
                            </span>
                          ))}
                        </span>
                      )}
                    </td>
                    <td className="aui-num py-2.5 pr-3 text-right">
                      {schemas ? (
                        <span className={violationsByName.get(row.name) ? "text-ds-danger" : "text-ds-muted"}>
                          {formatCount(violationsByName.get(row.name) ?? 0)}
                        </span>
                      ) : (
                        <span className="text-ds-muted">-</span>
                      )}
                    </td>
                    <td className="aui-num py-2.5 text-right text-ds-muted">{formatRelativeTime(row.lastSeen)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

/* ── Settings tab ── */

interface SettingsForm {
  readonly active: boolean;
  readonly environment: SourceEnvironment;
  readonly consent: SourceConsentScope;
  readonly rateLimit: string;
}

function formFromSource(source: SourceRecord): SettingsForm {
  return {
    active: !source.disabled,
    environment: (SOURCE_ENVIRONMENT_OPTIONS.find((o) => o.value === source.environment)?.value ?? "production"),
    consent: (SOURCE_CONSENT_OPTIONS.find((o) => o.value === source.default_consent_scope)?.value ?? "unknown"),
    rateLimit: String(source.rate_limit_per_minute),
  };
}

function SettingsTab({
  source,
  canWrite,
  onSourceChanged,
}: {
  readonly source: SourceRecord;
  readonly canWrite: boolean;
  readonly onSourceChanged: (next: Pick<SourceRecord, "id"> & Partial<SourceRecord>) => void;
}) {
  const { mutateJson, refreshOverview } = useStudio();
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

  // Only an edited value is checked, so a larger limit set through config-as-code never blocks other edits.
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

  return (
    <div className="grid min-w-0 gap-5 lg:grid-cols-2">
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>Source settings</CardTitle>
          <CardDescription>Status, environment, consent default, and ingest rate limit.</CardDescription>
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
          <form onSubmit={(e) => void save(e)} className="flex min-w-0 flex-col gap-4">
            <div className="flex items-center justify-between gap-3 rounded-ds-sm border border-ds-line px-3 py-2.5">
              <div className="min-w-0">
                <Label htmlFor="source-active">Active</Label>
                <p className="text-[0.6875rem] text-ds-muted">
                  Disabled sources reject new events.
                </p>
              </div>
              <Switch
                id="source-active"
                checked={form.active}
                disabled={!editable}
                onCheckedChange={(checked) => setForm({ ...form, active: checked })}
              />
            </div>
            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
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
            </div>
            {feedback ? (
              <p role={feedback.tone === "err" ? "alert" : "status"} className={`text-xs ${feedback.tone === "ok" ? "text-ds-success" : "text-ds-danger"}`}>
                {feedback.text}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={!dirty || saving}
                onClick={() => setForm(formFromSource(source))}
              >
                Reset
              </Button>
              <Button type="submit" size="sm" disabled={!editable || !dirty || !rateValid || saving}>
                {saving ? "Saving…" : "Save changes"}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <CredentialsCard source={source} canWrite={canWrite} onSourceChanged={onSourceChanged} />
    </div>
  );
}

function CredentialsCard({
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

  if (mode === "system") {
    return (
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>Credentials</CardTitle>
          <CardDescription>System sources have no rotatable credentials.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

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
        <CardTitle>Credentials &amp; key rotation</CardTitle>
        <CardDescription>
          {mode === "write_key"
            ? "Rotating issues a new write key. The old key stops working right away."
            : mode === "engine"
              ? "Rotating replaces the engine HMAC secret. Update the engine outbox at the same time."
              : "Rotating replaces the signing secret. Update the provider webhook at the same time."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {mode === "write_key" ? (
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-[0.6875rem] font-medium text-ds-muted">Current key prefix</span>
            <span className="aui-mono text-xs text-ds-foreground">
              {source.key_prefix ? `${source.key_prefix}…` : "-"}
            </span>
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-[0.6875rem] font-medium text-ds-muted">Signing scheme</span>
            <span className="aui-mono break-all text-xs text-ds-foreground">{scheme}</span>
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {!canWrite ? <span className="text-xs text-ds-muted">{READ_ONLY_HINT}</span> : null}
          <Button
            size="sm"
            variant="secondary"
            disabled={!canWrite}
            onClick={() => setOpen(true)}
            className="gap-1.5"
          >
            <KeyRound className="size-3.5" aria-hidden="true" />
            <span>Rotate credentials</span>
          </Button>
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
  const { mutateJson, canWrite } = useStudio();
  const mode = sourceCredentialMode(source);
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RotateSourceCredentialsResponse | null>(null);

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
              <DialogTitle>Rotate credentials?</DialogTitle>
              <DialogDescription>
                {mode === "write_key"
                  ? "Connections generates a new write key. Senders using the old key start failing right away."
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
                {busy ? "Rotating…" : "Rotate credentials"}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
