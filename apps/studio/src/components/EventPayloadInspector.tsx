"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FlaskConical,
  Receipt,
} from "lucide-react";
import {
  Badge,
  Button,
  CardContent,
  CardHeader,
  CardTitle,
  type BadgeTone,
} from "@archwayai/ui/ui";
import { ConsentPill, StatusPill } from "./StatusPill.tsx";
import {
  formatCount,
  formatRelativeTime,
  formatTimestamp,
  humanizeDestinationType,
} from "../lib/format.ts";
import type {
  DeliveryLogEntry,
  EventRecord,
  TrackingViolationRecord,
} from "../lib/types.ts";

export type EventKind = "track" | "page" | "identify" | "screen" | "group" | "order";

export const EVENT_KIND_LABEL: Readonly<Record<EventKind, string>> = {
  track: "Track",
  page: "Page",
  identify: "Identify",
  screen: "Screen",
  group: "Group",
  order: "Order",
};

export const EVENT_KIND_UPPER: Readonly<Record<EventKind, string>> = {
  track: "TRACK",
  page: "PAGE",
  identify: "IDENTIFY",
  screen: "SCREEN",
  group: "GROUP",
  order: "ORDER",
};

const EVENT_KIND_TONE: Readonly<Record<EventKind, BadgeTone>> = {
  track: "neutral",
  page: "neutral",
  identify: "accent",
  screen: "neutral",
  group: "neutral",
  order: "ok",
};

const ORDER_EVENT_NAMES: ReadonlySet<string> = new Set([
  "purchase",
  "purchase_observed",
  "refund",
  "checkout_started",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function inferEventKind(event: Pick<EventRecord, "event_name" | "payload">): EventKind {
  const name = event.event_name.toLowerCase();
  if (ORDER_EVENT_NAMES.has(name) || name.startsWith("order_")) return "order";
  const rawType = typeof event.payload["type"] === "string" ? event.payload["type"].toLowerCase() : "";
  if (rawType === "identify" || name === "identify") return "identify";
  if (rawType === "screen" || name === "screen" || name === "screen_viewed") return "screen";
  if (rawType === "page" || name === "page" || name === "page_viewed") return "page";
  if (rawType === "group" || name === "group") return "group";
  return "track";
}

export function formatDebuggerEventTitle(event: Pick<EventRecord, "event_name" | "payload">): string {
  const kind = inferEventKind(event);
  const props = isPlainObject(event.payload["properties"]) ? event.payload["properties"] : null;
  const ctx = isPlainObject(event.payload["context"]) ? event.payload["context"] : null;
  const identity = isPlainObject(event.payload["identity"]) ? event.payload["identity"] : null;

  if (kind === "page") {
    const ctxPage = ctx && isPlainObject(ctx["page"]) ? ctx["page"] : null;
    const rawUrl = nonEmptyString(props?.["url"]) ?? nonEmptyString(ctx?.["page_url"]);
    let urlPath: string | null = null;
    if (rawUrl) {
      try {
        urlPath = new URL(rawUrl).pathname;
      } catch {
        urlPath = rawUrl;
      }
    }
    return (
      nonEmptyString(props?.["path"]) ??
      nonEmptyString(ctxPage?.["path"]) ??
      urlPath ??
      event.event_name
    );
  }
  if (kind === "identify") {
    return (
      nonEmptyString(identity?.["user_id"]) ??
      nonEmptyString(event.payload["userId"]) ??
      nonEmptyString(identity?.["instance_id"]) ??
      nonEmptyString(event.payload["anonymousId"]) ??
      event.event_name
    );
  }
  if (kind === "screen") {
    return (
      nonEmptyString(props?.["screen_name"]) ??
      nonEmptyString(props?.["name"]) ??
      event.event_name
    );
  }
  if (kind === "group") {
    return (
      nonEmptyString(props?.["group_id"]) ??
      nonEmptyString(props?.["account_id"]) ??
      event.event_name
    );
  }
  return event.event_name;
}

export function formatDebuggerTimestamp(iso: string | null | undefined): string {
  if (!iso) return "-";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "-";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function extractOrderId(payload: Record<string, unknown>): string | null {
  const props = payload["properties"];
  if (!isPlainObject(props)) return null;
  const raw = props["order_id"];
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return null;
}

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainObject(value)) return Object.keys(value).length === 0;
  return false;
}

function formatJsValue(value: unknown, indent = 2): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string") {
    return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\n", "\\n")}'`;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const pad = " ".repeat(indent);
    const closePad = " ".repeat(Math.max(0, indent - 2));
    return `[\n${value.map((v) => `${pad}${formatJsValue(v, indent + 2)}`).join(",\n")}\n${closePad}]`;
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    const pad = " ".repeat(indent);
    const closePad = " ".repeat(Math.max(0, indent - 2));
    const lines = entries.map(([k, v]) => {
      const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : `'${k.replaceAll("'", "\\'")}'`;
      return `${pad}${safeKey}: ${formatJsValue(v, indent + 2)}`;
    });
    return `{\n${lines.join(",\n")}\n${closePad}}`;
  }
  return JSON.stringify(value);
}

