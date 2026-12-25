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
import { ConsentPill, StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import {
  formatCount,
  formatRelativeTime,
  humanizeSourceKind,
  humanizeSourceName,
} from "../../lib/format.ts";
import type { DestinationRecord, SourceRecord, StudioSourceSummary } from "../../lib/types.ts";

const MAX_DESTINATION_PILLS = 2;

export default function SourcesPage() {
  const { overview, fetchJson, refreshOverview, canWrite } = useStudio();
  const [sources, setSources] = useState<readonly SourceRecord[] | null>(null);
  const [destinations, setDestinations] = useState<readonly DestinationRecord[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [destinationsError, setDestinationsError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState("all");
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

  const kindOptions = useMemo(() => {
    const kinds = [...new Set(enrichedSources.map((s) => s.kind))].sort();
    return [
      { value: "all", label: "All kinds" },
      ...kinds.map((k) => ({ value: k, label: humanizeSourceKind(k) })),
    ];
  }, [enrichedSources]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return enrichedSources.filter((src) => {
      if (kindFilter !== "all" && src.kind !== kindFilter) return false;
      if (envFilter !== "all" && src.environment !== envFilter) return false;
      if (statusFilter === "active" && src.disabled) return false;
      if (statusFilter === "disabled" && !src.disabled) return false;
      if (!needle) return true;
      const hay = [
        src.name,
        humanizeSourceName(src.name, src.kind),
        src.kind,
        humanizeSourceKind(src.kind),
        src.key_prefix ?? "",
        src.environment,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(needle);
    });
  }, [enrichedSources, kindFilter, envFilter, statusFilter, search]);

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <CardTitle>Connected sources</CardTitle>
            <CardDescription>
              Ingest channels streaming commerce, storefront pixel, HTTP API, webhook, and warehouse
              events into Connections.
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
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <div className="relative min-w-0 flex-1 basis-56">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
                aria-hidden="true"
              />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter sources by name, kind, or key prefix…"
                aria-label="Filter sources"
                className="pl-8"
              />
            </div>
            <SelectField
              aria-label="Filter by status"
              value={statusFilter}
              onValueChange={setStatusFilter}
              options={[
                { value: "all", label: "All statuses" },
                { value: "active", label: "Active" },
                { value: "disabled", label: "Disabled" },
              ]}
              className="w-full sm:w-40"
            />
            <SelectField
              aria-label="Filter by source kind"
              value={kindFilter}
              onValueChange={setKindFilter}
              options={kindOptions}
              className="w-full sm:w-44"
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
              className="w-full sm:w-44"
            />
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
                  : "Adjust your search or filter criteria to inspect other sources."
              }
              {...(enrichedSources.length === 0 && canWrite
                ? { primaryLabel: "Add source", onPrimary: () => setAddOpen(true) }
                : {})}
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[56rem] text-left text-xs">
                <thead>
                  <tr className="border-b border-ds-line text-ds-muted">
                    <th className="py-2.5 pr-3 font-medium">Source</th>
                    <th className="py-2.5 pr-3 font-medium">Kind</th>
                    <th className="py-2.5 pr-3 font-medium">Environment</th>
                    <th className="py-2.5 pr-3 font-medium">Default consent</th>
                    <th className="py-2.5 pr-3 font-medium">Connected destinations</th>
                    <th className="py-2.5 pr-3 text-right font-medium">Rate limit</th>
                    <th className="py-2.5 pr-3 text-right font-medium">Events (24h / Total)</th>
                    <th className="py-2.5 pr-3 text-right font-medium">Last seen</th>
                    <th className="py-2.5 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ds-line-soft">
                  {filtered.map((src) => {
                    const displayName = humanizeSourceName(src.name, src.kind);
                    const showRawName = displayName !== src.name;
                    const connected = connectedBySource.get(src.id);
                    return (
                      <tr key={src.id} className="hover:bg-ds-subtle/60">
                        <td className="py-3 pr-3">
                          <div className="flex items-center gap-2">
                            <Link
                              href={`/sources/${encodeURIComponent(src.id)}`}
                              className="font-medium text-ds-foreground hover:text-ds-accent hover:underline"
                            >
                              {displayName}
                            </Link>
                            {src.disabled ? (
                              <StatusPill status="disabled" label="Disabled" />
                            ) : (
                              <StatusPill status="active" label="Active" />
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[0.6875rem] text-ds-muted">
                            {showRawName ? <span className="aui-mono">{src.name}</span> : null}
                            {src.key_prefix ? (
                              <span className="aui-mono">key:{src.key_prefix}…</span>
                            ) : null}
                          </div>
                        </td>
                        <td className="py-3 pr-3">
                          <Badge tone="neutral">{humanizeSourceKind(src.kind)}</Badge>
                        </td>
                        <td className="py-3 pr-3 capitalize text-ds-muted">{src.environment}</td>
                        <td className="py-3 pr-3">
                          <ConsentPill scope={src.default_consent_scope} />
                        </td>
                        <td className="py-3 pr-3">
                          {connected === undefined ? (
                            <span className="text-ds-muted">-</span>
                          ) : (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="aui-num font-medium text-ds-foreground">
                                {formatCount(connected.length)}
                              </span>
                              {connected.slice(0, MAX_DESTINATION_PILLS).map((dest) => (
                                <Link
                                  key={dest.id}
                                  href={`/destinations/${encodeURIComponent(dest.id)}`}
                                  className="max-w-[9rem] truncate rounded-full border border-ds-line bg-ds-subtle px-2 py-0.5 text-[0.6875rem] text-ds-foreground hover:border-ds-accent hover:text-ds-accent"
                                >
                                  {dest.name}
                                </Link>
                              ))}
                              {connected.length > MAX_DESTINATION_PILLS ? (
                                <Link
                                  href={`/sources/${encodeURIComponent(src.id)}`}
                                  className="rounded-full border border-ds-line px-2 py-0.5 text-[0.6875rem] text-ds-muted hover:border-ds-accent hover:text-ds-accent"
                                >
                                  +<span className="aui-num">{connected.length - MAX_DESTINATION_PILLS}</span> more
                                </Link>
                              ) : null}
                            </div>
                          )}
                        </td>
                        <td className="aui-num py-3 pr-3 text-right text-ds-muted">
                          {formatCount(src.rate_limit_per_minute)}/min
                        </td>
                        <td className="aui-num py-3 pr-3 text-right">
                          <span className="font-medium text-ds-foreground">
                            {formatCount(src.events_24h)}
                          </span>
                          <span className="text-ds-dim"> / </span>
                          <span className="text-ds-muted">{formatCount(src.events_total)}</span>
                        </td>
                        <td className="aui-num py-3 pr-3 text-right text-ds-muted">
                          {formatRelativeTime(src.last_event_at)}
                        </td>
                        <td className="py-3 text-right">
                          <div className="flex items-center justify-end gap-3 whitespace-nowrap">
                            <Link
                              href={`/sources/${encodeURIComponent(src.id)}`}
                              className="font-medium text-ds-accent hover:underline"
                            >
                              Manage
                            </Link>
                            <Link
                              href={`/debugger?source=${encodeURIComponent(src.id)}`}
                              className="font-medium text-ds-muted hover:text-ds-accent hover:underline"
                            >
                              Debugger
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
