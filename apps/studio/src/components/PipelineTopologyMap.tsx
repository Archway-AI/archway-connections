"use client";

import { useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowDown, ArrowUpRight, GitBranch, Inbox, Plus, Send, X } from "lucide-react";
import { Badge, Button } from "@archwayai/ui/ui";
import {
  formatCount,
  humanizeDestinationType,
  humanizeSourceKind,
  humanizeSourceName,
} from "../lib/format.ts";
import type {
  DestinationRecord,
  StudioDestinationSummary,
  StudioOverviewCounts,
  StudioSourceSummary,
} from "../lib/types.ts";

/**
 * Which sources a destination receives. `all` is the server default when `event_filter.source_ids`
 * is absent or empty. `unknown` means only the overview summary is loaded, so no edge may be drawn.
 */
export type DestinationRouting =
  | { readonly kind: "all" }
  | { readonly kind: "sources"; readonly ids: readonly string[] }
  | { readonly kind: "unknown" };

export function destinationRouting(dest: Pick<DestinationRecord, "event_filter">): DestinationRouting {
  const raw = dest.event_filter?.["source_ids"];
  if (!Array.isArray(raw) || raw.length === 0) return { kind: "all" };
  return { kind: "sources", ids: raw.filter((id): id is string => typeof id === "string") };
}

export function routingIncludesSource(routing: DestinationRouting, sourceId: string): boolean {
  if (routing.kind === "all") return true;
  if (routing.kind === "sources") return routing.ids.includes(sourceId);
  return false;
}

export function destinationRoutesSource(
  dest: Pick<DestinationRecord, "event_filter">,
  sourceId: string,
): boolean {
  return routingIncludesSource(destinationRouting(dest), sourceId);
}

interface DestinationNode {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly enabled: boolean;
  readonly testMode: boolean;
  readonly needsReauth: boolean;
  readonly paused: boolean;
  readonly breakerOpen: boolean;
  readonly delivered24h: number | null;
  readonly failed24h: number | null;
  readonly routing: DestinationRouting;
}

type Focus = { readonly kind: "source" | "destination"; readonly id: string };

export interface PipelineTopologyMapProps {
  readonly sources: readonly StudioSourceSummary[];
  readonly destinations: readonly DestinationRecord[];
  readonly destinationSummaries: readonly StudioDestinationSummary[];
  readonly counts: StudioOverviewCounts;
  readonly cdpEnabled: boolean;
  readonly dryRunMode: boolean;
  readonly canWrite: boolean;
  readonly onAddSource?: (() => void) | undefined;
  readonly onAddDestinationHref?: string | undefined;
}

// Desktop grid: sources | gutter | hub | gutter | destinations, all in fr units so SVG x-coordinates are exact percentages.
const COLUMN_FR = [10, 3, 8, 3, 10] as const;
const FR_TOTAL = COLUMN_FR.reduce((sum, fr) => sum + fr, 0);
const X_SOURCE_RIGHT = (COLUMN_FR[0] / FR_TOTAL) * 100;
const X_HUB_LEFT = ((COLUMN_FR[0] + COLUMN_FR[1]) / FR_TOTAL) * 100;
const X_HUB_RIGHT = ((COLUMN_FR[0] + COLUMN_FR[1] + COLUMN_FR[2]) / FR_TOTAL) * 100;
const X_DEST_LEFT = ((FR_TOTAL - COLUMN_FR[4]) / FR_TOTAL) * 100;
const ROW_PX = 84;
const MIN_ROWS = 3;

function rowCenterPct(index: number, count: number): number {
  return ((index + 0.5) / Math.max(count, 1)) * 100;
}

