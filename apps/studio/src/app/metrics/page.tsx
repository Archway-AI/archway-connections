"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, RefreshCw, TrendingUp } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount, formatRelativeTime } from "../../lib/format.ts";
import { formatMetricCount, METRIC_WINDOWS, type MetricEntry, type MetricsResponse } from "../../lib/cdp-types.ts";
import { errorText, useStudioWriteAccess } from "../../lib/cdp-write-client.ts";
import { ErrorAlert, ReadOnlyBanner, WriteButton } from "../audiences/write-ui.tsx";
import { BuildSegmentDialog } from "./BuildSegmentDialog.tsx";
import { JourneyLift } from "./JourneyLift.tsx";

export default function MetricsPage() {
  const { fetchJson, activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const [data, setData] = useState<MetricsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [segmentFor, setSegmentFor] = useState<MetricEntry | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fetchJson<MetricsResponse>("/api/studio/metrics"));
    } catch (err) {
      setError(errorText(err, "Failed to load metrics."));
    } finally {
      setLoading(false);
    }
  }, [fetchJson]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = (name: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  const metrics = data?.metrics ?? [];

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <ReadOnlyBanner canWrite={access.canWrite} loading={access.loading} />
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle>Event metrics</CardTitle>
            <CardDescription>
              Volume per event name. A leading &ldquo;≥&rdquo; means the sample of the latest{" "}
              {data ? formatCount(data.sample.limit) : "200"} events does not reach that far back, so the
              count is a lower bound. The 30d count is exact for the top 10 events from the overview.
            </CardDescription>
          </div>
          <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load()} className="gap-1.5">
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            <span>Refresh</span>
          </Button>
        </CardHeader>
        <CardContent className="space-y-3">
          <ErrorAlert message={error ?? access.error} />
          {!loading && metrics.length === 0 ? (
            <EmptyState
              icon={<TrendingUp className="size-5 text-ds-muted" aria-hidden="true" />}
              title="No events yet"
              description="Metrics appear once this workspace receives events."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[44rem] text-left text-xs">
                <thead>
                  <tr className="border-b border-ds-line text-ds-muted">
                    <th className="py-2 pr-3 font-medium">Event</th>
                    {METRIC_WINDOWS.map((w) => (
                      <th key={w} className="py-2 pr-3 text-right font-medium">
                        {w}
                      </th>
                    ))}
                    <th className="py-2 pr-3 text-right font-medium">Last seen</th>
                    <th className="py-2 text-right font-medium">Segment</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ds-line-soft">
                  {metrics.map((m) => {
                    const open = expanded.has(m.event_name);
                    return (
                      <Fragment key={m.event_name}>
                        <tr>
                          <td className="py-2.5 pr-3">
                            <button
                              type="button"
                              className="flex items-center gap-1 font-medium text-ds-foreground"
                              aria-expanded={open}
                              aria-label={`${open ? "Hide" : "Show"} sampled properties of ${m.event_name}`}
                              onClick={() => toggle(m.event_name)}
                            >
                              {open ? (
                                <ChevronDown className="size-3.5" aria-hidden="true" />
                              ) : (
                                <ChevronRight className="size-3.5" aria-hidden="true" />
                              )}
                              <span className="aui-mono">{m.event_name}</span>
                            </button>
                          </td>
                          {METRIC_WINDOWS.map((w) => (
                            <td key={w} className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                              {formatMetricCount(m.volume[w])}
                            </td>
                          ))}
                          <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                            {formatRelativeTime(m.last_seen_at)}
                          </td>
                          <td className="py-2.5 text-right">
                            <WriteButton
                              canWrite={access.canWrite}
                              variant="secondary"
                              size="sm"
                              aria-label={`Build segment from ${m.event_name}`}
                              onClick={() => setSegmentFor(m)}
                            >
                              Build segment
                            </WriteButton>
                          </td>
                        </tr>
                        {open ? (
                          <tr>
                            <td colSpan={METRIC_WINDOWS.length + 3} className="bg-ds-subtle/40 px-3 py-2">
                              {m.properties.length === 0 ? (
                                <p className="text-ds-muted">No properties in the sampled events.</p>
                              ) : (
                                <table className="w-full max-w-xl text-left">
                                  <thead>
                                    <tr className="text-ds-muted">
                                      <th className="py-1 pr-3 font-medium">Property</th>
                                      <th className="py-1 pr-3 font-medium">Types</th>
                                      <th className="py-1 text-right font-medium">Seen (of {formatCount(m.sampled)})</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {m.properties.map((p) => (
                                      <tr key={p.key}>
                                        <td className="aui-mono py-1 pr-3 text-ds-foreground">{p.key}</td>
                                        <td className="py-1 pr-3">
                                          {p.types.map((t) => (
                                            <Badge key={t} tone="neutral" className="mr-1">
                                              {t}
                                            </Badge>
                                          ))}
                                        </td>
                                        <td className="aui-num py-1 text-right text-ds-muted">{formatCount(p.seen)}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              )}
                            </td>
                          </tr>
                        ) : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
      {activeWorkspaceId && <JourneyLift key={activeWorkspaceId} />}

      {segmentFor ? (
        <BuildSegmentDialog metric={segmentFor} workspaceId={activeWorkspaceId} onClose={() => setSegmentFor(null)} />
      ) : null}
    </div>
  );
}
