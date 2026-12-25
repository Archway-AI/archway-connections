"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FlaskConical,
  Receipt,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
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

export type EventKind = "track" | "identify" | "page" | "order";

export const EVENT_KIND_LABEL: Readonly<Record<EventKind, string>> = {
  track: "Track",
  identify: "Identify",
  page: "Page",
  order: "Order",
};

const EVENT_KIND_TONE: Readonly<Record<EventKind, BadgeTone>> = {
  track: "neutral",
  identify: "accent",
  page: "neutral",
  order: "ok",
};

const ORDER_EVENT_NAMES: ReadonlySet<string> = new Set([
  "purchase",
  "purchase_observed",
  "refund",
  "checkout_started",
]);

export function inferEventKind(event: Pick<EventRecord, "event_name" | "payload">): EventKind {
  const name = event.event_name.toLowerCase();
  if (ORDER_EVENT_NAMES.has(name) || name.startsWith("order_")) return "order";
  const type = event.payload["type"];
  if (type === "identify") return "identify";
  if (type === "page" || type === "screen") return "page";
  return "track";
}

export function extractOrderId(payload: Record<string, unknown>): string | null {
  const props = payload["properties"];
  if (!isPlainObject(props)) return null;
  const raw = props["order_id"];
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainObject(value)) return Object.keys(value).length === 0;
  return false;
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
  readonly fetchEventLog?: ((eventId: string) => Promise<readonly DeliveryLogEntry[]>) | undefined;
}

export function EventPayloadInspector({
  event,
  sourceName,
  sourceKind,
  destinationMap,
  violations,
  onTraceOrder,
  fetchEventLog,
}: EventPayloadInspectorProps) {
  const [view, setView] = useState<"pretty" | "raw">("pretty");
  const [copied, setCopied] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [log, setLog] = useState<LogState>({ status: "idle" });

  const kind = inferEventKind(event);
  const orderId = extractOrderId(event.payload);
  const matchingViolations = (violations ?? []).filter((v) => v.event_id === event.event_id);
  const ruleCodes = [...new Set(matchingViolations.map((v) => v.rule_code))];
  const rawJson = JSON.stringify(event.payload, null, 2);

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
    void navigator.clipboard?.writeText(rawJson);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const toggleLog = () => {
    const next = !logOpen;
    setLogOpen(next);
    if (!next || !fetchEventLog) return;
    if (log.status === "loading" || log.status === "loaded") return;
    setLog({ status: "loading" });
    fetchEventLog(event.event_id).then(
      (entries) => setLog({ status: "loaded", entries }),
      (err: unknown) =>
        setLog({
          status: "error",
          message: err instanceof Error ? err.message : "Could not load the attempt log.",
        }),
    );
  };

  return (
    <Card className="min-w-0 overflow-hidden">
      <CardHeader className="border-b border-ds-line py-3">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <CardTitle className="truncate text-sm">{event.event_name}</CardTitle>
              <Badge tone={EVENT_KIND_TONE[kind]}>{EVENT_KIND_LABEL[kind]}</Badge>
            </div>
            <p className="aui-mono truncate text-[0.75rem] text-ds-muted">{event.event_id}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Payload view"
              className="inline-flex rounded-ds-sm border border-ds-line bg-ds-subtle p-0.5"
            >
              {(["pretty", "raw"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={view === mode}
                  onClick={() => setView(mode)}
                  className={`cursor-pointer rounded-ds-sm px-2.5 py-1 text-xs font-medium transition-colors ${
                    view === mode
                      ? "bg-ds-card text-ds-foreground shadow-sm"
                      : "text-ds-muted hover:text-ds-foreground"
                  }`}
                >
                  {mode === "pretty" ? "Pretty" : "Raw"}
                </button>
              ))}
            </div>
            <CopyButton copied={copied} onCopy={handleCopy} />
          </div>
        </div>
      </CardHeader>

      <CardContent className="max-h-[38rem] min-w-0 space-y-5 overflow-y-auto pt-4">
        <dl className="grid min-w-0 grid-cols-2 gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-xs sm:grid-cols-4">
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
              {formatTimestamp(event.received_at)}
            </dd>
            <dd className="aui-num text-[0.6875rem] text-ds-muted">
              {formatRelativeTime(event.received_at)}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-[0.6875rem] text-ds-muted">Occurred</dt>
            <dd className="aui-num mt-0.5 font-medium text-ds-foreground">
              {formatTimestamp(event.occurred_at)}
            </dd>
          </div>
        </dl>

        {orderId || matchingViolations.length > 0 ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {orderId ? (
              onTraceOrder ? (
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
              )
            ) : null}
            {matchingViolations.length > 0 ? (
              <Link
                href="/schemas?tab=violations"
                className="inline-flex min-w-0 flex-wrap items-center gap-1.5 rounded-ds-sm border border-ds-line bg-ds-danger-soft px-2.5 py-1 text-xs text-ds-danger hover:underline"
              >
                <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="font-medium">
                  <span className="aui-num">{formatCount(matchingViolations.length)}</span>{" "}
                  {matchingViolations.length === 1 ? "tracking-plan violation" : "tracking-plan violations"}
                </span>
                {ruleCodes.map((code) => (
                  <span key={code} className="aui-mono text-[0.6875rem] text-ds-danger">
                    {code}
                  </span>
                ))}
              </Link>
            ) : null}
          </div>
        ) : null}

        {view === "pretty" ? (
          <div className="space-y-4">
            {prettySections.length === 0 ? (
              <p className="text-xs text-ds-muted">This event payload has no fields.</p>
            ) : (
              prettySections.map((section) => (
                <section key={section.key} className="min-w-0 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-ds-foreground">{section.title}</h3>
                    {"note" in section && section.note ? (
                      <Badge tone="neutral">{section.note}</Badge>
                    ) : null}
                  </div>
                  <KeyValueTable sectionKey={section.key} value={section.value} />
                </section>
              ))
            )}
          </div>
        ) : (
          <div className="min-w-0 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-ds-foreground">Masked event payload</h3>
              <span className="text-[0.6875rem] text-ds-muted">PII masked server-side</span>
            </div>
            <pre className="aui-mono max-w-full overflow-x-auto rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-[0.75rem] leading-relaxed text-ds-foreground">
              {rawJson}
            </pre>
          </div>
        )}

        <section className="min-w-0 space-y-2">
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
                        href={`/destinations/${encodeURIComponent(del.destination_id)}?tab=tester&event=${encodeURIComponent(event.event_id)}`}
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
                      <StatusPill status={del.status} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {logOpen ? <AttemptLog state={log} destinationMap={destinationMap} /> : null}
        </section>
      </CardContent>
    </Card>
  );
}

function CopyButton({ copied, onCopy }: { readonly copied: boolean; readonly onCopy: () => void }) {
  return (
    <Button variant="secondary" size="sm" onClick={onCopy} className="gap-1.5">
      {copied ? (
        <Check className="size-3.5 text-ds-success" aria-hidden="true" />
      ) : (
        <Copy className="size-3.5" aria-hidden="true" />
      )}
      <span>{copied ? "Copied" : "Copy JSON"}</span>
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
          {state.entries.map((entry) => {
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
