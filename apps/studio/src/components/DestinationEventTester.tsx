"use client";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useMemo, useState } from "react";
import { LockKeyhole, ChevronDown, TriangleAlert, Check } from "lucide-react";
import {
  Badge,
  FilterChips, Popover, PopoverContent, PopoverTrigger, SidePanel,
  Disclosure,
  RadioGroup,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Label,
  SelectField,
  type BadgeTone,
} from "@archwayai/ui/ui";
import { extractOrderId } from "./EventPayloadInspector.tsx";
import { useStudio } from "./StudioProvider.tsx";
import {
  ErrorAlert,
  READ_ONLY_HINT,
  ReadOnlyHint,
  TEXTAREA_CLASS,
  describeStudioError,
  type StudioErrorView,
} from "./AddDestinationModal.tsx";
import { eventLabel, formatCurrencyMinor, formatElapsed, formatTimestamp, humanizeConsentScope, humanizeSourceName } from "../lib/format.ts";
import { StudioApiError } from "../lib/studio-client.ts";
import type {
  DestinationRecord,
  EventRecord,
  SourceRecord,
  TestSendHttpRecord,
  TestSendPayload,
  TestSendResponse,
} from "../lib/types.ts";

/* ── Clean-room sample events in the Connections canonical shape ── */

const PRESETS = [
  { id: "purchase", label: "Purchase" },
  { id: "add_to_cart", label: "Add to cart" },
  { id: "page_view", label: "Page view" },
  { id: "sign_up", label: "Sign up" },
  { id: "refund", label: "Refund" },
] as const;

type PresetId = "identify" | (typeof PRESETS)[number]["id"];

const SAMPLE_TRAITS = {
  email: "test.shopper@example.com",
  phone: "+15555550123",
  first_name: "Test",
  last_name: "Shopper",
  city: "Portland",
  region: "OR",
  postal_code: "97201",
  country: "US",
};

const SAMPLE_ITEM = {
  item_id: "fg-canvas-tote",
  name: "Fieldwork Goods Canvas Tote",
  quantity: 1,
  price_minor: 4800,
};

export function sampleEvent(preset: PresetId): Record<string, unknown> {
  const now = new Date().toISOString();
  const suffix = crypto.randomUUID().slice(0, 8);
  const base = {
    event_id: `test_${crypto.randomUUID()}`,
    occurred_at: now,
    source: "server",
    environment: "test",
    identity: { instance_id: "test-browser-0001", user_id: "test-customer-0001" },
    traits: SAMPLE_TRAITS,
    context: {
      page_url: "https://shop.example.com/",
      user_agent: "Mozilla/5.0 (Fieldwork Goods test)",
      ip: "203.0.113.7",
      click_ids: {
        gclid: "test-gclid-0001",
        fbp: "fb.1.1700000000000.1000000001",
      },
    },
    consent: { scope: "marketing" },
  };
  switch (preset) {
    case "purchase":
      return {
        ...base,
        event_name: "purchase",
        context: { ...base.context, page_url: "https://shop.example.com/checkout/thank-you" },
        properties: {
          order_id: `fg-${suffix}`,
          currency: "USD",
          value_minor: 4800,
          revenue_minor: 4800,
          order_total_minor: 5376,
          tax_minor: 384,
          shipping_minor: 192,
          items: [SAMPLE_ITEM],
        },
      };
    case "add_to_cart":
      return {
        ...base,
        event_name: "product_added",
        context: { ...base.context, page_url: "https://shop.example.com/products/canvas-tote" },
        properties: { currency: "USD", value_minor: 4800, items: [SAMPLE_ITEM] },
      };
    case "page_view":
      return {
        ...base,
        type: "page",
        event_name: "page_view",
        source: "web",
        context: {
          ...base.context,
          page_url: "https://shop.example.com/collections/bags",
          page_path: "/collections/bags",
          title: "Bags · Fieldwork Goods",
          referrer: "https://www.example.com/",
        },
        properties: {},
      };
    case "sign_up":
      return { ...base, event_name: "sign_up", properties: {} };
    case "identify":
      return { ...base, type: "identify", event_name: "identify", properties: {} };
    case "refund":
      return {
        ...base,
        event_name: "refund",
        properties: {
          order_id: `fg-${suffix}`,
          refund_id: `fg-refund-${suffix}`,
          currency: "USD",
          value_minor: 4800,
          refund_minor: 4800,
          items: [SAMPLE_ITEM],
        },
      };
  }
}

