"use client";

import { Suspense, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import {
  Activity,
  Check,
  Copy,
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
  Label,
  SelectField,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import { ConsentPill, StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import {
  formatCount,
  formatCurrencyMinor,
  formatRelativeTime,
  formatTimestamp,
  humanizeDestinationType,
  humanizeSourceKind,
  humanizeSourceName,
} from "../../lib/format.ts";
import type { EventRecord, OrderTraceResponse } from "../../lib/types.ts";

function DebuggerInner() {
  const searchParams = useSearchParams();
  const initialTab = searchParams.get("tab") === "trace" ? "trace" : "stream";
  const initialSource = searchParams.get("source") ?? "all";
  const initialEvent = searchParams.get("event") ?? "";
  const initialOrder = searchParams.get("order") ?? "";

  const { overview, fetchJson } = useStudio();
  const [activeTab, setActiveTab] = useState<string>(initialTab);
  const [sourceFilter, setSourceFilter] = useState<string>(initialSource);
  const [eventNameFilter, setEventNameFilter] = useState<string>(initialEvent);
  const [textFilter, setTextFilter] = useState<string>("");
  const [livePoll, setLivePoll] = useState<boolean>(false);

  const [events, setEvents] = useState<readonly EventRecord[]>([]);
  const [eventsLoading, setEventsLoading] = useState<boolean>(true);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [selectedEventId, setSelectedEventId] = useState<string | null>(null);
  const [copiedJson, setCopiedJson] = useState<boolean>(false);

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
        const params = new URLSearchParams({ limit: "75" });
        if (sourceFilter && sourceFilter !== "all") params.set("source_id", sourceFilter);
        if (eventNameFilter.trim()) params.set("event_name", eventNameFilter.trim());
        const data = await fetchJson<readonly EventRecord[]>(
          `/api/studio/events?${params.toString()}`,
        );
        const list = Array.isArray(data) ? data : [];
        setEvents(list);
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
    if (!livePoll || activeTab !== "stream") return;
    const timer = window.setInterval(() => {
      void loadEvents(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [livePoll, activeTab, loadEvents]);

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

  const filteredEvents = useMemo(() => {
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

  const handleCopyPayload = () => {
    if (!selectedEvent) return;
    void navigator.clipboard?.writeText(JSON.stringify(selectedEvent.payload, null, 2));
    setCopiedJson(true);
    window.setTimeout(() => setCopiedJson(false), 1800);
  };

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
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <Switch
                id="debugger-live-poll"
                checked={livePoll}
                onCheckedChange={setLivePoll}
              />
              <Label htmlFor="debugger-live-poll" className="cursor-pointer text-xs text-ds-muted">
                Live poll (5s)
              </Label>
            </div>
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

      <TabsContent value="stream" className="m-0 space-y-4">
        <div className="flex flex-wrap items-center gap-3">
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
          <div className="relative min-w-[14rem] flex-1">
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
            description="Adjust the source or event name filter, or enable Live poll to watch new events arrive."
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
                    (d) => d.status === "delivered" || d.status === "maybe_delivered",
                  ).length;
                  const failedCount = ev.deliveries.filter(
                    (d) => d.status === "dead" || d.status === "dropped",
                  ).length;
                  return (
                    <button
                      key={String(ev.id)}
                      type="button"
                      onClick={() => setSelectedEventId(String(ev.id))}
                      className={`flex w-full cursor-pointer flex-col gap-1.5 px-4 py-3 text-left transition-colors ${
                        active ? "bg-ds-accent-soft" : "hover:bg-ds-subtle"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-ds-foreground">
                          {ev.event_name}
                        </span>
                        <span className="aui-num shrink-0 text-[0.6875rem] text-ds-muted">
                          {formatTimestamp(ev.received_at)}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[0.6875rem] text-ds-muted">{srcName}</span>
                          <ConsentPill scope={ev.consent_scope} />
                        </div>
                        <div className="flex items-center gap-1">
                          {deliveredCount > 0 ? (
                            <Badge tone="ok">{deliveredCount} sent</Badge>
                          ) : null}
                          {failedCount > 0 ? (
                            <Badge tone="err">{failedCount} failed</Badge>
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

            {/* Right Pane: Event Inspector */}
            <Card className="min-w-0 overflow-hidden">
              {selectedEvent ? (
                <>
                  <CardHeader className="border-b border-ds-line py-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <CardTitle className="truncate text-sm">
                          {selectedEvent.event_name}
                        </CardTitle>
                        <CardDescription className="aui-mono mt-0.5 truncate text-[0.75rem]">
                          {selectedEvent.event_id}
                        </CardDescription>
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={handleCopyPayload}
                        className="gap-1.5"
                      >
                        {copiedJson ? (
                          <Check className="size-3.5 text-ds-success" aria-hidden="true" />
                        ) : (
                          <Copy className="size-3.5" aria-hidden="true" />
                        )}
                        <span>{copiedJson ? "Copied" : "Copy JSON"}</span>
                      </Button>
                    </div>
                  </CardHeader>
                  <CardContent className="max-h-[38rem] space-y-5 overflow-y-auto pt-4">
                    <dl className="grid grid-cols-2 gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-xs sm:grid-cols-3">
                      <div>
                        <dt className="text-[0.6875rem] text-ds-muted">Source</dt>
                        <dd className="mt-0.5 font-medium text-ds-foreground">
                          {sourceMap.get(selectedEvent.source_id)?.name ?? selectedEvent.source_id}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[0.6875rem] text-ds-muted">Consent scope</dt>
                        <dd className="mt-0.5">
                          <ConsentPill scope={selectedEvent.consent_scope} />
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[0.6875rem] text-ds-muted">Received</dt>
                        <dd className="aui-num mt-0.5 font-medium text-ds-foreground">
                          {formatRelativeTime(selectedEvent.received_at)}
                        </dd>
                      </div>
                    </dl>

                    <div className="space-y-2">
                      <h3 className="text-xs font-semibold text-ds-foreground">
                        Destination deliveries ({selectedEvent.deliveries.length})
                      </h3>
                      {selectedEvent.deliveries.length === 0 ? (
                        <p className="text-xs text-ds-muted">
                          No destinations matched routing and filter criteria for this event.
                        </p>
                      ) : (
                        <div className="divide-y divide-ds-line-soft rounded-ds-sm border border-ds-line">
                          {selectedEvent.deliveries.map((del, idx) => {
                            const dest = destinationMap.get(del.destination_id);
                            return (
                              <div
                                key={`${del.destination_id}-${idx}`}
                                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                              >
                                <div className="min-w-0">
                                  <div className="font-medium text-ds-foreground">
                                    {dest?.name ?? del.destination_id}
                                  </div>
                                  {del.last_error ? (
                                    <p className="mt-0.5 text-[0.75rem] text-ds-danger">
                                      {del.last_error}
                                    </p>
                                  ) : null}
                                </div>
                                <div className="flex items-center gap-2">
                                  <span className="aui-num text-[0.6875rem] text-ds-muted">
                                    {del.attempts} {del.attempts === 1 ? "attempt" : "attempts"}
                                  </span>
                                  <StatusPill status={del.status} />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <h3 className="text-xs font-semibold text-ds-foreground">
                          Masked event payload
                        </h3>
                        <span className="text-[0.6875rem] text-ds-muted">
                          PII masked server-side
                        </span>
                      </div>
                      <pre className="aui-mono overflow-x-auto rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-[0.75rem] leading-relaxed text-ds-foreground">
                        {JSON.stringify(selectedEvent.payload, null, 2)}
                      </pre>
                    </div>
                  </CardContent>
                </>
              ) : (
                <CardContent className="py-12 text-center text-xs text-ds-muted">
                  Select an event on the left to inspect its masked payload and deliveries.
                </CardContent>
              )}
            </Card>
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
