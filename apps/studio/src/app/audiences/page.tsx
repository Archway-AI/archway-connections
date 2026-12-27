"use client";

import { useCallback, useEffect, useState } from "react";
import { Download, PieChart, RefreshCw } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  KpiCard,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import { StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount, formatRelativeTime, formatTimestamp } from "../../lib/format.ts";
import type { AudiencesResponse } from "../../lib/types.ts";
import { downloadStudioCsv, errorText, useStudioWriteAccess } from "../../lib/cdp-write-client.ts";
import { getOidcSessionEpoch } from "../../lib/oidc-session.ts";
import { CohortSyncsPanel } from "./CohortSyncsPanel.tsx";
import { ErrorAlert, WriteButton } from "./write-ui.tsx";

export default function AudiencesPage() {
  const { fetchJson, activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState("audiences");
  const [data, setData] = useState<AudiencesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadAudiences = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJson<AudiencesResponse>("/api/studio/audiences");
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load audiences.");
    } finally {
      setLoading(false);
    }
  }, [fetchJson]);

  useEffect(() => {
    void loadAudiences();
  }, [loadAudiences]);

  const exportCsv = async (kind: "audience_id" | "list_id", id: string) => {
    setExportingId(id);
    setExportError(null);
    try {
      await downloadStudioCsv(
        `/api/studio/profiles/export?${kind}=${encodeURIComponent(id)}`,
        activeWorkspaceId,
      );
    } catch (err) {
      setExportError(errorText(err, "Export failed."));
    } finally {
      setExportingId(null);
    }
  };

  const exportButton = (kind: "audience_id" | "list_id", id: string, name: string) => (
    <WriteButton
      canWrite={access.canWrite}
      variant="ghost"
      size="sm"
      className="gap-1"
      disabled={exportingId === id}
      aria-label={`Export ${name} as CSV`}
      onClick={() => void exportCsv(kind, id)}
    >
      <Download className="size-3.5" aria-hidden="true" />
      <span>{exportingId === id ? "Exporting…" : "Export CSV"}</span>
    </WriteButton>
  );

  if (data?.cdpDisabled) {
    return (
      <EmptyState
        eyebrow="Composable CDP"
        icon={<PieChart className="size-5 text-ds-muted" aria-hidden="true" />}
        title="Audiences & Journeys require Composable CDP"
        description="CDP is currently disabled on this Connections backend. Enable CDP to author dynamic audiences, static lists, journeys, and cohort sync outboxes."
      />
    );
  }

  const outbox = data?.cohort_outbox ?? null;

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList>
          <TabsTrigger value="audiences">
            Audiences ({formatCount(data?.audiences.length ?? 0)})
          </TabsTrigger>
          <TabsTrigger value="lists">
            Static lists ({formatCount(data?.lists.length ?? 0)})
          </TabsTrigger>
          <TabsTrigger value="journeys">
            Journeys ({formatCount(data?.journeys.length ?? 0)})
          </TabsTrigger>
          <TabsTrigger value="outbox">Cohort syncs</TabsTrigger>
        </TabsList>
        <Button
          variant="secondary"
          size="sm"
          disabled={loading}
          onClick={() => void loadAudiences()}
          className="gap-1.5"
        >
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          <span>Refresh</span>
        </Button>
      </div>

      <ErrorAlert message={exportError} />

      {error ? (
        <div
          role="alert"
          className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3.5 py-2.5 text-xs text-ds-danger"
        >
          {error}
        </div>
      ) : null}

      <TabsContent value="audiences" className="m-0">
        <Card>
          <CardHeader>
            <CardTitle>Saved audiences</CardTitle>
            <CardDescription>
              Compiled, consent-aware profile segments evaluated against your workspace Data Graph.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!loading && (data?.audiences.length ?? 0) === 0 ? (
              <EmptyState
                title="No saved audiences yet"
                description="Create audiences through the Connections CDP API or config-as-code."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[42rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Audience</th>
                      <th className="py-2 pr-3 font-medium">Portability tier</th>
                      <th className="py-2 pr-3 font-medium">Graph status</th>
                      <th className="py-2 pr-3 text-right font-medium">Holdout</th>
                      <th className="py-2 pr-3 text-right font-medium">Updated</th>
                      <th className="py-2 text-right font-medium">Export</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {(data?.audiences ?? []).map((aud) => (
                      <tr key={aud.audience_id}>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-ds-foreground">{aud.name}</div>
                          <div className="aui-mono text-[0.6875rem] text-ds-muted">
                            {aud.audience_id}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <Badge tone="neutral">{aud.portability_tier}</Badge>
                        </td>
                        <td className="py-2.5 pr-3">
                          <Badge tone={aud.graph_usable ? "ok" : "warn"}>
                            {aud.graph_usable ? "Usable" : "Needs rebuild"}
                          </Badge>
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                          {aud.holdout_pct > 0 ? `${aud.holdout_pct}%` : "-"}
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                          {formatRelativeTime(aud.updated_at)}
                        </td>
                        <td className="py-2.5 text-right">
                          {exportButton("audience_id", aud.audience_id, aud.name)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="lists" className="m-0">
        <Card>
          <CardHeader>
            <CardTitle>Static lists</CardTitle>
            <CardDescription>
              Curated profile lists for suppression, VIP cohorts, and manual targeting.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!loading && (data?.lists.length ?? 0) === 0 ? (
              <EmptyState
                title="No static lists yet"
                description="Static lists created in this workspace will appear here."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[38rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">List name</th>
                      <th className="py-2 pr-3 font-medium">Description</th>
                      <th className="py-2 pr-3 text-right font-medium">Updated</th>
                      <th className="py-2 text-right font-medium">Export</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {(data?.lists ?? []).map((list) => (
                      <tr key={list.list_id}>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-ds-foreground">{list.name}</div>
                          <div className="aui-mono text-[0.6875rem] text-ds-muted">
                            {list.list_id}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3 text-ds-muted">{list.description || "-"}</td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                          {formatRelativeTime(list.updated_at)}
                        </td>
                        <td className="py-2.5 text-right">
                          {exportButton("list_id", list.list_id, list.name)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="journeys" className="m-0">
        <Card>
          <CardHeader>
            <CardTitle>Journeys</CardTitle>
            <CardDescription>
              Multi-step customer lifecycle graphs with per-node governance controls.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!loading && (data?.journeys.length ?? 0) === 0 ? (
              <EmptyState
                title="No journeys published"
                description="Lifecycle journeys created for this workspace will appear here."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[36rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Journey</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 text-right font-medium">Version</th>
                      <th className="py-2 pr-3 text-right font-medium">Active runs</th>
                      <th className="py-2 text-right font-medium">Updated</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {(data?.journeys ?? []).map((j) => (
                      <tr key={j.journey_id}>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-ds-foreground">{j.name}</div>
                          <div className="aui-mono text-[0.6875rem] text-ds-muted">
                            {j.journey_id}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <StatusPill status={j.status} />
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                          {j.latest_version_num !== null ? `v${j.latest_version_num}` : "-"}
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right font-medium text-ds-foreground">
                          {formatCount(j.active_runs)}
                        </td>
                        <td className="aui-num py-2.5 text-right text-ds-muted">
                          {formatRelativeTime(j.updated_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="outbox" className="m-0 space-y-5">
        <CohortSyncsPanel
          key={`${activeWorkspaceId}:${getOidcSessionEpoch()}`}
          onChanged={() => void loadAudiences()}
        />

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <KpiCard
            label="Pending"
            value={outbox ? formatCount(outbox.counts.pending) : undefined}
            unavailable={!outbox}
          />
          <KpiCard
            label="Leased"
            value={outbox ? formatCount(outbox.counts.leased) : undefined}
            unavailable={!outbox}
          />
          <KpiCard
            label="Delivered"
            value={outbox ? formatCount(outbox.counts.delivered) : undefined}
            unavailable={!outbox}
          />
          <KpiCard
            label="Dead letter"
            value={outbox ? formatCount(outbox.counts.dead_letter) : undefined}
            unavailable={!outbox}
            deltaTone={outbox && outbox.counts.dead_letter > 0 ? "err" : "ok"}
          />
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Recent cohort sync outbox entries</CardTitle>
            <CardDescription>
              Ordered add/remove deltas dispatched to external ad platforms and CRMs.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!outbox || outbox.rows.length === 0 ? (
              <EmptyState
                title="Outbox is empty"
                description="No pending or recent audience cohort sync deltas."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[42rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Action</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 font-medium">Audience ID</th>
                      <th className="py-2 pr-3 text-right font-medium">Attempts</th>
                      <th className="py-2 pr-3 font-medium">Last error</th>
                      <th className="py-2 text-right font-medium">Updated</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {outbox.rows.map((row) => (
                      <tr key={row.id}>
                        <td className="py-2.5 pr-3">
                          <Badge tone={row.action === "add" ? "ok" : "warn"}>{row.action}</Badge>
                        </td>
                        <td className="py-2.5 pr-3">
                          <StatusPill status={row.status} />
                        </td>
                        <td className="aui-mono py-2.5 pr-3 text-ds-muted">
                          {row.audience_id.slice(0, 12)}…
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                          {formatCount(row.attempts)}
                        </td>
                        <td className="max-w-xs py-2.5 pr-3 text-ds-muted">
                          {row.last_error ?? "-"}
                        </td>
                        <td className="aui-num py-2.5 text-right text-ds-muted">
                          {formatTimestamp(row.updated_at)}
                        </td>
                      </tr>
                    ))}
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
