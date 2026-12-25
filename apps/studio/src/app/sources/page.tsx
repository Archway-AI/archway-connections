"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Inbox, Plus, RefreshCw, Search } from "lucide-react";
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
  SelectField,
} from "@archwayai/ui/ui";
import { AddSourceModal } from "../../components/AddSourceModal.tsx";
import { destinationRoutesSource } from "../../components/PipelineTopologyMap.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import {
  formatCount,
  formatRelativeTime,
  humanizeSourceKind,
  humanizeSourceName,
} from "../../lib/format.ts";
import type { DestinationRecord, SourceRecord, StudioSourceSummary } from "../../lib/types.ts";

const MAX_DESTINATION_PILLS = 3;

type ConnectionTypeTab = "all" | "event_streams" | "connectors" | "reverse_etl";

function classifySourceConnectionType(kind: string): Exclude<ConnectionTypeTab, "all"> {
  const lower = kind.toLowerCase();
  if (lower === "reverse_etl" || lower === "canonical_import") return "reverse_etl";
  if (lower.startsWith("connector_")) return "connectors";
  return "event_streams";
}

function connectionTypeLabel(kind: string): string {
  const bucket = classifySourceConnectionType(kind);
  if (bucket === "reverse_etl") return "Reverse ETL";
  if (bucket === "connectors") return "Cloud connector";
  return "Event streams";
}

function sourceCategoryLabel(kind: string): string {
  switch (kind.toLowerCase()) {
    case "pixel":
      return "Website";
    case "engine":
    case "shopify":
      return "Commerce";
    case "http":
      return "Server";
    case "reverse_etl":
    case "canonical_import":
      return "Warehouse";
    case "connector_stripe":
    case "stripe":
    case "connector_recharge":
      return "Billing";
    case "connector_hubspot":
      return "CRM";
    case "connector_klaviyo":
    case "klaviyo":
    case "connector_attentive":
      return "Messaging";
    case "connector_gorgias":
    case "gorgias":
    case "zendesk":
      return "Support";
    case "appsflyer":
    case "adjust":
    case "branch":
    case "airbridge":
      return "Mobile";
    default:
      return "Webhook";
  }
}

function SourceStatusDot({
  disabled,
  events24h,
  hasTelemetry,
}: {
  readonly disabled: boolean;
  readonly events24h: number;
  readonly hasTelemetry: boolean;
}) {
  if (disabled) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-ds-muted">
        <span aria-hidden="true" className="size-2 rounded-full bg-ds-dim" />
        <span>Disabled</span>
      </span>
    );
  }
  if (hasTelemetry && events24h === 0) {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs text-ds-danger">
        <span aria-hidden="true" className="size-2 rounded-full bg-ds-danger" />
        <span>No Recent Data</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-ds-foreground">
      <span aria-hidden="true" className="size-2 rounded-full bg-ds-success" />
      <span>Enabled</span>
    </span>
  );
}

