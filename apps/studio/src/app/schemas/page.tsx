"use client";

import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, RefreshCw, ShieldAlert } from "lucide-react";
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
import { StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount, formatRelativeTime, formatTimestamp } from "../../lib/format.ts";
import type { SchemasResponse } from "../../lib/types.ts";

export default function SchemasPage() {
  const { fetchJson } = useStudio();
  const [activeTab, setActiveTab] = useState("plans");
  const [data, setData] = useState<SchemasResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadSchemas = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJson<SchemasResponse>("/api/studio/schemas");
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load governance data.");
    } finally {
      setLoading(false);
    }
  }, [fetchJson]);

  useEffect(() => {
    void loadSchemas();
  }, [loadSchemas]);

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList>
          <TabsTrigger value="plans">
            Tracking plans ({formatCount(data?.tracking_plans.length ?? 0)})
          </TabsTrigger>
          <TabsTrigger value="violations">
            Contract violations ({formatCount(data?.violations.length ?? 0)})
          </TabsTrigger>
          <TabsTrigger value="rejections">
            Engine rejections ({formatCount(data?.engine_rejections.length ?? 0)})
          </TabsTrigger>
          <TabsTrigger value="erasures">
            Privacy erasures ({formatCount(data?.erasures.length ?? 0)})
          </TabsTrigger>
        </TabsList>
        <Button
          variant="secondary"
          size="sm"
          disabled={loading}
          onClick={() => void loadSchemas()}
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

      <TabsContent value="plans" className="m-0">
        <Card>
          <CardHeader>
            <CardTitle>Tracking plans</CardTitle>
            <CardDescription>
              Versioned event contracts enforced at ingress before events route to destinations.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!loading && (data?.tracking_plans.length ?? 0) === 0 ? (
              <EmptyState
                icon={<CheckCircle2 className="size-5 text-ds-muted" aria-hidden="true" />}
                title="No tracking plans configured"
                description="Define a tracking plan via the Connections config-as-code CLI to enforce event schemas."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[38rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Plan name</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 font-medium">Enforcement</th>
                      <th className="py-2 pr-3 text-right font-medium">Event rules</th>
                      <th className="py-2 pr-3 text-right font-medium">Version</th>
                      <th className="py-2 text-right font-medium">Updated</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {(data?.tracking_plans ?? []).map((plan) => (
                      <tr key={plan.id} className="hover:bg-ds-subtle/60">
                        <td className="py-2.5 pr-3 font-medium text-ds-foreground">{plan.name}</td>
                        <td className="py-2.5 pr-3">
                          <StatusPill status={plan.status} />
                        </td>
                        <td className="py-2.5 pr-3">
                          <Badge tone="neutral">{plan.enforcement_mode}</Badge>
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                          {formatCount(Object.keys(plan.rules?.events ?? {}).length)}
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                          v{plan.version}
                        </td>
                        <td className="aui-num py-2.5 text-right text-ds-muted">
                          {formatRelativeTime(plan.updated_at)}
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

      <TabsContent value="violations" className="m-0">
        <Card>
          <CardHeader>
            <CardTitle>Contract violations</CardTitle>
            <CardDescription>
              Recent events flagged or blocked by an active tracking plan.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!loading && (data?.violations.length ?? 0) === 0 ? (
              <EmptyState
                title="No contract violations"
                description="Incoming events are complying with your active tracking plans."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[42rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Event</th>
                      <th className="py-2 pr-3 font-medium">Rule code</th>
                      <th className="py-2 pr-3 font-medium">Action</th>
                      <th className="py-2 pr-3 font-medium">Sample path</th>
                      <th className="py-2 text-right font-medium">Occurred</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {(data?.violations ?? []).map((v) => (
                      <tr key={String(v.id)}>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-ds-foreground">{v.event_name}</div>
                          <div className="aui-mono text-[0.6875rem] text-ds-muted">
                            {v.event_id}
                          </div>
                        </td>
                        <td className="aui-mono py-2.5 pr-3 text-ds-danger">{v.rule_code}</td>
                        <td className="py-2.5 pr-3">
                          <Badge tone={v.action_taken === "block" ? "err" : "warn"}>
                            {v.action_taken}
                          </Badge>
                        </td>
                        <td className="aui-mono py-2.5 pr-3 text-ds-muted">
                          {v.sample_path ?? "-"}
                        </td>
                        <td className="aui-num py-2.5 text-right text-ds-muted">
                          {formatTimestamp(v.occurred_at)}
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

      <TabsContent value="rejections" className="m-0">
        <Card>
          <CardHeader>
            <CardTitle>Engine rejections</CardTitle>
            <CardDescription>
              Commerce engine webhooks rejected during HMAC, replay window, or schema validation.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!loading && (data?.engine_rejections.length ?? 0) === 0 ? (
              <EmptyState
                icon={<ShieldAlert className="size-5 text-ds-muted" aria-hidden="true" />}
                title="No engine rejections"
                description="All verified commerce webhooks passed signature and schema verification."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[42rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Topic</th>
                      <th className="py-2 pr-3 font-medium">Code</th>
                      <th className="py-2 pr-3 font-medium">Order / Refund</th>
                      <th className="py-2 pr-3 font-medium">Error</th>
                      <th className="py-2 text-right font-medium">Time</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {(data?.engine_rejections ?? []).map((rej) => (
                      <tr key={String(rej.id)}>
                        <td className="py-2.5 pr-3 font-medium text-ds-foreground">{rej.topic}</td>
                        <td className="aui-mono py-2.5 pr-3 text-ds-danger">{rej.code}</td>
                        <td className="aui-mono py-2.5 pr-3 text-ds-muted">
                          {rej.order_id ?? rej.refund_id ?? "-"}
                        </td>
                        <td className="max-w-xs py-2.5 pr-3 text-ds-muted">{rej.error}</td>
                        <td className="aui-num py-2.5 text-right text-ds-muted">
                          {formatTimestamp(rej.created_at)}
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

      <TabsContent value="erasures" className="m-0">
        <Card>
          <CardHeader>
            <CardTitle>Privacy erasures</CardTitle>
            <CardDescription>
              Completed and in-progress GDPR / CCPA right-to-erasure requests and tombstone audits.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!loading && (data?.erasures.length ?? 0) === 0 ? (
              <EmptyState
                title="No erasure requests recorded"
                description="Privacy erasure requests submitted for this workspace will appear here."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[42rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Reference / ID</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 text-right font-medium">Keys</th>
                      <th className="py-2 pr-3 text-right font-medium">Events deleted</th>
                      <th className="py-2 pr-3 text-right font-medium">Deliveries cancelled</th>
                      <th className="py-2 text-right font-medium">Requested</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {(data?.erasures ?? []).map((er) => (
                      <tr key={er.id}>
                        <td className="py-2.5 pr-3">
                          <div className="font-medium text-ds-foreground">
                            {er.reference ?? "Erasure request"}
                          </div>
                          <div className="aui-mono text-[0.6875rem] text-ds-muted">{er.id}</div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <StatusPill status={er.status} />
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                          {formatCount(er.key_count)}
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                          {formatCount(er.events_deleted)}
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                          {formatCount(er.deliveries_cancelled)}
                        </td>
                        <td className="aui-num py-2.5 text-right text-ds-muted">
                          {formatTimestamp(er.requested_at)}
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
