"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Database, RefreshCw } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import { ConsentPill, StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount, formatRelativeTime, formatTimestamp } from "../../lib/format.ts";
import { KlaviyoProfileColumns, KlaviyoSetup, KlaviyoSyncControls } from "./KlaviyoSync.tsx";
import { CustomRun } from "./CustomRun.tsx";
import { ScheduleDrafts } from "./ScheduleDrafts.tsx";
import { RunHistory } from "./RunHistory.tsx";
import type { RetlRunSummary, SyncsResponse } from "../../lib/types.ts";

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
  const { fetchJson, canWrite, refreshOverview } = useStudio();
  const [activeTab, setActiveTab] = useState("retl");
  const defaultTabAppliedRef = useRef(false);
  const latestLoad = useRef(0);
  const [data, setData] = useState<SyncsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draftScope, setDraftScope] = useState<string | null>(null);
  const [customRunId, setCustomRunId] = useState<string | null>(null);
  const [expandedSqlId, setExpandedSqlId] = useState<string | null>(null);
  const [deletedName, setDeletedName] = useState<string | null>(null);

  const loadSyncs = useCallback(async () => {
    const request = ++latestLoad.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJson<SyncsResponse>("/api/studio/syncs");
      if (request !== latestLoad.current) return;
      setData(res);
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
  const attributionRows = data?.order_attribution.rows ?? [];

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList className="max-w-full">
          <TabsTrigger value="retl" className="max-sm:px-2 max-sm:text-xs">
            Warehouse syncs ({formatCount(syncs.length)})
          </TabsTrigger>
          <TabsTrigger value="attribution" className="max-sm:px-2 max-sm:text-xs">
            Order attribution ({formatCount(attributionRows.length)})
          </TabsTrigger>
        </TabsList>
        <Button
          variant="secondary"
          size="sm"
          disabled={loading}
          onClick={() => void loadSyncs()}
          className="gap-1.5"
        >
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          <span>Refresh</span>
        </Button>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3.5 py-2.5 text-xs text-ds-danger"
        >
          {error}
        </div>
      ) : null}

      <TabsContent value="retl" className="m-0 min-w-0 space-y-4">
        {deletedName && (
          <p role="status" className="break-words text-sm text-ds-foreground">
            Deleted <bdi className="break-all">{deletedName}</bdi>. Klaviyo profiles are unchanged.
          </p>
        )}
        {canWrite ? <KlaviyoSetup refresh={loadSyncs} /> : null}
        <Card>
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle>Reverse ETL warehouse syncs</CardTitle>
              <Button size="sm" variant="secondary" aria-expanded={draftScope === "workspace"}
                onClick={() => setDraftScope(draftScope === "workspace" ? null : "workspace")}>
                Schedule drafts
              </Button>
            </div>
            <CardDescription>
              Scheduled SQL queries pulling modeled warehouse rows into Connections events and
              destinations.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {draftScope === "workspace" && (
              <ScheduleDrafts syncs={syncs} refresh={loadSyncs} />
            )}
            {!loading && syncs.length === 0 ? (
              <EmptyState
                icon={<Database className="size-5 text-ds-muted" aria-hidden="true" />}
                title="No warehouse syncs configured"
                description="Warehouse models and their latest results appear here after setup."
              />
            ) : (
              <div className="space-y-3">
                {syncs.map((sync) => {
                  const sqlOpen = expandedSqlId === sync.id;
                  const customRunAvailable = sync.enabled && sync.klaviyo_test_revision &&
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
                            <span className="text-sm font-semibold text-ds-foreground">
                              {sync.name}
                            </span>
                            <StatusPill
                              status={sync.enabled ? "active" : "disabled"}
                              label={sync.enabled ? "Enabled" : "Disabled"}
                            />
                            <Badge tone="neutral">{sync.driver}</Badge>
                            <Badge tone="neutral">{sync.sync_mode}</Badge>
                            {sync.klaviyo_test_revision ? (
                              <Badge tone="neutral">Klaviyo · Test mode</Badge>
                            ) : (
                              <ConsentPill scope={sync.default_consent_scope} />
                            )}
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
                          {sync.klaviyo_test_revision && <KlaviyoProfileColumns sync={sync} />}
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
                            {sqlOpen ? "Hide SQL" : "Inspect SQL"}
                          </Button>
                        </div>
                      </div>

                      {customRunId === sync.id && customRunAvailable && (
                        <CustomRun key={sync.klaviyo_test_revision} sync={sync} />
                      )}

                      {draftScope === sync.id && sync.klaviyo_test_revision && (
                        <ScheduleDrafts sync={sync} syncs={syncs} refresh={loadSyncs} />
                      )}

                      {sync.klaviyo_test_revision ? (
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
                      ) : <RunHistory sync={sync} />}

                      {sync.last_run_error ? (
                        <p className="mt-2 text-xs text-ds-danger">{sync.last_run_error}</p>
                      ) : null}

                      {sync.klaviyo_test_revision && sync.last_completed_summary ? (
                        <div className="mt-3 border-t border-ds-line pt-3 text-xs text-ds-muted">
                          <p className="font-semibold text-ds-foreground">Last completed run</p>
                          <p className="aui-num mt-1">
                            {String(sync.last_completed_summary.rows_scanned)}{" "}
                            {sync.last_completed_summary.rows_scanned === 1 ? "row" : "rows"} scanned ·{" "}
                            {String(sync.last_completed_summary.queued_for_test ?? 0)} queued for test ·{" "}
                            {String(sync.last_completed_summary.held_by_consent ?? 0)} held by consent
                          </p>
                        </div>
                      ) : null}

                      {summary && sync.klaviyo_test_revision ? (
                        <div className="aui-num mt-3 border-t border-ds-line pt-3 text-xs text-ds-muted">
                          <p className="font-semibold text-ds-foreground">
                            {summary.phase === "Silent baseline" ? "Silent baseline" : "Latest changes"}
                          </p>
                          <p className="mt-1">
                            {String(summary.rows_scanned)} scanned · {String(summary.added)} new ·{" "}
                            {String(summary.updated)} updated · {String(summary.unchanged)} unchanged
                          </p>
                          <p className="mt-1">
                            {String(summary.queued_for_test ?? 0)} queued for test ·{" "}
                            {String(summary.held_by_consent ?? 0)} held by consent ·{" "}
                            {String(summary.events_rejected)} rejected
                          </p>
                        </div>
                      ) : summary && Object.keys(summary).length > 0 ? (
                        <div className="mt-2 flex flex-wrap gap-3 text-[0.75rem] text-ds-muted">
                          {Object.entries(summary).filter(([k]) => k !== "previous").map(([k, v]) => (
                            <span key={k} className="aui-num">
                              {k.replaceAll("_", " ")}:{" "}
                              <strong className="font-medium text-ds-foreground">
                                {typeof v === "number" ? formatCount(v) : String(v)}
                              </strong>
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {summary && <RunComparison latest={summary} />}

                      {sqlOpen ? (
                        <pre className="aui-mono mt-3 overflow-x-auto rounded-ds-sm border border-ds-line bg-ds-card p-3 text-[0.75rem] text-ds-foreground">
                          {sync.query_sql}
                        </pre>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="attribution" className="m-0">
        <Card>
          <CardHeader>
            <CardTitle>Order attribution</CardTitle>
            <CardDescription>
              Consent-governed paid order attribution facts linking verified orders to touchpoints
              and click IDs.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!loading && attributionRows.length === 0 ? (
              <EmptyState
                title="No attributed orders recorded yet"
                description="Signed paid orders with analytics or marketing consent will appear here."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[42rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Order ID</th>
                      <th className="py-2 pr-3 font-medium">Consent scope</th>
                      <th className="py-2 pr-3 text-right font-medium">Click IDs</th>
                      <th className="py-2 pr-3 text-right font-medium">Touches</th>
                      <th className="py-2 pr-3 text-right font-medium">Ordered at</th>
                      <th className="py-2 text-right font-medium">Trace</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {attributionRows.map((row) => {
                      const clickKeys = Object.keys(row.click_ids ?? {});
                      return (
                        <tr key={row.order_id} className="hover:bg-ds-subtle/60">
                          <td className="aui-mono py-2.5 pr-3 font-medium text-ds-foreground">
                            {row.order_id}
                          </td>
                          <td className="py-2.5 pr-3">
                            <ConsentPill scope={row.consent_scope} />
                          </td>
                          <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                            {formatCount(clickKeys.length)}
                            {clickKeys.length > 0 ? (
                              <span className="aui-mono ml-1.5 text-[0.6875rem] text-ds-muted">
                                ({clickKeys.slice(0, 3).join(", ")})
                              </span>
                            ) : null}
                          </td>
                          <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                            {formatCount(row.touches?.length ?? 0)}
                          </td>
                          <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                            {formatTimestamp(row.ordered_at)}
                          </td>
                          <td className="py-2.5 text-right">
                            <Link
                              href={`/debugger?tab=trace&order=${encodeURIComponent(row.order_id)}`}
                              className="font-medium text-ds-accent hover:underline"
                            >
                              Trace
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
      </TabsContent>
    </Tabs>
  );
}