export function buildPrettySdkCall(event: Pick<EventRecord, "event_name" | "payload">): string {
  const kind = inferEventKind(event);
  const title = formatDebuggerEventTitle(event);
  const props = isPlainObject(event.payload["properties"]) ? event.payload["properties"] : {};
  const traits = isPlainObject(event.payload["traits"]) ? event.payload["traits"] : {};

  if (kind === "identify") {
    const body = Object.keys(traits).length > 0 ? traits : props;
    return `connections.identify(${formatJsValue(title)}, ${formatJsValue(body, 2)});`;
  }
  if (kind === "page") {
    return `connections.page(${formatJsValue(title)}, ${formatJsValue(props, 2)});`;
  }
  if (kind === "screen") {
    return `connections.screen(${formatJsValue(title)}, ${formatJsValue(props, 2)});`;
  }
  if (kind === "group") {
    const body = Object.keys(traits).length > 0 ? traits : props;
    return `connections.group(${formatJsValue(title)}, ${formatJsValue(body, 2)});`;
  }
  return `connections.track(${formatJsValue(event.event_name)}, ${formatJsValue(props, 2)});`;
}

const PRETTY_SECTIONS: ReadonlyArray<{
  readonly key: string;
  readonly title: string;
  readonly note?: string;
}> = [
  { key: "properties", title: "Properties" },
  { key: "traits", title: "Traits", note: "PII masked server-side" },
  { key: "identity", title: "Identity" },
  { key: "context", title: "Context" },
  { key: "consent", title: "Consent" },
];

const SECTION_KEYS: ReadonlySet<string> = new Set(PRETTY_SECTIONS.map((s) => s.key));

type LogState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly entries: readonly DeliveryLogEntry[] }
  | { readonly status: "error"; readonly message: string };

export interface EventPayloadInspectorProps {
  readonly event: EventRecord;
  readonly sourceName: string;
  readonly sourceKind?: string | undefined;
  readonly destinationMap: ReadonlyMap<string, { readonly name: string; readonly type: string }>;
  readonly violations?: readonly TrackingViolationRecord[] | undefined;
  readonly onTraceOrder?: ((orderId: string) => void) | undefined;
  readonly onViewInSchema?: ((eventName: string) => void) | undefined;
  readonly fetchEventLog?: ((rowId: string) => Promise<readonly DeliveryLogEntry[]>) | undefined;
}

