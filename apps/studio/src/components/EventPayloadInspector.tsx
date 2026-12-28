"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { TriangleAlert, Check, ChevronDown, ChevronRight, Copy, FileCode2, Receipt } from "lucide-react";
import { Badge, Disclosure, SidePanel, Tabs, TabsList, TabsTrigger, Button } from "@archwayai/ui/ui";
import { SignedOut, StatusPill } from "./StatusPill.tsx";
import { ProviderMark } from "./ProviderMark.tsx";
import { toMinor } from "../../../../packages/spec/src/money.ts";
import { humanizeConsentScope, eventLabel, formatCount, formatCurrencyMinor, formatElapsed, formatTimestamp } from "../lib/format.ts";
import { brokenRuleLabel, ruleOutcomeLabel } from "../../../../packages/studio/src/model/operator-labels.ts";
import type { DeliveryLogEntry, EventRecord, TrackingViolationRecord } from "../lib/types.ts";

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
      nonEmptyString(props?.["path"]) ?? nonEmptyString(ctxPage?.["path"]) ?? urlPath ?? event.event_name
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
    return nonEmptyString(props?.["screen_name"]) ?? nonEmptyString(props?.["name"]) ?? event.event_name;
  }
  if (kind === "group") {
    return nonEmptyString(props?.["group_id"]) ?? nonEmptyString(props?.["account_id"]) ?? event.event_name;
  }
  return event.event_name;
}

export function formatDebuggerTimestamp(iso: string | null | undefined): string {
  return formatTimestamp(iso);
}

export function eventTime(iso: string) {
  const time = formatTimestamp(iso);
  return /^\d+:\d+$/.test(time) ? `today at ${time}` : time;
}

export function customerName(payload: Record<string, unknown>) {
  const traits = isPlainObject(payload["traits"]) ? payload["traits"] : {};
  return nonEmptyString(traits["name"]) ?? [traits["first_name"], traits["last_name"]].map(nonEmptyString).filter(Boolean).join(" ");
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
  readonly onClose?: (() => void) | undefined;
  readonly destinationMap: ReadonlyMap<string, { readonly name: string; readonly type: string; readonly needsReauth?: boolean }>;
  readonly rulesState?: "loading" | "failed" | "limited" | "ready";
  readonly violations?: readonly TrackingViolationRecord[] | undefined;
  readonly onTraceOrder?: ((orderId: string) => void) | undefined;
  readonly onViewInSchema?: ((eventName: string) => void) | undefined;
  readonly fetchEventLog?: ((rowId: string) => Promise<readonly DeliveryLogEntry[]>) | undefined;
}