const pretty = (value: unknown) => JSON.stringify(value, null, 2);

type ParsedEditor =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string };

function parseEditor(text: string): ParsedEditor {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Invalid JSON" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, message: "The event must be a JSON object." };
  }
  return { ok: true, value: value as Record<string, unknown> };
}

/* ── Result model ── */

type TesterResult =
  | { readonly kind: "response"; readonly amount: string | null; readonly recent: boolean; readonly consent: string | null; readonly event: string; readonly response: TestSendResponse }
  | { readonly kind: "error"; readonly error: StudioErrorView };

type Tone = "ok" | "warn" | "err" | "neutral";

const BANNER_CLASS: Readonly<Record<Tone, string>> = {
  ok: "bg-ds-success", warn: "bg-ds-warning-dot", err: "bg-ds-danger", neutral: "bg-ds-warning-dot",
};

const RESPONSE_ERROR_COPY: Readonly<Record<string, string>> = {
  missing_credentials: "Missing credentials",
  invalid_transform: "Invalid transform",
  transform_failed: "Transform failed",
};

interface DecisionView {
  readonly simulated?: boolean;
  readonly tone: Tone;
  readonly title: string;
  readonly detail: string | null;
}

function decisionView(r: TestSendResponse): DecisionView {
  if (r.error) {
    return {
      tone: "err",
      title: RESPONSE_ERROR_COPY[r.error] ?? "Test send failed",
      detail: r.detail ?? null,
    };
  }
  const decision = r.decision;
  switch (decision.kind) {
    case "pending": {
      if (r.preview) return { tone: "ok", title: "Klaviyo request preview", detail: "No credentials read. No request sent." };
      const failed = (r.outcomes ?? []).find((o) => !o.ok);
      if (failed) {
        return {
          tone: "err",
          title: "Test failed",
          detail: failed.message || "The provider rejected the event.",
        };
      }
      return r.dry_run === true
        ? { simulated: true, tone: "ok", title: "Simulated", detail: null }
        : r.outcomes?.some((outcome) => outcome.ok)
          ? { tone: "ok", title: "Sent", detail: "The vendor accepted the request." }
          : { tone: "warn", title: "Delivery unconfirmed", detail: "The server did not return a delivery outcome." };
    }
    case "skipped":
      return { tone: "warn", title: "Skipped", detail: decision.reason ?? null };
    case "blocked_consent": {
      const category = typeof decision["category"] === "string" ? decision["category"] : null;
      const scope = typeof decision["scope"] === "string" ? decision["scope"] : null;
      return {
        tone: "warn",
        title: "Blocked by consent",
        detail:
          category && scope
            ? `Needs ${humanizeConsentScope(category)} consent. The event carries ${humanizeConsentScope(scope)} consent.`
            : "The event's consent scope does not cover this destination.",
      };
    }
    case "filtered":
      return {
        tone: "neutral",
        title: "Filtered out",
        detail: "The event did not match.",
      };
    default:
      return { tone: "neutral", title: "Delivery outcome unavailable", detail: null };
  }
}

/** The server sends `durationMs` and `responseExcerpt`. The Studio type names them differently. */
function httpDuration(record: TestSendHttpRecord): number | null {
  const value = record.duration_ms ?? record["durationMs"];
  return typeof value === "number" ? value : null;
}

function httpResponse(record: TestSendHttpRecord): unknown {
  const value = record.response ?? record["responseExcerpt"];
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function JsonBlock({ label, value }: { readonly label: string; readonly value: unknown }) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-[0.6875rem] font-medium text-ds-muted">{label}</p>
      <pre className="aui-mono max-h-72 min-w-0 overflow-auto rounded-ds-sm border border-ds-line bg-ds-subtle p-2.5 text-[0.6875rem] leading-relaxed text-ds-foreground">
        {value === undefined ? "-" : typeof value === "string" ? value : pretty(value)}
      </pre>
    </div>
  );
}

function statusTone(status: number | null | undefined): BadgeTone {
  if (typeof status !== "number") return "neutral";
  if (status >= 200 && status < 300) return "ok";
  if (status >= 400) return "err";
  return "warn";
}

