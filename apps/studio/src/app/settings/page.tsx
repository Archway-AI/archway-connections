"use client";

import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  SelectField,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount, formatTimestamp } from "../../lib/format.ts";
import type { DataGraphSnapshot, SyncsResponse } from "../../lib/types.ts";

export default function SettingsPage() {
  const {
    overview,
    consoleSession,
    activeWorkspaceId,
    selectWorkspaceId,
    fetchJson,
    signOutConsole,
  } = useStudio();
  const [dataGraph, setDataGraph] = useState<DataGraphSnapshot | null>(null);
  const [graphCdpDisabled, setGraphCdpDisabled] = useState(false);

  useEffect(() => {
    let active = true;
    void fetchJson<SyncsResponse>("/api/studio/syncs")
      .then((res) => {
        if (!active) return;
        setDataGraph(res.data_graph);
        setGraphCdpDisabled(res.cdpDisabled === true);
      })
      .catch(() => {
        // Non-blocking settings metadata.
      });
    return () => {
      active = false;
    };
  }, [fetchJson]);

  const ws = overview?.workspace;
  const sessionCtx = overview?.session_context;
  const allowedWorkspaces = sessionCtx?.allowed_workspace_ids ?? [];
  const modelCount = dataGraph?.graph?.models ? Object.keys(dataGraph.graph.models).length : 0;
  const relationCount = dataGraph?.graph?.relations?.length ?? 0;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="grid gap-6 lg:grid-cols-2">
        {/* Workspace Information */}
        <Card>
          <CardHeader>
            <CardTitle>Workspace</CardTitle>
            <CardDescription>
              Active Connections workspace bound to your Archway Console session.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <dl className="space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ds-line-soft pb-2.5">
                <dt className="text-ds-muted">Workspace name</dt>
                <dd className="font-medium text-ds-foreground">{ws?.name ?? "-"}</dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ds-line-soft pb-2.5">
                <dt className="text-ds-muted">Slug</dt>
                <dd className="aui-mono text-ds-foreground">{ws?.slug ?? "-"}</dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ds-line-soft pb-2.5">
                <dt className="text-ds-muted">Workspace ID</dt>
                <dd className="aui-mono text-ds-foreground">{ws?.id ?? activeWorkspaceId ?? "-"}</dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <dt className="text-ds-muted">Shop domain</dt>
                <dd className="aui-mono text-ds-foreground">{ws?.shop_domain ?? "-"}</dd>
              </div>
            </dl>

            {allowedWorkspaces.length > 1 ? (
              <div className="mt-4 space-y-1.5 border-t border-ds-line pt-4">
                <label className="text-xs font-medium text-ds-foreground">
                  Switch authorized workspace
                </label>
                <SelectField
                  aria-label="Select workspace"
                  value={activeWorkspaceId ?? allowedWorkspaces[0] ?? ""}
                  onValueChange={selectWorkspaceId}
                  options={allowedWorkspaces.map((id) => ({ value: id, label: id }))}
                />
              </div>
            ) : null}
          </CardContent>
        </Card>

        {/* Shadow / Dry-Run Fence Status */}
        <Card>
          <CardHeader className="flex flex-row items-start justify-between gap-2">
            <div>
              <CardTitle>Delivery safety fence</CardTitle>
              <CardDescription>
                Server-enforced outbound shadow dry-run and CDP availability status.
              </CardDescription>
            </div>
            <ShieldCheck className="size-4 text-ds-muted" aria-hidden="true" />
          </CardHeader>
          <CardContent className="space-y-4 text-xs">
            <div className="flex items-center justify-between gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3.5">
              <div className="space-y-0.5">
                <div className="font-medium text-ds-foreground">Shadow / dry-run mode</div>
                <p className="text-ds-muted">
                  {overview?.dry_run_mode
                    ? "Outbound third-party destination deliveries are currently fenced."
                    : "Enabled destinations deliver live events according to consent rules."}
                </p>
              </div>
              <Badge tone={overview?.dry_run_mode ? "warn" : "ok"}>
                {overview?.dry_run_mode ? "Shadow" : "Live"}
              </Badge>
            </div>

            <div className="flex items-center justify-between gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3.5">
              <div className="space-y-0.5">
                <div className="font-medium text-ds-foreground">Composable CDP</div>
                <p className="text-ds-muted">
                  {overview?.cdp_enabled
                    ? "Unified profiles, identity resolution, audiences, and journeys are active."
                    : "Event routing mode only; CDP tables are disabled."}
                </p>
              </div>
              <Badge tone={overview?.cdp_enabled ? "ok" : "neutral"}>
                {overview?.cdp_enabled ? "Enabled" : "Disabled"}
              </Badge>
            </div>
          </CardContent>
        </Card>

        {/* Data Graph Summary */}
        <Card>
          <CardHeader>
            <CardTitle>Data Graph</CardTitle>
            <CardDescription>
              Schema governance controlling profile segmentation and column export access.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {graphCdpDisabled ? (
              <p className="text-xs text-ds-muted">
                Composable CDP is disabled on this workspace.
              </p>
            ) : dataGraph ? (
              <dl className="space-y-3 text-xs">
                <div className="flex items-center justify-between gap-2 border-b border-ds-line-soft pb-2.5">
                  <dt className="text-ds-muted">Graph mode</dt>
                  <dd>
                    <Badge tone={dataGraph.isDefault ? "neutral" : "ok"}>
                      {dataGraph.isDefault ? "Default schema" : "Governed custom graph"}
                    </Badge>
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 border-b border-ds-line-soft pb-2.5">
                  <dt className="text-ds-muted">Version</dt>
                  <dd className="aui-num font-medium text-ds-foreground">v{dataGraph.version}</dd>
                </div>
                <div className="flex items-center justify-between gap-2 border-b border-ds-line-soft pb-2.5">
                  <dt className="text-ds-muted">Parent model</dt>
                  <dd className="aui-mono text-ds-foreground">
                    {dataGraph.graph?.parentModel ?? "-"}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-ds-muted">Models / Relations</dt>
                  <dd className="aui-num font-medium text-ds-foreground">
                    {formatCount(modelCount)} / {formatCount(relationCount)}
                  </dd>
                </div>
              </dl>
            ) : (
              <p className="text-xs text-ds-muted">Data graph metadata unavailable.</p>
            )}
          </CardContent>
        </Card>

        {/* Console OIDC Session */}
        <Card>
          <CardHeader>
            <CardTitle>Console OIDC session</CardTitle>
            <CardDescription>
              Verified operator identity and authorization scope for this browser session.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <dl className="space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ds-line-soft pb-2">
                <dt className="text-ds-muted">Actor</dt>
                <dd className="aui-mono text-ds-foreground">
                  {sessionCtx?.actor ?? consoleSession?.claims.sub ?? "-"}
                </dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ds-line-soft pb-2">
                <dt className="text-ds-muted">Organization ID</dt>
                <dd className="aui-mono text-ds-foreground">
                  {sessionCtx?.org_id ?? consoleSession?.claims.orgId ?? "-"}
                </dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ds-line-soft pb-2">
                <dt className="text-ds-muted">Store binding</dt>
                <dd className="aui-mono text-ds-foreground">
                  {sessionCtx?.store_id ?? consoleSession?.storeId ?? "Org-scoped"}
                </dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ds-line-soft pb-2">
                <dt className="text-ds-muted">Local role</dt>
                <dd>
                  <Badge tone="accent">{sessionCtx?.local_role ?? "-"}</Badge>
                </dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <dt className="text-ds-muted">Session expires</dt>
                <dd className="aui-num text-ds-muted">
                  {consoleSession
                    ? formatTimestamp(new Date(consoleSession.expiresAt).toISOString())
                    : "-"}
                </dd>
              </div>
            </dl>
            <div className="pt-1">
              <Button variant="secondary" size="sm" onClick={signOutConsole}>
                Sign out
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
