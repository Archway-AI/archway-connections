"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, FlaskConical, Send } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Label,
  SelectField,
  Switch,
  type BadgeTone,
} from "@archwayai/ui/ui";
import { useStudio } from "./StudioProvider.tsx";
import {
  ErrorAlert,
  READ_ONLY_HINT,
  ReadOnlyHint,
  TEXTAREA_CLASS,
  describeStudioError,
  type StudioErrorView,
} from "./AddDestinationModal.tsx";
import { formatCount, formatRelativeTime, humanizeSourceName } from "../lib/format.ts";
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
  { id: "add_to_cart", label: "Add to Cart" },
  { id: "page_view", label: "Page View" },
  { id: "identify", label: "Identify" },
  { id: "refund", label: "Refund" },
] as const;

type PresetId = (typeof PRESETS)[number]["id"];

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
  | { readonly kind: "response"; readonly response: TestSendResponse }
  | { readonly kind: "error"; readonly error: StudioErrorView };

type Tone = "ok" | "warn" | "err" | "neutral";

const BANNER_CLASS: Readonly<Record<Tone, string>> = {
  ok: "border-ds-success/40 bg-ds-success-soft text-ds-success",
  warn: "border-ds-warning/40 bg-ds-warning-soft text-ds-warning",
  err: "border-ds-danger/40 bg-ds-danger-soft text-ds-danger",
  neutral: "border-ds-line bg-ds-subtle text-ds-foreground",
};

const RESPONSE_ERROR_COPY: Readonly<Record<string, string>> = {
  missing_credentials: "Missing credentials",
  invalid_transform: "Invalid transform",
  transform_failed: "Transform failed",
};

interface DecisionView {
  readonly tone: Tone;
  readonly title: string;
  readonly detail: string | null;
}

function decisionView(r: TestSendResponse): DecisionView {
  if (r.error) {
    return {
      tone: "err",
      title: RESPONSE_ERROR_COPY[r.error] ?? `Test send failed (${r.error})`,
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
          title: "Vendor rejected the event",
          detail: [failed.class, failed.message].filter(Boolean).join(": ") || null,
        };
      }
      return r.dry_run
        ? { tone: "ok", title: "Simulated", detail: "Dry run. Nothing left Connections." }
        : { tone: "ok", title: "Sent", detail: "The vendor accepted the request." };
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
            ? `Requires ${category} consent. The event carries ${scope}.`
            : "The event's consent scope does not cover this destination.",
      };
    }
    case "filtered":
      return {
        tone: "neutral",
        title: "Filtered out",
        detail: "The event filter or source restriction excluded this event.",
      };
    default:
      return { tone: "neutral", title: decision.kind, detail: decision.reason ?? null };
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
        {value === undefined
          ? "-"
          : typeof value === "string"
            ? value
            : pretty(value)}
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

function ResultPanel({ result }: { readonly result: TesterResult | null }) {
  if (!result) {
    return (
      <p className="rounded-ds-sm border border-dashed border-ds-line bg-ds-subtle p-6 text-center text-xs text-ds-muted">
        Send a test event to inspect the routing decision, the mapped vendor request, and the
        vendor response.
      </p>
    );
  }
  if (result.kind === "error") return <ErrorAlert error={result.error} />;
  const r = result.response;
  const view = decisionView(r);
  const matchInputs = r.match_inputs ?? [];
  const http = r.http ?? [];
  return (
    <div className="min-w-0 space-y-4">
      <div role="status" className={`rounded-ds-sm border px-3.5 py-3 text-xs ${BANNER_CLASS[view.tone]}`}>
        <p className="text-sm font-semibold">{view.title}</p>
        {view.detail ? <p className="mt-0.5 break-words text-ds-foreground">{view.detail}</p> : null}
      </div>

      <dl className="flex min-w-0 flex-wrap gap-2 text-xs">
        <div className="flex items-center gap-1.5 rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-1.5">
          <dt className="text-ds-muted">Vendor event</dt>
          <dd className="aui-mono text-ds-foreground">{r.vendor_event ?? "-"}</dd>
        </div>
        <div className="flex items-center gap-1.5 rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-1.5">
          <dt className="text-ds-muted">Test mode</dt>
          <dd className="text-ds-foreground">
            {r.test_mode === undefined ? "-" : r.test_mode ? "On" : "Off"}
          </dd>
        </div>
        <div className="flex items-center gap-1.5 rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-1.5">
          <dt className="text-ds-muted">Dry run</dt>
          <dd className="text-ds-foreground">
            {r.dry_run === undefined ? "-" : r.dry_run ? "Yes" : "No"}
          </dd>
        </div>
      </dl>

      <div className="min-w-0 space-y-1.5">
        <p className="text-xs font-semibold text-ds-foreground">Match inputs</p>
        {matchInputs.length === 0 ? (
          <p className="text-xs text-ds-muted">-</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {matchInputs.map((key) => (
              <Badge key={key} tone="accent" className="aui-mono">
                {key}
              </Badge>
            ))}
          </div>
        )}
      </div>

      {r.preview !== undefined ? (
        <JsonBlock label="Request body and revision (redacted)" value={r.preview} />
      ) : null}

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
                    <span className="aui-num text-ds-muted">{formatCount(duration)} ms</span>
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
                {outcome.ok ? "OK" : (outcome.class ?? "Error")}
                {!outcome.ok && typeof outcome.status === "number" ? (
                  <span className="aui-num">&nbsp;· {outcome.status}</span>
                ) : null}
              </Badge>
            ))}
          </div>
          {r.outcomes
            .filter((o) => !o.ok && o.message)
            .map((o, index) => (
              <p key={index} className="break-words text-xs text-ds-danger">
                {o.message}
              </p>
            ))}
        </div>
      ) : null}
    </div>
  );
}

