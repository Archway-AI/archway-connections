"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Activity, FlaskConical, Plus, RefreshCw, Route, Search, Settings2, ShieldAlert } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  Input,
  SelectField,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import { AddDestinationModal, LINK_BUTTON, READ_ONLY_HINT } from "../../components/AddDestinationModal.tsx";
import { StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import {
  formatCount,
  formatRate,
  formatRelativeTime,
  formatTimestamp,
  humanizeDestinationType,
  humanizeSourceName,
} from "../../lib/format.ts";
import type {
  DeliveryLogEntry,
  DeliveryLogResponse,
  DestinationHealthResponse,
  DestinationRecord,
  SourceRecord,
  StudioDeliveryItem,
  StudioDestinationSummary,
} from "../../lib/types.ts";

const STATUS_FILTERS = [
  { value: "all", label: "All statuses", test: () => true },
  { value: "enabled", label: "Enabled", test: (d: StudioDestinationSummary) => d.enabled },
  { value: "disabled", label: "Disabled", test: (d: StudioDestinationSummary) => !d.enabled },
  { value: "paused", label: "Paused", test: (d: StudioDestinationSummary) => d.paused_reason !== null },
  { value: "reauth", label: "Needs reauth", test: (d: StudioDestinationSummary) => d.needs_reauth },
] as const;

type DestinationConnectionTab = "all" | "event_streams" | "storage" | "bridge";

const STORAGE_DESTINATION_TYPES = new Set([
  "bigquery_sink",
  "bigquery",
  "snowflake_sink",
  "snowflake",
  "databricks_sink",
  "databricks",
  "object_storage_sink",
  "clickhouse",
  "s3",
  "gcs",
]);

function classifyDestinationConnection(type: string): Exclude<DestinationConnectionTab, "all"> {
  const lower = type.toLowerCase();
  if (lower === "segment") return "bridge";
  if (STORAGE_DESTINATION_TYPES.has(lower) || lower.endsWith("_sink")) return "storage";
  return "event_streams";
}

function destinationConnectionLabel(type: string): string {
  const bucket = classifyDestinationConnection(type);
  if (bucket === "storage") return "Storage";
  if (bucket === "bridge") return "Bridge";
  return "Event streams";
}

function sourceIdsOfRecord(dest: DestinationRecord | undefined): readonly string[] | null {
  if (!dest) return null;
  const ids = dest.event_filter["source_ids"];
  return Array.isArray(ids) && ids.length > 0 ? ids.map(String) : null;
}

function SourcesCell({
  sourceIds,
  sourceNameById,
}: {
  readonly sourceIds: readonly string[] | null | undefined;
  readonly sourceNameById: ReadonlyMap<string, string>;
}) {
  if (sourceIds === undefined) return <span className="text-ds-dim">-</span>;
  if (sourceIds === null) return <span className="text-ds-muted">All sources</span>;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {sourceIds.slice(0, 2).map((sid) => (
        <Link
          key={sid}
          href={`/sources/${encodeURIComponent(sid)}`}
          onClick={(e) => e.stopPropagation()}
          className="max-w-[7.5rem] truncate rounded-full border border-ds-line bg-ds-subtle px-2 py-0.5 text-[0.6875rem] text-ds-foreground hover:border-ds-accent hover:text-ds-accent"
        >
          {sourceNameById.get(sid) ?? sid.slice(0, 8)}
        </Link>
      ))}
      {sourceIds.length > 2 ? (
        <span className="aui-num rounded-full border border-ds-line bg-ds-subtle px-1.5 py-0.5 text-[0.6875rem] text-ds-muted">
          +{sourceIds.length - 2}
        </span>
      ) : null}
    </div>
  );
}

function DestinationsInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialSelected = searchParams.get("selected");

  const { overview, fetchJson, refreshOverview, canWrite } = useStudio();
  const [activeTab, setActiveTab] = useState("connected");
  const [connectionTab, setConnectionTab] = useState<DestinationConnectionTab>("all");
  const [addOpen, setAddOpen] = useState(() => searchParams.get("add") === "1");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [sources, setSources] = useState<readonly SourceRecord[] | null>(null);

  const [dests, setDests] = useState<readonly DestinationRecord[] | null>(null);
  const [destsLoading, setDestsLoading] = useState(true);
  const [destsError, setDestsError] = useState<string | null>(null);
  const [selectedDestId, setSelectedDestId] = useState<string | null>(initialSelected);
  const [health, setHealth] = useState<DestinationHealthResponse | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);
  const [healthError, setHealthError] = useState<string | null>(null);

  // Delivery queue / DLQ
  const [dlqFilter, setDlqFilter] = useState("failed");
  const [dlqDestFilter, setDlqDestFilter] = useState("all");
  const [deliveries, setDeliveries] = useState<readonly StudioDeliveryItem[]>([]);
  const [dlqLoading, setDlqLoading] = useState(false);
  const [dlqError, setDlqError] = useState<string | null>(null);

  // Delivery log
  const [logDestFilter, setLogDestFilter] = useState("all");
  const [logStatusFilter, setLogStatusFilter] = useState("all");
  const [logEventFilter, setLogEventFilter] = useState("");
  const [logEntries, setLogEntries] = useState<readonly DeliveryLogEntry[]>([]);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);

  const loadDestinations = useCallback(async () => {
    setDestsLoading(true);
    setDestsError(null);
    try {
      const data = await fetchJson<readonly DestinationRecord[]>("/api/studio/destinations");
      setDests(Array.isArray(data) ? data : []);
    } catch (err) {
      setDestsError(err instanceof Error ? err.message : "Failed to load destinations.");
    } finally {
      setDestsLoading(false);
    }
  }, [fetchJson]);

  useEffect(() => {
    void loadDestinations();
  }, [loadDestinations]);

  const loadSources = useCallback(async () => {
    try {
      const data = await fetchJson<readonly SourceRecord[]>("/api/studio/sources");
      setSources(Array.isArray(data) ? data : []);
    } catch {
      // The Sources column falls back to the raw filter count. Nothing else depends on this list.
      setSources(null);
    }
  }, [fetchJson]);

  useEffect(() => {
    void loadSources();
  }, [loadSources]);

  const sourceNameById = useMemo(
    () => new Map((sources ?? []).map((s) => [s.id, humanizeSourceName(s.name, s.kind)] as const)),
    [sources],
  );

  const destRecordById = useMemo(
    () => new Map((dests ?? []).map((d) => [d.id, d] as const)),
    [dests],
  );

  const sourcesTitle = (destId: string): string | undefined => {
    const ids = destRecordById.get(destId)?.event_filter["source_ids"];
    if (!Array.isArray(ids) || ids.length === 0) return undefined;
    return ids.map((id) => sourceNameById.get(String(id)) ?? String(id)).join(", ");
  };

  const closeAdd = (open: boolean) => {
    setAddOpen(open);
    if (!open && searchParams.get("add") !== null) {
      const params = new URLSearchParams(searchParams.toString());
      params.delete("add");
      const qs = params.toString();
      router.replace(qs ? `/destinations?${qs}` : "/destinations");
    }
  };

  const onCreated = (created: DestinationRecord) => {
    setSelectedDestId(created.id);
    void loadDestinations();
    void refreshOverview();
  };

  const enrichedDestinations: readonly StudioDestinationSummary[] = useMemo(() => {
    const summaryMap = new Map(
      (overview?.destinations_summary ?? []).map((item) => [item.id, item] as const),
    );
    const list = dests ?? overview?.destinations_summary ?? [];
    return list.map((d) => {
      const s = summaryMap.get(d.id);
      return {
        id: d.id,
        type: d.type,
        name: d.name,
        enabled: d.enabled,
        test_mode: d.test_mode,
        consent_category: d.consent_category,
        paused_reason: d.paused_reason,
        needs_reauth: d.needs_reauth,
        breaker_state: s?.breaker_state ?? "closed",
        delivered_24h: s?.delivered_24h ?? 0,
        uncertain_24h: s?.uncertain_24h ?? 0,
        failed_24h: s?.failed_24h ?? 0,
        pending: s?.pending ?? 0,
        blocked_consent_24h: s?.blocked_consent_24h ?? 0,
        success_rate_24h: s?.success_rate_24h ?? null,
        last_delivered_at: s?.last_delivered_at ?? null,
      };
    });
  }, [dests, overview?.destinations_summary]);

  useEffect(() => {
    if (!selectedDestId && enrichedDestinations.length > 0) {
      setSelectedDestId(enrichedDestinations[0]!.id);
    }
  }, [selectedDestId, enrichedDestinations]);

  const loadHealth = useCallback(
    async (destId: string) => {
      setHealthLoading(true);
      setHealthError(null);
      try {
        const data = await fetchJson<DestinationHealthResponse>(
          `/api/studio/destinations/${encodeURIComponent(destId)}/health?hours=24`,
        );
        setHealth(data);
      } catch (err) {
        setHealth(null);
        setHealthError(err instanceof Error ? err.message : "Failed to load destination health.");
      } finally {
        setHealthLoading(false);
      }
    },
    [fetchJson],
  );

  useEffect(() => {
    if (selectedDestId) {
      void loadHealth(selectedDestId);
    }
  }, [selectedDestId, loadHealth]);

  const loadDeliveries = useCallback(async () => {
    setDlqLoading(true);
    setDlqError(null);
    try {
      const params = new URLSearchParams({ limit: "100" });
      if (dlqFilter !== "all") params.set("status", dlqFilter);
      if (dlqDestFilter !== "all") params.set("destination_id", dlqDestFilter);
      const data = await fetchJson<{ readonly deliveries?: readonly StudioDeliveryItem[] }>(
        `/api/studio/deliveries?${params.toString()}`,
      );
      setDeliveries(data.deliveries ?? []);
    } catch (err) {
      setDlqError(err instanceof Error ? err.message : "Failed to load deliveries.");
    } finally {
      setDlqLoading(false);
    }
  }, [fetchJson, dlqFilter, dlqDestFilter]);

  useEffect(() => {
    if (activeTab === "dlq") {
      void loadDeliveries();
    }
  }, [activeTab, loadDeliveries]);

  const loadLog = useCallback(async () => {
    setLogLoading(true);
    setLogError(null);
    try {
      const params = new URLSearchParams({ limit: "100" });
      if (logDestFilter !== "all") params.set("destination_id", logDestFilter);
      if (logStatusFilter !== "all") params.set("status", logStatusFilter);
      if (logEventFilter.trim()) params.set("event_id", logEventFilter.trim());
      const data = await fetchJson<DeliveryLogResponse>(`/api/studio/log?${params.toString()}`);
      setLogEntries(data.entries ?? []);
    } catch (err) {
      setLogError(err instanceof Error ? err.message : "Failed to load delivery log.");
    } finally {
      setLogLoading(false);
    }
  }, [fetchJson, logDestFilter, logStatusFilter, logEventFilter]);

  useEffect(() => {
    if (activeTab === "log") {
      void loadLog();
    }
  }, [activeTab, loadLog]);

  const destOptions = useMemo(
    () => [
      { value: "all", label: "All destinations" },
      ...enrichedDestinations.map((d) => ({ value: d.id, label: d.name })),
    ],
    [enrichedDestinations],
  );

  const destNameById = useMemo(
    () => new Map(enrichedDestinations.map((d) => [d.id, d.name] as const)),
    [enrichedDestinations],
  );

  const selectedDest = enrichedDestinations.find((d) => d.id === selectedDestId) ?? null;

  const connectionCounts = useMemo(() => {
    const counts: Record<DestinationConnectionTab, number> = {
      all: enrichedDestinations.length,
      event_streams: 0,
      storage: 0,
      bridge: 0,
    };
    for (const d of enrichedDestinations) {
      counts[classifyDestinationConnection(d.type)] += 1;
    }
    return counts;
  }, [enrichedDestinations]);

  const visibleDestinations = useMemo(() => {
    const q = search.trim().toLowerCase();
    const status = STATUS_FILTERS.find((f) => f.value === statusFilter) ?? STATUS_FILTERS[0];
    return enrichedDestinations.filter(
      (d) =>
        (connectionTab === "all" || classifyDestinationConnection(d.type) === connectionTab) &&
        status.test(d) &&
        (!q ||
          d.name.toLowerCase().includes(q) ||
          d.type.toLowerCase().includes(q) ||
          humanizeDestinationType(d.type).toLowerCase().includes(q) ||
          destinationConnectionLabel(d.type).toLowerCase().includes(q)),
    );
  }, [enrichedDestinations, connectionTab, search, statusFilter]);

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 max-w-full overflow-x-auto">
          <TabsList>
            <TabsTrigger value="connected">Connected destinations</TabsTrigger>
            <TabsTrigger value="dlq">Delivery queue &amp; DLQ</TabsTrigger>
            <TabsTrigger value="log">Delivery log</TabsTrigger>
          </TabsList>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              void loadDestinations();
              void loadSources();
              void refreshOverview();
              if (activeTab === "dlq") void loadDeliveries();
              if (activeTab === "log") void loadLog();
              if (selectedDestId) void loadHealth(selectedDestId);
            }}
            className="gap-1.5"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>Refresh</span>
          </Button>
          <Button
            size="sm"
            disabled={!canWrite}
            title={canWrite ? undefined : READ_ONLY_HINT}
            onClick={() => setAddOpen(true)}
            className="gap-1.5"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            <span>Add destination</span>
          </Button>
        </div>
      </div>

      {/* Sub-tab 1: Connected Destinations + 24h Match-Input Coverage */}
      <TabsContent value="connected" className="m-0 min-w-0 space-y-5">
        {destsError ? (
          <div
            role="alert"
            className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3.5 py-2.5 text-xs text-ds-danger"
          >
            {destsError}
          </div>
        ) : null}

        {!destsLoading && enrichedDestinations.length === 0 ? (
          <EmptyState
            icon={<Route className="size-5 text-ds-muted" aria-hidden="true" />}
            title="No destinations configured"
            description="Connect Meta CAPI, Google Ads, GA4, Klaviyo, or webhook destinations to start routing events."
            {...(canWrite ? { primaryLabel: "Add destination", onPrimary: () => setAddOpen(true) } : {})}
          />
        ) : (
          <div className="grid min-w-0 grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,0.95fr)]">
            <Card className="min-w-0 overflow-hidden">
              <CardHeader>
                <CardTitle>My destinations</CardTitle>
                <CardDescription>
                  Select a row to inspect 24h health, or open a destination for Delivery Overview, Mappings, and Event Tester.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3 p-0">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-5">
                  <div
                    role="tablist"
                    aria-label="Filter destinations by connection type"
                    className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-ds-sm border border-ds-line bg-ds-subtle p-0.5"
                  >
                    {(
                      [
                        { id: "all", label: "All" },
                        { id: "event_streams", label: "Event streams" },
                        { id: "storage", label: "Storage" },
                        { id: "bridge", label: "Bridge" },
                      ] as const
                    ).map((t) => {
                      const active = connectionTab === t.id;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          onClick={() => setConnectionTab(t.id)}
                          className={`inline-flex cursor-pointer items-center gap-1.5 rounded-ds-sm px-2.5 py-1 text-xs font-medium transition-colors ${
                            active
                              ? "bg-ds-card text-ds-foreground shadow-sm"
                              : "text-ds-muted hover:text-ds-foreground"
                          }`}
                        >
                          <span>{t.label}</span>
                          <span className="aui-num text-[0.6875rem] text-ds-dim">
                            {formatCount(connectionCounts[t.id])}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
                    <div className="relative min-w-[11rem] flex-1 max-w-xs">
                      <Search
                        className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ds-dim"
                        aria-hidden="true"
                      />
                      <Input
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Search for destinations by name…"
                        aria-label="Search destinations"
                        className="pl-8"
                      />
                    </div>
                    <SelectField
                      aria-label="Filter destinations by status"
                      value={statusFilter}
                      onValueChange={setStatusFilter}
                      options={STATUS_FILTERS.map(({ value, label }) => ({ value, label }))}
                      className="w-40"
                    />
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[40rem] text-left text-xs">
                    <thead>
                      <tr className="border-y border-ds-line bg-ds-subtle/50 text-[0.6875rem] font-medium tracking-wide text-ds-muted uppercase">
                        <th className="py-2.5 pl-4 pr-2.5">Name</th>
                        <th className="py-2.5 pr-2.5">Sources</th>
                        <th className="py-2.5 pr-2.5">Status</th>
                        <th className="py-2.5 pr-2.5 text-right">24h Accepted / Failed</th>
                        <th className="py-2.5 pr-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-ds-line-soft">
                      {visibleDestinations.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="px-5 py-6 text-center text-ds-muted">
                            No destinations match this filter.
                          </td>
                        </tr>
                      ) : null}
                      {visibleDestinations.map((dest) => {
                        const isSelected = dest.id === selectedDestId;
                        const record = destRecordById.get(dest.id);
                        const scopedIds = record ? sourceIdsOfRecord(record) : undefined;
                        return (
                          <tr
                            key={dest.id}
                            onClick={() => setSelectedDestId(dest.id)}
                            className={`cursor-pointer transition-colors ${
                              isSelected ? "bg-ds-accent-soft" : "hover:bg-ds-subtle/60"
                            }`}
                          >
                            <td className="py-3 pl-4 pr-2.5">
                              <Link
                                href={`/destinations/${encodeURIComponent(dest.id)}`}
                                onClick={(e) => e.stopPropagation()}
                                className="font-medium text-ds-foreground hover:text-ds-accent hover:underline"
                              >
                                {dest.name}
                              </Link>
                              <div className="text-[0.6875rem] text-ds-muted">
                                {humanizeDestinationType(dest.type)} · {destinationConnectionLabel(dest.type)}
                              </div>
                            </td>
                            <td className="py-3 pr-2.5" title={sourcesTitle(dest.id)}>
                              <SourcesCell sourceIds={scopedIds} sourceNameById={sourceNameById} />
                            </td>
                            <td className="py-3 pr-2.5">
                              <div className="flex flex-wrap gap-1">
                                <StatusPill
                                  status={dest.enabled ? "active" : "disabled"}
                                  label={dest.enabled ? "Enabled" : "Disabled"}
                                />
                                {dest.paused_reason ? (
                                  <StatusPill status="paused" label="Paused" />
                                ) : null}
                                {dest.needs_reauth ? (
                                  <StatusPill status="reauth" label="Needs reauth" />
                                ) : null}
                                {dest.test_mode ? <Badge tone="warn">Test mode</Badge> : null}
                                {dest.breaker_state !== "closed" ? (
                                  <StatusPill status={dest.breaker_state} />
                                ) : null}
                                {overview?.dry_run_mode ? (
                                  <Badge tone="warn">Shadow</Badge>
                                ) : null}
                              </div>
                            </td>
                            <td className="aui-num py-3 pr-2.5 text-right whitespace-nowrap">
                              <div>
                                <span className="font-medium text-ds-foreground">
                                  {formatCount(dest.delivered_24h)}
                                </span>
                                <span className="text-ds-dim"> / </span>
                                <span
                                  className={
                                    dest.failed_24h > 0 ? "font-medium text-ds-danger" : "text-ds-muted"
                                  }
                                >
                                  {formatCount(dest.failed_24h)}
                                </span>
                              </div>
                              <div className="text-[0.6875rem] text-ds-muted">
                                {formatRate(dest.success_rate_24h)}
                                {dest.uncertain_24h > 0 && ` · ${formatCount(dest.uncertain_24h)} uncertain`}
                              </div>
                            </td>
                            <td className="py-3 pr-4 text-right whitespace-nowrap">
                              <Link
                                href={`/destinations/${encodeURIComponent(dest.id)}`}
                                onClick={(e) => e.stopPropagation()}
                                className="inline-flex items-center gap-1 font-medium text-ds-accent hover:underline"
                              >
                                <Settings2 className="size-3.5" aria-hidden="true" />
                                Open
                              </Link>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>

            {/* Right panel: 24h Destination Health & Match-Input Coverage */}
            <Card className="min-w-0">
              <CardHeader className="flex flex-row items-start justify-between gap-2">
                <div>
                  <CardTitle>{selectedDest?.name ?? "Destination health"}</CardTitle>
                  <CardDescription>
                    24-hour delivery breakdown and match-input coverage.
                  </CardDescription>
                </div>
                <Activity className="size-4 text-ds-muted" aria-hidden="true" />
              </CardHeader>
              <CardContent className="space-y-5">
                {selectedDest ? (
                  <div className="flex flex-wrap gap-2">
                    <Link href={`/destinations/${encodeURIComponent(selectedDest.id)}`} className={LINK_BUTTON.primary}>
                      <Settings2 className="size-3.5" aria-hidden="true" />
                      Configure
                    </Link>
                    <Link
                      href={`/destinations/${encodeURIComponent(selectedDest.id)}?tab=tester`}
                      className={LINK_BUTTON.secondary}
                    >
                      <FlaskConical className="size-3.5" aria-hidden="true" />
                      Test event
                    </Link>
                  </div>
                ) : null}
                {healthLoading ? (
                  <p className="text-xs text-ds-muted">Loading 24h health…</p>
                ) : healthError ? (
                  <p role="alert" className="text-xs text-ds-danger">
                    {healthError}
                  </p>
                ) : health ? (
                  <>
                    <dl className="grid grid-cols-2 gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-xs">
                      <div>
                        <dt className="text-[0.6875rem] text-ds-muted">Success rate (24h)</dt>
                        <dd className="aui-num mt-0.5 text-base font-semibold text-ds-foreground">
                          {formatRate(health.success_rate)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[0.6875rem] text-ds-muted">Queue depth</dt>
                        <dd className="aui-num mt-0.5 text-base font-semibold text-ds-foreground">
                          {formatCount(health.queue.pending + health.queue.in_flight)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[0.6875rem] text-ds-muted">Last success</dt>
                        <dd className="aui-num mt-0.5 font-medium text-ds-foreground">
                          {formatRelativeTime(health.last_success_at)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[0.6875rem] text-ds-muted">Sendable events</dt>
                        <dd className="aui-num mt-0.5 font-medium text-ds-foreground">
                          {formatCount(health.match_inputs.events)}
                        </dd>
                      </div>
                    </dl>

                    {health.last_error ? (
                      <div className="rounded-ds-sm border border-ds-danger/30 bg-ds-danger-soft p-3 text-xs">
                        <div className="flex items-center justify-between gap-2 font-medium text-ds-danger">
                          <span className="flex items-center gap-1.5">
                            <ShieldAlert className="size-3.5" aria-hidden="true" />
                            Last error ({health.last_error.outcome})
                          </span>
                          {health.last_error.http_status ? (
                            <span className="aui-num">HTTP {health.last_error.http_status}</span>
                          ) : null}
                        </div>
                        <p className="mt-1 text-ds-foreground">
                          {health.last_error.message ?? "Delivery error recorded"}
                        </p>
                        <p className="aui-num mt-1 text-[0.6875rem] text-ds-muted">
                          {formatTimestamp(health.last_error.at)}
                        </p>
                      </div>
                    ) : null}

                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between">
                        <h3 className="text-xs font-semibold text-ds-foreground">
                          Match-input coverage
                        </h3>
                        <span className="aui-num text-[0.6875rem] text-ds-muted">
                          Base: {formatCount(health.match_inputs.events)} events
                        </span>
                      </div>
                      {Object.keys(health.match_inputs.present).length === 0 ? (
                        <p className="text-xs text-ds-muted">
                          No match inputs observed in the last 24 hours.
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {Object.entries(health.match_inputs.present)
                            .sort(([, a], [, b]) => b - a)
                            .map(([key, count]) => {
                              const denom = health.match_inputs.events;
                              const pct = denom > 0 ? count / denom : null;
                              return (
                                <div key={key} className="space-y-1">
                                  <div className="flex items-center justify-between gap-2 text-xs">
                                    <span className="aui-mono text-ds-foreground">{key}</span>
                                    <span className="aui-num text-ds-muted">
                                      {formatCount(count)} ({formatRate(pct)})
                                    </span>
                                  </div>
                                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-ds-subtle">
                                    <div
                                      className="h-full rounded-full bg-ds-accent"
                                      style={{
                                        width: `${pct !== null ? Math.max(3, Math.round(pct * 100)) : 0}%`,
                                      }}
                                    />
                                  </div>
                                </div>
                              );
                            })}
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-ds-muted">
                    Select a destination to inspect its 24-hour health snapshot.
                  </p>
                )}
              </CardContent>
            </Card>
          </div>
        )}
      </TabsContent>

      {/* Sub-tab 2: Delivery Queue & DLQ */}
      <TabsContent value="dlq" className="m-0 min-w-0 space-y-4">
        <Card>
          <CardHeader>
            <CardTitle>Delivery queue &amp; dead-letter queue</CardTitle>
            <CardDescription>
              Inspect dead/dropped deliveries, pending retries, and consent-blocked items.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              {[
                { id: "failed", label: "Failed / DLQ" },
                { id: "pending", label: "Pending" },
                { id: "blocked_consent", label: "Blocked consent" },
                { id: "all", label: "All statuses" },
              ].map((opt) => (
                <Button
                  key={opt.id}
                  size="sm"
                  variant={dlqFilter === opt.id ? "ink" : "secondary"}
                  onClick={() => setDlqFilter(opt.id)}
                >
                  {opt.label}
                </Button>
              ))}
              <SelectField
                aria-label="Filter deliveries by destination"
                value={dlqDestFilter}
                onValueChange={setDlqDestFilter}
                options={destOptions}
                className="ml-auto w-52"
              />
            </div>

            {dlqError ? (
              <p role="alert" className="text-xs text-ds-danger">
                {dlqError}
              </p>
            ) : null}

            {!dlqLoading && deliveries.length === 0 ? (
              <EmptyState
                title="Queue is clear"
                description="No deliveries match the selected status and destination filters."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[44rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Event</th>
                      <th className="py-2 pr-3 font-medium">Destination</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 text-right font-medium">Attempts</th>
                      <th className="py-2 pr-3 font-medium">Error</th>
                      <th className="py-2 text-right font-medium">Updated</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {deliveries.map((item) => (
                      <tr key={item.id} className="hover:bg-ds-subtle/60">
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-ds-foreground">
                            {item.event_name ?? "-"}
                          </div>
                          <div className="aui-mono text-[0.6875rem] text-ds-muted">
                            {item.event_id}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-ds-foreground">
                            {item.destination_name}
                          </div>
                          <div className="text-[0.6875rem] text-ds-muted">
                            {humanizeDestinationType(item.destination_type)}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <StatusPill status={item.status} />
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                          {formatCount(item.attempts)}
                        </td>
                        <td className="max-w-xs py-2.5 pr-3">
                          {item.last_error_class ? (
                            <span className="aui-mono mr-1.5 text-[0.6875rem] text-ds-danger">
                              [{item.last_error_class}]
                            </span>
                          ) : null}
                          <span className="text-ds-muted">{item.last_error ?? "-"}</span>
                        </td>
                        <td className="aui-num py-2.5 text-right text-ds-muted">
                          {formatRelativeTime(item.updated_at)}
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

      {/* Sub-tab 3: Delivery Log */}
      <TabsContent value="log" className="m-0 min-w-0 space-y-4">
        <Card>
          <CardHeader>
            <CardTitle>Delivery log</CardTitle>
            <CardDescription>
              Attempt-level audit trail of outbound destination requests.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <SelectField
                aria-label="Filter log by destination"
                value={logDestFilter}
                onValueChange={setLogDestFilter}
                options={destOptions}
                className="w-52"
              />
              <SelectField
                aria-label="Filter log by outcome"
                value={logStatusFilter}
                onValueChange={setLogStatusFilter}
                options={[
                  { value: "all", label: "All outcomes" },
                  { value: "delivered", label: "Accepted" },
                  { value: "dry_run", label: "Dry run" },
                  { value: "retry", label: "Retry" },
                  { value: "dead", label: "Dead" },
                  { value: "dropped", label: "Dropped" },
                  { value: "reauth", label: "Reauth" },
                ]}
                className="w-44"
              />
              <Input
                value={logEventFilter}
                onChange={(e) => setLogEventFilter(e.target.value)}
                placeholder="Filter by event_id"
                aria-label="Filter log by event ID"
                className="min-w-[14rem] flex-1"
              />
            </div>

            {logError ? (
              <p role="alert" className="text-xs text-ds-danger">
                {logError}
              </p>
            ) : null}

            {!logLoading && logEntries.length === 0 ? (
              <EmptyState
                title="No delivery attempts logged"
                description="Adjust your filters or wait for outbound deliveries to run."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[42rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Event ID</th>
                      <th className="py-2 pr-3 font-medium">Destination</th>
                      <th className="py-2 pr-3 font-medium">Outcome</th>
                      <th className="py-2 pr-3 text-right font-medium">HTTP</th>
                      <th className="py-2 pr-3 font-medium">Error</th>
                      <th className="py-2 text-right font-medium">Time</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {logEntries.map((entry) => {
                      const eventId = entry.event_id ?? entry.eventId ?? "-";
                      const destId = entry.destination_id ?? entry.destinationId ?? "";
                      const httpStatus = entry.response_status ?? entry.responseStatus ?? null;
                      const createdAt = entry.created_at ?? entry.createdAt ?? null;
                      return (
                        <tr key={entry.id} className="hover:bg-ds-subtle/60">
                          <td className="aui-mono py-2.5 pr-3 text-ds-foreground">{eventId}</td>
                          <td className="py-2.5 pr-3 text-ds-foreground">
                            {destNameById.get(destId) ?? destId}
                          </td>
                          <td className="py-2.5 pr-3">
                            <StatusPill status={entry.outcome} />
                          </td>
                          <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                            {httpStatus !== null ? httpStatus : "-"}
                          </td>
                          <td className="max-w-xs py-2.5 pr-3 text-ds-muted">
                            {entry.error ?? "-"}
                          </td>
                          <td className="aui-num py-2.5 text-right text-ds-muted">
                            {formatTimestamp(createdAt)}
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
      </TabsContent>

      {/* Portals out of the tab layout. Opens from the header button, the empty state, or ?add=1. */}
      <AddDestinationModal open={addOpen} onOpenChange={closeAdd} onCreated={onCreated} />
    </Tabs>
  );
}

export default function DestinationsPage() {
  return (
    <Suspense
      fallback={
        <div className="h-64 rounded-ds-md border border-ds-line bg-ds-card p-6 text-xs text-ds-muted">
          Loading destinations…
        </div>
      }
    >
      <DestinationsInner />
    </Suspense>
  );
}
