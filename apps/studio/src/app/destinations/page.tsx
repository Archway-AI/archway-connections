"use client";

import { LoadingList } from "../../components/LoadingList.tsx";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { deliveryCount, deliveryFilter } from "./delivery-filter.ts";
import { InventoryControls } from "../../components/InventoryControls.tsx";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowUpRight, LockKeyhole, Search, TriangleAlert } from "lucide-react";
import {
  Button,
  Card, EmptyState,
  Input,
  SelectField,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import { AddDestinationModal, LINK_BUTTON, READ_ONLY_HINT } from "../../components/AddDestinationModal.tsx";
import { PageActions } from "@archwayai/ui/frame";
import { SidePanel, Disclosure, DataTable, FilterChips } from "@archwayai/ui/ui";
import { MoreActions } from "../../components/MoreActions.tsx";
import { ProviderName } from "../../components/ProviderMark.tsx";
import { DestinationStatus, StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import { currentQueue, deliveryQueueQuery, queueLimitNotice, queueRows, type QueueSelection } from "../../lib/delivery-queue.ts";
import {
  eventLabel,
  formatCount,
  formatRate,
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

function deliveryResult(status: string): string {
  switch (status) {
    case "delivered": return "Accepted";
    case "dead": return "Failed";
    case "pending": return "Pending";
    case "reauth": return "Sign-in needed";
    case "blocked_consent": return "No consent";
    case "maybe_delivered": return "Unconfirmed";
    default: return eventLabel(status);
  }
}

type DestinationFlags = Pick<StudioDestinationSummary, "enabled" | "paused_reason" | "needs_reauth">;

const STATUS_FILTERS = [
  { value: "all", label: "All statuses", test: () => true },
  { value: "enabled", label: "Enabled", test: (d: DestinationFlags) => d.enabled },
  { value: "disabled", label: "Disabled", test: (d: DestinationFlags) => !d.enabled },
  { value: "paused", label: "Paused", test: (d: DestinationFlags) => d.paused_reason !== null },
  { value: "reauth", label: "Needs sign-in", test: (d: DestinationFlags) => d.needs_reauth },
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
  if (!sourceIds.some((id) => sourceNameById.has(id))) {
    return <span className="text-ds-foreground">{sourceIds.length} selected {sourceIds.length === 1 ? "source" : "sources"}</span>;
  }
  return (
    <div className="flex flex-wrap items-center gap-1">
      {sourceIds.slice(0, 2).map((sid, index) => (
        <span className="text-ds-muted" key={sid}>
          {sourceNameById.get(sid) ?? "Unknown source"}{index === 0 && sourceIds.length > 1 ? "," : ""}
        </span>
      ))}
      {sourceIds.length > 2 ? (
        <span className="aui-num rounded-full border border-ds-line bg-ds-subtle px-1.5 py-0.5 text-[0.6875rem] text-ds-muted">
          +{sourceIds.length - 2}
        </span>
      ) : null}
    </div>
  );
}

function DeliveryIssue({ reason, destinationId }: { reason: string | null | undefined; destinationId: string | undefined }) {
  return <div className="grid gap-1 wrap-anywhere">
    {reason || "—"}
    {reason && destinationId && <Link className="text-[13px] underline underline-offset-2"
      href={`/destinations/${encodeURIComponent(destinationId)}?tab=settings`}>Review connection</Link>}
  </div>;
}

function DestinationsInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialSelected = searchParams.get("selected");

  const { overview, overviewLoading, overviewError, fetchJson, refreshOverview, canWrite, activeWorkspaceId } = useStudio();
  const requestedTab = searchParams.get("tab");
  const tabFromQuery = requestedTab === "dlq" || requestedTab === "queue"
    ? "dlq" : requestedTab === "log" ? "log" : "connected";
  const [activeTab, setActiveTab] = useState(tabFromQuery);
  const [connectionTab, setConnectionTab] = useState<DestinationConnectionTab>("all");
  const [addOpen, setAddOpen] = useState(() => searchParams.get("add") === "1");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [sources, setSources] = useState<readonly SourceRecord[] | null>(null);

  const [dests, setDests] = useState<readonly DestinationRecord[] | null>(null);
  const [destsLoading, setDestsLoading] = useState(true);
  const [destsError, setDestsError] = useState<string | null>(null);
  const [selectedDestId, setSelectedDestId] = useState<string | null>(initialSelected);
  const [testSource, setTestSource] = useState("");
  const [healthOpen, setHealthOpen] = useState(Boolean(initialSelected));
  const [health, setHealth] = useState<DestinationHealthResponse | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);
  const [healthError, setHealthError] = useState<string | null>(null);

  // Delivery queue / DLQ
  const [dlqFilter, setDlqFilter] = useState("failed");
  const [dlqDestFilter, setDlqDestFilter] = useState("all");
  const [queueResult, setQueueResult] = useState<QueueSelection & {
    rows: readonly StudioDeliveryItem[];
    error?: string;
  } | null>(null);
  const queue = currentQueue(queueResult, { workspaceId: activeWorkspaceId, destination: dlqDestFilter, status: dlqFilter });
  const deliveries = queue?.rows ?? [];
  const limitNotice = queueLimitNotice(deliveries.length);
  const dlqRead = useRef(0);

  // Delivery log
  const [logDestFilter, setLogDestFilter] = useState("all");
  const [logStatusFilter, setLogStatusFilter] = useState("all");
  const [logEventFilter, setLogEventFilter] = useState("");
  const [logEventSearch, setLogEventSearch] = useState("");
  const [logResult, setLogResult] = useState<{
    key: string;
    entries: readonly DeliveryLogEntry[];
    loading: boolean;
    error?: string;
  } | null>(null);
  const logRead = useRef(0);
  const logQuery = useMemo(() => {
    const params = new URLSearchParams({ limit: "100" });
    if (logDestFilter !== "all") params.set("destination_id", logDestFilter);
    if (logStatusFilter !== "all") params.set("status", logStatusFilter);
    if (logEventFilter.trim()) params.set("event_id", logEventFilter.trim());
    return params.toString();
  }, [logDestFilter, logStatusFilter, logEventFilter]);
  const logKey = JSON.stringify([activeWorkspaceId, logQuery]);
  // The input changes before its debounced filter and before the next read starts.
  const searchPending = logEventSearch.trim() !== logEventFilter.trim();
  const log = !searchPending && logResult?.key === logKey ? logResult : null;
  const logEntries = log?.entries ?? [];
  const logLoading = !log || log.loading;
  const logError = log?.error;

  useEffect(() => setActiveTab(tabFromQuery), [tabFromQuery, searchParams]);
  const addRequested = searchParams.get("add") === "1";
  useEffect(() => {
    if (addRequested) setAddOpen(true);
  }, [addRequested]);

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

  const destRecordById = useMemo(() => new Map((dests ?? []).map((d) => [d.id, d] as const)), [dests]);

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

  const summaryMap = useMemo(() => new Map(
    (overview?.destinations_summary ?? []).map((item) => [item.id, item] as const),
  ), [overview?.destinations_summary]);
  const enrichedDestinations = useMemo(() => {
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
        delivered_24h: deliveryCount(s?.delivered_24h),
        uncertain_24h: deliveryCount(s?.uncertain_24h),
        failed_24h: deliveryCount(s?.failed_24h),
        pending: deliveryCount(s?.pending),
        success_rate_24h: s?.success_rate_24h ?? null,
        last_delivered_at: typeof s?.last_delivered_at === "string" && Number.isFinite(Date.parse(s.last_delivered_at))
          ? s.last_delivered_at : null,
      };
    });
  }, [dests, overview?.destinations_summary, summaryMap]);

  useEffect(() => {
    if (!selectedDestId && enrichedDestinations.length > 0) {
      setSelectedDestId(enrichedDestinations[0]!.id);
    }
  }, [selectedDestId, enrichedDestinations]);

  const healthRequest = useRef(0);
  const [week, setWeek] = useState<DestinationHealthResponse | null>(null);
  const loadHealth = useCallback(
    async (destId: string) => {
      const request = ++healthRequest.current;
      setWeek(null);
      setHealthLoading(true);
      const endpoint = `/api/studio/destinations/${encodeURIComponent(destId)}/health`;
      void fetchJson<DestinationHealthResponse>(`${endpoint}?hours=168`).then((week) => {
        if (request === healthRequest.current && week.destination_id === destId && week.window_hours === 168) {
          setWeek(week);
        }
      }).catch(() => { /* The daily snapshot is independent. */ });
      setHealthError(null);
      try {
        const data = await fetchJson<DestinationHealthResponse>(
          `/api/studio/destinations/${encodeURIComponent(destId)}/health?hours=24`,
        );
        if (request === healthRequest.current) setHealth(data);
      } catch (err) {
        if (request !== healthRequest.current) return;
        setHealth(null);
        setHealthError(err instanceof Error ? err.message : "Failed to load destination health.");
      } finally {
        if (request === healthRequest.current) setHealthLoading(false);
      }
    },
    [fetchJson],
  );

  useEffect(() => {
    if (healthOpen && selectedDestId) {
      void loadHealth(selectedDestId);
    }
  }, [healthOpen, selectedDestId, loadHealth]);

  const loadDeliveries = useCallback(async () => {
    const read = ++dlqRead.current;
    const selection = { workspaceId: activeWorkspaceId, destination: dlqDestFilter, status: dlqFilter };
    setQueueResult(null);
    try {
      const params = deliveryQueueQuery(dlqFilter, dlqDestFilter);
      const data = await fetchJson<{ readonly deliveries?: readonly StudioDeliveryItem[] }>(
        `/api/studio/deliveries?${params.toString()}`,
      );
      if (dlqRead.current === read) setQueueResult({ ...selection, rows: queueRows(data) });
    } catch (err) {
      if (dlqRead.current !== read) return;
      const error = err instanceof Error && err.message ? err.message : "Failed to load deliveries.";
      setQueueResult({ ...selection, rows: [], error });
    }
  }, [fetchJson, dlqFilter, dlqDestFilter, activeWorkspaceId]);

  useEffect(() => {
    if (activeTab !== "dlq") {
      setQueueResult(null);
      return;
    }
    void loadDeliveries();
    return () => { dlqRead.current++; };
  }, [activeTab, loadDeliveries]);

  const loadLog = useCallback(async () => {
    const read = ++logRead.current;
    setLogResult(previous => ({
      key: logKey,
      entries: previous?.key === logKey ? previous.entries : [],
      loading: true,
    }));
    try {
      const data = await fetchJson<DeliveryLogResponse>(`/api/studio/log?${logQuery}`);
      if (logRead.current !== read) return;
      if (!Array.isArray(data?.entries)) throw new Error("The delivery log response was incomplete. Try again.");
      setLogResult({ key: logKey, entries: data.entries, loading: false });
    } catch (err) {
      if (logRead.current !== read) return;
      const error = err instanceof Error && err.message ? err.message : "Failed to load delivery log.";
      setLogResult(previous => previous?.key === logKey ? { ...previous, loading: false, error } : previous);
    }
  }, [fetchJson, logKey, logQuery]);

  useEffect(() => {
    const apply = setTimeout(() => setLogEventFilter(logEventSearch), 250);
    return () => clearTimeout(apply);
  }, [logEventSearch]);

  useEffect(() => {
    if (activeTab !== "log") {
      setLogResult(null);
      return;
    }
    void loadLog();
    return () => { logRead.current++; };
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

  const record = selectedDestId ? destRecordById.get(selectedDestId) : undefined;
  const scope = sourceIdsOfRecord(record);
  const testSources = record ? (sources ?? []).filter(s => !scope || scope.includes(s.id)) : [];
  const selectedSource = testSources.some(s => s.id === testSource) ? testSource : "";
  const selectedDest = enrichedDestinations.find((d) => d.id === selectedDestId) ?? null;

  const [delivery, setDelivery] = useState("all");
  const status = STATUS_FILTERS.find((f) => f.value === statusFilter) ?? STATUS_FILTERS[0];
  const visibleDestinations = useMemo(() => {
    const q = search.trim().toLowerCase();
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
  }, [enrichedDestinations, connectionTab, search, status]);

  const deliveryMatches = deliveryFilter(visibleDestinations, summaryMap, delivery);
  const shown = deliveryMatches.rows;
  const unknownMatches = delivery === "pending" ? deliveryMatches.pending === undefined
    : delivery === "sent" && deliveryMatches.sent === undefined;
  const incomplete = delivery !== "all" && visibleDestinations.length > 0 &&
    (unknownMatches || Boolean(overviewError));
  const partialCounts = visibleDestinations.some((d) =>
    d.pending === undefined || d.delivered_24h === undefined || d.failed_24h === undefined || d.uncertain_24h === undefined);
  const hasFigures = visibleDestinations.some((d) =>
    d.pending !== undefined || d.delivered_24h !== undefined || d.failed_24h !== undefined ||
    d.uncertain_24h !== undefined || d.success_rate_24h !== null || d.last_delivered_at !== null);
  const loadingDeliveryData = delivery !== "all" && visibleDestinations.length > 0 && overviewLoading;
  const locked = !canWrite || destsLoading;
  const showCounts = !destsLoading && !destsError;
  const showDeliveryCounts = showCounts && !overviewLoading && !overviewError;
  const primaryAdd = !locked && !destsError && (activeTab !== "connected" || shown.length > 0 || !enrichedDestinations.length);
  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      <PageActions>
        <MoreActions
          refreshing={activeTab === "dlq" ? !queue : activeTab === "log" ? logLoading : destsLoading}
          onRefresh={() => {
            void loadDestinations();
            void loadSources();
            void refreshOverview();
            if (activeTab === "dlq") void loadDeliveries();
            if (activeTab === "log") void loadLog();
            if (healthOpen && selectedDestId) void loadHealth(selectedDestId);
          }}
        />
        <Button
          size="sm"
          variant={primaryAdd ? "primary" : "secondary"}
          disabled={locked}
          title={canWrite ? undefined : READ_ONLY_HINT}
          onClick={() => setAddOpen(true)}
          className="gap-1.5"
        >
          {locked && <LockKeyhole className="size-3.5" aria-hidden="true" />}
          <span>Add destination</span>
        </Button>
      </PageActions>{" "}
      <TabsList variant="page">
        <TabsTrigger value="connected">All destinations</TabsTrigger>
        <TabsTrigger value="dlq">Queue</TabsTrigger>
        <TabsTrigger value="log">Log</TabsTrigger>
      </TabsList>
      <TabsContent value="connected" className="min-w-0 space-y-4 xl:[--aui-table-actions-width:15rem]">
        <InventoryControls compact
          filterTitle="Filter destinations"
          onClearFilters={() => { setStatusFilter("all"); setConnectionTab("all"); }}
          label="Search destinations"
          placeholder="Search destinations"
          query={search}
          onSearch={setSearch}
          filters={
            <div className="grid gap-3">
              <label className="grid gap-1 text-[13px] font-medium">Status
              <SelectField
                aria-label="Status"
                value={statusFilter}
                onValueChange={setStatusFilter}
                options={STATUS_FILTERS}
              />
              <span className="text-[13px] font-normal text-ds-dim">Enabled, Disabled, Paused or Needs sign-in</span>
              </label>
              <label className="grid gap-1 text-[13px] font-medium">Delivery kind
              <SelectField
                aria-label="Delivery kind"
                value={connectionTab}
                onValueChange={(v) => setConnectionTab(v as DestinationConnectionTab)}
                options={[
                  { value: "all", label: "All kinds" },
                  { value: "storage", label: "Storage" },
                  { value: "bridge", label: "Bridge" },
                  { value: "event_streams", label: "Event streams" },
                ]}
              />
              <span className="text-[13px] font-normal text-ds-dim">Storage, Bridge or Event streams</span>
              </label>
            </div>
          }
          appliedFilters={[
            ...(statusFilter !== "all"
              ? [{ id: "status", label: status.label, onRemove: () => setStatusFilter("all") }]
              : []),
            ...(connectionTab !== "all"
              ? [
                  {
                    id: "type",
                    label: connectionTab.replace("_", " "),
                    onRemove: () => setConnectionTab("all"),
                  },
                ]
              : []),
          ]}
        >
          <FilterChips
            label="Destinations by delivery status"
            value={delivery}
            onValueChange={setDelivery}
            options={[
              { label: "All", value: "all", count: showCounts ? visibleDestinations.length : undefined },
              { label: "Waiting to send", value: "pending", count: showDeliveryCounts ? deliveryMatches.pending : undefined },
              { label: "Sent, 24 h", value: "sent", count: showDeliveryCounts ? deliveryMatches.sent : undefined },
            ]}
          />
        </InventoryControls>
        {showCounts && enrichedDestinations.length > 0 && (
          <p className="text-[13px] text-ds-muted">
            Filter counts show destinations. Waiting includes pending and in-progress deliveries of any age.
            The acceptance rate counts only accepted and failed deliveries created in the last 24 hours.
            {delivery === "sent" && " Sent shows destinations that accepted a delivery created in the last 24 hours."}
          </p>
        )}
        {showCounts && visibleDestinations.length > 0 && (
          <>
            {overviewLoading ? (
              <p role="status">Updating delivery data…{hasFigures && " Previous figures may be out of date."}</p>
            ) : overviewError && hasFigures ? (
              <p role="status">Delivery figures reflect the last successful update.</p>
            ) : null}
            {!overviewLoading && partialCounts && (
              <p role="status">
                {!hasFigures ? "No delivery data is available for these destinations."
                  : deliveryMatches.missing ? "Some destinations have no delivery data."
                  : "Some delivery counts are unavailable."}
                {delivery === "all" && deliveryMatches.missing > 0 && " Delivery filter counts are unavailable."}
                {unknownMatches && " Choose All to see destinations without this count."}
              </p>
            )}
          </>
        )}
        {destsError ? (
          <EmptyState icon={<TriangleAlert className="text-ds-warning" />} title="Could not load destinations"
            description={["unavailable", "The request failed. Try again.", "Failed to load destinations."].includes(destsError) ? "Try loading the destinations list again." : destsError}
            role="alert" primaryLabel="Try again" onPrimary={() => void loadDestinations()} />
        ) : !destsLoading && !enrichedDestinations.length ? (
          <EmptyState
            icon={<ArrowUpRight />}
            title="No destinations yet"
            description="Add a destination to send events."
          />
        ) : loadingDeliveryData && !shown.length ? (
          <LoadingList label="Destinations" />
        ) : !destsLoading && !shown.length ? (
          <EmptyState icon={<Search />} title={incomplete ? "Delivery data incomplete" : "No matching destinations"}
            description={incomplete ? "No known matches. Clear filters to see all destinations." : "Check the spelling or clear a filter."} primaryLabel="Clear filters"
            onPrimary={() => { setSearch(""); setDelivery("all"); setStatusFilter("all"); setConnectionTab("all"); }} />
        ) : destsLoading ? <LoadingList label="Destinations" /> : <DataTable
          label="Destinations"
          rows={shown}
          compactColumns={["name", "rate", "failed", "waiting"]}
          keyboardNavigation
          rowId={(d) => d.id}
          rowLabel={(d) => d.name}
          rowHref={(d) => "/destinations/" + encodeURIComponent(d.id)}
          state="ready"
          columns={[
            {
              id: "name",
              label: "Destination",
              width: "22%",
              phone: "primary",
              cell: (d) => <ProviderName kind={d.type} name={d.name} description={humanizeDestinationType(d.type)} />,
            },
            {
              id: "sources",
              label: "Gets data from",
              width: "21%",
              phone: "secondary",
              cell: (d) => (
                <SourcesCell
                  sourceIds={
                    destRecordById.has(d.id) ? sourceIdsOfRecord(destRecordById.get(d.id)) : undefined
                  }
                  sourceNameById={sourceNameById}
                />
              ),
            },
            {
              id: "rate",
              label: "Acceptance rate",
              width: "8rem",
              phone: "value",
              align: "right",
              cell: (d) => <>{formatRate(d.success_rate_24h)}{d.uncertain_24h !== undefined && d.uncertain_24h > 0 && <div>{formatCount(d.uncertain_24h)} uncertain</div>}</>,
            },
            {
              id: "failed",
              label: "Failed, 24 h",
              phone: "extra",
              align: "right",
              cell: (d) => (d.failed_24h !== undefined ? formatCount(d.failed_24h) : "—"),
            },
            {
              id: "waiting",
              label: "Waiting",
              phone: "extra",
              align: "right",
              cell: (d) => (d.pending !== undefined ? formatCount(d.pending) : "—"),
            },
            {
              id: "status",
              label: "Status",
              width: "12%",
              phone: "extra",
              cell: (d) => (
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <DestinationStatus destination={d} />
                  <span className="whitespace-normal text-[13px] text-ds-muted">
                    Last accepted {d.last_delivered_at
                      ? <time dateTime={d.last_delivered_at}>{formatTimestamp(d.last_delivered_at)}</time>
                      : "—"}
                  </span>
                </div>
              ),
            },
          ]}
          rowActions={(d) => (
            <div className="flex flex-wrap items-center justify-end gap-1 xl:flex-nowrap">
              {d.needs_reauth && <Link className="whitespace-nowrap px-2 py-1 text-[13px]! font-medium! text-ds-muted! hover:underline"
                href={`/destinations/${encodeURIComponent(d.id)}?tab=settings`}>Review connection</Link>}
              {!d.needs_reauth && d.failed_24h !== undefined && d.failed_24h > 0 && (
                <Button variant="ghost" size="sm" onClick={() => {
                  setDlqDestFilter(d.id);
                  setDlqFilter("failed");
                  setActiveTab("dlq");
                }}>See failed</Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setTestSource("");
                  setSelectedDestId(d.id);
                  setHealthOpen(true);
                }}
              >
                Health
              </Button>
            </div>
          )}
        />}
        {healthOpen && (
          <SidePanel
            title={`${selectedDest?.name ?? "Destination"} health`}
            onClose={() => setHealthOpen(false)}
            footer={
              selectedDest ? (
                <div className="flex flex-wrap gap-2 [&>a]:px-3 [&>a]:text-[13px]">
                  <Link
                    href={`/destinations/${encodeURIComponent(selectedDest.id)}?tab=settings`}
                    className={LINK_BUTTON.primary}
                  >
                    Configure
                  </Link>
                  <Link
                    href={`/destinations/${encodeURIComponent(selectedDest.id)}?tab=tester${selectedSource ? "&source=" + encodeURIComponent(selectedSource) : ""}`}
                    className={LINK_BUTTON.secondary}
                  >
                    Test event
                  </Link>
                  <Link href={`/destinations/${encodeURIComponent(selectedDest.id)}?tab=settings&amounts=review`}
                    className={LINK_BUTTON.secondary + " whitespace-nowrap"}>Review amounts</Link>
                </div>
              ) : null
            }
          >
            <div className="grid gap-4">
              {healthLoading ? (
                <p className="text-xs text-ds-muted">Loading 24h health…</p>
              ) : healthError ? (
                <div role="alert" className="grid justify-items-start gap-2 text-sm text-ds-danger">
                  {healthError}
                  {selectedDestId && (
                    <Button variant="secondary" size="sm" onClick={() => void loadHealth(selectedDestId)}>
                      Try again
                    </Button>
                  )}
                </div>
              ) : health && health.destination_id === selectedDestId ? (
                <>
                  <dl className="grid grid-cols-2 divide-x divide-ds-line rounded-ds-md border border-ds-line text-[13px] text-ds-muted [&>div]:p-4 [&_dd]:text-2xl [&_dd]:font-semibold [&_dd]:text-ds-foreground">
                    <div><dt>Acceptance rate, 24 h</dt><dd>{formatRate(health.success_rate)}</dd></div>
                    <div><dt>Waiting, 24 h</dt><dd>{formatCount(health.queue.pending + health.queue.in_flight)}</dd></div>
                  </dl>
                  <p className="px-4 text-[13px] text-ds-muted">
                    Only accepted and failed deliveries count toward the rate. Waiting includes deliveries created in the last 24 hours that are pending or in progress.
                  </p>
                  <dl className="grid grid-cols-[1fr_auto] gap-2 px-4 text-[13px] text-ds-muted [&_dd]:text-right [&_dd]:text-ds-foreground">
                    <dt>Last accepted</dt><dd>{formatTimestamp(health.last_success_at)}</dd>
                    <dt>Sendable events, 24 h</dt><dd>{formatCount(health.match_inputs.events)}</dd>
                    {Object.entries(health.match_inputs.present).map(([key, count]) => (
                      <div key={key} className="contents">
                        <dt>{eventLabel(key)} match input</dt>
                        <dd title={formatCount(count)}>{health.match_inputs.events > 0 ? Math.round(100 * count / health.match_inputs.events) + "%" : "—"}</dd>
                      </div>
                    ))}
                    {!Object.keys(health.match_inputs.present).length && <dd className="col-span-2">No match inputs observed in the last 24 hours.</dd>}
                  </dl>
                  {health.last_error && (
                    <div className="flex items-center justify-between gap-2 rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm">
                      <TriangleAlert className="size-4 shrink-0 text-ds-danger" aria-hidden="true" />
                      <span className="min-w-0 flex-1 wrap-anywhere font-medium">Last error: {health.last_error.message ?? deliveryResult(health.last_error.outcome)}
                        <span className="block text-[13px] font-normal text-ds-muted">{formatTimestamp(health.last_error.at)}</span>
                      </span>
                      {selectedDestId && <Button variant="secondary" size="sm" onClick={() => {
                        setDlqDestFilter(selectedDestId);
                        setDlqFilter("failed");
                        setActiveTab("dlq");
                        setHealthOpen(false);
                      }}>See failed</Button>}
                    </div>
                  )}
                  <Card>
                    <h3 className="px-4 py-2 text-xs text-ds-dim">Delivery, last 7 days</h3>
                    <dl className="divide-y divide-ds-line border-t border-ds-line text-sm">
                      {[
                        ["Accepted", week?.counts ? formatCount(week.counts["delivered"] ?? 0) : "—"],
                        ["Failed", week?.counts ? formatCount((week.counts["dead"] ?? 0) + (week.counts["dropped"] ?? 0)) : "—"],
                        ["Blocked by consent", week?.counts ? formatCount(week.counts["blocked_consent"] ?? 0) : "—"],
                        ["Waiting", week?.queue ? formatCount(week.queue.pending + week.queue.in_flight) : "—"],
                        ["Acceptance rate", formatRate(week?.success_rate ?? null)],
                        ["Marketing consent", "—"],
                      ].map(([label, value]) => <div key={label} className="flex justify-between px-4 py-1.5"><dt>{label}</dt><dd>{value}</dd></div>)}
                    </dl>
                  </Card>
                  {testSources.length > 0 && <div className="grid gap-1 text-sm">
                    <label className="text-[13px] font-medium" htmlFor="test-source">Test event source</label>
                    <SelectField id="test-source" aria-label="Test event source" value={selectedSource || "choose"} onValueChange={id => setTestSource(id === "choose" ? "" : id)}
                      options={[{ value: "choose", label: "Choose in Test" }, ...testSources.map(source => ({ value: source.id, label: sourceNameById.get(source.id) ?? source.name }))]} />
                  </div>}
                  <section className="text-[13px] text-ds-muted">
                    <h3>Delivery, last 24 hours</h3>
                    <dl className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                      {Object.entries(health.counts).map(([key, count]) => (
                        <div key={key} className="flex gap-1"><dt>{deliveryResult(key)}</dt><dd>{formatCount(count)}</dd></div>
                      ))}
                    </dl>
                  </section>
                  <Disclosure summary="For developers">
                    {health.last_error && <p>{deliveryResult(health.last_error.outcome)} {health.last_error.http_status}</p>}
                    {Object.entries(health.match_inputs.present).map(([key, count]) => <p key={key}>{eventLabel(key)} {formatCount(count)} of {formatCount(health.match_inputs.events)}</p>)}
                  </Disclosure>
                </>
              ) : (
                <p className="text-xs text-ds-muted">
                  Select a destination to inspect its 24-hour health snapshot.
                </p>
              )}
            </div>
          </SidePanel>
        )}
      </TabsContent>
      <TabsContent value="dlq" className="m-0 min-w-0 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <FilterChips label="Queue status" value={dlqFilter} onValueChange={setDlqFilter}
            options={[
              { value: "failed", label: "Failed" }, { value: "pending", label: "Waiting" },
              { value: "blocked_consent", label: "No consent" }, { value: "all", label: "All" },
            ]} />
          <div className="w-full sm:w-36">
            <SelectField triggerClassName="h-8! border-ds-line! text-[13px]! font-medium!" aria-label="Filter deliveries by destination" value={dlqDestFilter}
              onValueChange={setDlqDestFilter} options={destOptions} />
          </div>
        </div>
        {limitNotice && <p role="status" className="text-[13px] text-ds-muted">{limitNotice}</p>}
        <DataTable label="Delivery queue & dead-letter queue" rows={deliveries} rowId={(item) => item.id}
          state={!queue ? "loading" : queue.error ? "failed" : deliveries.length ? "ready" : "empty"}
          message={queue?.error ?? "No deliveries match these filters."}
          onRetry={() => void loadDeliveries()}
          columns={[
            { id: "event", label: "Event", width: "28%", phone: "primary", cell: (item) => item.event_name ? eventLabel(item.event_name) : "Event name unavailable" },
            { id: "destination", label: "Destination", phone: "secondary", cell: (item) =>
              <span className="block truncate" title={item.destination_name} tabIndex={0}>{item.destination_name}</span> },
            { id: "status", label: "Status", phone: "state", cell: (item) => <StatusPill quiet status={item.status} label={deliveryResult(item.status)} /> },
            { id: "tries", label: "Tries", phone: "extra", align: "right", cell: (item) => formatCount(item.attempts) },
            { id: "issue", label: "Last issue", phone: "extra", cell: (item) => <DeliveryIssue reason={item.last_error} destinationId={item.destination_id} /> },
            { id: "updated", label: "Updated", phone: "value", cell: (item) => formatTimestamp(item.updated_at) },
          ]} />
        {deliveries.length > 0 && <Disclosure summary="For developers">
          <ul className="grid gap-2">
            {deliveries.map((item) => <li key={item.id} className="break-all">Event {item.event_id}{item.last_error_class ? ` · ${item.last_error_class}` : ""}</li>)}
          </ul>
        </Disclosure>}
      </TabsContent>
      <TabsContent value="log" className="m-0 min-w-0 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <FilterChips label="Delivery result" value={logStatusFilter} onValueChange={setLogStatusFilter}
            options={[
              { value: "all", label: "All" }, { value: "delivered", label: "Accepted" }, { value: "dry_run", label: "Dry run" }, { value: "retry", label: "Try again" },
              { value: "dead", label: "Failed" }, { value: "dropped", label: "Dropped" }, { value: "reauth", label: "Sign-in needed" },
            ]} />
          <div className="grid min-w-0 grid-cols-2 items-center gap-2 sm:grid-cols-[9rem_12rem]">
            <SelectField triggerClassName="h-8! border-ds-line! text-[13px]! font-medium!" aria-label="Filter log by destination" value={logDestFilter} onValueChange={setLogDestFilter} options={destOptions} />
            <form className="relative" onSubmit={(event) => { event.preventDefault(); setLogEventFilter(logEventSearch); }}>
              <Search aria-hidden="true" className="absolute left-2 top-1/2 size-4 -translate-y-1/2 text-ds-muted" />
              <Input className="h-8 pl-8" value={logEventSearch} onChange={(event) => {
                setLogEventSearch(event.target.value);
                if (!event.target.value) setLogEventFilter("");
              }} placeholder="Search by event ID" aria-label="Search log by event ID" />
            </form>
          </div>
        </div>
        {logLoading && logEntries.length > 0 && <p role="status" className="text-sm text-ds-muted">
          Updating the delivery log. Showing the last successful results.
        </p>}
        {logError && logEntries.length > 0 && <div className="flex flex-wrap items-center gap-2" role="alert">
          <p className="text-sm text-ds-danger">{logError} Showing the last successful results.</p>
          <Button variant="secondary" size="sm" onClick={() => void loadLog()}>Try again</Button>
        </div>}
        <Card>
        <DataTable label="Delivery log" rows={logEntries} rowId={(entry) => String(entry.id)}
          state={logEntries.length ? "ready" : logLoading ? "loading" : logError ? "failed" : "empty"}
          message={logError ?? "No delivery attempts match these filters."}
          onRetry={() => void loadLog()}
          columns={[
            { id: "time", label: "Time", phone: "value", cell: (entry) => formatTimestamp(entry.created_at ?? entry.createdAt) },
            { id: "destination", label: "Destination", phone: "primary", cell: (entry) => {
              const name = destNameById.get(entry.destination_id ?? entry.destinationId ?? "") ?? "Unknown destination";
              return <span className="block truncate" title={name} tabIndex={0}>{name}</span>;
            } },
            { id: "event", label: "Event", width: "28%", phone: "secondary", cell: () => "—" },
            { id: "result", label: "Result", phone: "state", cell: (entry) => <StatusPill quiet status={entry.outcome} label={deliveryResult(entry.outcome)} /> },
            { id: "issue", label: "Issue", phone: "extra", cell: (entry) => <DeliveryIssue reason={entry.error} destinationId={logLoading || logError ? undefined : entry.destination_id ?? entry.destinationId} /> },
          ]} />
        {logEntries.length > 0 && <p className="aui-table__footer">Latest 100 attempts</p>}
        </Card>
        {logEntries.length > 0 && <>
          <Disclosure summary="For developers">
            <ul className="grid gap-2">
              {logEntries.map((entry) => <li key={entry.id} className="break-all">
                Attempt {entry.id} · Event {entry.event_id ?? entry.eventId ?? "unavailable"}
                {(entry.response_status ?? entry.responseStatus) ? ` · HTTP ${entry.response_status ?? entry.responseStatus}` : ""}
              </li>)}
            </ul>
          </Disclosure>
        </>}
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