function ResultPanel({ result, destination, inPanel, detailsTarget }: {
  readonly result: Extract<TesterResult, { kind: "response" }>;
  readonly destination: DestinationRecord;
  readonly inPanel: boolean;
  readonly detailsTarget: HTMLDivElement | null;
}) {
  const r = result.response;
  const view = decisionView(r);
  const matchInputs = r.match_inputs ?? [];
  const http = r.http ?? [];
  const durations = http.map(httpDuration).filter((value): value is number => value !== null);
  const rawVendorEvent = r.vendor_event;
  const vendorEvent = rawVendorEvent === "CompletePayment" ? "Complete payment" : rawVendorEvent ? eventLabel(rawVendorEvent.replace(/([a-z])([A-Z])/g, "$1 $2")) : "—";
  const accepted = view.title === "Sent";
  const summary = accepted && result.recent && !inPanel;
  const time = durations.reduce((total, duration) => total + duration, 0);
  const rows = [
    [summary ? `${destination.name} event` : "Event", vendorEvent],
    ["Value", result.amount ?? "—"],
    ["Matched on", matchInputs.length ? matchInputs.map((input, index) => index === 0 ? eventLabel(input) : eventLabel(input).toLowerCase()).join(" and ") : "—"],
    ...(summary ? [["Consent", result.consent ? `${result.consent}, allowed` : "—"], ["Filters", "Passed"]] : []),
    ...(!summary && durations.length ? [["Took", time >= 100 ? `${(time / 1000).toFixed(1)} s` : formatElapsed(time)]] : []),
  ];
  const facts = <dl className="space-y-3 text-[13px] leading-[18px]">
    {rows.map(([name, value]) => <div key={name} className="flex justify-between gap-2">
      <dt className="text-ds-muted">{name}</dt><dd className={inPanel ? "text-right text-sm" : "text-right"}>{value}</dd>
    </div>)}
  </dl>;
  const body = r.preview !== undefined ? <div className="grid gap-2">
    <p>{view.title}</p><p>{view.detail}</p>
    <JsonBlock label="Request body and revision (redacted)" value={r.preview} />
  </div> : accepted ? <>
    {facts}
    {r.test_mode === false && <p className="mt-4 text-sm">Sent with test mode off.</p>}
  </> : view.simulated ? <div className="space-y-6 text-[13px] leading-[18px]">
    <p className="text-ds-muted">No event was sent.</p><p className="flex justify-between"><span className="text-ds-muted">Value</span>{result.amount ?? "—"}</p>
  </div> : <div role="status" className="space-y-3 text-[13px] leading-[18px] text-ds-muted">
    <p><span aria-hidden className={`mr-2 inline-block size-1.5 rounded-full ${BANNER_CLASS[view.tone]}`} />{view.title}</p>
    {view.detail && <p className="break-words">{view.detail}</p>}
    {r.outcomes?.map((outcome, index) => !outcome.ok && outcome.message && outcome.message !== view.detail &&
      <p key={index} className="break-words">{outcome.message}</p>)}
    {view.tone === "err" && /invalid pixel code/i.test(view.detail ?? "") && <p>Check {destination.name}’s key.</p>}
    <p className="text-ds-muted">Value {result.amount ?? "—"}</p>
    {view.tone === "err" && <a className="inline-flex min-h-8 items-center rounded-ds-sm border border-ds-edge px-3 font-medium text-ds-foreground" href={`/destinations/${encodeURIComponent(destination.id)}?tab=settings`}>Settings</a>}
  </div>;
  const details = <>
        <p>Destination ID {destination.id}</p>
        <p>Test mode {r.test_mode === undefined ? "Not known" : r.test_mode ? "On" : "Off"}</p>
        {summary && durations.length > 0 && <p>Took {formatElapsed(time)}</p>}
        <p>Decision {r.decision.kind}{r.error ? ` · ${r.error}` : ""}</p>
        {r.vendor_event && <p>Vendor event name {r.vendor_event}</p>}
        {matchInputs.length > 0 && <p>Match input keys {matchInputs.join(", ")}</p>}
        {r.transform_trace !== undefined ? (
          <details className="min-w-0 rounded-ds-sm border border-ds-line bg-ds-card p-2.5">
            <summary className="cursor-pointer text-xs font-semibold text-ds-foreground">
              Transform trace
            </summary>
            <div className="mt-2">
              <JsonBlock label="Trace" value={r.transform_trace} />
            </div>
          </details>
        ) : null}
        {http.length > 0 ? (
          <div className="min-w-0 space-y-3">
            <p className="text-xs font-semibold text-ds-foreground">HTTP request &amp; response</p>
            {http.map((record, index) => {
              const duration = httpDuration(record);
              return (
                <div
                  key={`${record.url ?? "request"}-${index}`}
                  className="min-w-0 space-y-2 rounded-ds-sm border border-ds-line bg-ds-card p-2.5"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
                    <Badge className="aui-mono">{record.method ?? "-"}</Badge>
                    <Badge tone={statusTone(record.status)}>
                      <span className="aui-num">
                        {typeof record.status === "number" ? `HTTP ${record.status}` : "No status"}
                      </span>
                    </Badge>
                    {duration !== null ? (
                      <span className="aui-num text-ds-muted">{formatElapsed(duration)}</span>
                    ) : null}
                  </div>
                  <p className="aui-mono break-all text-[0.6875rem] text-ds-foreground">
                    {record.url ?? "-"}
                  </p>
                  <JsonBlock label="Request payload (scrubbed)" value={record.request} />
                  <JsonBlock label="Vendor response" value={httpResponse(record)} />
                </div>
              );
            })}
          </div>
        ) : null}
      {r.outcomes && r.outcomes.length > 0 ? (
        <div className="min-w-0 space-y-1.5">
          <p className="text-xs font-semibold text-ds-foreground">Outcomes</p>
          <div className="flex flex-wrap gap-1.5">
            {r.outcomes.map((outcome, index) => (
              <Badge key={index} tone={outcome.ok ? "ok" : "err"}>
                {!outcome.ok ? "Failed" : r.dry_run ? "Simulated" : "Accepted"}
                {!outcome.ok && typeof outcome.status === "number" ? (
                  <span className="aui-num">&nbsp;· {outcome.status}</span>
                ) : null}
              </Badge>
            ))}
          </div>
        </div>
      ) : null}
  </>;
  const resultCard = <Card>
    {(accepted || view.simulated) && <CardHeader className="flex-row items-center justify-between">
      <CardTitle>{summary ? "Result" : accepted ? `Accepted by ${destination.name}` : "Simulated"}</CardTitle>
      {summary && <Badge tone="ok">Accepted</Badge>}
    </CardHeader>}
    <CardContent>{body}</CardContent>
    {summary && <p className="border-t border-ds-line px-4 py-4 text-[13px] leading-[18px] text-ds-muted">{destination.name} accepted the test request.</p>}
  </Card>;
  return (
    <div className="min-w-0 space-y-3">
      {inPanel && accepted ? <div className="space-y-4">
        <p className="flex items-center gap-2 text-sm font-semibold"><Check aria-hidden className="size-4 text-ds-success" />{destination.name} accepted this event</p>
        {body}
        {r.test_mode && <p className="border-t border-ds-line pt-4 text-[13px] text-ds-muted">Sent in test mode.</p>}
      </div> : summary || inPanel ? resultCard : <Card>
        <CardHeader><CardTitle>Result</CardTitle></CardHeader>
        <CardContent>{resultCard}</CardContent>
      </Card>}
      {detailsTarget ? createPortal(details, detailsTarget) : <Disclosure summary="For developers">{details}</Disclosure>}
    </div>
  );
}