/* ── The tester ── */

const NO_SOURCE = "__none__";
const NO_EVENT = "__pick__";

export function DestinationEventTester({
  destination,
  sources,
  canWrite,
  initialEventId,
}: {
  readonly destination: DestinationRecord;
  readonly sources: readonly SourceRecord[];
  readonly canWrite: boolean;
  readonly initialEventId?: string | null | undefined;
}) {
  const { fetchJson, mutateJson } = useStudio();
  const [text, setText] = useState(() => pretty(sampleEvent("purchase")));
  const [activePreset, setActivePreset] = useState<PresetId | null>("purchase");
  const [sourceId, setSourceId] = useState<string>(NO_SOURCE);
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
  const sourceMissing = sourceRequired && sourceId === NO_SOURCE;

  const loadEvent = useCallback((event: EventRecord) => {
    setText(pretty(event.payload));
    setActivePreset(null);
    setLoadedEventId(String(event.id));
    setSourceId(event.source_id || NO_SOURCE);
    setInitialNotice(null);
    setResult(null);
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
        const row = list.find((event) => String(event.id) === initialEventId);
        const legacy = list.filter((event) => event.event_id === initialEventId);
        const match = row ?? (legacy.length === 1 ? legacy[0] : undefined);
        if (match) loadEvent(match);
        else setInitialNotice(legacy.length > 1
          ? "Multiple sources share this event ID. Choose the source and event from the list."
          : "This event is not among the 200 most recent events.");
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
    if (!parsed.ok || sourceMissing) return;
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
      setResult({ kind: "response", response });
    } catch (err) {
      // A 424 still carries the routing decision next to the error. Show it as a result.
      const payload = err instanceof StudioApiError ? err.payload : null;
      if (payload && typeof payload["decision"] === "object" && payload["decision"] !== null) {
        setResult({ kind: "response", response: payload as unknown as TestSendResponse });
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

  const eventOptions = [
    { value: NO_EVENT, label: events === null ? "Loading recent events…" : "Load from live Debugger" },
    ...(events ?? []).map((event) => ({
      value: String(event.id),
      label: `${event.event_name} · ${sources.find((source) => source.id === event.source_id)?.name ?? "Unknown source"} · ${formatRelativeTime(event.received_at)} · ${event.event_id.slice(0, 12)}`,
    })),
  ];

  return (
    <div className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>Event input</CardTitle>
          <CardDescription>
            Start from a sample or a real event, then send it through this destination&apos;s
            routing, consent gate, transform, and mapping.
          </CardDescription>
        </CardHeader>
        <CardContent className="min-w-0 space-y-4">
          {!canWrite ? <ReadOnlyHint /> : null}

          <div className="min-w-0 space-y-1.5">
            <p className="text-xs font-medium text-ds-foreground">Sample events</p>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Sample events">
              {PRESETS.map((preset) => (
                <Button
                  key={preset.id}
                  type="button"
                  size="sm"
                  variant={activePreset === preset.id ? "ink" : "secondary"}
                  disabled={pending !== null}
                  aria-pressed={activePreset === preset.id}
                  onClick={() => applyPreset(preset.id)}
                >
                  {preset.label}
                </Button>
              ))}
            </div>
          </div>

          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="tester-load-event">Load from live Debugger</Label>
            <SelectField
              id="tester-load-event"
              aria-label="Load a recent event"
              value={loadedEventId && events?.some((e) => String(e.id) === loadedEventId) ? loadedEventId : NO_EVENT}
              disabled={pending !== null || !events || events.length === 0}
              onValueChange={(value) => {
                const event = events?.find((e) => String(e.id) === value);
                if (event) loadEvent(event);
              }}
              options={eventOptions}
            />
            {events && events.length === 0 ? (
              <p className="text-[0.6875rem] text-ds-muted">No recent events in this workspace.</p>
            ) : null}
            {initialNotice ? <p className="text-[0.6875rem] text-ds-warning">{initialNotice}</p> : null}
            <ErrorAlert error={eventsError} />
          </div>

          <div
            className={`min-w-0 space-y-1.5 rounded-ds-sm ${
              sourceRequired ? "border border-ds-warning/40 bg-ds-warning-soft p-2.5" : ""
            }`}
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <Label htmlFor="tester-source">Source</Label>
              {sourceRequired ? <Badge tone="warn">Required</Badge> : null}
            </div>
            <SelectField
              id="tester-source"
              aria-label="Source"
              value={sourceId}
              disabled={pending !== null}
              onValueChange={(value) => { setSourceId(value); setResult(null); }}
              options={sourceOptions}
            />
            {sourceRequired ? (
              <p className="text-[0.6875rem] text-ds-foreground">
                This destination only receives events from{" "}
                <span className="aui-num">{allowedSourceIds.size}</span>{" "}
                {allowedSourceIds.size === 1 ? "source" : "sources"}. Pick one to test.
              </p>
            ) : null}
          </div>

          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor="tester-json">Event JSON</Label>
              {parsed.ok ? (
                <Badge tone="ok">Valid JSON</Badge>
              ) : (
                <Badge tone="err">Invalid JSON</Badge>
              )}
            </div>
            <textarea
              id="tester-json"
              readOnly={pending !== null}
              rows={18}
              spellCheck={false}
              value={text}
              onChange={(e) => {
                setResult(null);
                setText(e.target.value);
                setActivePreset(null);
              }}
              className={TEXTAREA_CLASS}
            />
            {!parsed.ok ? (
              <p className="break-words text-[0.6875rem] text-ds-danger">{parsed.message}</p>
            ) : null}
          </div>

          {destination.type === "klaviyo" ? (
            <Button
              type="button"
              variant="secondary"
              className="w-full gap-1.5"
              disabled={!canWrite || pending !== null || !parsed.ok || sourceMissing}
              title={!canWrite ? READ_ONLY_HINT : undefined}
              onClick={() => void send(true)}
            >
              <FlaskConical className="size-3.5" aria-hidden="true" />
              {pending === "preview" ? "Previewing…" : "Preview Klaviyo request"}
            </Button>
          ) : null}

          <div className="flex min-w-0 items-start justify-between gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <Label htmlFor="tester-live">Live test-send</Label>
                {live ? (
                  <Badge tone="err">
                    <AlertTriangle className="size-3" aria-hidden="true" />
                    &nbsp;Live
                  </Badge>
                ) : (
                  <Badge tone="ok">
                    <FlaskConical className="size-3" aria-hidden="true" />
                    &nbsp;Safe test mode
                  </Badge>
                )}
              </div>
              <p className="text-[0.6875rem] text-ds-muted">
                {live
                  ? `Uses the destination's own test mode setting (${destination.test_mode ? "on" : "off"}). With test mode off the vendor records a real conversion.`
                  : "Forces test mode for this send. Vendors with a sandbox flag receive it."}
              </p>
            </div>
            <Switch
              id="tester-live"
              checked={live}
              disabled={!canWrite || pending !== null}
              onCheckedChange={setLive}
            />
          </div>

          <Button
            type="button"
            className="w-full gap-1.5"
            disabled={!canWrite || pending !== null || !parsed.ok || sourceMissing}
            title={!canWrite ? READ_ONLY_HINT : undefined}
            onClick={() => void send()}
          >
            <Send className="size-3.5" aria-hidden="true" />
            {pending === "send" ? "Sending…" : "Send test event"}
          </Button>
        </CardContent>
      </Card>

      <Card className="min-w-0">
        <CardHeader>
          <CardTitle>Inspection results</CardTitle>
          <CardDescription>
            Decision, mapped vendor event, match inputs, and the scrubbed HTTP exchange.
          </CardDescription>
        </CardHeader>
        <CardContent className="min-w-0">
          <ResultPanel result={result} />
        </CardContent>
      </Card>
    </div>
  );
}
