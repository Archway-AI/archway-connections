"use client";

import { useCallback, useEffect, useState } from "react";
import { PageActions } from "@archwayai/ui/frame";
import { MoreActions } from "../../components/MoreActions.tsx";
import {
  DataTable,
  Disclosure,
  Facts,
  Button,
  Card,

  CardHeader,
  CardTitle,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { eventLabel, formatCount, formatRelativeTime } from "../../lib/format.ts";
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
  const [selectedEvent, setSelectedEvent] = useState<string | null>(null);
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

  const metrics = data?.metrics ?? [];
  const selected = metrics.find((metric) => metric.event_name === selectedEvent) ?? metrics[0];
  const state = error && !data ? "failed" : loading && !data ? "loading" : "ready";
  const fieldName = (name: string) => {
    const words = name.replaceAll("_", " ");
    return words.slice(0, 1).toUpperCase() + words.slice(1);
  };

  return (
    <div className="grid min-w-0 gap-5">
      <PageActions><MoreActions onRefresh={() => void load()} refreshing={loading} /></PageActions>
      {activeWorkspaceId && <JourneyLift key={activeWorkspaceId} />}
      <ReadOnlyBanner canWrite={access.canWrite} loading={access.loading} />
      <ErrorAlert message={access.error ?? (data ? error : null)} />
      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_340px] [--aui-table-actions-width:8rem]">
        <DataTable<MetricEntry>
          label="Events"
          rows={metrics}
          rowId={(metric) => metric.event_name}
          rowLabel={(metric) => eventLabel(metric.event_name)}
          currentId={selected?.event_name}
          onOpen={(metric) => setSelectedEvent(metric.event_name)}
          keyboardNavigation
          state={state}
          loadingRows={4}
          message={error ?? undefined}
          onRetry={load}
          columns={[
            { id: "event", label: "Event", phone: "primary", cell: (metric) => eventLabel(metric.event_name) },
            { id: "count", label: "Count, 30 days", phone: "value", align: "right", cell: (metric) => formatMetricCount(metric.volume["30d"]) },
            { id: "last", width: "27%", label: "Last seen", phone: "secondary", cell: (metric) => formatRelativeTime(metric.last_seen_at) },
          ]}
          {...(access.canWrite ? { rowActions: (metric) => (
            <WriteButton canWrite variant="secondary" size="sm" onClick={() => setSegmentFor(metric)}>Build group</WriteButton>
          ) } : {})}
        />
        {selected && (
          <Card>
            <CardHeader><CardTitle>{eventLabel(selected.event_name)} fields</CardTitle></CardHeader>
            <div className="divide-y divide-ds-line">
              {selected.properties.length ? (
                <dl className="divide-y divide-ds-line">
                  {selected.properties.map(property => (
                    <div key={property.key} className="flex min-h-10 items-center justify-between gap-2 px-4 py-2 text-sm">
                      <dt>{property.key === "order_id" ? "Order number" : fieldName(property.key)}</dt>
                      <dd className="text-[13px] text-ds-muted">{property.types.map(type => type === "string" ? "Text" : type === "array" ? "List" : fieldName(type)).join(", ")}</dd>
                    </div>
                  ))}
                </dl>
              ) : <p className="text-sm text-ds-muted">No fields in the sampled events.</p>}
              <Disclosure summary="For developers" className="px-4 [&_summary]:min-h-11 [&_summary]:flex-row-reverse [&_summary]:justify-between [&_summary]:text-sm! [&_summary]:font-medium! [&_summary]:text-ds-foreground!">
                <Facts items={selected.properties.map((property) => ({
                  label: property.key, value: `${formatCount(property.seen)} of ${formatCount(selected.sampled)} sampled events`,
                }))} />
              </Disclosure>
            </div>
          </Card>
        )}
      </div>
      {data && (
        <section className="grid min-w-0 overflow-hidden [--aui-table-actions-width:11.75rem] rounded-ds-md border border-ds-line [&>[data-slot=data-table]]:border-0! [&>[data-slot=data-table]]:rounded-none!">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ds-line px-4 py-3">
            <h2 className="font-medium">Recent event sample</h2>
            <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load()}>Refresh</Button>
          </div>
          <DataTable<MetricEntry>
            label="Recent event sample"
            rows={metrics}
            rowId={(metric) => metric.event_name}
            columns={[
              { id: "event", label: "Event", phone: "primary", cell: (metric) => eventLabel(metric.event_name) },
              ...METRIC_WINDOWS.map((window) => ({
                id: window,
                width: "8.5rem",
                phone: window === "24h" ? "value" as const : "secondary" as const,
                label: { "24h": "24 h sample", "7d": "7 days", "30d": "30 days" }[window],
                align: "right" as const,
                cell: (metric: MetricEntry) => formatMetricCount(metric.volume[window]),
              })),
            ]}
            {...(access.canWrite ? { rowActions: (metric) => (
              <WriteButton canWrite variant="secondary" size="sm" className="max-w-full whitespace-normal" onClick={() => setSegmentFor(metric)}>Open in group builder</WriteButton>
            ) } : {})}
          />
          <p className="border-t border-ds-line px-4 py-3.5 text-[13px] text-ds-muted">
            Latest {formatCount(data.sample.size)} events and available totals{data.sample.size < data.sample.limit && ` (up to ${formatCount(data.sample.limit)})`}.
          </p>
        </section>
      )}
      {segmentFor && <BuildSegmentDialog metric={segmentFor} workspaceId={activeWorkspaceId} onClose={() => setSegmentFor(null)} />}
    </div>
  );
}