export function EventPayloadInspector({
  event,
  sourceName,
  sourceKind,
  destinationMap,
  violations,
  onTraceOrder,
  onViewInSchema,
  fetchEventLog,
}: EventPayloadInspectorProps) {
  const [view, setView] = useState<"pretty" | "raw" | "violations">("pretty");
  const [copied, setCopied] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [log, setLog] = useState<LogState>({ status: "idle" });

  const kind = inferEventKind(event);
  const displayTitle = formatDebuggerEventTitle(event);
  const orderId = extractOrderId(event.payload);
  const matchingViolations = (violations ?? []).filter((v) => v.event_id === event.event_id);
  const rawJson = JSON.stringify(event.payload, null, 2);
  const sdkCall = buildPrettySdkCall(event);

  const otherFields = Object.fromEntries(
    Object.entries(event.payload).filter(
      ([key, value]) => key !== "type" && !SECTION_KEYS.has(key) && !isEmptyValue(value),
    ),
  );
  const prettySections = [
    ...PRETTY_SECTIONS.map((s) => ({ ...s, value: event.payload[s.key] })),
    { key: "other", title: "Other fields", value: otherFields as unknown },
  ].filter((s) => !isEmptyValue(s.value));

  const handleCopy = () => {
    void navigator.clipboard?.writeText(view === "pretty" ? sdkCall : rawJson);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const toggleLog = () => {
    const next = !logOpen;
    setLogOpen(next);
    if (!next || !fetchEventLog) return;
    if (log.status === "loading") return;
    setLog({ status: "loading" });
    fetchEventLog(String(event.id)).then(
      (entries) => setLog({ status: "loaded", entries }),
      (err: unknown) =>
        setLog({
          status: "error",
          message: err instanceof Error ? err.message : "Could not load the attempt log.",
        }),
    );
  };

  return (
    <section aria-label="Event details" className="flex min-h-0 min-w-0 flex-col lg:h-full">
      <CardHeader className="shrink-0 border-b border-ds-line py-3">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 items-start gap-2.5">
            {matchingViolations.length > 0 ? (
              <AlertTriangle
                className="mt-0.5 size-4 shrink-0 text-ds-danger"
                aria-label="Tracking-plan violation"
              />
            ) : (
              <CheckCircle2
                className="mt-0.5 size-4 shrink-0 text-ds-accent"
                aria-label="Received"
              />
            )}
            <div className="min-w-0 space-y-0.5">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <CardTitle className="truncate text-sm">{displayTitle}</CardTitle>
                <Badge tone={EVENT_KIND_TONE[kind]}>{EVENT_KIND_LABEL[kind]}</Badge>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-[0.75rem]">
                <span className={matchingViolations.length > 0 ? "font-medium text-ds-danger" : "text-ds-muted"}>
                  {matchingViolations.length > 0
                    ? `${formatCount(matchingViolations.length)} ${matchingViolations.length === 1 ? "violation" : "violations"}`
                    : "No recorded violations"}
                </span>
                <span className="text-ds-dim" aria-hidden="true">·</span>
                <span className="aui-mono truncate text-[0.6875rem] text-ds-muted">{event.event_id}</span>
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onViewInSchema ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onViewInSchema(event.event_name)}
                className="gap-1.5"
              >
                <FileCode2 className="size-3.5" aria-hidden="true" />
                <span>View in Schema</span>
              </Button>
            ) : (
              <Link
                href={`/schemas?tab=catalog&event=${encodeURIComponent(event.event_name)}`}
                className="inline-flex items-center gap-1.5 rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-1.5 text-xs font-medium text-ds-foreground hover:bg-ds-subtle"
              >
                <FileCode2 className="size-3.5" aria-hidden="true" />
                <span>View in Schema</span>
              </Link>
            )}
            <CopyButton copied={copied} onCopy={handleCopy} label={view === "pretty" ? "Copy call" : "Copy JSON"} />
          </div>
        </div>

        {/* Segment-style Pretty | Raw | Violations underline tabs */}
        <div
          role="tablist"
          aria-label="Payload view"
          className="mt-3 -mb-3 flex items-center gap-5 border-t border-ds-line-soft pt-2"
        >
          {(
            [
              { id: "pretty", label: "Pretty" },
              { id: "raw", label: "Raw" },
              { id: "violations", label: "Violations", count: matchingViolations.length },
            ] as const
          ).map((tab) => {
            const active = view === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setView(tab.id)}
                className={`inline-flex cursor-pointer items-center gap-1.5 border-b-2 pb-2 text-xs font-medium transition-colors ${
                  active
                    ? "border-ds-accent text-ds-accent"
                    : "border-transparent text-ds-muted hover:text-ds-foreground"
                }`}
              >
                <span>{tab.label}</span>
                {"count" in tab && tab.count > 0 ? (
                  <Badge tone="err" className="aui-num">
                    {formatCount(tab.count)}
                  </Badge>
                ) : null}
              </button>
            );
          })}
        </div>
      </CardHeader>

      <CardContent className="min-h-0 min-w-0 flex-1 space-y-5 pt-4 lg:overflow-y-auto">
        <dl className="grid min-w-0 grid-cols-2 gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-xs sm:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4">
          <div className="min-w-0">
            <dt className="text-[0.6875rem] text-ds-muted">Source</dt>
            <dd className="mt-0.5 truncate font-medium">
              <Link
                href={`/sources/${encodeURIComponent(event.source_id)}`}
                className="text-ds-accent hover:underline"
                title={sourceKind}
              >
                {sourceName}
              </Link>
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-[0.6875rem] text-ds-muted">Consent scope</dt>
            <dd className="mt-0.5">
              <ConsentPill scope={event.consent_scope} />
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-[0.6875rem] text-ds-muted">Received</dt>
            <dd className="aui-num mt-0.5 font-medium text-ds-foreground">
              {formatDebuggerTimestamp(event.received_at)}
            </dd>
            <dd className="aui-num text-[0.6875rem] text-ds-muted">
              {formatRelativeTime(event.received_at)}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-[0.6875rem] text-ds-muted">Occurred</dt>
            <dd className="aui-num mt-0.5 font-medium text-ds-foreground">
              {formatDebuggerTimestamp(event.occurred_at)}
            </dd>
          </div>
          <div>
            <dt className="text-[0.6875rem] text-ds-muted">Consent stated in record</dt>
            <dd>{event.consent_stated === undefined ? "Unknown" : event.consent_stated ? "Yes" : "No"}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-[0.6875rem] text-ds-muted">Stored protocol</dt>
            <dd className="aui-mono break-all">{nonEmptyString(event.payload.protocol_version) ?? "Unknown"}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-[0.6875rem] text-ds-muted">Consent policy</dt>
            <dd className="aui-mono break-all">{isPlainObject(event.payload.consent)
              ? nonEmptyString(event.payload.consent.policy_revision) ?? "Unknown" : "Unknown"}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-[0.6875rem] text-ds-muted">Producer build</dt>
            <dd className="aui-mono break-all">{nonEmptyString(event.payload.build) ?? "Unknown"}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-[0.6875rem] text-ds-muted">Message routing</dt>
            <dd className="break-words">{isPlainObject(event.payload.integrations)
              ? Object.entries(event.payload.integrations).map(([key, enabled]) => key + (enabled ? " on" : " off")).join(", ") || "Defaults"
              : "Defaults"}</dd>
          </div>
        </dl>

        {orderId ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {onTraceOrder ? (
              <Button
                variant="secondary"
                size="sm"
                className="gap-1.5"
                onClick={() => onTraceOrder(orderId)}
              >
                <Receipt className="size-3.5" aria-hidden="true" />
                <span>Trace order</span>
                <span className="aui-mono text-ds-muted">{orderId}</span>
              </Button>
            ) : (
              <Link
                href={`/debugger?tab=trace&order=${encodeURIComponent(orderId)}`}
                className="inline-flex items-center gap-1.5 rounded-ds-sm border border-ds-line px-2.5 py-1 text-xs font-medium text-ds-foreground hover:bg-ds-subtle"
              >
                <Receipt className="size-3.5" aria-hidden="true" />
                <span>Trace order</span>
                <span className="aui-mono text-ds-muted">{orderId}</span>
              </Link>
            )}
          </div>
        ) : null}

        {view === "pretty" ? (
          <div className="space-y-4">
            <section className="min-w-0 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-ds-foreground">Pretty event call</h3>
                <span className="text-[0.6875rem] text-ds-muted">PII masked server-side</span>
              </div>
              <NumberedCodeBlock code={sdkCall} />
            </section>

            {prettySections.length > 0 ? (
              <div className="space-y-4">
                {prettySections.map((section) => (
                  <section key={section.key} className="min-w-0 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold text-ds-foreground">{section.title}</h3>
                      {"note" in section && section.note ? (
                        <Badge tone="neutral">{section.note}</Badge>
                      ) : null}
                    </div>
                    <KeyValueTable sectionKey={section.key} value={section.value} />
                  </section>
                ))}
              </div>
            ) : null}
          </div>
        ) : view === "raw" ? (
          <div className="min-w-0 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-ds-foreground">Raw JSON payload</h3>
              <span className="text-[0.6875rem] text-ds-muted">PII masked server-side</span>
            </div>
            <NumberedCodeBlock code={rawJson} />
          </div>
        ) : (
          <section className="min-w-0 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-ds-foreground">Tracking plan violations</h3>
              <Link href="/schemas?tab=violations" className="text-xs font-medium text-ds-accent hover:underline">
                All violations
              </Link>
            </div>
            {matchingViolations.length === 0 ? (
              <div className="flex items-center gap-2 rounded-ds-sm border border-ds-line bg-ds-subtle px-3.5 py-3 text-xs text-ds-muted">
                <CheckCircle2 className="size-4 shrink-0 text-ds-success" aria-hidden="true" />
                <span>No tracking plan violations were recorded for this event.</span>
              </div>
            ) : (
              <div className="divide-y divide-ds-line-soft rounded-ds-sm border border-ds-line">
                {matchingViolations.map((v) => (
                  <div key={String(v.id)} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="aui-mono font-medium text-ds-danger">{v.rule_code}</span>
                        <Badge tone={v.action_taken === "block" || v.action_taken === "drop" ? "err" : "warn"}>
                          {v.action_taken}
                        </Badge>
                      </div>
                      {v.sample_path ? (
                        <div className="aui-mono text-[0.6875rem] text-ds-muted">path: {v.sample_path}</div>
                      ) : null}
                    </div>
                    <span className="aui-num text-[0.6875rem] text-ds-muted">
                      {formatTimestamp(v.occurred_at)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        <section className="min-w-0 space-y-2 border-t border-ds-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-ds-foreground">
              Destination deliveries (
              <span className="aui-num">{formatCount(event.deliveries.length)}</span>)
            </h3>
            {fetchEventLog ? (
              <button
                type="button"
                onClick={toggleLog}
                aria-expanded={logOpen}
                className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-ds-accent hover:underline"
              >
                {logOpen ? (
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                )}
                {logOpen ? "Hide attempt log" : "Load attempt log"}
              </button>
            ) : null}
          </div>
          {event.deliveries.length === 0 ? (
            <p className="text-xs text-ds-muted">
              No destinations matched routing and filter criteria for this event.
            </p>
          ) : (
            <div className="divide-y divide-ds-line-soft rounded-ds-sm border border-ds-line">
              {event.deliveries.map((del, idx) => {
                const dest = destinationMap.get(del.destination_id);
                return (
                  <div
                    key={`${del.destination_id}-${idx}`}
                    className="flex min-w-0 flex-wrap items-start justify-between gap-2 px-3 py-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <Link
                        href={`/destinations/${encodeURIComponent(del.destination_id)}`}
                        className="font-medium text-ds-accent hover:underline"
                      >
                        {dest?.name ?? <span className="aui-mono">{del.destination_id}</span>}
                      </Link>
                      {dest ? (
                        <div className="text-[0.6875rem] text-ds-muted">
                          {humanizeDestinationType(dest.type)}
                        </div>
                      ) : null}
                      {del.last_error ? (
                        <p className="break-words text-[0.75rem] text-ds-danger">{del.last_error}</p>
                      ) : null}
                      <Link
                        href={`/destinations/${encodeURIComponent(del.destination_id)}?tab=tester&event=${encodeURIComponent(String(event.id))}`}
                        className="inline-flex items-center gap-1 text-[0.6875rem] font-medium text-ds-accent hover:underline"
                      >
                        <FlaskConical className="size-3" aria-hidden="true" />
                        Test in Event Tester
                      </Link>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="aui-num text-[0.6875rem] text-ds-muted">
                        {formatCount(del.attempts)} {del.attempts === 1 ? "attempt" : "attempts"}
                      </span>
                      <StatusPill status={del.status} label={
                        del.status === "delivered" ? "Accepted" : del.status === "maybe_delivered" ? "Uncertain" : undefined
                      } />
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {event.deliveries.some((delivery) => delivery.status === "delivered") && (
            <p className="text-xs text-ds-muted">Accepted means the destination accepted the request. Confirm the stored result in the destination.</p>
          )}
          {logOpen && log.status === "loaded" && log.entries.length > 30 && (
            <p className="text-xs text-ds-muted">Showing the 30 most recent attempts. Earlier attempts are outside this view.</p>
          )}
          {logOpen ? <AttemptLog state={log} destinationMap={destinationMap} /> : null}
        </section>
      </CardContent>
    </section>
  );
}

function NumberedCodeBlock({ code }: { readonly code: string }) {
  const lines = code.split("\n");
  return (
    <div className="max-w-full overflow-x-auto rounded-ds-sm border border-ds-line bg-ds-subtle">
      <table className="aui-mono w-full border-collapse text-[0.75rem] leading-relaxed">
        <tbody>
          {lines.map((line, idx) => (
            <tr key={idx}>
              <td
                aria-hidden="true"
                className="w-9 select-none border-r border-ds-line-soft px-2.5 py-0.5 text-right align-top text-[0.6875rem] text-ds-dim"
              >
                {idx + 1}
              </td>
              <td className="whitespace-pre px-3 py-0.5 text-ds-foreground">{line || " "}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CopyButton({
  copied,
  onCopy,
  label = "Copy JSON",
}: {
  readonly copied: boolean;
  readonly onCopy: () => void;
  readonly label?: string | undefined;
}) {
  return (
    <Button variant="secondary" size="sm" onClick={onCopy} className="gap-1.5">
      {copied ? (
        <Check className="size-3.5 text-ds-success" aria-hidden="true" />
      ) : (
        <Copy className="size-3.5" aria-hidden="true" />
      )}
      <span>{copied ? "Copied" : label}</span>
    </Button>
  );
}

function KeyValueTable({ sectionKey, value }: { readonly sectionKey: string; readonly value: unknown }) {
  const rows: ReadonlyArray<readonly [string, unknown]> = isPlainObject(value)
    ? Object.entries(value)
    : [[sectionKey, value]];
  return (
    <dl className="min-w-0 divide-y divide-ds-line-soft rounded-ds-sm border border-ds-line">
      {rows.map(([key, val]) => (
        <div
          key={key}
          className="grid min-w-0 gap-1 px-3 py-2 text-xs sm:grid-cols-[minmax(6rem,11rem)_minmax(0,1fr)] sm:gap-3"
        >
          <dt className="aui-mono min-w-0 break-all text-ds-muted">{key}</dt>
          <dd className="min-w-0">
            <ValueView value={val} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Chip({ children }: { readonly children: ReactNode }) {
  return (
    <span className="aui-mono inline-block max-w-full break-all rounded bg-ds-subtle px-1.5 py-0.5 text-[0.6875rem] text-ds-foreground">
      {children}
    </span>
  );
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

function ValueView({ value }: { readonly value: unknown }) {
  if (value === null || value === undefined) return <Chip>null</Chip>;
  if (typeof value === "boolean") return <Chip>{String(value)}</Chip>;
  if (typeof value === "number") {
    return <span className="aui-num text-ds-foreground">{String(value)}</span>;
  }
  if (typeof value === "string") {
    return value === "" ? (
      <span className="text-ds-dim">(empty)</span>
    ) : (
      <span className="break-words text-ds-foreground">{value}</span>
    );
  }
  if (Array.isArray(value) && value.length <= 12 && value.every(isScalar)) {
    return (
      <div className="flex min-w-0 flex-wrap gap-1">
        {value.length === 0 ? <span className="text-ds-dim">[]</span> : null}
        {value.map((item, i) => (
          <Chip key={i}>{typeof item === "string" ? item : JSON.stringify(item)}</Chip>
        ))}
      </div>
    );
  }
  return (
    <pre className="aui-mono max-w-full overflow-x-auto rounded bg-ds-subtle px-2 py-1.5 text-[0.6875rem] leading-relaxed text-ds-foreground">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function AttemptLog({
  state,
  destinationMap,
}: {
  readonly state: LogState;
  readonly destinationMap: ReadonlyMap<string, { readonly name: string; readonly type: string }>;
}) {
  if (state.status === "idle" || state.status === "loading") {
    return <p className="text-xs text-ds-muted">Loading attempt log…</p>;
  }
  if (state.status === "error") {
    return (
      <p role="alert" className="text-xs text-ds-danger">
        {state.message}
      </p>
    );
  }
  if (state.entries.length === 0) {
    return <p className="text-xs text-ds-muted">No delivery attempts recorded for this event yet.</p>;
  }
  return (
    <div className="overflow-x-auto rounded-ds-sm border border-ds-line">
      <table className="w-full min-w-[34rem] text-left text-xs">
        <thead>
          <tr className="border-b border-ds-line text-ds-muted">
            <th className="px-3 py-2 font-medium">Destination</th>
            <th className="px-3 py-2 font-medium">Outcome</th>
            <th className="px-3 py-2 text-right font-medium">HTTP</th>
            <th className="px-3 py-2 text-right font-medium">Duration</th>
            <th className="px-3 py-2 text-right font-medium">Time</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-ds-line-soft">
          {state.entries.slice(0, 30).map((entry) => {
            const destId = entry.destination_id ?? entry.destinationId ?? null;
            const httpStatus = entry.response_status ?? entry.responseStatus ?? null;
            const duration = entry.duration_ms ?? entry.durationMs ?? null;
            const createdAt = entry.created_at ?? entry.createdAt ?? null;
            const error = entry.error ?? null;
            return (
              <tr key={entry.id}>
                <td className="px-3 py-2 align-top">
                  {destId ? (
                    destinationMap.get(destId)?.name ?? <span className="aui-mono">{destId}</span>
                  ) : (
                    "-"
                  )}
                  {error ? (
                    <div className="mt-0.5 break-words text-[0.6875rem] text-ds-danger">{error}</div>
                  ) : null}
                </td>
                <td className="px-3 py-2 align-top">
                  <StatusPill status={entry.outcome} />
                </td>
                <td className="aui-num px-3 py-2 text-right align-top text-ds-foreground">
                  {httpStatus ?? "-"}
                </td>
                <td className="aui-num px-3 py-2 text-right align-top text-ds-muted">
                  {typeof duration === "number" ? `${formatCount(duration)} ms` : "-"}
                </td>
                <td className="aui-num px-3 py-2 text-right align-top text-ds-muted">
                  {formatTimestamp(createdAt)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
