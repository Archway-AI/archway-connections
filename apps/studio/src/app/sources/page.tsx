"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { InventoryControls } from "../../components/InventoryControls.tsx";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Check, Lock, Search, TriangleAlert } from "lucide-react";
import { AppIcon, PageActions } from "@archwayai/ui/frame";
import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DataTable, EmptyState, FilterChips, SelectField } from "@archwayai/ui/ui";
import { AddSourceModal } from "../../components/AddSourceModal.tsx";
import { MoreActions } from "../../components/MoreActions.tsx";
import { ProviderMark } from "../../components/ProviderMark.tsx";
import { destinationRoutesSource } from "../../lib/routing.ts";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount, formatRelativeTime, humanizeSourceKind, humanizeSourceName } from "../../lib/format.ts";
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

function SourcesInventory() {
  const addRequested = useSearchParams().get("add") === "1";
  const { overview, fetchJson, refreshOverview, canWrite, mutateJson } = useStudio();
  const [sources, setSources] = useState<readonly SourceRecord[] | null>(null);
  const [destinations, setDestinations] = useState<readonly DestinationRecord[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [destinationsError, setDestinationsError] = useState<string | null>(null);
  const [connectionTab, setConnectionTab] = useState<ConnectionTypeTab>("all");
  const [showFilters, setShowFilters] = useState(false);
  const [search, setSearch] = useState("");
  const [envFilter, setEnvFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [review, setReview] = useState<{ source: StudioSourceSummary; restoring: boolean } | null>(null);
  const [previous, setPrevious] = useState<StudioSourceSummary | null>(null);
  const [changing, setChanging] = useState(false);
  const [changeError, setChangeError] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (addRequested && canWrite) {
      setAddOpen(true);
      url.searchParams.delete("add");
      window.history.replaceState(window.history.state, "", url);
    }
  }, [addRequested, canWrite]);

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
    const summaryById = new Map((overview?.sources_summary ?? []).map((item) => [item.id, item] as const));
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
      if (connectionTab === "event_streams" && classifySourceConnectionType(src.kind) === "reverse_etl") return false;
      if (connectionTab === "reverse_etl" && classifySourceConnectionType(src.kind) !== "reverse_etl") {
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

  const known = (row: StudioSourceSummary) => overview?.sources_summary.some((item) => item.id === row.id);
  const name = (row: StudioSourceSummary) => humanizeSourceName(row.name, row.kind);
  const reload = () => {
    void loadSources();
    void refreshOverview();
  };
  if (error && !sources && !loading) {
    return <EmptyState className="[&>div:last-child]:mt-2.5" icon={<TriangleAlert aria-hidden="true" />}
      title="Could not load sources" description={["unavailable", "The request failed. Try again.", "Failed to load sources."].includes(error) ? "The sources list could not be retrieved." : error} role="alert"
      primaryLabel="Try again" onPrimary={reload} secondaryLabel="See status" secondaryHref="/" />;
  }
  const saveStatus = async () => {
    if (!review || changing || !canWrite) return;
    setChanging(true);
    setChangeError(false);
    const { source, restoring } = review;
    try {
      const updated = await mutateJson<SourceRecord>(`/api/studio/sources/${encodeURIComponent(source.id)}`, {
        method: "PATCH", body: { disabled: !restoring },
      });
      setSources((list) => list?.map((item) => item.id === source.id ? updated : item) ?? null);
      setPrevious(restoring ? null : source);
      setReview(null);
      void refreshOverview();
    } catch {
      setChangeError(true);
    } finally {
      setChanging(false);
    }
  };
  const dismissReceipt = previous && canWrite
    ? [{ label: "Dismiss saved settings", disabled: false, onSelect: () => setPrevious(null) }]
    : [];
  const emptyList = !loading && !error && !enrichedSources.length;
  const resetFilters = () => {
    setSearch("");
    setStatusFilter("all");
    setEnvFilter("all");
    setConnectionTab("all");
  };
  return (
    <div className="grid min-w-0 gap-4">
      {previous && canWrite && (
        <div role="status" className="fixed bottom-5 left-1/2 z-40 flex w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-3 rounded-ds-md bg-ds-foreground px-4 py-3 text-xs text-ds-background shadow-lg">
          <Check className="size-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">Source settings saved. {name(previous)} is off.</span>
          <button type="button" className="shrink-0 cursor-pointer text-[13px] font-medium" onClick={() => { setChangeError(false); setReview({ source: previous, restoring: true }); }}>Restore settings</button>
        </div>
      )}
      {review && <Dialog open onOpenChange={(open) => { if (!open && !changing) setReview(null); }}>
        <DialogContent className="max-w-[480px]">
          <DialogHeader>
            <DialogTitle>{review.restoring ? "Restore settings for" : "Turn off"} {name(review.source)}?</DialogTitle>
            <DialogDescription>{review.restoring
              ? "Turn this source back on. Events refused while it was off cannot be recovered here."
              : "Connections stops taking its events. Events sent while it is off are refused."}</DialogDescription>
          </DialogHeader>
          {changeError && <p role="alert">Could not confirm the change. Refresh Sources to check the current status.</p>}
          <DialogFooter>
            <Button variant="secondary" size="sm" disabled={changing} onClick={() => setReview(null)}>{review.restoring ? "Cancel" : "Keep on"}</Button>
            <Button variant="primary" size="sm" disabled={changing || !canWrite} onClick={() => void saveStatus()}>
              {review.restoring ? "Save settings" : "Turn off"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      {overview && !canWrite && <p role="status" className="flex items-center gap-3 rounded-ds-md border border-ds-line bg-ds-subtle px-4 py-3 text-sm">
        <TriangleAlert aria-hidden className="size-4 shrink-0 text-ds-warning" />
        <strong className="shrink-0 font-medium">Read only</strong>
        <span className="text-[13px] text-ds-muted">Only a workspace owner or admin can change sources.</span>
      </p>}
      {!emptyList && <PageActions>
        <div className="hidden min-[460px]:block"><MoreActions onRefresh={reload} refreshing={loading} actions={dismissReceipt} /></div>
        <Button variant={canWrite ? "primary" : "secondary"} size="sm" disabled={!canWrite} onClick={() => setAddOpen(true)}>
          {!canWrite && <Lock aria-hidden className="size-3.5" />}Add source
        </Button>
      </PageActions>}
      {!emptyList && !(loading && sources === null) && <div className={showFilters ? "" : "hidden min-[460px]:block"}>
        <InventoryControls compact
        filterTitle="Filter sources"
        onClearFilters={() => { setStatusFilter("all"); setEnvFilter("all"); }}
        label="Search sources"
        placeholder="Search sources"
        query={search}
        onSearch={setSearch}
        filters={
          <div className="grid gap-3">
            <label className="grid gap-1 text-[13px] font-medium">Status
            <SelectField
              aria-label="Filter by status"
              value={statusFilter}
              onValueChange={setStatusFilter}
              options={[
                { value: "all", label: "All statuses" },
                { value: "enabled", label: "Active" },
                { value: "no_recent_data", label: "No recent data" },
                { value: "disabled", label: "Disabled" },
              ]}
              className="w-full"
            />
            <span className="text-[13px] font-normal text-ds-dim">Active, No recent data or Disabled</span>
            </label>
            <label className="grid gap-1 text-[13px] font-medium">Environment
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
              className="w-full"
            />
            <span className="text-[13px] font-normal text-ds-dim">Production, Preview or Test</span>
            </label>
          </div>
        }
        appliedFilters={[
          ...(statusFilter !== "all"
            ? [
                {
                  id: "status",
                  label: statusFilter === "enabled" ? "Active" :
                    statusFilter === "disabled" ? "Disabled" : "No recent data",
                  onRemove: () => setStatusFilter("all"),
                },
              ]
            : []),
          ...(envFilter !== "all"
            ? [{ id: "environment", label: envFilter, onRemove: () => setEnvFilter("all") }]
            : []),
        ]}
      >
        <FilterChips<ConnectionTypeTab>
          label="Source type"
          options={(["all", "event_streams", "reverse_etl"] as const).map((value) => ({
            value,
            count: value === "event_streams" ? tabCounts.event_streams + tabCounts.connectors : tabCounts[value],
            label: { all: "All", event_streams: "Real time", reverse_etl: "On a schedule" }[
              value
            ],
          }))}
          value={connectionTab}
          onValueChange={setConnectionTab}
        />
      </InventoryControls></div>}
      {destinationsError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          {destinationsError}
          <Button variant="secondary" size="sm" onClick={reload}>Try again</Button>
        </div>
      )}
      {emptyList ? (
        <EmptyState className="[&>div:last-child]:mt-2.5"
          icon={<AppIcon slug="connections" size="sm" />}
          title="No sources yet"
          description={<>Connect your store or website. <Link href="/debugger" className="hover:underline focus-visible:underline">Open Activity</Link> to check that events arrive.</>}
          {...(canWrite ? { primaryLabel: "Add source", onPrimary: () => setAddOpen(true) } : {})}
        />
      ) : !loading && !error && !filtered.length ? (
        <EmptyState className="[&>div:last-child]:mt-3.5" icon={<Search />} title="No sources match this search"
          description="Try a shorter name."
          secondaryLabel={search.trim() ? "Clear search" : "Clear filters"}
          onSecondary={search.trim() ? () => setSearch("") : resetFilters} />
      ) : <>
      {!loading && !error && <ul aria-label="Sources" className="-mx-4 divide-y divide-ds-line border-b border-ds-line min-[460px]:hidden" style={{marginTop: showFilters || !canWrite || previous ? 0 : -16}}>
        {filtered.map((row) => (
          <li key={row.id}>
            <Link href={"/sources/" + encodeURIComponent(row.id)} aria-label={"Open " + name(row)}
              className="flex justify-between gap-3 px-4 py-3 text-sm hover:bg-ds-hover">
              <span className="min-w-0 break-words">
                <span className="block font-medium">{row.kind === "reverse_etl" ? sourceCategoryLabel(row.kind) : name(row)}</span>
                <span className="text-[13px] text-ds-muted">{known(row) && row.kind !== "reverse_etl"
                  ? formatCount(row.events_24h) + " events in 24 h" : row.kind === "reverse_etl" ? name(row) : humanizeSourceKind(row.kind)}</span>
              </span>
              <span className="grid shrink-0 justify-items-end text-[13px]">
                {known(row) ? row.last_event_at ? formatRelativeTime(row.last_event_at) : "Never" : "—"}
                {row.disabled ? <Badge tone="idle">Off</Badge> : known(row) && !row.events_24h ?
                  <Badge tone="warn">No recent events</Badge> : <Badge tone="ok">On</Badge>}
              </span>
            </Link>
          </li>
        ))}
      </ul>}
      <div className={loading ? "source-placeholders" : error ? "" : "hidden min-[460px]:block"}>
      <DataTable
        label="Sources"
        rows={filtered}
        keyboardNavigation
        rowId={(r) => r.id}
        rowLabel={name}
        rowHref={(r) => "/sources/" + encodeURIComponent(r.id)}
        state={
          error
            ? "failed"
            : loading
              ? "loading"
              : !enrichedSources.length
                ? "empty"
                : !filtered.length
                  ? "nothing"
                  : "ready"
        }
        message={
          error ?? (!enrichedSources.length && !loading ? "Connect a source to receive events." : undefined)
        }
        onRetry={() => {
          if (error) reload();
          else resetFilters();
        }}
        {...(canWrite ? { rowActions: (row: StudioSourceSummary) => !row.disabled && sources?.some((s) => s.id === row.id) ?
          <Button variant="ghost" size="sm" aria-label={`Turn off ${name(row)}`}
            onClick={() => { setChangeError(false); setReview({ source: row, restoring: false }); }}>Turn off</Button> : null } : {})}
        columns={[
          {
            id: "name",
            label: "Source",
            width: canWrite ? "29%" : "38%",
            phone: "primary",
            cell: (r) => (
              <span className="flex min-w-0 items-center gap-3">
                <span className="hidden shrink-0 min-[460px]:inline-flex"><ProviderMark kind={r.kind} /></span>
                <span className="min-w-0">
                  <span className="block truncate" title={name(r)}>{name(r)}</span>
                  <span className="hidden truncate text-[13px] font-normal text-ds-muted min-[460px]:block">{humanizeSourceKind(r.kind)}</span>
                </span>
              </span>
            ),
            detail: (r) => (
              <span className="min-[460px]:hidden">
                {known(r) ? `${formatCount(r.events_24h)} events in 24 h` : humanizeSourceKind(r.kind)}
              </span>
            ),
          },
          {
            id: "routes",
            label: "Sends to",
            width: "22%",
            cell: (r) => {
              const routes = connectedBySource.get(r.id);
              return !routes ? (
                "—"
              ) : !routes.length ? (
                "Nothing yet"
              ) : (
                <div className="flex flex-wrap items-center gap-1.5">
                  {routes.slice(0, MAX_DESTINATION_PILLS).map((d) => (
                    <Link
                      key={d.id}
                      aria-label={d.name}
                      title={d.name}
                      href={"/destinations/" + encodeURIComponent(d.id)}
                    >
                      <ProviderMark kind={d.type} />
                    </Link>
                  ))}
                  {routes.length > MAX_DESTINATION_PILLS && <span className="whitespace-nowrap text-[13px] text-ds-muted">
                    and {routes.length - MAX_DESTINATION_PILLS} more
                  </span>}
                </div>
              );
            },
          },
          {
            id: "events",
            label: "Events, 24 h",
            align: "right",
            cell: (r) => (known(r) ? formatCount(r.events_24h) : "—"),
          },
          {
            id: "last",
            label: "Last event",
            phone: "value",
            cell: (r) => <span className="text-ds-muted">{!known(r) ? "—" : r.last_event_at ? formatRelativeTime(r.last_event_at) : "Never"}</span>,
          },
          {
            id: "status",
            label: "Status",
            phone: "state",
            cell: (r) =>
              r.disabled ? (
                <Badge tone="idle">Off</Badge>
              ) : known(r) && !r.events_24h ? (
                <Badge tone="warn">No recent events</Badge>
              ) : (
                <span className="text-sm font-normal text-ds-foreground">On</span>
              ),
          },
        ]}
      />
      </div>
      </>}
      {!emptyList && sources && <div className="justify-self-start min-[460px]:hidden">
        <MoreActions onRefresh={reload} refreshing={loading} actions={[
          ...dismissReceipt,
          { label: showFilters ? "Hide filters" : search || connectionTab !== "all" || envFilter !== "all" || statusFilter !== "all" ? "Filtered" : "Search and filter",
            disabled: false, onSelect: () => setShowFilters(!showFilters) },
          ...(canWrite ? filtered.filter((row) => !row.disabled && sources.some((s) => s.id === row.id)).map((row) => ({
            id: row.id, label: "Turn off " + name(row), disabled: changing,
            onSelect: () => { setChangeError(false); setReview({ source: row, restoring: false }); },
          })) : []),
        ]} />
      </div>}
      <AddSourceModal open={addOpen} onOpenChange={setAddOpen} onCreated={() => void loadSources()} />
    </div>
  );
}

export default function SourcesPage() {
  return <Suspense fallback={<p role="status">Loading sources…</p>}><SourcesInventory /></Suspense>;
}
