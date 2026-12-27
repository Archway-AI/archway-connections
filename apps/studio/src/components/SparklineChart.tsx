"use client";

import { useId, useMemo, useState } from "react";
import { formatCount } from "../lib/format.ts";

export interface SparklinePoint {
  readonly label: string;
  readonly value: number;
  readonly secondaryValue?: number | undefined;
}

const CHART_WIDTH = 960;
const CHART_HEIGHT = 176;
const PAD_LEFT = 46;
const PAD_RIGHT = 16;
const PAD_TOP = 16;
const PAD_BOTTOM = 26;
const PLOT_W = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_H = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;

function formatRelativeHourTick(index: number, total: number): string {
  const hoursAgo = Math.max(0, total - 1 - index);
  if (hoursAgo === 0) return "Now";
  return `${hoursAgo}h ago`;
}

function formatTooltipHour(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return `${new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: "UTC",
    }).format(new Date(ms))} UTC`;
  } catch {
    return iso;
  }
}

function safeMetric(v: number | undefined): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0;
}

function niceAxisMax(rawMax: number): number {
  if (rawMax <= 0) return 10;
  if (rawMax <= 5) return 5;
  if (rawMax <= 10) return 10;
  const magnitude = 10 ** Math.floor(Math.log10(rawMax));
  const normalized = rawMax / magnitude;
  const step = normalized <= 1.2 ? 1.2 : normalized <= 2 ? 2 : normalized <= 3 ? 3 : normalized <= 5 ? 5 : 10;
  return Math.ceil(step * magnitude);
}

/**
 * Compact inline 24h trend sparkline for funnel KPI cards and table rows.
 * Uses Archway New v3 semantic stroke tokens only (`--ds-accent` or `--ds-danger`).
 */