export default function SourcesPage() {
  const { overview, fetchJson, refreshOverview, canWrite } = useStudio();
  const [sources, setSources] = useState<readonly SourceRecord[] | null>(null);
  const [destinations, setDestinations] = useState<readonly DestinationRecord[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [destinationsError, setDestinationsError] = useState<string | null>(null);
  const [connectionTab, setConnectionTab] = useState<ConnectionTypeTab>("all");
  const [search, setSearch] = useState("");
  const [envFilter, setEnvFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [addOpen, setAddOpen] = useState(false);

  const loadSources = useCallback(async () => {
    setLoading(true);
    setError(null);
    setDestinationsError(null);
    const [sourcesResult, destinationsResult] = await Promise.allSettled([
      fetchJson<readonly SourceRecord[]>("/api/studio/sources"),
      fetchJson<readonly DestinationRecord[]>("/api/studio/destinations"),
    ]);
    if (sourcesResult.status === "fulfilled") {
      setSources(Array.isArray(sourcesResult.value) ? sourcesResult.value : []);
    } else {
      const reason: unknown = sourcesResult.reason;
      setError(reason instanceof Error ? reason.message : "Failed to load sources.");
    }
    if (destinationsResult.status === "fulfilled") {
      setDestinations(Array.isArray(destinationsResult.value) ? destinationsResult.value : []);
    } else {
      const reason: unknown = destinationsResult.reason;
      setDestinations(null);
      setDestinationsError(reason instanceof Error ? reason.message : "Failed to load destinations.");
    }
    setLoading(false);
  }, [fetchJson]);

  useEffect(() => {
    void loadSources();
  }, [loadSources]);

  const enrichedSources: readonly StudioSourceSummary[] = useMemo(() => {
    const summaryById = new Map(
      (overview?.sources_summary ?? []).map((item) => [item.id, item] as const),
    );
    const list = sources ?? overview?.sources_summary ?? [];
    return list.map((src) => {
      const summary = summaryById.get(src.id);
      return {
        id: src.id,
        kind: src.kind,
        name: src.name,
        key_prefix: src.key_prefix,
        default_consent_scope: src.default_consent_scope,
        environment: src.environment,
        rate_limit_per_minute: src.rate_limit_per_minute,
        disabled: src.disabled,
        events_total: summary?.events_total ?? 0,
        events_24h: summary?.events_24h ?? 0,
        last_event_at: summary?.last_event_at ?? null,
      };
    });
  }, [sources, overview?.sources_summary]);

  const connectedBySource = useMemo(() => {
    const map = new Map<string, readonly DestinationRecord[]>();
    if (!destinations) return map;
    for (const src of enrichedSources) {
      map.set(
        src.id,
        destinations.filter((dest) => destinationRoutesSource(dest, src.id)),
      );
    }
    return map;
  }, [destinations, enrichedSources]);

  const tabCounts = useMemo(() => {
    const counts: Record<ConnectionTypeTab, number> = {
      all: enrichedSources.length,
      event_streams: 0,
      connectors: 0,
      reverse_etl: 0,
    };
    for (const src of enrichedSources) {
      counts[classifySourceConnectionType(src.kind)] += 1;
    }
    return counts;
  }, [enrichedSources]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return enrichedSources.filter((src) => {
      if (connectionTab !== "all" && classifySourceConnectionType(src.kind) !== connectionTab) {
        return false;
      }
      if (envFilter !== "all" && src.environment !== envFilter) return false;
      if (statusFilter === "enabled" && (src.disabled || src.events_24h === 0)) return false;
      if (statusFilter === "no_recent_data" && (src.disabled || src.events_24h > 0)) return false;
      if (statusFilter === "disabled" && !src.disabled) return false;
      if (!needle) return true;
      const hay = [
        src.name,
        humanizeSourceName(src.name, src.kind),
        src.kind,
        humanizeSourceKind(src.kind),
        connectionTypeLabel(src.kind),
        sourceCategoryLabel(src.kind),
        src.key_prefix ?? "",
        src.environment,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(needle);
    });
  }, [enrichedSources, connectionTab, envFilter, statusFilter, search]);

  const hasTelemetry = overview !== null;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <CardTitle>My sources</CardTitle>
            <CardDescription>
              Event streams, cloud connectors, and warehouse sources sending data into Connections.
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!canWrite ? <span className="text-xs text-ds-muted">Read-only console role</span> : null}
            <Button
              variant="secondary"
              size="sm"
              disabled={loading}
              onClick={() => {
                void loadSources();
                void refreshOverview();
              }}
              className="gap-1.5"
            >
              <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
              <span>Refresh</span>
            </Button>
            <Button
              size="sm"
              disabled={!canWrite}
              title={canWrite ? undefined : "Read-only console role"}
              onClick={() => setAddOpen(true)}
              className="gap-1.5"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              <span>Add source</span>
            </Button>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {/* Segment-style connection-type filter tabs + search bar */}
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div
              role="tablist"
              aria-label="Filter sources by connection type"
              className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-ds-sm border border-ds-line bg-ds-subtle p-0.5"
            >
              {(
                [
                  { id: "all", label: "All" },
                  { id: "event_streams", label: "Event streams" },
                  { id: "connectors", label: "Connectors" },
                  { id: "reverse_etl", label: "Reverse ETL" },
                ] as const
              ).map((tab) => {
                const active = connectionTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setConnectionTab(tab.id)}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-ds-sm px-2.5 py-1 text-xs font-medium transition-colors ${
                      active
                        ? "bg-ds-card text-ds-foreground shadow-sm"
                        : "text-ds-muted hover:text-ds-foreground"
                    }`}
                  >
                    <span>{tab.label}</span>
                    <span className="aui-num text-[0.6875rem] text-ds-dim">
                      {formatCount(tabCounts[tab.id])}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
              <div className="relative min-w-0 flex-1 basis-52 max-w-sm">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
                  aria-hidden="true"
                />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search for sources by name…"
                  aria-label="Search sources"
                  className="pl-8"
                />
              </div>
              <SelectField
                aria-label="Filter by status"
                value={statusFilter}
                onValueChange={setStatusFilter}
                options={[
                  { value: "all", label: "All statuses" },
                  { value: "enabled", label: "Enabled (active)" },
                  { value: "no_recent_data", label: "No recent data" },
                  { value: "disabled", label: "Disabled" },
                ]}
                className="w-full sm:w-40"
              />
              <SelectField
                aria-label="Filter by environment"
                value={envFilter}
                onValueChange={setEnvFilter}
                options={[
                  { value: "all", label: "All environments" },
                  { value: "production", label: "Production" },
                  { value: "preview", label: "Preview" },
                  { value: "test", label: "Test" },
                ]}
                className="w-full sm:w-40"
              />
            </div>
          </div>

          {error ? (
            <div
              role="alert"
              className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3.5 py-2.5 text-xs text-ds-danger"
            >
              {error}
            </div>
          ) : null}
          {destinationsError ? (
            <p role="alert" className="text-xs text-ds-warning">
              Connected destinations unavailable: {destinationsError}
            </p>
          ) : null}

          {!loading && filtered.length === 0 ? (
            <EmptyState
              icon={<Inbox className="size-5 text-ds-muted" aria-hidden="true" />}
              title={enrichedSources.length === 0 ? "No sources connected yet" : "No matching sources"}
              description={
                enrichedSources.length === 0
                  ? "Add a Shopify Engine, Web Pixel, HTTP API, connector, or webhook source to start receiving events."
                  : "Adjust your connection type, search, or status filters to inspect other sources."
              }
              {...(enrichedSources.length === 0 && canWrite
                ? { primaryLabel: "Add source", onPrimary: () => setAddOpen(true) }
                : {})}
            />
          ) : (
            <div className="overflow-x-auto rounded-ds-sm border border-ds-line">
              <table className="w-full min-w-[54rem] text-left text-xs">
                <thead>
                  <tr className="border-b border-ds-line bg-ds-subtle/60 text-[0.6875rem] font-medium tracking-wide text-ds-muted uppercase">
                    <th className="py-2.5 pl-4 pr-3">Name</th>
                    <th className="py-2.5 pr-3">Status</th>
                    <th className="py-2.5 pr-3">Connection type</th>
                    <th className="py-2.5 pr-3">Category</th>
                    <th className="py-2.5 pr-3">Destinations</th>
                    <th className="py-2.5 pr-3 text-right">24h Events</th>
                    <th className="py-2.5 pr-3 text-right">Last seen</th>
                    <th className="py-2.5 pr-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ds-line-soft bg-ds-card">
                  {filtered.map((src) => {
                    const displayName = humanizeSourceName(src.name, src.kind);
                    const connected = connectedBySource.get(src.id);
                    return (
                      <tr key={src.id} className="transition-colors hover:bg-ds-subtle/50">
                        <td className="py-3 pl-4 pr-3">
                          <div className="flex min-w-0 items-center gap-2">
                            <Link
                              href={`/sources/${encodeURIComponent(src.id)}`}
                              className="truncate font-medium text-ds-foreground hover:text-ds-accent hover:underline"
                            >
                              {displayName}
                            </Link>
                            <Badge tone="neutral" className="capitalize">
                              {src.environment}
                            </Badge>
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[0.6875rem] text-ds-muted">
                            <span>{humanizeSourceKind(src.kind)}</span>
                            {src.key_prefix ? (
                              <span className="aui-mono">key:{src.key_prefix}…</span>
                            ) : null}
                          </div>
                        </td>
                        <td className="py-3 pr-3 whitespace-nowrap">
                          <SourceStatusDot
                            disabled={src.disabled}
                            events24h={src.events_24h}
                            hasTelemetry={hasTelemetry}
                          />
                        </td>
                        <td className="py-3 pr-3 whitespace-nowrap text-ds-muted">
                          {connectionTypeLabel(src.kind)}
                        </td>
                        <td className="py-3 pr-3 whitespace-nowrap text-ds-muted">
                          {sourceCategoryLabel(src.kind)}
                        </td>
                        <td className="py-3 pr-3">
                          {connected === undefined ? (
                            <span className="text-ds-muted">-</span>
                          ) : connected.length === 0 ? (
                            <span className="text-ds-dim">No destinations</span>
                          ) : (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {connected.slice(0, MAX_DESTINATION_PILLS).map((dest) => (
                                <Link
                                  key={dest.id}
                                  href={`/destinations/${encodeURIComponent(dest.id)}`}
                                  className="max-w-[8.5rem] truncate rounded-full border border-ds-line bg-ds-subtle px-2 py-0.5 text-[0.6875rem] text-ds-foreground hover:border-ds-accent hover:text-ds-accent"
                                >
                                  {dest.name}
                                </Link>
                              ))}
                              {connected.length > MAX_DESTINATION_PILLS ? (
                                <Link
                                  href={`/sources/${encodeURIComponent(src.id)}`}
                                  className="aui-num rounded-full border border-ds-line bg-ds-subtle px-2 py-0.5 text-[0.6875rem] font-medium text-ds-muted hover:border-ds-accent hover:text-ds-accent"
                                >
                                  +{connected.length - MAX_DESTINATION_PILLS}
                                </Link>
                              ) : null}
                            </div>
                          )}
                        </td>
                        <td className="aui-num py-3 pr-3 text-right font-medium text-ds-foreground">
                          {hasTelemetry ? formatCount(src.events_24h) : "-"}
                        </td>
                        <td className="aui-num py-3 pr-3 text-right text-ds-muted whitespace-nowrap">
                          {formatRelativeTime(src.last_event_at)}
                        </td>
                        <td className="py-3 pr-4 text-right whitespace-nowrap">
                          <div className="flex items-center justify-end gap-3">
                            <Link
                              href={`/sources/${encodeURIComponent(src.id)}?tab=debugger`}
                              className="font-medium text-ds-accent hover:underline"
                            >
                              Debugger
                            </Link>
                            <Link
                              href={`/sources/${encodeURIComponent(src.id)}?tab=settings`}
                              className="font-medium text-ds-muted hover:text-ds-accent hover:underline"
                            >
                              Settings
                            </Link>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
      <AddSourceModal
        open={addOpen}
        onOpenChange={setAddOpen}
        onCreated={() => void loadSources()}
      />
    </div>
  );
}