export function EventPayloadInspector({
  event,
  sourceName,
  sourceKind,
  onClose,
  destinationMap,
  violations,
  rulesState,
  onTraceOrder,
  onViewInSchema,
  fetchEventLog,
}: EventPayloadInspectorProps) {
  const [view, setView] = useState<"pretty" | "raw">("pretty");
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [log, setLog] = useState<LogState>({ status: "idle" });

  const kind = inferEventKind(event);
  const displayTitle = formatDebuggerEventTitle(event);
  const orderId = extractOrderId(event.payload);
  const subtitle = orderId ? `Order ${orderId}, ${eventTime(event.received_at)}` : eventTime(event.received_at);
  const properties = isPlainObject(event.payload["properties"]) ? event.payload["properties"] : {};
  const traits = isPlainObject(event.payload["traits"]) ? event.payload["traits"] : {};
  const customer = customerName(event.payload) || nonEmptyString(traits["email"]) || "Not known";
  const currency = nonEmptyString(properties["currency"]);
  const rawMinor = properties["order_total_minor"] ?? properties["total_cents"] ?? properties["value_minor"];
  const rawValue = properties["value"];
  const minor = typeof rawMinor === "number" ? rawMinor : currency && typeof rawValue === "number" ? toMinor(rawValue, currency) : null;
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

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyError(false);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
      setCopyError(true);
    }
  };

  const toggleLog = (retry = false) => {
    const next = retry || !logOpen;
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

  const failedDestination = event.deliveries.find(delivery => destinationMap.get(delivery.destination_id)?.needsReauth) ?? event.deliveries.find((delivery) =>
    ["dead", "failed", "dropped"].includes(delivery.status) && destinationMap.has(delivery.destination_id));
  const review = failedDestination && destinationMap.get(failedDestination.destination_id)?.needsReauth;
  const actions = (
    <div className="grid min-w-0 gap-1">
      <div className="flex flex-wrap items-center gap-2">
        {failedDestination && review && (
          <Link className="inline-flex rounded-ds-sm bg-ds-brand px-3 py-1.5 text-sm text-ds-on-brand"
            href={`/destinations/${encodeURIComponent(failedDestination.destination_id)}?tab=settings`} title={destinationMap.get(failedDestination.destination_id)?.name}>Review connection</Link>
        )}
        {review ? null : orderId && onTraceOrder ? (
          <Button variant="secondary" size="sm" onClick={() => onTraceOrder(orderId)}>
            <Receipt className="size-3.5" aria-hidden="true" />
            Follow order
          </Button>
        ) : orderId ? (
          <Link className="inline-flex rounded-ds-sm border border-ds-line px-3 py-1.5 text-sm hover:bg-ds-hover"
            href={`/debugger?tab=trace&order=${encodeURIComponent(orderId)}`}>Follow order</Link>
        ) : failedDestination ? (
          <Link className="inline-flex rounded-ds-sm border border-ds-line bg-ds-card px-3 py-1.5 text-sm hover:bg-ds-hover"
            href={`/destinations/${encodeURIComponent(failedDestination.destination_id)}?tab=delivery`}>Open destination</Link>
        ) : null}
        <Button variant="secondary" size="sm" onClick={() => void handleCopy(rawJson)}>
          {copied ? "Copied" : "Copy event"}
        </Button>
      </div>
      {copyError && <p role="alert" className="text-sm">Could not copy. Select the event under For developers.</p>}
    </div>
  );
  const technicalDetails = (
    <div className="grid min-w-0 gap-3 break-all">
      <p>Event ID {event.event_id}</p>
      <p>Source ID {event.source_id}</p>
      <p>Consent stated in record {event.consent_stated === undefined ? "Not known" : event.consent_stated ? "Yes" : "No"}</p>
      <p>Stored protocol {nonEmptyString(event.payload.protocol_version) ?? "Not known"}</p>
      <p>Consent policy {isPlainObject(event.payload.consent) ? nonEmptyString(event.payload.consent.policy_revision) ?? "Not known" : "Not known"}</p>
      <p>Producer build {nonEmptyString(event.payload.build) ?? "Not known"}</p>
      <p>Message routing {isPlainObject(event.payload.integrations)
        ? Object.entries(event.payload.integrations).map(([key, enabled]) => key + (enabled ? " on" : " off")).join(", ") || "Defaults"
        : "Defaults"}</p>
      {sourceKind && <p>Source kind {sourceKind}</p>}
      <p>Received {formatDebuggerTimestamp(event.received_at)} · Occurred {formatDebuggerTimestamp(event.occurred_at)}</p>
      {event.deliveries.map((delivery, index) => (
        <p key={`${delivery.destination_id}-${index}`}>
          {destinationMap.get(delivery.destination_id)?.name ?? "Unknown destination"} · {formatCount(delivery.attempts)} attempts
          {" · "}<Link className="underline" href={`/destinations/${encodeURIComponent(delivery.destination_id)}?tab=tester&event=${encodeURIComponent(String(event.id))}`}>Send a test like this</Link>
        </p>
      ))}
      {matchingViolations.length > 0 && <ul>
        {matchingViolations.map((violation) => <li key={violation.id}>{violation.rule_code}{violation.sample_path ? ` · ${violation.sample_path}` : ""}</li>)}
      </ul>}
  {fetchEventLog ? (
    <button
      type="button"
      onClick={() => toggleLog()}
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

  {logOpen && <AttemptLog state={log} destinationMap={destinationMap} />}

      {event.deliveries
        .filter((d) => !destinationMap.has(d.destination_id))
        .map((d) => (
          <p key={d.destination_id}>Destination ID {d.destination_id}</p>
        ))}
      <p>
        {EVENT_KIND_LABEL[kind]} · {displayTitle}
      </p>
      <div className="flex flex-wrap gap-2">
        {" "}
        {onViewInSchema ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onViewInSchema(event.event_name)}
            className="gap-1.5"
          >
            <FileCode2 className="size-3.5" aria-hidden="true" />
            <span>Event rules</span>
          </Button>
        ) : (
          <Link
            href={`/schemas?tab=catalog&event=${encodeURIComponent(event.event_name)}`}
            className="inline-flex items-center gap-1.5 rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-1.5 text-xs font-medium text-ds-foreground hover:bg-ds-subtle"
          >
            <FileCode2 className="size-3.5" aria-hidden="true" />
            <span>Event rules</span>
          </Link>
        )}
        <CopyButton
          copied={copied}
          onCopy={() => void handleCopy(view === "pretty" ? sdkCall : rawJson)}
          label={view === "pretty" ? "Copy call" : "Copy JSON"}
        />
      </div>
      <Tabs value={view} onValueChange={(v) => setView(v as typeof view)}>
        <TabsList variant="page">
          <TabsTrigger value="pretty">Formatted</TabsTrigger>
          <TabsTrigger value="raw">Raw</TabsTrigger>
        </TabsList>
      </Tabs>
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
      ) : (
        <div className="min-w-0 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-ds-foreground">Raw JSON payload</h3>
            <span className="text-[0.6875rem] text-ds-muted">PII masked server-side</span>
          </div>
          <NumberedCodeBlock code={rawJson} />
        </div>
      )}
    </div>
  );
  const deliverySection = (
    <section>
      <h3 className="mb-4 flex justify-between text-sm font-semibold max-sm:font-normal max-sm:text-xs max-sm:text-ds-muted max-sm:rounded-t-ds-sm max-sm:border max-sm:border-ds-line max-sm:px-4 max-sm:py-2 max-sm:mb-0"><span>Where it went</span><span className="sm:hidden">Result</span></h3>
      {event.deliveries.length === 0 ? (
        <p className="text-xs text-ds-muted">
          No destinations matched routing and filter criteria for this event.
        </p>
      ) : (
        <div className="divide-y divide-ds-line-soft rounded-ds-sm border border-ds-line max-sm:rounded-t-none max-sm:border-t-0">
          {event.deliveries.map((del, idx) => {
            const dest = destinationMap.get(del.destination_id);
            return (
              <div key={`${del.destination_id}-${idx}`}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-3">
                <div className="min-w-0 flex-1">
                  <Link href={`/destinations/${encodeURIComponent(del.destination_id)}`}
                    className="flex min-w-0 items-center gap-2 font-medium hover:underline">
                    {dest && <ProviderMark kind={dest.type} />}
                    <span className="wrap-anywhere" title={dest?.name}>{dest?.name ?? "Unknown destination"}</span>
                  </Link>
                  {del.last_error && <p className="mt-1 wrap-break-word text-xs text-ds-muted sm:text-ds-danger">{del.last_error}</p>}
                </div>
                {del.status === "blocked_consent" ? <Badge tone="idle">No consent</Badge> :
                  <StatusPill quiet status={del.status} label={deliveryLabel(del.status)} />}
                {dest?.needsReauth && <span className="sm:[&_[data-slot=badge]]:text-ds-danger!"><SignedOut /></span>}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
  const deliveryNotes = (
    <>
      {event.deliveries.some(d => d.status === "delivered") && <p className="text-[13px] text-ds-muted">
        Accepted means the destination accepted the request. Confirm the stored result in the destination.
      </p>}
      {logOpen && log.status === "loaded" && log.entries.length > 30 &&
        <p>Showing the 30 most recent attempts. Earlier attempts are outside this view.</p>}
      {log.status === "error" && <div role="alert" className="grid gap-2">
        <p>{log.message}</p>
        <Button variant="secondary" size="sm" className="justify-self-start" onClick={() => {
          toggleLog(true);
        }}>Try again</Button>
      </div>}
    </>
  );
  const content = (
    <section aria-label="Event details" className="flex min-h-0 min-w-0 flex-col">
      <div className="min-w-0 space-y-5 text-sm">
        {!onClose && orderId && <p className="text-[13px] text-ds-muted">{subtitle}</p>}
        <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-4 gap-y-3 max-sm:px-4 max-sm:text-[13px] [&_dt]:text-[13px]">
          <dt className="text-ds-muted">Customer</dt>
          <dd className="break-all text-right">{customer}</dd>
          <dt className="text-ds-muted">Total</dt>
          <dd className="text-right">{currency && /^[A-Z]{3}$/i.test(currency) ? formatCurrencyMinor(minor, currency) : "—"}</dd>
          <dt className="text-ds-muted">Came from</dt>
          <dd className="min-w-0 text-right">
            <Link href={`/sources/${encodeURIComponent(event.source_id)}`}
              className="block wrap-anywhere hover:underline" title={sourceName}>{sourceName}</Link>
          </dd>
          <dt className="text-ds-muted">Consent</dt>
          <dd className="text-right">{humanizeConsentScope(event.consent_scope)}</dd>
        </dl>

        {!onViewInSchema && deliverySection}
        {(rulesState || matchingViolations.length > 0) && (
          <section className="min-w-0 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium">Broken rules</h3>
              <Link
                href="/schemas?tab=violations"
                className="px-2 py-1.5 text-[13px] font-medium text-ds-muted hover:underline"
              >
                Open event rules
              </Link>
            </div>
            {matchingViolations.length === 0 ? (
              <p className="text-[13px] text-ds-muted">
                {rulesState === "loading" ? "Checking rules…" : rulesState === "failed" ? "Rules unavailable" :
                  rulesState === "limited" ? "No match in the latest 100 broken rules" : "No broken rules"}
              </p>
            ) : <div className="divide-y divide-ds-line-soft rounded-ds-sm border border-ds-line">
              {matchingViolations.map((v) => (
                <div
                  key={String(v.id)}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{brokenRuleLabel(v.rule_code)}</span>
                      <Badge tone={v.action_taken === "block" || v.action_taken === "drop" ? "err" : "warn"}>
                        {ruleOutcomeLabel(v.action_taken)}
                      </Badge>
                    </div>
                  </div>
                  <span className="aui-num text-[0.6875rem] text-ds-muted">
                    {formatTimestamp(v.occurred_at)}
                  </span>
                </div>
              ))}
            </div>}
          </section>
        )}
        {review && orderId && onTraceOrder && (
          <Button variant="ghost" size="sm" onClick={() => onTraceOrder(orderId)}>Follow order</Button>
        )}
        {onViewInSchema && (
          <Link href={`/debugger?source=${encodeURIComponent(event.source_id)}&event_id=${encodeURIComponent(event.event_id)}`}>
            Open in Activity
          </Link>
        )}
        {onViewInSchema ? technicalDetails : <Disclosure className="sm:[&_summary]:text-sm!" summary="For developers">{technicalDetails}</Disclosure>}
        {!onViewInSchema && deliveryNotes}
        {!onClose && actions}
      </div>
    </section>
  );

  if (onViewInSchema) return (
    <aside className="grid min-w-0 gap-3 p-4 text-sm">
      <h3 className="-mx-4 border-b border-ds-line px-4 pb-3 font-medium">{eventLabel(event.event_name)}</h3>
      <dl className="grid grid-cols-[auto_1fr] gap-3 text-[13px]">
        <dt className="text-ds-muted">Source</dt><dd className="text-right">{sourceName}</dd>
        <dt className="text-ds-muted">Received</dt><dd className="text-right">{formatTimestamp(event.received_at)}</dd>
        <dt className="text-ds-muted">Consent</dt><dd className="text-right">{humanizeConsentScope(event.consent_scope)}</dd>
      </dl>
      {event.deliveries.length > 0 && deliverySection}
      {deliveryNotes}
      {matchingViolations.map(issue => <p key={issue.id} className="flex items-center gap-2 font-medium rounded-ds-sm border border-ds-line bg-ds-subtle p-3"><TriangleAlert aria-hidden className="size-4 text-ds-warning" />{brokenRuleLabel(issue.rule_code).replace("A required field is missing", "A required value is missing")}</p>)}
      <Link className="rounded-ds-sm border border-ds-line px-3 py-1.5 text-center text-[13px] font-medium" href={`/schemas?rule=${encodeURIComponent(event.event_name)}`}>Open event rules</Link>
      <Disclosure summary="For developers">{content}</Disclosure>
    </aside>
  );
  return onClose ? (
    <SidePanel title={eventLabel(event.event_name)} subtitle={subtitle} recordKey={String(event.id)} onClose={onClose} footer={actions}>
      {content}
    </SidePanel>
  ) : content;
}

function deliveryLabel(status: string): string | undefined {
  if (status === "pending") return "Waiting";
  if (status === "blocked_consent") return "No consent";
  if (status === "delivered") return "Accepted";
  if (status === "maybe_delivered") return "Uncertain";
  if (status === "dead" || status === "failed" || status === "dropped") return "Failed";
  return undefined;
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
  readonly destinationMap: ReadonlyMap<string, { readonly name: string; readonly type: string; readonly needsReauth?: boolean }>;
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
                  {destId
                    ? (destinationMap.get(destId)?.name ?? <span className="aui-mono">{destId}</span>)
                    : "-"}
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
                  {formatElapsed(duration)}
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