export function MiniSparkline({
  values,
  tone = "accent",
  label = "24-hour trend",
  className = "h-5 w-24",
}: {
  readonly values: readonly number[];
  readonly tone?: "accent" | "danger" | "muted" | undefined;
  readonly label?: string | undefined;
  readonly className?: string | undefined;
}) {
  const points = useMemo(() => {
    if (values.length === 0) return "";
    const cleaned = values.map((v) => safeMetric(v));
    const max = Math.max(...cleaned, 1);
    const w = 96;
    const h = 20;
    const padY = 2;
    const step = cleaned.length > 1 ? w / (cleaned.length - 1) : 0;
    return cleaned
      .map((v, i) => {
        const x = cleaned.length === 1 ? w / 2 : i * step;
        const y = h - padY - (v / max) * (h - padY * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  }, [values]);

  if (values.length === 0) {
    return <span className="text-[0.6875rem] text-ds-muted">-</span>;
  }

  const stroke =
    tone === "danger"
      ? "var(--ds-danger)"
      : tone === "muted"
        ? "var(--ds-muted)"
        : "var(--ds-accent)";

  return (
    <svg
      viewBox="0 0 96 20"
      role="img"
      aria-label={label}
      className={`shrink-0 overflow-visible ${className}`}
    >
      <line
        x1={0}
        y1={19}
        x2={96}
        y2={19}
        stroke="var(--ds-line)"
        strokeWidth={1}
        vectorEffect="non-scaling-stroke"
      />
      <polyline
        fill="none"
        stroke={stroke}
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        points={points}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/**
 * Full-width 24-hour Archway New v3 time-series sparkline chart with Y-axis ticks, relative
 * hour ticks (`20h ago`, `14h ago`, `8h ago`, `2h ago`), primary Deep Teal series, optional
 * secondary failure series, and keyboard/hover bucket readout.
 */
export function SparklineChart({
  data,
  primaryLabel,
  secondaryLabel,
  emptyText = "No hourly telemetry recorded in the last 24 hours.",
}: {
  readonly data: readonly SparklinePoint[] | null;
  readonly primaryLabel: string;
  readonly secondaryLabel?: string | undefined;
  readonly emptyText?: string | undefined;
}) {
  const gradId = useId();
  const [activeIdx, setActiveIdx] = useState<number | null>(null);

  const computed = useMemo(() => {
    if (!data || data.length === 0) return null;
    let rawMax = 0;
    let totalPrimary = 0;
    let totalSecondary = 0;
    for (const pt of data) {
      const pv = safeMetric(pt.value);
      totalPrimary += pv;
      if (pv > rawMax) rawMax = pv;
      if (pt.secondaryValue !== undefined) {
        const sv = safeMetric(pt.secondaryValue);
        totalSecondary += sv;
        if (sv > rawMax) rawMax = sv;
      }
    }
    const axisMax = niceAxisMax(rawMax);
    const step = data.length > 1 ? PLOT_W / (data.length - 1) : 0;

    const coords = data.map((pt, i) => {
      const pv = safeMetric(pt.value);
      const x = PAD_LEFT + (data.length === 1 ? PLOT_W / 2 : i * step);
      const y = PAD_TOP + PLOT_H - (pv / axisMax) * PLOT_H;
      const y2 =
        pt.secondaryValue !== undefined
          ? PAD_TOP + PLOT_H - (safeMetric(pt.secondaryValue) / axisMax) * PLOT_H
          : null;
      return { x, y, y2, pt: { ...pt, value: pv, secondaryValue: pt.secondaryValue !== undefined ? safeMetric(pt.secondaryValue) : undefined }, i };
    });

    const primaryPolyline = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
    const firstX = coords[0]!.x.toFixed(1);
    const lastX = coords[coords.length - 1]!.x.toFixed(1);
    const baseY = (PAD_TOP + PLOT_H).toFixed(1);
    const areaPath = `M ${firstX},${baseY} L ${coords
      .map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`)
      .join(" L ")} L ${lastX},${baseY} Z`;

    const hasSecondary = Boolean(secondaryLabel) && data.some((d) => d.secondaryValue !== undefined);
    const secondaryPolyline = hasSecondary
      ? coords.map((c) => `${c.x.toFixed(1)},${(c.y2 ?? PAD_TOP + PLOT_H).toFixed(1)}`).join(" ")
      : "";

    const xTickIndices =
      data.length >= 24
        ? [3, 9, 15, 21]
        : data.length >= 4
          ? [0, Math.floor(data.length / 3), Math.floor((2 * data.length) / 3), data.length - 1]
          : data.map((_, i) => i);

    return {
      axisMax,
      totalPrimary,
      totalSecondary,
      coords,
      primaryPolyline,
      areaPath,
      hasSecondary,
      secondaryPolyline,
      xTickIndices,
      step,
    };
  }, [data, secondaryLabel]);

  if (data === null) {
    return (
      <div
        aria-label="Loading 24-hour chart"
        className="h-40 w-full rounded-ds-sm border border-ds-line bg-ds-subtle/50"
      />
    );
  }

  if (!computed || (computed.totalPrimary === 0 && computed.totalSecondary === 0)) {
    return <p className="py-6 text-xs text-ds-muted">{emptyText}</p>;
  }

  const hovered = activeIdx !== null ? computed.coords[activeIdx] ?? null : null;

  return (
    <div className="min-w-0 space-y-2">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5 text-ds-foreground">
            <span className="size-2 rounded-full bg-ds-accent" aria-hidden="true" />
            <span>{primaryLabel}</span>
            <strong className="aui-num font-semibold">{formatCount(computed.totalPrimary)}</strong>
          </span>
          {computed.hasSecondary && secondaryLabel ? (
            <span className="inline-flex items-center gap-1.5 text-ds-muted">
              <span className="size-2 rounded-full bg-ds-danger" aria-hidden="true" />
              <span>{secondaryLabel}</span>
              <strong className="aui-num font-semibold text-ds-foreground">
                {formatCount(computed.totalSecondary)}
              </strong>
            </span>
          ) : null}
        </div>
        <div className="aui-num text-[0.6875rem] text-ds-muted" aria-live="polite">
          {hovered ? (
            <span>
              {formatTooltipHour(hovered.pt.label)} ·{" "}
              <strong className="font-semibold text-ds-foreground">
                {formatCount(hovered.pt.value)}
              </strong>{" "}
              {primaryLabel.toLowerCase()}
              {computed.hasSecondary && secondaryLabel && hovered.pt.secondaryValue !== undefined ? (
                <>
                  {" "}
                  ·{" "}
                  <strong className="font-semibold text-ds-danger">
                    {formatCount(hovered.pt.secondaryValue)}
                  </strong>{" "}
                  {secondaryLabel.toLowerCase()}
                </>
              ) : null}
            </span>
          ) : (
            <span>Last 24 hours (hourly UTC buckets)</span>
          )}
        </div>
      </div>

      <div className="w-full overflow-hidden">
        <svg
          viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
          role="img"
          aria-label={`${primaryLabel} over the last 24 hours`}
          className="h-44 w-full select-none"
          onMouseLeave={() => setActiveIdx(null)}
        >
          <defs>
            <linearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor="var(--ds-accent)" stopOpacity={0.2} />
              <stop offset="100%" stopColor="var(--ds-accent)" stopOpacity={0.01} />
            </linearGradient>
          </defs>

          {/* Horizontal Y gridlines & labels */}
          {[0, 0.5, 1].map((ratio) => {
            const y = PAD_TOP + PLOT_H * (1 - ratio);
            const tickVal = Math.round(computed.axisMax * ratio);
            return (
              <g key={ratio}>
                <line
                  x1={PAD_LEFT}
                  y1={y}
                  x2={CHART_WIDTH - PAD_RIGHT}
                  y2={y}
                  stroke="var(--ds-line)"
                  strokeWidth={1}
                  strokeDasharray={ratio === 0 ? undefined : "2 3"}
                />
                <text
                  x={PAD_LEFT - 8}
                  y={y + 4}
                  textAnchor="end"
                  fill="var(--ds-muted)"
                  fontSize="11"
                  style={{ fontVariantNumeric: "tabular-nums" }}
                >
                  {formatCount(tickVal)}
                </text>
              </g>
            );
          })}

          {/* Primary area + line */}
          <path d={computed.areaPath} fill={`url(#${gradId})`} />
          <polyline
            fill="none"
            stroke="var(--ds-accent)"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            points={computed.primaryPolyline}
          />

          {/* Secondary failure line */}
          {computed.hasSecondary ? (
            <polyline
              fill="none"
              stroke="var(--ds-danger)"
              strokeWidth={1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
              points={computed.secondaryPolyline}
            />
          ) : null}

          {/* Active hover hairline and marker */}
          {hovered ? (
            <g>
              <line
                x1={hovered.x}
                y1={PAD_TOP}
                x2={hovered.x}
                y2={PAD_TOP + PLOT_H}
                stroke="var(--ds-line)"
                strokeWidth={1}
              />
              <circle
                cx={hovered.x}
                cy={hovered.y}
                r={3.5}
                fill="var(--ds-accent)"
                stroke="var(--ds-card)"
                strokeWidth={1.5}
              />
              {computed.hasSecondary && hovered.y2 !== null ? (
                <circle
                  cx={hovered.x}
                  cy={hovered.y2}
                  r={3}
                  fill="var(--ds-danger)"
                  stroke="var(--ds-card)"
                  strokeWidth={1.5}
                />
              ) : null}
            </g>
          ) : null}

          {/* X-axis relative hour ticks */}
          {computed.xTickIndices.map((idx) => {
            const coord = computed.coords[idx];
            if (!coord) return null;
            return (
              <text
                key={idx}
                x={coord.x}
                y={CHART_HEIGHT - 6}
                textAnchor="middle"
                fill="var(--ds-muted)"
                fontSize="11"
                style={{ fontVariantNumeric: "tabular-nums" }}
              >
                {formatRelativeHourTick(idx, data.length)}
              </text>
            );
          })}

          {/* Hover and keyboard-focus hit targets per hour bucket */}
          {computed.coords.map((coord) => {
            const bandW = computed.step > 0 ? computed.step : PLOT_W;
            return (
              <rect
                key={coord.i}
                x={Math.max(PAD_LEFT, coord.x - bandW / 2)}
                y={PAD_TOP}
                width={bandW}
                height={PLOT_H}
                fill="transparent"
                tabIndex={0}
                role="button"
                aria-label={`${formatTooltipHour(coord.pt.label)}: ${formatCount(coord.pt.value)} ${primaryLabel.toLowerCase()}`}
                onMouseEnter={() => setActiveIdx(coord.i)}
                onFocus={() => setActiveIdx(coord.i)}
                onBlur={() => setActiveIdx((prev) => (prev === coord.i ? null : prev))}
              />
            );
          })}
        </svg>
      </div>
    </div>
  );
}
