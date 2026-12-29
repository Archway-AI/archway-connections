"use client";

import { PageActions } from "@archwayai/ui/frame";
import { InventoryControls } from "../../components/InventoryControls.tsx";
import { Suspense, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { AlertTriangle, Lock, Search } from "lucide-react";
import {
  Badge,
  MetricStrip,
  DataTable,
  FilterChips,
  History,
  Facts,
  Disclosure,
  SidePanel,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  SelectField,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import {
  EVENT_KIND_LABEL,
  extractOrderId, customerName, eventTime,
  EventPayloadInspector,
  inferEventKind,
  type EventKind,
} from "../../components/EventPayloadInspector.tsx";
import { StatusPill } from "../../components/StatusPill.tsx";
import { MoreActions } from "../../components/MoreActions.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import { useEventFeed } from "../../lib/use-event-feed.ts";
import { eventLabel, formatCount, formatCurrencyMinor, formatTimestamp, humanizeSourceName } from "../../lib/format.ts";
import type {
  EventRecord,
  OrderTraceResponse,
  SchemasResponse,
  TrackingViolationRecord,
} from "../../lib/types.ts";



const EVENT_KIND_FILTERS: readonly ("all" | EventKind)[] = [
  "all",
  "track",
  "page",
  "identify",
  "screen",
  "group",
  "order",
];

type DeliveryFilterKey = "all" | "delivered" | "uncertain" | "dry_run" | "failed" | "blocked_consent" | "no_routes";

const DELIVERY_FILTERS: ReadonlyArray<{
  readonly key: DeliveryFilterKey;
  readonly label: string;
  readonly matches: (ev: EventRecord) => boolean;
}> = [
  { key: "all", label: "All", matches: () => true },
  {
    key: "delivered",
    label: "Accepted",
    matches: (ev) =>
      ev.deliveries.some((d) => d.status === "delivered"),
  },
  {
    key: "dry_run",
    label: "Dry run",
    matches: (ev) => ev.deliveries.some((d) => d.status === "dry_run"),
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
      ev.deliveries.some((d) => d.status === "dead" || d.status === "dropped" || d.status === "failed"),
  },
  {
    key: "blocked_consent",
    label: "No consent",
    matches: (ev) => ev.deliveries.some((d) => d.status === "blocked_consent"),
  },
  { key: "no_routes", label: "No destinations", matches: (ev) => ev.deliveries.length === 0 },
];

function observationLabel(observation: OrderTraceResponse["browser_observations"][number]) {
  const label = eventLabel(observation.event_name);
  const properties = observation.payload?.["properties"];
  if (observation.event_name !== "product_viewed" || !properties || typeof properties !== "object") return label;
  const name = "product_name" in properties ? properties.product_name : "title" in properties ? properties.title : null;
  return typeof name === "string" && name.trim() ? label + ", " + name.trim() : label;
}

function Trace({ trace: t }: { trace: OrderTraceResponse }) {
  const purchase = t.verified_purchase;
  const value = formatCurrencyMinor(purchase?.value_minor, purchase?.currency);
  const waiting = t.deliveries.filter(d => d.status === "pending");
  const inputs = new Set(t.deliveries.flatMap(delivery => delivery.match_inputs));
  const items = [
    ...t.deliveries.map((d) => ({
      event: d.destination_name + ", " + (d.status === "pending" ? "waiting" : d.status === "delivered" ? "accepted" : d.status === "dead" || d.status === "dropped" ? "Failed" : eventLabel(d.status)),
      who: [d.event_name && !(d.status === "pending" && d.last_error) ? eventLabel(d.event_name) : null, d.last_error].filter(Boolean).join(" · "),
      when: formatTimestamp(d.delivered_at),
      time: d.delivered_at,
      waiting: d.status === "pending",
    })),
    ...t.refunds.map((r) => ({
      event: "Refund " + formatCurrencyMinor(r.value_minor, r.currency),
      who: r.consent_scope,
      when: formatTimestamp(r.occurred_at),
      time: r.occurred_at,
    })),
    ...t.engine_rejections.map((r) => ({
      event: "Rejected",
      who: r.error,
      when: formatTimestamp(r.created_at),
      time: r.created_at,
    })),
    ...t.browser_observations.map((o) => ({
      event: observationLabel(o),
      who: humanizeSourceName(o.source_name, o.source_kind),
      when: formatTimestamp(o.occurred_at),
      time: o.occurred_at,
    })),
    ...(purchase
      ? [
          {
            event: "Purchase checked with your store",
            who:
              humanizeSourceName(purchase.source_name, purchase.source_kind) + (purchase.consent_scope ? ", " + purchase.consent_scope + " consent" : ""),
            when: formatTimestamp(purchase.occurred_at),
            time: purchase.occurred_at,
          },
        ]
      : []),
  ].sort((a, b) => Number("waiting" in b && b.waiting) - Number("waiting" in a && a.waiting) ||
    (Date.parse(b.time ?? "") || 0) - (Date.parse(a.time ?? "") || 0));
  return (
    <div className="grid min-w-0 gap-4">
      <MetricStrip
        label="Order"
        items={[
          { label: "Order " + t.order_id, value: purchase ? value : null, caption: purchase ? <span className="text-[13px] text-ds-dim">{[customerName(purchase.payload ?? {}), eventTime(purchase.occurred_at)].filter(Boolean).join(", ")}</span> : undefined },
          {
            label: "Checked with your store",
            value: purchase ? "Yes" : "No",
            caption: <span className="text-[13px] text-ds-dim">{t.paired_shop ? "Store connected" : "Store not paired"}</span>,
          },
          {
            label: "Seen on your website",
            value:
              formatCount(t.browser_observations.length) +
              (t.browser_observations.length === 1 ? " event" : " events"),
          },
          {
            label: "Accepted",
            caption: waiting.length ? <span className="text-[13px] text-ds-dim">{waiting.length === 1 ? waiting[0]!.destination_name + " is waiting"
              : formatCount(waiting.length) + " deliveries waiting"}</span> : undefined,
            value: t.deliveries.filter((d) => d.status === "delivered").length + " of " + t.deliveries.length,
          },
        ]}
      />
      <div className="grid items-start gap-4 lg:grid-cols-[2fr_1fr]">
        <Card>
          <CardHeader>
            <CardTitle>What happened</CardTitle>
          </CardHeader>
          <CardContent className="py-0">
            {items.length ? <History items={items} /> : <p>No activity for this order.</p>}
          </CardContent>
        </Card>
        <div className="grid min-w-0 gap-4">
          <Card>
            <CardHeader>
              <CardTitle>Money</CardTitle>
            </CardHeader>
            <CardContent className="py-0">
              <Facts className="[&_dd]:text-[13px]!"
                items={[
                  { label: "Order total", value },
                  {
                    label: "Refunds",
                    value: t.refunds.length
                      ? formatCurrencyMinor(
                          t.refund_total_minor,
                          t.refunds[0]?.currency ?? purchase?.currency,
                        )
                      : "None",
                  },
                ]}
              />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Used to match</CardTitle>
            </CardHeader>
            <CardContent className="py-0">
              {t.deliveries.length ? (
                <Facts
                  items={[
                    { label: "Email, hidden", keys: ["email", "email_hash", "em"] },
                    { label: "Phone, hidden", keys: ["phone", "phone_hash", "ph"] },
                    { label: "Ad click", keys: ["click_id", "gclid", "gbraid", "wbraid", "fbc", "fbclid", "ttclid", "msclkid"] },
                  ].map(({ label, keys }) => ({
                    label,
                    value: keys.some(key => inputs.has(key)) ? <Badge tone="ok">Present</Badge> : <Badge tone="idle">Missing</Badge>,
                  }))}
                />
              ) : (
                <p>No deliveries</p>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
      <Disclosure summary="For developers">
        <pre className="whitespace-pre-wrap break-all text-xs">
          {JSON.stringify(
            {
              ...t,
              verified_purchase: purchase && { ...purchase, payload: undefined },
              browser_observations: t.browser_observations.map((o) => ({ ...o, payload: undefined })),
            },
            null,
            2,
          )}
        </pre>
      </Disclosure>
    </div>
  );
}
function DebuggerInner() {
  const searchParams = useSearchParams();
  const initialTab = searchParams.get("tab") === "trace" || searchParams.has("order") ? "trace" : "stream";
  const initialSource = searchParams.get("source") ?? "all";
  const initialEvent = searchParams.get("event") ?? "";
  const initialOrder = searchParams.get("order") ?? "";
  const requestedEventId = searchParams.get("event_id");

  const { overview, fetchJson } = useStudio();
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
  const { events, loading: eventsLoading, error: eventsError, refresh: loadEvents, fetchEventLog,
    streamMode, notice, lastLoadedAt } = useEventFeed({
    sourceId: sourceFilter === "all" ? "" : sourceFilter,
    eventName: debouncedEventNameFilter, limit: 200, live: streaming && activeTab === "stream",
  });
  const [selection, setSelection] = useState<{ id: string; rowId?: string; title: string; order?: string | null; time?: string } | null>(null);
  const [violations, setViolations] = useState<readonly TrackingViolationRecord[] | "loading" | "failed">("loading");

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
    const map = new Map<string, { readonly name: string; readonly type: string; readonly needsReauth: boolean }>();
    for (const dest of overview?.destinations_summary ?? []) {
      map.set(dest.id, { name: dest.name, type: dest.type, needsReauth: dest.needs_reauth });
    }
    return map;
  }, [overview?.destinations_summary]);

  useEffect(() => {
    let active = true;
    setViolations("loading");
    fetchJson<SchemasResponse>("/api/studio/schemas").then(
      (res) => {
        if (active) setViolations(res.violations ?? "failed");
      },
      () => { if (active) setViolations("failed"); },
    );
    return () => {
      active = false;
    };
  }, [fetchJson]);

  const violationsByEventId = useMemo(() => {
    const map = new Map<string, TrackingViolationRecord[]>();
    if (typeof violations === "string") return map;
    for (const v of violations) {
      const key = v.source_id + ":" + v.event_id;
      const list = map.get(key);
      if (list) list.push(v);
      else map.set(key, [v]);
    }
    return map;
  }, [violations]);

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
      setOrderInput(initialOrder);
      void runOrderTrace(initialOrder);
    }
  }, [initialOrder, runOrderTrace]);

  useEffect(() => {
    setActiveTab(initialTab);
    setSourceFilter(initialSource);
    setEventNameFilter(initialEvent);
    setTextFilter("");
    setSelection(requestedEventId ? { id: requestedEventId, title: "Event outside this sample" } : null);
  }, [initialTab, initialSource, initialEvent, initialOrder, requestedEventId]);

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

  const activeDeliveryFilter = DELIVERY_FILTERS.find((f) => f.key === deliveryFilter) ?? DELIVERY_FILTERS[0]!;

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

  const candidates = events.filter(event => selection?.rowId ? String(event.id) === selection.rowId : event.event_id === selection?.id);
  const selectedEvent = candidates.length === 1 ? candidates[0] : undefined;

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
      <PageActions titleBadge={activeTab === "stream" ? <div className="hidden w-32 md:block [&_button:not(:focus)]:border-ds-line! [&_button]:text-[13px]! [&_button]:font-medium!"><SelectField aria-label="Activity source" value={sourceFilter} onValueChange={setSourceFilter} options={sourceOptions} /></div> : undefined}>
        {activeTab === "stream" && (
          <>
            <div className="hidden items-center gap-2 sm:flex">
            <Badge className={!streaming || streamMode === "sse" ? "text-ds-foreground! font-medium!" : undefined} tone={!streaming || streamMode === "sse" ? "ok" : streamMode === "polling" ? "warn" : "idle"}>
              {!streaming ? "Paused" : streamMode === "polling" ? "Checking for updates" :
                streamMode === "sse" ? "Live" : "Connecting…"}
            </Badge>
            <div className="hidden sm:block"><MoreActions actions={DELIVERY_FILTERS.filter(f => f.key === "no_routes" || ["delivered", "uncertain", "dry_run"].includes(f.key)).map(f => ({label:f.label, disabled:false, onSelect:() => setDeliveryFilter(f.key)}))} onRefresh={() => void loadEvents()} refreshing={eventsLoading} /></div>
            <Button variant={streaming ? "secondary" : "primary"} onClick={() => setStreaming(!streaming)}>
              {streaming ? "Pause" : "Resume"}
            </Button>
            </div>
          </>
        )}
      </PageActions>
      <TabsList variant="page">
        <TabsTrigger value="stream">Live</TabsTrigger>
        <TabsTrigger value="trace">Follow an order</TabsTrigger>
      </TabsList>
      <TabsContent value="stream" className="activity-stream min-w-0 space-y-4 sm:[&_td]:h-12!">
        {eventsError && events.length > 0 && (
          <div className="flex flex-wrap items-center gap-2" role="alert">
            {eventsError}
            <Button variant="secondary" size="sm" onClick={() => void loadEvents()}>Try again</Button>
          </div>
        )}
        <InventoryControls compact
          phoneActions={<>
            {!streaming && <span className="self-center text-[13px] text-ds-muted">Paused</span>}
            <Button variant={streaming ? "secondary" : "primary"} size="sm" onClick={() => setStreaming(!streaming)}>{streaming ? "Pause" : "Resume"}</Button>
            <Button variant="secondary" size="sm" disabled={eventsLoading} onClick={() => void loadEvents()}>Refresh</Button>
          </>}
          filterTitle="Filter activity"
          onClearFilters={() => { setSourceFilter("all"); setEventNameFilter(""); setKindFilter("all"); setDeliveryFilter("all"); }}
          label="Search loaded events"
          query={textFilter}
          placeholder="Order number or event"
          onSearch={setTextFilter}
          filters={
            <div className="grid gap-3">
              <label className="grid gap-1.5 text-[13px] font-medium [&_input]:font-normal">Source
                <SelectField aria-label="Filter by source" value={sourceFilter}
                  onValueChange={setSourceFilter} options={sourceOptions} />
              </label>
              <label className="grid gap-1.5 text-[13px] font-medium [&_input]:font-normal">Exact event name
                <Input value={eventNameFilter} onChange={(e) => setEventNameFilter(e.target.value)}
                  placeholder="Enter an event name" />
              </label>
              <label className="grid gap-1.5 text-[13px] font-medium [&_input]:font-normal">Event type
                <SelectField value={kindFilter} onValueChange={(next) => {
                  const kind = EVENT_KIND_FILTERS.find((value) => value === next);
                  if (kind) setKindFilter(kind);
                }} options={EVENT_KIND_FILTERS.map((value) => ({
                  value, label: value === "all" ? "All types" : EVENT_KIND_LABEL[value],
                }))} />
              </label>
              <div className="sm:hidden">
                <p className="mb-1 text-[13px] font-medium">Delivery result</p>
                <SelectField aria-label="Delivery result" value={deliveryFilter}
                  options={DELIVERY_FILTERS.map((item) => ({ value: item.key, label: item.label }))}
                  onValueChange={(value) => {
                    const match = DELIVERY_FILTERS.find((item) => item.key === value);
                    if (match) setDeliveryFilter(match.key);
                  }} />
              </div>
            </div>
          }
          appliedFilters={[
            ...(sourceFilter === "all"
              ? []
              : [
                  {
                    id: "source",
                    label: sourceMap.get(sourceFilter)?.name ?? "Source",
                    onRemove: () => setSourceFilter("all"),
                  },
                ]),
            ...(eventNameFilter
              ? [{ id: "event", label: eventNameFilter, onRemove: () => setEventNameFilter("") }]
              : []),
            ...(kindFilter === "all"
              ? []
              : [{ id: "type", label: EVENT_KIND_LABEL[kindFilter], onRemove: () => setKindFilter("all") }]),
          ]}
        >
          <div className="hidden sm:block"><FilterChips<DeliveryFilterKey>
            label="Delivery in loaded events"
            options={DELIVERY_FILTERS.filter((filter) => filter.key === "all" || filter.key === "failed" || filter.key === "blocked_consent" || filter.key === deliveryFilter).map((f) => ({
              value: f.key,
              label: f.label,
              count: f.key === "all" ? undefined : eventsLoading || eventsError ? "—" : kindMatchedEvents.filter(f.matches).length,
            }))}
            value={deliveryFilter}
            onValueChange={setDeliveryFilter}
          /></div>
        </InventoryControls>
        {lastLoadedAt && (!streaming || streamMode === "polling") && (
          <div role="status" className={`flex flex-wrap items-center gap-2 ${streaming ? "text-sm text-ds-foreground rounded-ds-md border border-ds-line bg-ds-subtle px-4 py-3" : "text-[13px] text-ds-muted"}`}>
            {streaming && <AlertTriangle className="size-3.5 shrink-0 text-ds-danger" aria-hidden="true" />}
            <span className="min-w-40 flex-1">
              {streaming && <span className="mr-2 font-medium">Live events stopped updating</span>}
              <span className="text-[13px] text-ds-muted">Last updated {formatTimestamp(lastLoadedAt)}{streaming && notice ? ` · ${notice}` : ""}</span>
            </span>
            {streaming && <Button variant="secondary" size="sm" disabled={eventsLoading} onClick={() => void loadEvents()}>Refresh</Button>}
          </div>
        )}
        {notice && !(lastLoadedAt && streaming && streamMode === "polling") &&
          <p role="status" className="text-[13px] text-ds-muted">{notice}</p>}
        <div className="flex h-9 items-center justify-between rounded-t-ds-md border border-b-0 border-ds-line px-4 text-xs text-ds-dim sm:hidden max-sm:mb-0 max-sm:[&+div]:rounded-t-none!">Event<span className="w-24">Result</span></div>
        <DataTable
          label="Activity"
          rows={filteredEvents}
          rowId={(e) => String(e.id)}
          rowLabel={(e) => eventLabel(e.event_name)}
          loadingRows={10}
          keyboardNavigation
          state={
            eventsError && !events.length
              ? "failed"
              : eventsLoading && !events.length
                ? "loading"
                : filteredEvents.length
                  ? "ready"
                  : events.length
                    ? "nothing"
                    : "empty"
          }
          message={eventsError ?? undefined}
          onRetry={() => {
            if (eventsError) void loadEvents();
            else {
              setSourceFilter("all");
              setEventNameFilter("");
              setKindFilter("all");
              setDeliveryFilter("all");
              setTextFilter("");
            }
          }}
          currentId={selectedEvent && String(selectedEvent.id)}
          onOpen={(e) => {
            setSelection({ id: e.event_id, rowId: String(e.id), title: eventLabel(e.event_name), order: extractOrderId(e.payload), time: e.received_at });
          }}
          columns={[
            { id: "name", width: "35%", label: "Event", phone: "primary", cell: (e) => <span className="max-sm:font-medium! sm:font-semibold">{eventLabel(e.event_name)}</span> },
            {
              id: "about",
              label: "About",
              phone: "secondary",
              cell: (e) => {
                const order = extractOrderId(e.payload);
                if (order) return <>Order {order}<span className="sm:hidden"> · {formatTimestamp(e.received_at)}</span></>;
                const properties = e.payload["properties"];
                if (properties && typeof properties === "object" && !Array.isArray(properties)) {
                  for (const [key, value] of Object.entries(properties)) {
                    if (["title", "product_name", "query", "search_term", "page_title"].includes(key) &&
                      typeof value === "string" && value.trim()) {
                      return <span className="block truncate" title={value}>{value}<span className="sm:hidden"> · {formatTimestamp(e.received_at)}</span></span>;
                    }
                  }
                }
                return <>{sourceMap.get(e.source_id)?.name ?? "—"}<span className="sm:hidden"> · {formatTimestamp(e.received_at)}</span></>;
              },
            },
            { id: "time", width: "12%", label: "Time", cell: (e) => <span className="max-sm:hidden">{formatTimestamp(e.received_at)}</span> },
            {
              id: "result",
              width: "22%",
              label: "Result",
              phone: "state",
              cell: (e) => {
                const statuses = e.deliveries.map(delivery => delivery.status);
                const broken = violationsByEventId.has(e.source_id + ":" + e.event_id);
                const pending = statuses.find(status => status !== "delivered");
                const result = statuses.some(status => ["dead", "dropped", "failed"].includes(status))
                  ? <Badge tone="bad" className="max-sm:text-ds-muted! sm:text-ds-danger!">Failed</Badge>
                  : statuses.includes("maybe_delivered") ? <Badge tone="warn">Unconfirmed</Badge>
                  : statuses.includes("blocked_consent") ? <Badge tone="idle">No consent</Badge>
                  : pending ? <StatusPill status={pending} />
                  : null;
                if (broken) return <span className="inline-flex flex-wrap gap-2">{result}<Badge tone="warn">Broken rule</Badge></span>;
                if (result) return result;
                return statuses.length ? <span className="max-sm:inline-flex max-sm:items-center max-sm:gap-1.5 max-sm:before:size-1.5 max-sm:before:rounded-full max-sm:before:bg-ds-success">Accepted</span> : "No destinations";
              },
            },
          ]}
        />
        {selection && selectedEvent && (
          <EventPayloadInspector key={String(selectedEvent.id)} event={selectedEvent}
            sourceName={sourceMap.get(selectedEvent.source_id)?.name ?? "Unknown source"}
            sourceKind={sourceMap.get(selectedEvent.source_id)?.kind}
            destinationMap={destinationMap} violations={violationsByEventId.get(selectedEvent.source_id + ":" + selectedEvent.event_id)}
            rulesState={typeof violations === "string" ? violations : violations.length >= 100 ? "limited" : "ready"}
            onTraceOrder={handleTraceOrder} fetchEventLog={fetchEventLog} onClose={() => setSelection(null)} />
        )}
        {selection && !selectedEvent && (
          <SidePanel
            title={selection.title}
            {...(selection.time ? { subtitle: (selection.order ? "Order " + selection.order + ", " : "") + eventTime(selection.time) } : {})}
            recordKey={selection.id}
            onClose={() => setSelection(null)}
          >
            {eventsLoading ? <p role="status">Loading event…</p> : (
              <div className="grid gap-3">
                <p role="status" className="mb-4 flex items-center gap-2.5 rounded-ds-md border border-ds-line bg-ds-subtle px-4 py-3 text-sm font-medium">
                  <AlertTriangle aria-hidden className="size-4 text-ds-warning" /><span>This event is outside the loaded sample</span>
                </p>
                <Button variant="secondary" onClick={() => setSelection(null)}>Close</Button>
                <Button variant="secondary" disabled><Lock aria-hidden className="size-3.5" />Follow order</Button>
                <Button variant="secondary" disabled><Lock aria-hidden className="size-3.5" />Send test event</Button>
              </div>
            )}
          </SidePanel>
        )}
      </TabsContent>
      <TabsContent value="trace" className="min-w-0 space-y-4">
        <form onSubmit={handleOrderSubmit} className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-0 max-w-sm flex-1">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
              aria-hidden="true"
            />
            <Input
              value={orderInput}
              onChange={(e) => setOrderInput(e.target.value)}
              placeholder="Order number"
              aria-label="Order ID"
              className="pl-8"
            />
          </div>
          <Button variant="primary" size="sm" type="submit" disabled={traceLoading || !orderInput.trim()}>
            {traceLoading ? "Following…" : "Follow order"}
          </Button>
        </form>
        {traceError ? (
          <p role="alert" className="mt-3 text-xs font-medium text-ds-danger">
            {traceError}
          </p>
        ) : null}
        {traceResult && <Trace trace={traceResult} />}
      </TabsContent>
    </Tabs>
  );
}

export default function DebuggerPage() {
  const { activeWorkspaceId } = useStudio();
  return (
    <Suspense
      fallback={
        <div className="h-64 rounded-ds-md border border-ds-line bg-ds-card p-6 text-xs text-ds-muted">
          Loading activity…
        </div>
      }
    >
      <DebuggerInner key={activeWorkspaceId} />
    </Suspense>
  );
}
