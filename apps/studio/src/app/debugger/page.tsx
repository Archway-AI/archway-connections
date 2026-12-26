"use client";

import { Suspense, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Receipt,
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
  EmptyState,
  Input,
  SelectField,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import {
  EVENT_KIND_LABEL,
  EVENT_KIND_UPPER,
  EventPayloadInspector,
  formatDebuggerEventTitle,
  formatDebuggerTimestamp,
  inferEventKind,
  type EventKind,
} from "../../components/EventPayloadInspector.tsx";
import { ConsentPill, StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import {
  prependStreamEvents,
  subscribeStudioEventStream,
  type StreamTransportMode,
} from "../../lib/studio-sse.ts";
import {
  formatCount,
  formatCurrencyMinor,
  formatTimestamp,
  humanizeDestinationType,
  humanizeSourceKind,
  humanizeSourceName,
} from "../../lib/format.ts";
import type {
  DeliveryLogEntry,
  DeliveryLogResponse,
  EventRecord,
  OrderTraceResponse,
  SchemasResponse,
  TrackingViolationRecord,
} from "../../lib/types.ts";

const STREAM_INTERVAL_MS = 5000;

const EVENT_KIND_FILTERS: readonly ("all" | EventKind)[] = [
  "all",
  "track",
  "page",
  "identify",
  "screen",
  "group",
  "order",
];

type DeliveryFilterKey = "all" | "delivered" | "uncertain" | "failed" | "blocked_consent" | "no_routes";

const DELIVERY_FILTERS: ReadonlyArray<{
  readonly key: DeliveryFilterKey;
  readonly label: string;
  readonly matches: (ev: EventRecord) => boolean;
}> = [
  { key: "all", label: "All", matches: () => true },
  {
    key: "delivered",
    label: "Delivered",
    matches: (ev) =>
      ev.deliveries.some((d) => d.status === "delivered"),
  },
  {
    key: "uncertain",
    label: "Uncertain",
    matches: (ev) => ev.deliveries.some((d) => d.status === "maybe_delivered"),
  },
  {
    key: "failed",
    label: "Failed",
    matches: (ev) =>
      ev.deliveries.some(
        (d) => d.status === "dead" || d.status === "dropped" || d.status === "failed",
      ),
  },
  {
    key: "blocked_consent",
    label: "Blocked consent",
    matches: (ev) => ev.deliveries.some((d) => d.status === "blocked_consent"),
  },
  { key: "no_routes", label: "No routes", matches: (ev) => ev.deliveries.length === 0 },
];

function FilterChip({
  active,
  label,
  count,
  onClick,
}: {
  readonly active: boolean;
  readonly label: string;
  readonly count: number;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
        active
          ? "border-ds-accent bg-ds-accent-soft text-ds-accent"
          : "border-ds-line bg-ds-card text-ds-muted hover:text-ds-foreground"
      }`}
    >
      <span>{label}</span>
      <span className="aui-num text-[0.6875rem]">{formatCount(count)}</span>
    </button>
  );
}

function DebuggerInner() {
  const searchParams = useSearchParams();
  const initialTab = searchParams.get("tab") === "trace" ? "trace" : "stream";
  const initialSource = searchParams.get("source") ?? "all";
  const initialEvent = searchParams.get("event") ?? "";
  const initialOrder = searchParams.get("order") ?? "";

  const { activeWorkspaceId, overview, fetchJson, refreshOverview } = useStudio();
  const [activeTab, setActiveTab] = useState<string>(initialTab);
  const [sourceFilter, setSourceFilter] = useState<string>(initialSource);
  const [eventNameFilter, setEventNameFilter] = useState<string>(initialEvent);
  const [debouncedEventNameFilter, setDebouncedEventNameFilter] = useState<string>(initialEvent);
  const [textFilter, setTextFilter] = useState<string>("");

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedEventNameFilter(eventNameFilter.trim());
    }, 350);
    return () => window.clearTimeout(timer);
  }, [eventNameFilter]);
  const [kindFilter, setKindFilter] = useState<"all" | EventKind>("all");
  const [deliveryFilter, setDeliveryFilter] = useState<DeliveryFilterKey>("all");
  const [streaming, setStreaming] = useState<boolean>(true);
  const [streamMode, setStreamMode] = useState<StreamTransportMode>("connecting");
  const [lastLoadedAt, setLastLoadedAt] = useState<string | null>(null);

  const [events, setEvents] = useState<readonly EventRecord[]>([]);
  const [eventsLoading, setEventsLoading] = useState<boolean>(true);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [violations, setViolations] = useState<readonly TrackingViolationRecord[]>([]);

  // Order Trace state
  const [orderInput, setOrderInput] = useState<string>(initialOrder);
  const [traceResult, setTraceResult] = useState<OrderTraceResponse | null>(null);
  const [traceLoading, setTraceLoading] = useState<boolean>(false);
  const [traceError, setTraceError] = useState<string | null>(null);

  const sourceMap = useMemo(() => {
    const map = new Map<string, { readonly name: string; readonly kind: string }>();
    for (const src of overview?.sources_summary ?? []) {
      map.set(src.id, { name: humanizeSourceName(src.name, src.kind), kind: src.kind });
    }
    return map;
  }, [overview?.sources_summary]);

  const destinationMap = useMemo(() => {
    const map = new Map<string, { readonly name: string; readonly type: string }>();
    for (const dest of overview?.destinations_summary ?? []) {
      map.set(dest.id, { name: dest.name, type: dest.type });
    }
    return map;
  }, [overview?.destinations_summary]);

  const loadEvents = useCallback(
    async (silent = false) => {
      if (!silent) setEventsLoading(true);
      setEventsError(null);
      try {
        const params = new URLSearchParams({ limit: "200" });
        if (sourceFilter && sourceFilter !== "all") params.set("source_id", sourceFilter);
        if (eventNameFilter.trim()) params.set("event_name", eventNameFilter.trim());
        const data = await fetchJson<readonly EventRecord[]>(
          `/api/studio/events?${params.toString()}`,
        );
        const list = Array.isArray(data) ? data : [];
        setEvents(list);
        setLastLoadedAt(new Date().toISOString());
        setSelectedEventId((prev) => {
          if (prev && list.some((e) => String(e.id) === prev)) return prev;
          return list[0] ? String(list[0].id) : null;
        });
      } catch (err) {
        setEventsError(err instanceof Error ? err.message : "Failed to load events.");
      } finally {
        if (!silent) setEventsLoading(false);
      }
    },
    [fetchJson, sourceFilter, eventNameFilter],
  );

  useEffect(() => {
    void loadEvents();
  }, [loadEvents]);

  useEffect(() => {
    if (!streaming || activeTab !== "stream") {
      setStreamMode("paused");
      return;
    }
    const controller = new AbortController();
    setStreamMode("connecting");
    const params = new URLSearchParams({ poll_ms: "1000" });
    if (sourceFilter && sourceFilter !== "all") params.set("source_id", sourceFilter);
    if (debouncedEventNameFilter) params.set("event_name", debouncedEventNameFilter);

    subscribeStudioEventStream({
      path: `/api/studio/events/stream?${params.toString()}`,
      workspaceId: activeWorkspaceId,
      signal: controller.signal,
      onModeChange: setStreamMode,
      onUnauthorized: () => {
        void refreshOverview();
      },
      onEvent: (incoming) => {
        setEvents((prev) => prependStreamEvents(prev, [incoming], 200));
        setLastLoadedAt(new Date().toISOString());
        setSelectedEventId((prev) => prev ?? String(incoming.id));
      },
    });
    return () => controller.abort();
  }, [streaming, activeTab, sourceFilter, debouncedEventNameFilter, activeWorkspaceId, refreshOverview]);

  useEffect(() => {
    if (!streaming || activeTab !== "stream" || streamMode !== "polling") return;
    const timer = window.setInterval(() => {
      void loadEvents(true);
    }, STREAM_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [streaming, activeTab, streamMode, loadEvents]);

  // Violations only decorate the stream, so a failed load stays silent.
  useEffect(() => {
    let active = true;
    fetchJson<SchemasResponse>("/api/studio/schemas").then(
      (res) => {
        if (active) setViolations(res.violations ?? []);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [fetchJson]);

  const violationsByEventId = useMemo(() => {
    const map = new Map<string, TrackingViolationRecord[]>();
    for (const v of violations) {
      const key = v.source_id + ":" + v.event_id;
      const list = map.get(key);
      if (list) list.push(v);
      else map.set(key, [v]);
    }
    return map;
  }, [violations]);

  const fetchEventLog = useCallback(
    async (rowId: string): Promise<readonly DeliveryLogEntry[]> => {
      const res = await fetchJson<DeliveryLogResponse>(
        `/api/studio/log?event_row_id=${encodeURIComponent(rowId)}&limit=30`,
      );
      return res.entries ?? [];
    },
    [fetchJson],
  );

  const runOrderTrace = useCallback(
    async (rawOrderId: string) => {
      const cleaned = rawOrderId.trim();
      if (!cleaned) return;
      setTraceLoading(true);
      setTraceError(null);
      try {
        const data = await fetchJson<OrderTraceResponse>(
          `/api/studio/orders/${encodeURIComponent(cleaned)}/trace`,
        );
        setTraceResult(data);
      } catch (err) {
        setTraceResult(null);
        setTraceError(err instanceof Error ? err.message : "Could not trace this order.");
      } finally {
        setTraceLoading(false);
      }
    },
    [fetchJson],
  );

  useEffect(() => {
    if (initialOrder) {
      setActiveTab("trace");
      void runOrderTrace(initialOrder);
    }
  }, [initialOrder, runOrderTrace]);

  const textMatchedEvents = useMemo(() => {
    const needle = textFilter.trim().toLowerCase();
    if (!needle) return events;
    return events.filter((ev) => {
      const srcName = sourceMap.get(ev.source_id)?.name ?? ev.source_id;
      return [ev.event_name, ev.event_id, ev.consent_scope, srcName, JSON.stringify(ev.payload)]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [events, textFilter, sourceMap]);

  const activeDeliveryFilter =
    DELIVERY_FILTERS.find((f) => f.key === deliveryFilter) ?? DELIVERY_FILTERS[0]!;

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
    for (const ev of textMatchedEvents) {
      if (!activeDeliveryFilter.matches(ev)) continue;
      counts.all += 1;
      counts[inferEventKind(ev)] += 1;
    }
    return counts;
  }, [textMatchedEvents, activeDeliveryFilter]);

  const kindMatchedEvents = useMemo(
    () =>
      kindFilter === "all"
        ? textMatchedEvents
        : textMatchedEvents.filter((ev) => inferEventKind(ev) === kindFilter),
    [textMatchedEvents, kindFilter],
  );

  const filteredEvents = useMemo(
    () => kindMatchedEvents.filter(activeDeliveryFilter.matches),
    [kindMatchedEvents, activeDeliveryFilter],
  );

  const selectedEvent = useMemo(
    () =>
      filteredEvents.find((e) => String(e.id) === selectedEventId) ?? filteredEvents[0] ?? null,
    [filteredEvents, selectedEventId],
  );

  const sourceOptions = useMemo(
    () => [
      { value: "all", label: "All sources" },
      ...(overview?.sources_summary ?? []).map((src) => ({
        value: src.id,
        label: humanizeSourceName(src.name, src.kind),
      })),
    ],
    [overview?.sources_summary],
  );

  const handleTraceOrder = useCallback(
    (orderId: string) => {
      setOrderInput(orderId);
      setActiveTab("trace");
      window.scrollTo({ top: 0, behavior: "smooth" });
      void runOrderTrace(orderId);
    },
    [runOrderTrace],
  );

  const handleOrderSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runOrderTrace(orderInput);
  };

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList>
          <TabsTrigger value="stream">Live Event Stream</TabsTrigger>
          <TabsTrigger value="trace">Order Trace</TabsTrigger>
        </TabsList>
        {activeTab === "stream" ? (
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <div
              role="group"
              aria-label="Stream live status"
              className="inline-flex rounded-ds-sm border border-ds-line bg-ds-subtle p-0.5"
            >
              <button
                type="button"
                aria-pressed={streaming}
                onClick={() => setStreaming(true)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-ds-sm px-2.5 py-1 text-xs font-medium transition-colors ${
                  streaming
                    ? "bg-ds-card text-ds-foreground shadow-sm"
                    : "text-ds-muted hover:text-ds-foreground"
                }`}
              >
                <span className="relative flex size-2" aria-hidden="true">
                  {streaming ? (
                    <span className="absolute inline-flex size-full animate-ping rounded-full bg-ds-success opacity-60" />
                  ) : null}
                  <span
                    className={`relative inline-flex size-2 rounded-full ${
                      streaming ? "bg-ds-success" : "bg-ds-dim"
                    }`}
                  />
                </span>
                <span>Live</span>
              </button>
              <button
                type="button"
                aria-pressed={!streaming}
                onClick={() => setStreaming(false)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-ds-sm px-2.5 py-1 text-xs font-medium transition-colors ${
                  !streaming
                    ? "bg-ds-card text-ds-foreground shadow-sm"
                    : "text-ds-muted hover:text-ds-foreground"
                }`}
              >
                <span>Pause</span>
              </button>
            </div>
            <span className="aui-num text-[0.6875rem] text-ds-muted" aria-live="polite">
              {streaming
                ? streamMode === "sse"
                  ? "Live · SSE"
                  : streamMode === "polling"
                    ? "Live · Polling (5s)"
                    : "Connecting…"
                : `Updated ${formatTimestamp(lastLoadedAt)}`}
            </span>
            <Button
              variant="secondary"
              size="sm"
              disabled={eventsLoading}
              onClick={() => void loadEvents()}
              className="gap-1.5"
            >
              <RefreshCw
                className={`size-3.5 ${eventsLoading ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>Refresh</span>
            </Button>
          </div>
        ) : null}
      </div>

      <TabsContent value="stream" className="m-0 min-w-0 space-y-4">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <SelectField
            aria-label="Filter by source"
            value={sourceFilter}
            onValueChange={setSourceFilter}
            options={sourceOptions}
            className="w-52"
          />
          <Input
            value={eventNameFilter}
            onChange={(e) => setEventNameFilter(e.target.value)}
            placeholder="Exact event name (e.g. purchase)"
            aria-label="Filter by exact event name"
            className="w-56"
          />
          <div className="relative min-w-0 flex-1 basis-56">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
              aria-hidden="true"
            />
            <Input
              value={textFilter}
              onChange={(e) => setTextFilter(e.target.value)}
              placeholder="Search loaded events, IDs, or masked payload text…"
              aria-label="Search loaded events"
              className="pl-8"
            />
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-2 lg:flex-row lg:flex-wrap lg:items-center lg:gap-5">
          <div role="group" aria-label="Filter by event type" className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[0.6875rem] font-medium text-ds-muted">Type</span>
            {EVENT_KIND_FILTERS.map((k) => (
              <FilterChip
                key={k}
                active={kindFilter === k}
                label={k === "all" ? "All" : EVENT_KIND_LABEL[k]}
                count={kindCounts[k]}
                onClick={() => setKindFilter(k)}
              />
            ))}
          </div>
          <div role="group" aria-label="Filter by delivery status" className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[0.6875rem] font-medium text-ds-muted">Delivery</span>
            {DELIVERY_FILTERS.map((f) => (
              <FilterChip
                key={f.key}
                active={deliveryFilter === f.key}
                label={f.label}
                count={kindMatchedEvents.filter(f.matches).length}
                onClick={() => setDeliveryFilter(f.key)}
              />
            ))}
          </div>
        </div>

        {eventsError ? (
          <div
            role="alert"
            className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3.5 py-2.5 text-xs text-ds-danger"
          >
            {eventsError}
          </div>
        ) : null}

        {!eventsLoading && filteredEvents.length === 0 ? (
          <EmptyState
            icon={<Activity className="size-5 text-ds-muted" aria-hidden="true" />}
            title="No events match these filters"
            description="Adjust the source, event name, type, or delivery filters, or press Play stream to watch new events arrive."
          />
        ) : (
          <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
            {/* Left Pane: Event Stream */}
            <Card className="min-w-0 overflow-hidden">
              <CardHeader className="border-b border-ds-line py-3">
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-sm">Event stream</CardTitle>
                  <span className="aui-num text-xs text-ds-muted">
                    {formatCount(filteredEvents.length)} loaded
                  </span>
                </div>
              </CardHeader>
              <div className="max-h-[38rem] divide-y divide-ds-line-soft overflow-y-auto">
                {filteredEvents.map((ev) => {
                  const active = selectedEvent && String(selectedEvent.id) === String(ev.id);
                  const srcName = sourceMap.get(ev.source_id)?.name ?? "Source";
                  const deliveredCount = ev.deliveries.filter(
                    (d) => d.status === "delivered",
                  ).length;
                  const uncertainCount = ev.deliveries.filter((d) => d.status === "maybe_delivered").length;
                  const failedCount = ev.deliveries.filter(
                    (d) => d.status === "dead" || d.status === "dropped" || d.status === "failed",
                  ).length;
                  const blockedCount = ev.deliveries.filter(
                    (d) => d.status === "blocked_consent",
                  ).length;
                  const violationCount = violationsByEventId.get(ev.source_id + ":" + ev.event_id)?.length ?? 0;
                  const kind = inferEventKind(ev);
                  return (
                    <button
                      key={String(ev.id)}
                      type="button"
                      onClick={() => setSelectedEventId(String(ev.id))}
                      className={`flex w-full cursor-pointer flex-col gap-1.5 px-4 py-3 text-left transition-colors ${
                        active ? "bg-ds-accent-soft" : "hover:bg-ds-subtle"
                      }`}
                    >
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-2">
                          {violationCount > 0 || failedCount > 0 ? (
                            <AlertTriangle
                              className="size-3.5 shrink-0 text-ds-danger"
                              aria-label={violationCount > 0 ? "Tracking-plan violation" : "Delivery failed"}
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
                          <span className="truncate text-xs font-semibold text-ds-foreground">
                            {formatDebuggerEventTitle(ev)}
                          </span>
                        </span>
                        <span className="aui-num shrink-0 text-[0.6875rem] text-ds-muted">
                          {formatDebuggerTimestamp(ev.received_at)}
                        </span>
                      </div>
                      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="text-[0.6875rem] text-ds-muted">{srcName}</span>
                          <ConsentPill scope={ev.consent_scope} />
                        </div>
                        <div className="flex flex-wrap items-center gap-1">
                          {violationCount > 0 ? (
                            <Badge tone="err">
                              <span className="aui-num">{violationCount}</span>&nbsp;
                              {violationCount === 1 ? "violation" : "violations"}
                            </Badge>
                          ) : null}
                          {deliveredCount > 0 ? (
                            <Badge tone="ok">
                              <span className="aui-num">{deliveredCount}</span>&nbsp;sent
                            </Badge>
                          ) : null}
                          {uncertainCount > 0 ? <Badge tone="warn">{formatCount(uncertainCount)} uncertain</Badge> : null}
                          {failedCount > 0 ? (
                            <Badge tone="err">
                              <span className="aui-num">{failedCount}</span>&nbsp;failed
                            </Badge>
                          ) : null}
                          {blockedCount > 0 ? (
                            <Badge tone="neutral">
                              <span className="aui-num">{blockedCount}</span>&nbsp;blocked
                            </Badge>
                          ) : null}
                          {ev.deliveries.length === 0 ? (
                            <Badge tone="neutral">No routes</Badge>
                          ) : null}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </Card>

            {selectedEvent ? (
              <EventPayloadInspector
                key={String(selectedEvent.id)}
                event={selectedEvent}
                sourceName={sourceMap.get(selectedEvent.source_id)?.name ?? selectedEvent.source_id}
                sourceKind={sourceMap.get(selectedEvent.source_id)?.kind}
                destinationMap={destinationMap}
                violations={violationsByEventId.get(selectedEvent.source_id + ":" + selectedEvent.event_id)}
                onTraceOrder={handleTraceOrder}
                fetchEventLog={fetchEventLog}
              />
            ) : (
              <Card className="min-w-0 overflow-hidden">
                <CardContent className="py-12 text-center text-xs text-ds-muted">
                  Select an event on the left to inspect its masked payload and deliveries.
                </CardContent>
              </Card>
            )}
          </div>
        )}
      </TabsContent>

      <TabsContent value="trace" className="m-0 space-y-5">
        <Card>
          <CardHeader>
            <CardTitle>Order Trace</CardTitle>
            <CardDescription>
              Reconstruct the verified commerce purchase, browser pixel observations, refunds,
              destination deliveries, and engine rejections for a single order ID.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleOrderSubmit} className="flex flex-wrap items-center gap-3">
              <div className="relative min-w-[16rem] flex-1">
                <Receipt
                  className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
                  aria-hidden="true"
                />
                <Input
                  value={orderInput}
                  onChange={(e) => setOrderInput(e.target.value)}
                  placeholder="Enter order ID (e.g. 5829104210)"
                  aria-label="Order ID"
                  className="pl-8"
                />
              </div>
              <Button variant="primary" size="sm" type="submit" disabled={traceLoading || !orderInput.trim()}>
                {traceLoading ? "Tracing…" : "Trace order"}
              </Button>
            </form>
            {traceError ? (
              <p role="alert" className="mt-3 text-xs font-medium text-ds-danger">
                {traceError}
              </p>
            ) : null}
          </CardContent>
        </Card>

        {traceResult ? (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-ds-foreground">Order</span>
              <span className="aui-mono rounded bg-ds-subtle px-2 py-0.5 text-ds-foreground">
                {traceResult.order_id}
              </span>
              <Badge tone={traceResult.paired_shop ? "ok" : "neutral"}>
                {traceResult.paired_shop ? "Paired Shopify Engine" : "Unpaired workspace"}
              </Badge>
              <Badge tone={traceResult.verified_purchase ? "ok" : "warn"}>
                {traceResult.verified_purchase ? "Verified purchase found" : "No verified purchase"}
              </Badge>
            </div>

            {traceResult.verified_purchase ? (
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">Verified purchase</CardTitle>
                  <CardDescription className="aui-mono text-xs">
                    {traceResult.verified_purchase.event_id}
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <dl className="grid gap-3 text-xs sm:grid-cols-4">
                    <div>
                      <dt className="text-ds-muted">Source</dt>
                      <dd className="mt-0.5 font-medium text-ds-foreground">
                        {humanizeSourceName(
                          traceResult.verified_purchase.source_name,
                          traceResult.verified_purchase.source_kind,
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-ds-muted">Value</dt>
                      <dd className="aui-num mt-0.5 font-semibold text-ds-foreground">
                        {formatCurrencyMinor(
                          traceResult.verified_purchase.value_minor,
                          traceResult.verified_purchase.currency,
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-ds-muted">Consent scope</dt>
                      <dd className="mt-0.5">
                        <ConsentPill scope={traceResult.verified_purchase.consent_scope} />
                      </dd>
                    </div>
                    <div>
                      <dt className="text-ds-muted">Occurred</dt>
                      <dd className="aui-num mt-0.5 text-ds-foreground">
                        {formatTimestamp(traceResult.verified_purchase.occurred_at)}
                      </dd>
                    </div>
                  </dl>
                </CardContent>
              </Card>
            ) : null}

            <div className="grid gap-5 lg:grid-cols-2">
              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">
                    Browser observations ({traceResult.browser_observations.length})
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  {traceResult.browser_observations.length === 0 ? (
                    <p className="text-xs text-ds-muted">No browser observations linked.</p>
                  ) : (
                    <div className="divide-y divide-ds-line-soft">
                      {traceResult.browser_observations.map((obs) => (
                        <div key={obs.event_id} className="space-y-1 py-2.5 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-ds-foreground">{obs.event_name}</span>
                            <ConsentPill scope={obs.consent_scope} />
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[0.75rem] text-ds-muted">
                            <span>{humanizeSourceKind(obs.source_kind)}</span>
                            <span className="aui-num">{formatTimestamp(obs.received_at)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-sm">
                    Refunds ({traceResult.refunds.length})
                  </CardTitle>
                  <CardDescription className="aui-num">
                    Total refunded:{" "}
                    {formatCurrencyMinor(
                      traceResult.refund_total_minor,
                      traceResult.refunds[0]?.currency ??
                        traceResult.verified_purchase?.currency ??
                        "USD",
                    )}
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  {traceResult.refunds.length === 0 ? (
                    <p className="text-xs text-ds-muted">No refunds settled for this order.</p>
                  ) : (
                    <div className="divide-y divide-ds-line-soft">
                      {traceResult.refunds.map((ref) => (
                        <div
                          key={ref.event_id}
                          className="flex items-center justify-between gap-2 py-2 text-xs"
                        >
                          <span className="aui-mono text-ds-foreground">
                            {ref.refund_id ?? ref.event_id}
                          </span>
                          <span className="aui-num font-medium text-ds-foreground">
                            {formatCurrencyMinor(ref.value_minor, ref.currency)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader>
                <CardTitle className="text-sm">
                  Per-destination deliveries ({traceResult.deliveries.length})
                </CardTitle>
              </CardHeader>
              <CardContent>
                {traceResult.deliveries.length === 0 ? (
                  <p className="text-xs text-ds-muted">No deliveries queued for this order.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[40rem] text-left text-xs">
                      <thead>
                        <tr className="border-b border-ds-line text-ds-muted">
                          <th className="py-2 pr-3 font-medium">Destination</th>
                          <th className="py-2 pr-3 font-medium">Event</th>
                          <th className="py-2 pr-3 font-medium">Status</th>
                          <th className="py-2 pr-3 font-medium">Match inputs</th>
                          <th className="py-2 font-medium">Diagnostic</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-ds-line-soft">
                        {traceResult.deliveries.map((del, i) => (
                          <tr key={`${del.destination_id}-${del.event_id}-${i}`}>
                            <td className="py-2.5 pr-3">
                              <div className="font-medium text-ds-foreground">
                                {del.destination_name}
                              </div>
                              <div className="text-[0.6875rem] text-ds-muted">
                                {humanizeDestinationType(del.destination_type)}
                              </div>
                            </td>
                            <td className="py-2.5 pr-3 text-ds-foreground">
                              {del.event_name ?? "-"}
                            </td>
                            <td className="py-2.5 pr-3">
                              <StatusPill status={del.status} />
                            </td>
                            <td className="py-2.5 pr-3">
                              <div className="flex flex-wrap gap-1">
                                {del.match_inputs.length === 0 ? (
                                  <span className="text-ds-dim">-</span>
                                ) : (
                                  del.match_inputs.map((m) => (
                                    <span
                                      key={m}
                                      className="aui-mono rounded bg-ds-subtle px-1.5 py-0.5 text-[0.6875rem] text-ds-muted"
                                    >
                                      {m}
                                    </span>
                                  ))
                                )}
                              </div>
                            </td>
                            <td className="py-2.5 text-ds-muted">{del.last_error ?? "-"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>

            {traceResult.engine_rejections.length > 0 ? (
              <Card>
                <CardHeader className="flex flex-row items-center gap-2">
                  <ShieldAlert className="size-4 text-ds-danger" aria-hidden="true" />
                  <CardTitle className="text-sm">
                    Engine rejections ({traceResult.engine_rejections.length})
                  </CardTitle>
                </CardHeader>
                <CardContent className="divide-y divide-ds-line-soft">
                  {traceResult.engine_rejections.map((rej) => (
                    <div
                      key={String(rej.id)}
                      className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                    >
                      <div className="space-y-0.5">
                        <div className="font-medium text-ds-danger">{rej.code}</div>
                        <div className="text-ds-muted">
                          {rej.topic} · {rej.error}
                        </div>
                      </div>
                      <span className="aui-num text-ds-muted">
                        {formatTimestamp(rej.created_at)}
                      </span>
                    </div>
                  ))}
                </CardContent>
              </Card>
            ) : null}
          </div>
        ) : null}
      </TabsContent>
    </Tabs>
  );
}

export default function DebuggerPage() {
  return (
    <Suspense
      fallback={
        <div className="h-64 rounded-ds-md border border-ds-line bg-ds-card p-6 text-xs text-ds-muted">
          Loading debugger…
        </div>
      }
    >
      <DebuggerInner />
    </Suspense>
  );
}