function curve(x1: number, y1: number, x2: number, y2: number): string {
  const mx = (x1 + x2) / 2;
  return `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
}

function buildDestinationNodes(
  records: readonly DestinationRecord[],
  summaries: readonly StudioDestinationSummary[],
): readonly DestinationNode[] {
  const recordById = new Map(records.map((r) => [r.id, r] as const));
  const summaryById = new Map(summaries.map((s) => [s.id, s] as const));
  const orderedIds = [
    ...summaries.map((s) => s.id),
    ...records.filter((r) => !summaryById.has(r.id)).map((r) => r.id),
  ];
  return orderedIds.map((id) => {
    const record = recordById.get(id);
    const summary = summaryById.get(id);
    return {
      id,
      name: record?.name ?? summary?.name ?? id,
      type: record?.type ?? summary?.type ?? "",
      enabled: record?.enabled ?? summary?.enabled ?? false,
      testMode: record?.test_mode ?? summary?.test_mode ?? false,
      needsReauth: record?.needs_reauth ?? summary?.needs_reauth ?? false,
      paused: Boolean(record?.paused_reason ?? summary?.paused_reason),
      breakerOpen: summary?.breaker_state === "open",
      delivered24h: summary ? summary.delivered_24h : null,
      failed24h: summary ? summary.failed_24h : null,
      routing: record ? destinationRouting(record) : { kind: "unknown" },
    };
  });
}

export function PipelineTopologyMap({
  sources,
  destinations,
  destinationSummaries,
  counts,
  cdpEnabled,
  dryRunMode,
  canWrite,
  onAddSource,
  onAddDestinationHref = "/destinations?add=1",
}: PipelineTopologyMapProps) {
  const [selected, setSelected] = useState<Focus | null>(null);
  const [hovered, setHovered] = useState<Focus | null>(null);

  const destNodes = useMemo(
    () => buildDestinationNodes(destinations, destinationSummaries),
    [destinations, destinationSummaries],
  );

  const routedSourceIdsByDest = useMemo(() => {
    const map = new Map<string, readonly string[]>();
    for (const dest of destNodes) {
      map.set(
        dest.id,
        sources.filter((src) => routingIncludesSource(dest.routing, src.id)).map((src) => src.id),
      );
    }
    return map;
  }, [destNodes, sources]);

  const destIdsBySource = useMemo(() => {
    const map = new Map<string, readonly string[]>();
    for (const src of sources) {
      map.set(
        src.id,
        destNodes.filter((dest) => routingIncludesSource(dest.routing, src.id)).map((d) => d.id),
      );
    }
    return map;
  }, [destNodes, sources]);

  const focus = hovered ?? selected;
  const lit = useMemo(() => {
    if (!focus) return null;
    if (focus.kind === "source") {
      return {
        sources: new Set([focus.id]),
        destinations: new Set(destIdsBySource.get(focus.id) ?? []),
      };
    }
    return {
      sources: new Set(routedSourceIdsByDest.get(focus.id) ?? []),
      destinations: new Set([focus.id]),
    };
  }, [focus, destIdsBySource, routedSourceIdsByDest]);

  const toggleSelect = (next: Focus) => {
    setSelected((prev) => (prev && prev.kind === next.kind && prev.id === next.id ? null : next));
  };

  const focusLabel = useMemo(() => {
    if (!focus) return null;
    if (focus.kind === "source") {
      const src = sources.find((s) => s.id === focus.id);
      if (!src) return null;
      const n = destIdsBySource.get(src.id)?.length ?? 0;
      return `${humanizeSourceName(src.name, src.kind)} routes to ${formatCount(n)} ${n === 1 ? "destination" : "destinations"}`;
    }
    const dest = destNodes.find((d) => d.id === focus.id);
    if (!dest) return null;
    if (dest.routing.kind === "unknown") return `${dest.name}: routing filter unavailable`;
    const n = routedSourceIdsByDest.get(dest.id)?.length ?? 0;
    return `${dest.name} receives ${formatCount(n)} ${n === 1 ? "source" : "sources"}`;
  }, [focus, sources, destNodes, destIdsBySource, routedSourceIdsByDest]);

  const rows = Math.max(sources.length, destNodes.length, MIN_ROWS);
  const addSourceEnabled = Boolean(onAddSource) && canWrite;

  const nodeHandlers = (node: Focus) => ({
    onMouseEnter: () => setHovered(node),
    onMouseLeave: () => setHovered(null),
    onFocus: () => setHovered(node),
    onBlur: () => setHovered(null),
  });

  const isDim = (kind: Focus["kind"], id: string) =>
    lit !== null && !(kind === "source" ? lit.sources.has(id) : lit.destinations.has(id));
  const isSelected = (kind: Focus["kind"], id: string) =>
    selected?.kind === kind && selected.id === id;

  const sourceCards = sources.map((src) => (
    <SourceNodeCard
      key={src.id}
      source={src}
      routedCount={destIdsBySource.get(src.id)?.length ?? 0}
      dim={isDim("source", src.id)}
      selected={isSelected("source", src.id)}
      onSelect={() => toggleSelect({ kind: "source", id: src.id })}
      handlers={nodeHandlers({ kind: "source", id: src.id })}
    />
  ));

  const destinationCards = destNodes.map((dest) => (
    <DestinationNodeCard
      key={dest.id}
      dest={dest}
      routedCount={routedSourceIdsByDest.get(dest.id)?.length ?? 0}
      dim={isDim("destination", dest.id)}
      selected={isSelected("destination", dest.id)}
      onSelect={() => toggleSelect({ kind: "destination", id: dest.id })}
      handlers={nodeHandlers({ kind: "destination", id: dest.id })}
    />
  ));

  const hub = (
    <HubCard counts={counts} cdpEnabled={cdpEnabled} dryRunMode={dryRunMode} dim={lit !== null && lit.sources.size === 0} />
  );

  const emptySources = (
    <div className="flex h-[4.5rem] w-full flex-col items-start justify-center gap-1 rounded-ds-md border border-dashed border-ds-line px-3 text-xs text-ds-muted">
      <span>No sources connected yet.</span>
      {addSourceEnabled ? (
        <button
          type="button"
          onClick={onAddSource}
          className="font-medium text-ds-accent hover:underline"
        >
          Add a source
        </button>
      ) : null}
    </div>
  );

  const emptyDestinations = (
    <div className="flex h-[4.5rem] w-full flex-col items-start justify-center gap-1 rounded-ds-md border border-dashed border-ds-line px-3 text-xs text-ds-muted">
      <span>No destinations connected yet.</span>
      <Link href={onAddDestinationHref} className="font-medium text-ds-accent hover:underline">
        Add a destination
      </Link>
    </div>
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-ds-muted">
          {focusLabel ? (
            <>
              <span className="size-2 shrink-0 rounded-full bg-ds-accent" aria-hidden="true" />
              <span className="min-w-0 truncate font-medium text-ds-foreground" aria-live="polite">
                {focusLabel}
              </span>
              {selected ? (
                <button
                  type="button"
                  onClick={() => setSelected(null)}
                  className="inline-flex items-center gap-1 font-medium text-ds-accent hover:underline"
                >
                  <X className="size-3" aria-hidden="true" />
                  Clear highlight
                </button>
              ) : null}
            </>
          ) : (
            <span>Hover or select a source or destination to trace its routes.</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onAddSource ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={onAddSource}
              disabled={!canWrite}
              title={canWrite ? undefined : "Read-only console role"}
              className="gap-1.5"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span>Add source</span>
            </Button>
          ) : null}
          <Link
            href={onAddDestinationHref}
            className="inline-flex h-8 items-center gap-1.5 rounded-ds-sm border border-ds-line px-3 text-xs font-medium text-ds-foreground hover:border-ds-accent hover:text-ds-accent"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            <span>Add destination</span>
          </Link>
        </div>
      </div>
      {onAddSource && !canWrite ? (
        <p className="text-[0.6875rem] text-ds-muted">Read-only console role</p>
      ) : null}

      {/* Desktop: three columns joined by SVG bezier routes. */}
      <div className="hidden min-w-0 lg:block">
        <div className="mb-2 grid text-[0.6875rem] font-medium text-ds-muted" style={{ gridTemplateColumns: COLUMN_FR.map((fr) => `minmax(0,${fr}fr)`).join(" ") }}>
          <span className="flex items-center gap-1.5">
            <Inbox className="size-3.5 text-ds-accent" aria-hidden="true" />
            Sources <span className="aui-num">({formatCount(sources.length)})</span>
          </span>
          <span />
          <span className="flex items-center justify-center gap-1.5">
            <GitBranch className="size-3.5 text-ds-accent" aria-hidden="true" />
            Consent &amp; Unify
          </span>
          <span />
          <span className="flex items-center gap-1.5">
            <Send className="size-3.5 text-ds-accent" aria-hidden="true" />
            Destinations <span className="aui-num">({formatCount(destNodes.length)})</span>
          </span>
        </div>
        <div
          className="relative grid min-w-0"
          style={{
            gridTemplateColumns: COLUMN_FR.map((fr) => `minmax(0,${fr}fr)`).join(" "),
            height: `${rows * ROW_PX}px`,
          }}
        >
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {sources.map((src, i) => {
              const on = lit?.sources.has(src.id) ?? false;
              return (
                <path
                  key={`s-${src.id}`}
                  d={curve(X_SOURCE_RIGHT, rowCenterPct(i, sources.length), X_HUB_LEFT, 50)}
                  fill="none"
                  stroke={on ? "var(--ds-accent)" : "var(--ds-line-strong)"}
                  strokeWidth={on ? 2.25 : 1.25}
                  strokeOpacity={lit && !on ? 0.2 : on ? 1 : 0.6}
                  strokeDasharray={src.disabled ? "4 4" : undefined}
                  vectorEffect="non-scaling-stroke"
                />
              );
            })}
            {destNodes.map((dest, j) => {
              if ((routedSourceIdsByDest.get(dest.id)?.length ?? 0) === 0) return null;
              const on = lit?.destinations.has(dest.id) ?? false;
              return (
                <path
                  key={`d-${dest.id}`}
                  d={curve(X_HUB_RIGHT, 50, X_DEST_LEFT, rowCenterPct(j, destNodes.length))}
                  fill="none"
                  stroke={on ? "var(--ds-accent)" : "var(--ds-line-strong)"}
                  strokeWidth={on ? 2.25 : 1.25}
                  strokeOpacity={lit && !on ? 0.2 : on ? 1 : 0.6}
                  strokeDasharray={!dest.enabled || dest.paused ? "4 4" : undefined}
                  vectorEffect="non-scaling-stroke"
                />
              );
            })}
          </svg>

          <div
            className="relative grid min-w-0"
            style={{ gridTemplateRows: `repeat(${Math.max(sources.length, 1)}, minmax(0, 1fr))` }}
          >
            {sources.length === 0 ? (
              <div className="flex items-center">{emptySources}</div>
            ) : (
              sourceCards.map((card, i) => (
                <div key={sources[i]!.id} className="flex min-w-0 items-center">
                  {card}
                </div>
              ))
            )}
          </div>
          <div />
          <div className="relative flex min-w-0 items-center">{hub}</div>
          <div />
          <div
            className="relative grid min-w-0"
            style={{ gridTemplateRows: `repeat(${Math.max(destNodes.length, 1)}, minmax(0, 1fr))` }}
          >
            {destNodes.length === 0 ? (
              <div className="flex items-center">{emptyDestinations}</div>
            ) : (
              destinationCards.map((card, j) => (
                <div key={destNodes[j]!.id} className="flex min-w-0 items-center">
                  {card}
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Mobile and tablet: stacked sections, no horizontal overflow. */}
      <div className="flex min-w-0 flex-col gap-3 lg:hidden">
        <StackHeading icon={<Inbox className="size-3.5 text-ds-accent" aria-hidden="true" />} label="Sources" count={sources.length} />
        <div className="flex min-w-0 flex-col gap-2">{sources.length === 0 ? emptySources : sourceCards}</div>
        <ArrowDown className="mx-auto size-4 text-ds-dim" aria-hidden="true" />
        {hub}
        <ArrowDown className="mx-auto size-4 text-ds-dim" aria-hidden="true" />
        <StackHeading icon={<Send className="size-3.5 text-ds-accent" aria-hidden="true" />} label="Destinations" count={destNodes.length} />
        <div className="flex min-w-0 flex-col gap-2">
          {destNodes.length === 0 ? emptyDestinations : destinationCards}
        </div>
      </div>
    </div>
  );
}

function StackHeading({
  icon,
  label,
  count,
}: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly count: number;
}) {
  return (
    <div className="flex items-center gap-1.5 text-[0.6875rem] font-medium text-ds-muted">
      {icon}
      <span>{label}</span>
      <span className="aui-num">({formatCount(count)})</span>
    </div>
  );
}

interface NodeHandlers {
  readonly onMouseEnter: () => void;
  readonly onMouseLeave: () => void;
  readonly onFocus: () => void;
  readonly onBlur: () => void;
}

function nodeFrameClass(dim: boolean, selected: boolean): string {
  return [
    "flex h-[4.5rem] w-full min-w-0 items-stretch overflow-hidden rounded-ds-md border bg-ds-card transition-[opacity,border-color] duration-150",
    selected ? "border-ds-accent ring-1 ring-ds-accent" : "border-ds-line hover:border-ds-accent",
    dim ? "opacity-40" : "opacity-100",
  ].join(" ");
}

function SourceNodeCard({
  source,
  routedCount,
  dim,
  selected,
  onSelect,
  handlers,
}: {
  readonly source: StudioSourceSummary;
  readonly routedCount: number;
  readonly dim: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly handlers: NodeHandlers;
}) {
  const name = humanizeSourceName(source.name, source.kind);
  return (
    <div className={nodeFrameClass(dim, selected)} onMouseEnter={handlers.onMouseEnter} onMouseLeave={handlers.onMouseLeave}>
      <button
        type="button"
        aria-pressed={selected}
        aria-label={`Highlight routes for source ${name}`}
        onClick={onSelect}
        onFocus={handlers.onFocus}
        onBlur={handlers.onBlur}
        className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 px-3 text-left"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={`size-2 shrink-0 rounded-full ${source.disabled ? "bg-ds-dim" : "bg-ds-success"}`}
            aria-hidden="true"
          />
          <span className="truncate text-xs font-semibold text-ds-foreground">{name}</span>
          {source.disabled ? <span className="shrink-0 text-[0.6875rem] text-ds-muted">Disabled</span> : null}
        </span>
        <span className="truncate text-[0.6875rem] text-ds-muted">{humanizeSourceKind(source.kind)}</span>
        <span className="flex min-w-0 items-center gap-2 text-[0.6875rem] text-ds-muted">
          <span>
            <span className="aui-num font-medium text-ds-foreground">{formatCount(source.events_24h)}</span> events 24h
          </span>
          <span className="text-ds-dim" aria-hidden="true">·</span>
          <span>
            <span className="aui-num">{formatCount(routedCount)}</span> routed
          </span>
        </span>
      </button>
      <Link
        href={`/sources/${encodeURIComponent(source.id)}`}
        aria-label={`Open source ${name}`}
        className="flex shrink-0 items-center border-l border-ds-line-soft px-2.5 text-ds-dim hover:bg-ds-subtle hover:text-ds-accent"
      >
        <ArrowUpRight className="size-3.5" aria-hidden="true" />
      </Link>
    </div>
  );
}

function DestinationNodeCard({
  dest,
  routedCount,
  dim,
  selected,
  onSelect,
  handlers,
}: {
  readonly dest: DestinationNode;
  readonly routedCount: number;
  readonly dim: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly handlers: NodeHandlers;
}) {
  const routingCaption =
    dest.routing.kind === "unknown"
      ? "Routing unknown"
      : dest.routing.kind === "all"
        ? "All sources"
        : routedCount === 0
          ? "No routed sources"
          : `${formatCount(routedCount)} ${routedCount === 1 ? "source" : "sources"}`;
  return (
    <div className={nodeFrameClass(dim, selected)} onMouseEnter={handlers.onMouseEnter} onMouseLeave={handlers.onMouseLeave}>
      <button
        type="button"
        aria-pressed={selected}
        aria-label={`Highlight routes for destination ${dest.name}`}
        onClick={onSelect}
        onFocus={handlers.onFocus}
        onBlur={handlers.onBlur}
        className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 px-3 text-left"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={`size-2 shrink-0 rounded-full ${
              dest.needsReauth || dest.breakerOpen
                ? "bg-ds-danger"
                : dest.paused
                  ? "bg-ds-warning"
                  : dest.enabled
                    ? "bg-ds-success"
                    : "bg-ds-dim"
            }`}
            aria-hidden="true"
          />
          <span className="truncate text-xs font-semibold text-ds-foreground">{dest.name}</span>
          <span className="flex shrink-0 items-center gap-1">
            {dest.paused ? <Badge tone="warn">Paused</Badge> : null}
            {dest.needsReauth ? <Badge tone="err">Needs reauth</Badge> : null}
            {dest.breakerOpen ? <Badge tone="err">Open</Badge> : null}
            {dest.testMode ? <Badge tone="neutral">Test mode</Badge> : null}
            {!dest.enabled ? <Badge tone="neutral">Disabled</Badge> : null}
          </span>
        </span>
        <span className="truncate text-[0.6875rem] text-ds-muted">
          {humanizeDestinationType(dest.type)} · {routingCaption}
        </span>
        <span className="flex min-w-0 items-center gap-2 text-[0.6875rem] text-ds-muted">
          <span>
            <span className="aui-num font-medium text-ds-foreground">{formatCount(dest.delivered24h)}</span> delivered
          </span>
          <span className="text-ds-dim" aria-hidden="true">·</span>
          <span>
            <span className={`aui-num ${dest.failed24h ? "text-ds-danger" : ""}`}>{formatCount(dest.failed24h)}</span> failed
          </span>
        </span>
      </button>
      <Link
        href={`/destinations/${encodeURIComponent(dest.id)}`}
        aria-label={`Open destination ${dest.name}`}
        className="flex shrink-0 items-center border-l border-ds-line-soft px-2.5 text-ds-dim hover:bg-ds-subtle hover:text-ds-accent"
      >
        <ArrowUpRight className="size-3.5" aria-hidden="true" />
      </Link>
    </div>
  );
}

function HubCard({
  counts,
  cdpEnabled,
  dryRunMode,
  dim,
}: {
  readonly counts: StudioOverviewCounts;
  readonly cdpEnabled: boolean;
  readonly dryRunMode: boolean;
  readonly dim: boolean;
}) {
  const stats: ReadonlyArray<{ readonly label: string; readonly value: string }> = [
    { label: "Events 24h", value: formatCount(counts.events_24h) },
    { label: "Active plans", value: formatCount(counts.tracking_plans_active) },
    { label: "Consent-blocked 24h", value: formatCount(counts.deliveries_blocked_consent_24h) },
    ...(cdpEnabled ? [{ label: "CDP profiles", value: formatCount(counts.cdp_profiles_total) }] : []),
  ];
  return (
    <Link
      href="/debugger"
      className={`group block w-full min-w-0 rounded-ds-lg border border-ds-accent/50 bg-ds-accent-soft p-4 transition-opacity hover:border-ds-accent ${
        dim ? "opacity-40" : "opacity-100"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2 text-xs font-semibold text-ds-foreground">
          <GitBranch className="size-4 shrink-0 text-ds-accent" aria-hidden="true" />
          <span className="truncate">Consent &amp; Unify</span>
        </span>
        <ArrowUpRight className="size-3.5 shrink-0 text-ds-dim group-hover:text-ds-accent" aria-hidden="true" />
      </div>
      {dryRunMode ? (
        <div className="mt-2">
          <Badge tone="warn">Shadow mode</Badge>
        </div>
      ) : null}
      <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2">
        {stats.map((stat) => (
          <div key={stat.label} className="min-w-0">
            <dt className="truncate text-[0.6875rem] text-ds-muted">{stat.label}</dt>
            <dd className="aui-num text-sm font-semibold text-ds-foreground">{stat.value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 text-[0.6875rem] text-ds-muted group-hover:text-ds-accent">Open Debugger</p>
    </Link>
  );
}
