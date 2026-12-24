"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Inbox, RefreshCw, Search } from "lucide-react";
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
import { ConsentPill, StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import {
  formatCount,
  formatRelativeTime,
  humanizeSourceKind,
  humanizeSourceName,
} from "../../lib/format.ts";
import type { SourceRecord, StudioSourceSummary } from "../../lib/types.ts";

export default function SourcesPage() {
  const { overview, fetchJson, refreshOverview } = useStudio();
  const [sources, setSources] = useState<readonly SourceRecord[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState("all");
  const [envFilter, setEnvFilter] = useState("all");

  const loadSources = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchJson<readonly SourceRecord[]>("/api/studio/sources");
      setSources(Array.isArray(data) ? data : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load sources.");
    } finally {
      setLoading(false);
    }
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
  }, [enrichedSources, kindFilter, envFilter, search]);

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
          <div>
            <CardTitle>Connected sources</CardTitle>
            <CardDescription>
              Ingest channels streaming commerce, storefront pixel, HTTP API, webhook, and warehouse
              events into Connections.
            </CardDescription>
          </div>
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
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative min-w-[14rem] flex-1">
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
              aria-label="Filter by source kind"
              value={kindFilter}
              onValueChange={setKindFilter}
              options={kindOptions}
              className="w-44"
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
              className="w-44"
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

          {!loading && filtered.length === 0 ? (
            <EmptyState
              icon={<Inbox className="size-5 text-ds-muted" aria-hidden="true" />}
              title={enrichedSources.length === 0 ? "No sources connected yet" : "No matching sources"}
              description={
                enrichedSources.length === 0
                  ? "Register a Shopify Engine, Web Pixel, HTTP API, or webhook source through the Connections CLI or config-as-code."
                  : "Adjust your search or filter criteria to inspect other sources."
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[44rem] text-left text-xs">
                <thead>
                  <tr className="border-b border-ds-line text-ds-muted">
                    <th className="py-2.5 pr-3 font-medium">Source</th>
                    <th className="py-2.5 pr-3 font-medium">Kind</th>
                    <th className="py-2.5 pr-3 font-medium">Environment</th>
                    <th className="py-2.5 pr-3 font-medium">Default consent</th>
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
                    return (
                      <tr key={src.id} className="hover:bg-ds-subtle/60">
                        <td className="py-3 pr-3">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-ds-foreground">{displayName}</span>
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
                          <Link
                            href={`/debugger?source=${encodeURIComponent(src.id)}`}
                            className="inline-flex items-center gap-1 font-medium text-ds-accent hover:underline"
                          >
                            <span>Open in Debugger</span>
                            <ArrowUpRight className="size-3.5" aria-hidden="true" />
                          </Link>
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
    </div>
  );
}
