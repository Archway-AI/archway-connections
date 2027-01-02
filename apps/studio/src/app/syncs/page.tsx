"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { PageActions } from "@archwayai/ui/frame";
import { MoreActions } from "../../components/MoreActions.tsx";
import { DataTable, Disclosure, Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@archwayai/ui/ui";
import { cdpWrite, errorText, useStudioWriteAccess } from "../../lib/cdp-write-client.ts";
import { eventLabel, humanizeConsentScope } from "../../lib/format.ts";
import type { OrderAttributionRow, RetlSyncRecord } from "../../lib/types.ts";
import { Database } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import { StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount, formatRelativeTime, formatTimestamp } from "../../lib/format.ts";
import { KlaviyoProfileColumns, KlaviyoSetup, KlaviyoSyncControls } from "./KlaviyoSync.tsx";
import { CustomRun } from "./CustomRun.tsx";
import { SyncDrafts } from "./SyncDrafts.tsx";
import { RunHistory } from "./RunHistory.tsx";
import type { RetlRunSummary, SyncsResponse } from "../../lib/types.ts";

const clickServices: Readonly<Record<string, string>> = {
  gclid: "Google", gbraid: "Google", wbraid: "Google", gcl_aw: "Google",
  fbclid: "Meta", fbp: "Meta", fbc: "Meta",
  ttclid: "TikTok", ttp: "TikTok", msclkid: "Microsoft", li_fat_id: "LinkedIn",
  sclid: "Snapchat", sccid: "Snapchat", epik: "Pinterest", rdt_cid: "Reddit",
  twclid: "X", kx: "Klaviyo",
  ga: "Analytics identifier",
};

function adClickServices(clickIds: OrderAttributionRow["click_ids"]) {
  return [...new Set(Object.keys(clickIds).map((key) =>
    Object.hasOwn(clickServices, key) ? clickServices[key] : "Other service",
  ))].join(", ") || "—";
}

const summaryLabels = [
  ["rows_scanned", "Rows scanned"], ["added", "Added"], ["updated", "Updated"],
  ["removed", "Removed"], ["unchanged", "Unchanged"], ["events_emitted", "Events made"],
  ["events_accepted", "Events accepted"], ["events_rejected", "Events rejected"],
  ["held_by_consent", "Held by consent"], ["queued_for_test", "Queued for test"],
] as const;

function RunSummary({ summary }: { readonly summary: Readonly<Record<string, unknown>> }) {
  return (
    <dl className="flex flex-wrap gap-3 text-[13px]">
      {summaryLabels.map(([key, label]) => {
        const value = summary[key];
        if (typeof value !== "number") return null;
        return (
          <div key={key} className="flex gap-1">
            <dt className="text-ds-muted">{label}</dt>
            <dd className="aui-num font-medium">{formatCount(value)}</dd>
          </div>
        );
      })}
    </dl>
  );
}

const comparisonMetrics = [
  ["rows_scanned", "Rows scanned"],
  ["added", "New"],
  ["updated", "Updated"],
  ["removed", "Removed"],
  ["unchanged", "Unchanged"],
  ["events_accepted", "Events accepted"],
  ["events_rejected", "Events rejected"],
  ["queued_for_test", "Queued for test"],
  ["held_by_consent", "Held by consent"],
] as const;

function RunComparison({ latest }: { latest: RetlRunSummary }) {
  const prior = latest.previous;
  if (!prior || latest.phase === "Silent baseline" || prior.phase === "Silent baseline") return null;
  return (
    <details className="mt-3 border-t border-ds-line pt-3 text-xs text-ds-muted">
      <summary className="cursor-pointer font-medium text-ds-foreground">Compare last two runs</summary>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
        <span>Previous · {formatTimestamp(prior.as_of)}</span>
        <span>Latest · {formatTimestamp(latest.as_of)}</span>
      </div>
      <div className="mt-2 overflow-x-auto">
        <table aria-label="Completed sync runs" className="aui-num w-full max-w-xl text-right">
          <thead>
            <tr className="text-ds-foreground">
              <th scope="col" className="py-1 text-left">Metric</th>
              <th scope="col" className="pl-2">Previous</th>
              <th scope="col" className="pl-2">Latest</th>
              <th scope="col" className="pl-2">Change</th>
            </tr>
          </thead>
          <tbody>
            {comparisonMetrics.map(([key, label]) => {
              const before = prior[key];
              const now = latest[key];
              if (before == null && now == null) return null;
              const difference = before == null || now == null ? null : now - before;
              return (
                <tr key={key} className="border-t border-ds-line">
                  <th scope="row" className="py-1 text-left font-normal">{label}</th>
                  <td className="pl-2">{formatCount(before)}</td>
                  <td className="pl-2">{formatCount(now)}</td>
                  <td className="pl-2 text-ds-foreground">
                    {difference !== null && difference > 0 ? "+" : ""}{formatCount(difference)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-2">Accepted events can still be held by consent. Check Deliveries for the outcome.</p>
    </details>
  );
}

export default function SyncsPage() {
  const { activeWorkspaceId } = useStudio();
  return <WorkspaceSyncs key={activeWorkspaceId} />;
}

function WorkspaceSyncs() {
  const access = useStudioWriteAccess();
  const { activeWorkspaceId, fetchJson, canWrite, refreshOverview } = useStudio();
  const [activeTab, setActiveTab] = useState("retl");
  const defaultTabAppliedRef = useRef(false);
  const [orders, setOrders] = useState<SyncsResponse["order_attribution"]>({ rows: [], next_cursor: null });
  const [paging, setPaging] = useState(false);
  const pageRequest = useRef(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<RetlSyncRecord | null>(null);
  const running = useRef<string | null>(null);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [results, setResults] = useState<Readonly<Record<string,
    { readonly error: string } | { readonly summary: Readonly<Record<string, unknown>> }>>>({});

  const latestLoad = useRef(0);
  const [data, setData] = useState<SyncsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [draftScope, setDraftScope] = useState<string | null>(null);
  const [customRunId, setCustomRunId] = useState<string | null>(null);
  const [expandedSqlId, setExpandedSqlId] = useState<string | null>(null);
  const [deletedName, setDeletedName] = useState<string | null>(null);

  const draftPanel = useRef<HTMLElement>(null);

  // Returning to the Syncs tab remounts its contents. Only an explicit draft selection should move focus.
  useEffect(() => {
    if (draftScope === null) return;
    draftPanel.current?.focus({ preventScroll: true });
    draftPanel.current?.scrollIntoView({ block: "center" });
  }, [draftScope]);

  const loadSyncs = useCallback(async () => {
    const request = ++latestLoad.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJson<SyncsResponse>("/api/studio/syncs");
      if (request !== latestLoad.current) return;
      setData(res);
      setOrders(res.order_attribution);
      setPageError(null);
      setDeletedName(name => name && res.syncs.some(sync => sync.name === name) ? null : name);
      if (
        !defaultTabAppliedRef.current &&
        res.syncs.length === 0 &&
        res.order_attribution.rows.length > 0
      ) {
        setActiveTab("attribution");
      }
      defaultTabAppliedRef.current = true;
    } catch (err) {
      if (request === latestLoad.current) {
        setError(err instanceof Error ? err.message : "Failed to load warehouse syncs.");
      }
    } finally {
      if (request === latestLoad.current) setLoading(false);
    }
  }, [fetchJson]);

  useEffect(() => {
    void loadSyncs();
  }, [loadSyncs]);

  const syncs = data?.syncs ?? [];
  const warehouse = syncs.filter(sync => !sync.klaviyo_test_revision);
  const klaviyo = syncs.filter(sync => sync.klaviyo_test_revision);
  const selected = warehouse.find(sync => sync.id === expandedSqlId);
  async function run(sync: RetlSyncRecord) {
    if (!canWrite || !access.canWrite || sync.klaviyo_test_revision || running.current) return;
    running.current = sync.id;
    setRunningId(sync.id);
    setConfirmation(null);
    try {
      const summary = await cdpWrite<Readonly<Record<string, unknown>>>(
        `/api/studio/syncs/${encodeURIComponent(sync.id)}/run`,
        { method: "POST", workspaceId: activeWorkspaceId },
      );
      setResults((previous) => ({ ...previous, [sync.id]: { summary } }));
      if (!pageRequest.current) void loadSyncs();
    } catch (failure) {
      const message = errorText(failure, "Could not run this warehouse sync.");
      setResults((previous) => ({ ...previous, [sync.id]: { error: message } }));
    } finally {
      running.current = null;
      setRunningId(null);
    }
  }


  const tableState = loading ? "loading" : error ? "failed" : "ready";
  async function showMore() {
    const cursor = orders.next_cursor;
    if (!cursor || pageRequest.current || loading) return;
    pageRequest.current = true;
    const request = latestLoad.current;
    setPaging(true);
    setPageError(null);
    try {
      const page = await fetchJson<SyncsResponse["order_attribution"]>(
        "/api/studio/syncs?" + new URLSearchParams({ cursor }),
      );
      if (request !== latestLoad.current) return;
      setOrders((current) => {
        const seen = new Set(current.rows.map((row) => row.order_id));
        return {
          rows: [...current.rows, ...page.rows.filter((row) => !seen.has(row.order_id))],
          next_cursor: page.next_cursor,
        };
      });
    } catch (failure) {
      if (request === latestLoad.current) setPageError(errorText(failure, "Could not load more orders."));
    } finally {
      pageRequest.current = false;
      setPaging(false);
    }
  }



  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      <PageActions>
        <MoreActions onRefresh={() => void loadSyncs()} refreshing={loading || paging} />
      </PageActions>
      <TabsList variant="page">
        <TabsTrigger value="retl">Syncs</TabsTrigger>
        <TabsTrigger value="attribution">Ad clicks on orders</TabsTrigger>
      </TabsList>
      {access.error && <p role="alert">{access.error}</p>}
      {error && activeTab === "retl" ? (
        <div
          role="alert"
          className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3.5 py-2.5 text-xs text-ds-danger"
        >
          {error}
          <Button size="sm" variant="secondary" disabled={loading} onClick={() => void loadSyncs()}>Try again</Button>
        </div>
      ) : null}

      <TabsContent value="retl" className="m-0 min-w-0 space-y-5">
        {deletedName && (
          <p role="status" className="break-words text-sm text-ds-foreground">
            Deleted <bdi className="break-all">{deletedName}</bdi>. Klaviyo profiles are unchanged.
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-medium">Configured syncs</h2>
          <div className="flex flex-wrap gap-2">
            {canWrite && !setupOpen && <Button size="sm" variant="secondary" onClick={() => setSetupOpen(true)}>New Klaviyo sync</Button>}
            <Button size="sm" variant="secondary" aria-expanded={draftScope === "workspace"}
              onClick={() => setDraftScope(draftScope === "workspace" ? null : "workspace")}>
              {draftScope === "workspace" ? "Close sync drafts" : "Sync drafts"}
            </Button>
          </div>
        </div>
        {draftScope === "workspace" && <SyncDrafts panel={draftPanel} syncs={syncs} refresh={loadSyncs} />}
        {canWrite && <KlaviyoSetup refresh={loadSyncs} open={setupOpen} onClose={() => setSetupOpen(false)} />}

        {!loading && !error && !syncs.length && (
          <EmptyState icon={<Database aria-hidden="true" />} title="No warehouse syncs configured"
            description="Warehouse models and their latest results appear here after setup." />
        )}
        {(warehouse.length > 0 || (loading && !data)) && (
          <div className="[--aui-table-actions-width:13rem]">
            <DataTable<RetlSyncRecord> label="Warehouse syncs" rows={warehouse} rowId={sync => sync.id}
              state={loading && !data ? "loading" : "ready"}
              columns={[
                { id: "name", width: "17%", label: "Sync", phone: "primary", cell: sync => <>
                  {sync.name}
                  <span className="block text-[13px] text-ds-muted">Consent · {humanizeConsentScope(sync.default_consent_scope)}</span>
                </> },
                { id: "driver", width: "13%", label: "From", phone: "secondary", cell: sync =>
                  sync.driver === "postgres" ? "PostgreSQL" : sync.driver === "bigquery" ? "BigQuery" : sync.driver },
                { id: "event", width: "17%", label: "Makes", phone: "extra", cell: sync => eventLabel(sync.event_name) },
                { id: "interval", width: "12%", label: "How often", phone: "extra", cell: sync =>
                  sync.schedule_minutes === 60 ? "Every hour" : sync.schedule_minutes === 1440 ? "Every day"
                    : sync.schedule_minutes ? `Every ${formatCount(sync.schedule_minutes)} min` : "Manual run" },
                { id: "last", width: "11%", label: "Last run", phone: "value", cell: sync =>
                  sync.last_run_at ? formatTimestamp(sync.last_run_at) : "Never" },
                { id: "state", label: "Status", phone: "state", cell: sync => <>
                  {!sync.enabled && <StatusPill status="disabled" label="Disabled" />}
                  {sync.last_run_status ? <StatusPill status={sync.last_run_status}
                    label={sync.last_run_status === "ok" ? "Worked" : undefined} />
                    : sync.enabled && <StatusPill status="active" label="Enabled" />}
                </> },
              ]}
              rowActions={sync => <>
                <Button variant="secondary" size="sm" aria-expanded={selected === sync}
                  onClick={() => setExpandedSqlId(selected === sync ? null : sync.id)}>See query</Button>
                {canWrite && access.canWrite &&
                  <Button variant="secondary" size="sm" disabled={runningId !== null || loading}
                    onClick={() => setConfirmation(sync)}>{runningId === sync.id ? "Running…" : "Run now"}</Button>}
              </>}
            />
          </div>
        )}
        {warehouse.map(sync => {
          const result = results[sync.id];
          const summary = sync.last_run_summary;
          if (!result && !sync.last_run_error && !summary?.events_rejected && !summary?.held_by_consent) return null;
          return <div key={sync.id} className="space-y-1 text-sm">
            <strong className="font-medium">{sync.name}</strong>
            {sync.last_run_error && <p role="alert" className="text-ds-danger">{sync.last_run_error}</p>}
            {summary && (summary.events_rejected > 0 || !!summary.held_by_consent) &&
              <p>Last run · {formatCount(summary.events_rejected)} rejected
                {summary.held_by_consent != null && ` · ${formatCount(summary.held_by_consent)} held by consent`}</p>}
            {result && ("summary" in result
              ? <div role="status"><RunSummary summary={result.summary} /></div>
              : <p role="alert">{result.error}</p>)}
          </div>;
        })}
        {selected && (
          <Card key={selected.id}>
            <CardHeader className="flex-row items-center justify-between">
              <CardTitle>{selected.name} query</CardTitle>
              <Button variant="ghost" size="sm" onClick={() => setExpandedSqlId(null)}>Close</Button>
            </CardHeader>
            <CardContent className="space-y-3">
              <pre className="aui-mono overflow-x-auto rounded-ds-sm bg-ds-subtle px-4 py-3 text-[13px] leading-[22px]">{selected.query_sql}</pre>
              {selected.last_run_summary && (
                <>
                  <div className="flex flex-wrap items-center gap-3 text-[13px] text-ds-muted">
                    Last run
                    <RunSummary summary={{ ...selected.last_run_summary }} />
                  </div>
                  <RunComparison latest={selected.last_run_summary} />
                </>
              )}
              <RunHistory sync={selected} />
              <Disclosure summary="For developers">
                Mode {selected.sync_mode} · Primary key {selected.primary_key_column} · Event {selected.event_name}
              </Disclosure>
            </CardContent>
          </Card>
        )}
        {klaviyo.map((sync) => {
          const sqlOpen = expandedSqlId === sync.id;
          const customRunAvailable = sync.enabled &&
            sync.event_type === "identify" && sync.event_name === "identify" && sync.sync_mode === "upsert";
          const summary = sync.last_run_summary;
          return (
            <div
              key={sync.id}
              className="rounded-ds-md border border-ds-line bg-ds-subtle/40 p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-ds-foreground">
                      {sync.name}
                    </span>
                    <StatusPill
                      status={sync.enabled ? "active" : "disabled"}
                      label={sync.enabled ? "Enabled" : "Disabled"}
                    />
                    <Badge tone="neutral">{sync.driver}</Badge>
                    <Badge tone="neutral">{sync.sync_mode}</Badge>
                    <Badge tone="neutral">Klaviyo · Test mode</Badge>
                  </div>
                  <p className="text-xs text-ds-muted">
                    Emits <span className="aui-mono text-ds-foreground">{sync.event_name}</span>{" "}
                    · PK <span className="aui-mono text-ds-foreground">{sync.primary_key_column}</span>{" "}
                    {sync.klaviyo_test_revision && (
                      <>· Klaviyo external ID <span className="aui-mono text-ds-foreground">{sync.column_mapping?.user_id ?? sync.primary_key_column}</span>{" "}</>
                    )}
                    ·{" "}
                    {sync.schedule_minutes
                      ? `Every ${formatCount(sync.schedule_minutes)} min`
                      : "Manual run"}
                  </p>
                  <KlaviyoProfileColumns sync={sync} />
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {sync.last_run_status ? (
                    <StatusPill status={sync.last_run_status} />
                  ) : (
                    <Badge tone="neutral">Never run</Badge>
                  )}
                  <span className="aui-num text-ds-muted">
                    {formatRelativeTime(sync.last_run_at)}
                  </span>
                  {customRunAvailable && (
                    <Button size="sm" variant="secondary" aria-expanded={customRunId === sync.id}
                      onClick={() => setCustomRunId(customRunId === sync.id ? null : sync.id)}>
                      Custom run
                    </Button>
                  )}
                  {sync.klaviyo_test_revision && (
                    <Button size="sm" variant="secondary" aria-expanded={draftScope === sync.id}
                      onClick={() => setDraftScope(draftScope === sync.id ? null : sync.id)}>
                      Draft history
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setExpandedSqlId(sqlOpen ? null : sync.id)}
                  >
                    {sqlOpen ? "Hide query" : "See query"}
                  </Button>
                </div>
              </div>

              {customRunId === sync.id && customRunAvailable && (
                <CustomRun key={sync.klaviyo_test_revision} sync={sync} />
              )}

              <KlaviyoSyncControls
                key={`${canWrite}:${sync.enabled}:${sync.schedule_minutes}`}
                sync={sync}
                refresh={loadSyncs}
                onDeleted={() => {
                  setDeletedName(sync.name);
                  setData(current => current && { ...current, syncs: current.syncs.filter(row => row.id !== sync.id) });
                  void loadSyncs();
                  void refreshOverview();
                }}
              />

              {sync.last_run_error ? (
                <p className="mt-2 text-xs text-ds-danger">{sync.last_run_error}</p>
              ) : null}

              {sync.last_completed_summary ? (
                <div className="mt-3 border-t border-ds-line pt-3 text-xs text-ds-muted">
                  <p className="font-semibold text-ds-foreground">Last completed run</p>
                  <p className="aui-num mt-1">
                    {String(sync.last_completed_summary.rows_scanned)}{" "}
                    {sync.last_completed_summary.rows_scanned === 1 ? "row" : "rows"} scanned ·{" "}
                    {String(sync.last_completed_summary.queued_for_test ?? "—")} queued for test ·{" "}
                    {String(sync.last_completed_summary.held_by_consent ?? "—")} held by consent
                  </p>
                </div>
              ) : null}

              {summary ? (
                <div className="aui-num mt-3 border-t border-ds-line pt-3 text-xs text-ds-muted">
                  <p className="font-semibold text-ds-foreground">
                    {summary.phase === "Silent baseline" ? "Silent baseline" : "Latest changes"}
                  </p>
                  <p className="mt-1">
                    {String(summary.rows_scanned)} scanned · {String(summary.added)} new ·{" "}
                    {String(summary.updated)} updated · {String(summary.unchanged)} unchanged
                  </p>
                  <p className="mt-1">
                    {String(summary.queued_for_test ?? "—")} queued for test ·{" "}
                    {String(summary.held_by_consent ?? "—")} held by consent ·{" "}
                    {String(summary.events_rejected)} rejected
                  </p>
                </div>
              ) : null}

              {summary && <RunComparison latest={summary} />}

              {draftScope === sync.id && sync.klaviyo_test_revision && (
                <SyncDrafts panel={draftPanel} sync={sync} syncs={syncs} refresh={loadSyncs} />
              )}

              {sqlOpen ? (
                <pre className="aui-mono mt-3 overflow-x-auto rounded-ds-sm border border-ds-line bg-ds-card p-3 text-[0.75rem] text-ds-foreground">
                  {sync.query_sql}
                </pre>
              ) : null}
            </div>
          );
        })}
      </TabsContent>

      <TabsContent value="attribution" className="m-0 grid min-w-0 gap-3">
        <Card className="[--aui-table-actions-width:9rem]">
        <DataTable<OrderAttributionRow>
          label="Ad clicks on orders"
          rows={orders.rows}
          rowId={(row) => row.order_id}
          state={tableState}
          loadingRows={3}
          onRetry={loadSyncs}
          message={error ?? "No attributed orders recorded yet"}
          columns={[
            { id: "order", width: "9rem", label: "Order", phone: "primary", cell: (row) => <span className="font-medium">{row.order_id}</span> },
            { id: "consent", width: "11rem", label: "Consent", phone: "secondary", cell: (row) => row.consent_scope === "analytics" ? "Analytics only" : humanizeConsentScope(row.consent_scope) },
            { id: "clicks", label: "Ad clicks", phone: "extra", cell: (row) => adClickServices(row.click_ids) },
            { id: "touches", width: "8.5rem", label: "Visits before", phone: "extra", align: "right", cell: (row) => formatCount(row.touches.length) },
            { id: "time", width: "9rem", label: "Ordered", phone: "value", align: "right", cell: (row) => formatTimestamp(row.ordered_at).replace(/^(\d{1,2}:\d{2})$/, "Today, $1") },
          ]}
          rowActions={(row) => (
            <Link className="rounded-ds-sm border border-ds-line px-3 py-1.5 text-[13px] font-medium hover:bg-ds-subtle"
              href={`/debugger?tab=trace&order=${encodeURIComponent(row.order_id)}`}>Follow order</Link>
          )}
        />
        {tableState === "ready" && orders.rows.length > 0 && <div className="aui-table__footer">
          <span className="text-[13px] text-ds-muted">{orders.rows.length <= 25 ? "Up to 25 attributed orders" : `${formatCount(orders.rows.length)} attributed orders`}</span>
          {orders.next_cursor && <Button variant="secondary" size="sm" disabled={paging}
            onClick={() => void showMore()}>{paging ? "Loading…" : pageError ? "Try again" : "Show more"}</Button>}
        </div>}
        </Card>
        {pageError && <p role="alert" className="text-sm text-ds-danger">{pageError}</p>}
        {orders.rows.some((row) => Object.keys(row.click_ids).length > 0) && <Disclosure summary="For developers">
          {orders.rows.filter((row) => Object.keys(row.click_ids).length > 0).map((row) => (
            <p key={row.order_id}>Order {row.order_id} · {Object.keys(row.click_ids).join(", ")}</p>
          ))}
        </Disclosure>}
      </TabsContent>
      <Dialog open={confirmation !== null} onOpenChange={(open) => { if (!open) setConfirmation(null); }}>
        {confirmation && <DialogContent>
          <DialogHeader>
            <DialogTitle>Run {confirmation.name} now?</DialogTitle>
            <DialogDescription>Consent: {humanizeConsentScope(confirmation.default_consent_scope)}. Connections will run the saved query. Destination routing can send the resulting events.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setConfirmation(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => void run(confirmation)}>Run sync</Button>
          </DialogFooter>
        </DialogContent>}
      </Dialog>
    </Tabs>
  );
}