/* ── The tester ── */

const NO_SOURCE = "__none__";


export function DestinationEventTester({
  destination,
  sources,
  canWrite,
  initialEventId,
  initialSourceId,
  onClose,
  detailsTarget = null,
}: {
  readonly destination: DestinationRecord;
  readonly sources: readonly SourceRecord[];
  readonly canWrite: boolean;
  readonly initialSourceId?: string | null;
  readonly initialEventId?: string | null | undefined;
  readonly detailsTarget?: HTMLDivElement | null;
  readonly onClose?: () => void;
}) {
  const inPanel = !!onClose;
  const [pickerOpen, setPickerOpen] = useState(false);
  const { fetchJson, mutateJson } = useStudio();
  const [text, setText] = useState(() => pretty(sampleEvent("purchase")));
  const [activePreset, setActivePreset] = useState<PresetId | null>("purchase");
  const [chosenSource, setSourceId] = useState<string | null>(null);
  const sourceId = chosenSource ?? (initialSourceId && sources.some(s => s.id === initialSourceId) ? initialSourceId : NO_SOURCE);
  const [live, setLive] = useState(false);
  const [pending, setPending] = useState<"preview" | "send" | null>(null);
  const [result, setResult] = useState<TesterResult | null>(null);
  const [events, setEvents] = useState<readonly EventRecord[] | null>(null);
  const [eventsError, setEventsError] = useState<StudioErrorView | null>(null);
  const [loadedEventId, setLoadedEventId] = useState<string | null>(null);
  const [initialNotice, setInitialNotice] = useState<string | null>(null);

  const parsed = useMemo(() => parseEditor(text), [text]);

  const allowedSourceIds = useMemo(() => {
    const ids = destination.event_filter["source_ids"];
    return Array.isArray(ids) && ids.length > 0 ? new Set(ids.map(String)) : null;
  }, [destination.event_filter]);
  const sourceRequired = allowedSourceIds !== null;
  const sourceMissing = (sourceRequired && !allowedSourceIds.has(sourceId)) ||
    (chosenSource === null && !!initialSourceId && sourceId === NO_SOURCE);

  const loadEvent = useCallback((event: EventRecord) => {
    setText(pretty(event.payload));
    setActivePreset(PRESETS.find(preset => preset.id === event.event_name)?.id ?? null);
    setLoadedEventId(String(event.id));
    setInitialNotice(null);
    setResult(null);
    setSourceId(event.source_id || NO_SOURCE);
  }, []);

  const loadEvents = useCallback(async () => {
    setEventsError(null);
    try {
      // A deep link may point at an older event, so look further back for it.
      const limit = initialEventId ? 200 : 30;
      const data = await fetchJson<readonly EventRecord[]>(`/api/studio/events?limit=${limit}`);
      const list: readonly EventRecord[] = Array.isArray(data) ? data : [];
      setEvents(list);
      if (initialEventId) {
        const row = list.find(event => String(event.id) === initialEventId);
        const legacy = list.filter(event => event.event_id === initialEventId);
        const match = row ?? (legacy.length === 1 ? legacy[0] : undefined);
        if (match) {
          loadEvent(match);
          setInitialNotice(null);
        } else {
          setInitialNotice(legacy.length > 1 ? "Several sources used this event ID. Choose an event by source." : "This event is outside the 200 most recent events.");
        }
      }
    } catch (err) {
      setEventsError(describeStudioError(err, "Failed to load recent events."));
    }
  }, [fetchJson, initialEventId, loadEvent]);

  useEffect(() => {
    void loadEvents();
  }, [loadEvents]);

  const applyPreset = (preset: PresetId) => {
    setResult(null);
    setText(pretty(sampleEvent(preset)));
    setActivePreset(preset);
    setLoadedEventId(null);
  };

  const send = async (preview = false) => {
    if (!canWrite || pending || !parsed.ok || sourceMissing) return;
    const properties = parsed.value["properties"];
    const amount = properties && typeof properties === "object" &&
      "value_minor" in properties && typeof properties.value_minor === "number" &&
      "currency" in properties && typeof properties.currency === "string"
      ? formatCurrencyMinor(properties.value_minor, properties.currency) : null;
    const scope = parsed.value["consent"];
    const consent = scope && typeof scope === "object" && "scope" in scope && typeof scope.scope === "string"
      ? humanizeConsentScope(scope.scope) : null;
    const order = extractOrderId(parsed.value);
    const name = parsed.value["event_name"];
    const event = (typeof name === "string" ? eventLabel(name) : "Event") + (order ? ` from order ${order}` : "");
    const sent = { recent: !!loadedEventId, amount, event, consent };
    const body: TestSendPayload = {
      event: parsed.value,
      ...(sourceId !== NO_SOURCE ? { source_id: sourceId } : {}),
      ...(preview ? { preview: true } : { live }),
    };
    setResult(null);
    setPending(preview ? "preview" : "send");
    try {
      const response = await mutateJson<TestSendResponse>(
        `/api/studio/destinations/${encodeURIComponent(destination.id)}/test-send`,
        { method: "POST", body },
      );
      setResult({ kind: "response", ...sent, response });
    } catch (err) {
      // A 424 still carries the routing decision next to the error. Show it as a result.
      const payload = err instanceof StudioApiError ? err.payload : null;
      if (payload && typeof payload["decision"] === "object" && payload["decision"] !== null) {
        setResult({ kind: "response", ...sent, response: payload as unknown as TestSendResponse });
      } else {
        setResult({ kind: "error", error: describeStudioError(err, "Test send failed.") });
      }
    } finally {
      setPending(null);
    }
  };

  const sourceOptions = [
    { value: NO_SOURCE, label: sourceRequired ? "Pick a source (required)" : "No source" },
    ...sources.map((source) => ({
      value: source.id,
      label:
        humanizeSourceName(source.name, source.kind) +
        (allowedSourceIds && !allowedSourceIds.has(source.id) ? " (not routed here)" : ""),
    })),
  ];

  const sending = pending !== null;
  const sendsLive = live && !destination.test_mode;
  const eventName = (event: EventRecord) => [eventLabel(event.event_name), extractOrderId(event.payload) ? `order ${extractOrderId(event.payload)}` : null].filter(Boolean).join(", ");
  const recent = pickerOpen ? events?.map(event => ({
    event, name: eventName(event), when: formatTimestamp(event.received_at),
  })) : undefined;
  const selected = events?.find(event => String(event.id) === loadedEventId);
  const sourceNames = sources.filter(source => allowedSourceIds?.has(source.id)).map(source => humanizeSourceName(source.name, source.kind));
  const content = (
    <div className={`grid min-w-0 items-start gap-5 ${inPanel ? "" : "xl:grid-cols-[minmax(0,1fr)_min(40%,440px)]"}`}>
      {!(inPanel && result) && <Card className="min-w-0">
        <CardHeader>
          <CardTitle>Event to send</CardTitle>
        </CardHeader>
        <CardContent className="min-w-0 space-y-3">
          {!canWrite ? <ReadOnlyHint /> : null}

          <div className="min-w-0 space-y-1.5">
            <FilterChips<PresetId | "custom">
              label="Sample events"
              value={activePreset ?? "custom"}
              options={PRESETS.map((p) => ({ value: p.id, label: p.label }))}
              onValueChange={(id) => {
                if (!sending && id !== "custom") applyPreset(id);
              }}
            />{" "}
          </div>

          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="tester-load-event">Or use a recent event</Label>
            <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
              <PopoverTrigger asChild>
                <button type="button" id="tester-load-event" aria-label="Load a recent event" disabled={sending || !events?.length}
                  className="flex h-9 w-full items-center justify-between gap-2 rounded-ds-sm border border-ds-line-strong px-3 text-sm">
                  <span className="truncate">{selected ? `${eventName(selected)}, ${formatTimestamp(selected.received_at)}` : events ? "Use a recent event" : "Loading recent events…"}</span>
                  <ChevronDown className="size-4" aria-hidden />
                </button>
              </PopoverTrigger>
              <PopoverContent align="start" side="top" className="max-h-80 w-[min(35rem,85vw)] overflow-auto p-2">
                <h3 className="px-3 py-1 text-sm font-medium">Recent events</h3>
                {recent?.map(({ event, name, when }) => {
                  const duplicate = recent.some(other => other.event.id !== event.id && other.name === name && other.when === when);
                  const source = sources.find(item => item.id === event.source_id)?.name ?? "Unknown source";
                  return (
                    <button key={String(event.id)} type="button" title={source}
                      className="flex w-full items-center gap-4 rounded-ds-sm px-3 py-1.5 text-left text-sm hover:bg-ds-subtle"
                      onClick={() => { loadEvent(event); setPickerOpen(false); }}>
                      <span className="break-all">{name}{duplicate && ` · ${source} · ${event.event_id.slice(0, 12)}`}</span>
                      <span className="shrink-0 text-[13px] text-ds-muted">{when}</span>
                    </button>
                  );
                })}
              </PopoverContent>
            </Popover>
            {events && events.length === 0 ? (
              <p className="text-[0.6875rem] text-ds-muted">No recent events in this workspace.</p>
            ) : null}
            {initialNotice ? <p className="text-[0.6875rem] text-ds-warning">{initialNotice}</p> : null}
            <ErrorAlert error={eventsError} />
            {eventsError && <Button size="sm" onClick={() => void loadEvents()}>Try again</Button>}
          </div>

          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="tester-source">Source</Label>
            <SelectField
              id="tester-source"
              aria-label="Source"
              value={sourceId}
              disabled={pending !== null}
              onValueChange={(value) => { setSourceId(value); setResult(null); }}
              options={sourceOptions}
            />
          </div>
          <Disclosure summary="For developers" openOnError>
            <Button size="sm" variant="secondary" onClick={() => applyPreset("identify")}>Use an Identify event</Button>
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="tester-json">Event JSON</Label>
                {parsed.ok ? <Badge tone="ok">Valid JSON</Badge> : <Badge tone="err">Invalid JSON</Badge>}
              </div>
              <textarea
                id="tester-json"
                aria-invalid={!parsed.ok}
                rows={8}
                spellCheck={false}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setActivePreset(null);
                  setLoadedEventId(null);
                }}
                className={TEXTAREA_CLASS}
              />
            </div>
          </Disclosure>
          {!parsed.ok && (
            <p role="alert" className="break-words text-sm text-ds-danger">
              {parsed.message}
            </p>
          )}
          <div>
            <RadioGroup
              legend={<span className="sr-only">Sending mode</span>}
              name="send-mode"
              disabled={!canWrite || sending}
              value={live ? "live" : "test"}
              onValueChange={(v) => setLive(v === "live")}
              options={[
                {
                  value: "test",
                  label: "Test mode",
                  description: `${destination.name} may still receive this event`,
                },
                {
                  value: "live",
                  label: "Use destination settings",
                  description: "Counts as a real event when test mode is off",
                },
              ]}
            />
          </div>
          {sendsLive && <p role="alert" className="flex items-center gap-2 rounded-ds-md border border-ds-line bg-ds-subtle px-4 py-3 text-sm font-medium">
            <TriangleAlert aria-hidden className="size-4 text-ds-warning" />{destination.name} can count this as a real {parsed.ok && parsed.value["event_name"] === "purchase" ? "purchase" : "event"}.
          </p>}
          {sourceMissing && <div role="alert" className="flex flex-wrap items-center gap-2 rounded-ds-md border border-ds-line bg-ds-subtle px-4 py-3 text-[13px] text-ds-muted">
            <TriangleAlert aria-hidden className="size-4 text-ds-warning" /><strong className="text-sm font-medium text-ds-foreground">Choose an allowed source</strong>
            {sourceNames.length > 0 && <span>This destination gets events from {sourceNames.join(", ")}.</span>}
          </div>}
          {destination.type === "klaviyo" && <Button type="button" variant="secondary"
            disabled={!canWrite || sending || !parsed.ok || sourceMissing}
            title={!canWrite ? READ_ONLY_HINT : undefined} onClick={() => void send(true)}>
            Preview Klaviyo request
          </Button>}
          <Button type="button" variant={sourceMissing || sending || !canWrite ? "secondary" : "primary"}
            disabled={!canWrite || sending || !parsed.ok || sourceMissing}
            title={!canWrite ? READ_ONLY_HINT : undefined} onClick={() => void send()}>
            {(sourceMissing || sending || !canWrite) && <LockKeyhole className="size-3.5" aria-hidden />}
            {sendsLive ? "Send live event" : "Send test event"}
          </Button>
        </CardContent>
      </Card>}

      {sending ? <Card>
        <CardHeader><CardTitle>Result</CardTitle></CardHeader>
        <CardContent><Card>
          <CardHeader><CardTitle>{pending === "preview" ? "Previewing" : "Sending"}</CardTitle></CardHeader>
          <CardContent className="space-y-3 text-[13px] text-ds-muted"><p role="status">Waiting for a reply.</p>
          <Button disabled variant="secondary" size="sm"><LockKeyhole aria-hidden className="size-3.5" />{pending === "preview" ? "Previewing…" : "Sending…"}</Button>
        </CardContent>
        </Card></CardContent>
      </Card> : result?.kind === "response" ? <ResultPanel detailsTarget={detailsTarget} result={result} destination={destination} inPanel={inPanel} /> :
        !inPanel || result ? <div className="space-y-3">
          <Card><CardHeader><CardTitle>Result</CardTitle></CardHeader>
            <CardContent className="text-[13px] leading-[18px] text-ds-muted">{result ? <ErrorAlert error={result.error} /> : "No event sent yet."}</CardContent>
          </Card>
          <Disclosure summary="For developers">Destination ID {destination.id}</Disclosure>
        </div> : null}
    </div>
  );
  return onClose ? <SidePanel title="Test" subtitle={result?.kind === "response" ? result.event : undefined} recordKey={destination.id} onClose={onClose}
    footer={result && <Button variant="secondary" onClick={() => setResult(null)}>Test again</Button>}>
    {!result && <p className="test-setup mb-3 text-sm text-ds-muted">Tests use saved fields and filters.</p>}
    {content}
  </SidePanel> : content;
}
