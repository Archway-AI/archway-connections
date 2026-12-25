"use client";

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileCode2,
  GitCompare,
  ShieldCheck,
} from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  SelectField,
  type BadgeTone,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount, formatTimestamp } from "../../lib/format.ts";
import { StudioApiError } from "../../lib/studio-client.ts";
import type {
  ConfigDiffResponse,
  ConfigExportV1Response,
  DataGraphSnapshot,
  SyncsResponse,
} from "../../lib/types.ts";

type ExportState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly data: ConfigExportV1Response }
  | { readonly status: "blocked"; readonly message: string }
  | { readonly status: "error"; readonly message: string };

interface DiffChange {
  readonly section: string;
  readonly key: string;
  readonly action: string;
}

interface DiffView {
  readonly hasChanges: boolean;
  readonly counts: ReadonlyArray<readonly [string, number]>;
  readonly changes: readonly DiffChange[];
  readonly warnings: readonly string[];
  readonly risk: { readonly level: string; readonly reasons: readonly string[] } | null;
  readonly raw: ConfigDiffResponse;
}

type DiffState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "result"; readonly view: DiffView }
  | {
      readonly status: "invalid";
      readonly message: string;
      readonly issues: readonly unknown[];
      readonly warnings: readonly unknown[];
    }
  | { readonly status: "error"; readonly message: string };

const ACTION_TONE: Readonly<Record<string, BadgeTone>> = {
  create: "ok",
  update: "warn",
  delete: "err",
};

const RISK_TONE: Readonly<Record<string, BadgeTone>> = {
  none: "neutral",
  low: "ok",
  medium: "warn",
  high: "err",
};

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asStrings(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.map((v) => (typeof v === "string" ? v : JSON.stringify(v))) : [];
}

function asChanges(value: unknown): readonly DiffChange[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const rec = asRecord(item);
    return {
      section: String(rec["section"] ?? rec["resource"] ?? "-"),
      key: String(rec["key"] ?? "-"),
      action: String(rec["action"] ?? "-"),
    };
  });
}

function countEntries(value: unknown): ReadonlyArray<readonly [string, number]> {
  return Object.entries(asRecord(value)).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number",
  );
}

/** The diff route answers in the v1 plan shape, or the legacy `{ diff }` shape for configs without `schema`. */
function normalizeDiff(res: ConfigDiffResponse): DiffView {
  const legacy = asRecord(res["diff"]);
  if (Object.keys(legacy).length > 0) {
    return {
      hasChanges: legacy["inSync"] !== true,
      counts: countEntries(legacy["counts"]),
      changes: asChanges(legacy["changes"]),
      warnings: asStrings(legacy["warnings"]),
      risk: null,
      raw: res,
    };
  }
  const risk = asRecord(res["risk"]);
  return {
    hasChanges: res["has_changes"] === true,
    counts: countEntries(res["summary"]),
    changes: asChanges(res["changes"]),
    warnings: asStrings(res["warnings"]),
    risk:
      typeof risk["level"] === "string"
        ? { level: risk["level"], reasons: asStrings(risk["reasons"]) }
        : null,
    raw: res,
  };
}

function describeIssue(issue: unknown): { readonly path: string | null; readonly message: string } {
  if (typeof issue === "string") return { path: null, message: issue };
  const rec = asRecord(issue);
  const rawPath = rec["path"];
  const path = Array.isArray(rawPath)
    ? rawPath.join(".")
    : typeof rawPath === "string"
      ? rawPath
      : null;
  const message =
    typeof rec["message"] === "string" ? rec["message"] : JSON.stringify(issue);
  return { path: path || null, message };
}

function isExportBlocked(err: StudioApiError): boolean {
  return err.status === 409 || err.code.toLowerCase() === "export_blocked_raw_secret";
}

const textareaClass =
  "aui-mono min-h-[16rem] w-full rounded-ds-sm border border-ds-line bg-ds-card p-3 text-[0.75rem] leading-relaxed text-ds-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ds-accent";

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
                <div className="font-medium text-ds-foreground">Customer data platform (CDP)</div>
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
                The customer data platform (CDP) is disabled on this workspace.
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

      <ConfigAsCodeCard />
    </div>
  );
}

function ConfigAsCodeCard() {
  const { fetchJson, mutateJson } = useStudio();
  const [exportState, setExportState] = useState<ExportState>({ status: "idle" });
  const [previewOpen, setPreviewOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [diffText, setDiffText] = useState("");
  const [diffState, setDiffState] = useState<DiffState>({ status: "idle" });

  const exported = exportState.status === "loaded" ? exportState.data : null;
  const exportedJson = exported ? JSON.stringify(exported.config, null, 2) : "";

  const runExport = async () => {
    setExportState({ status: "loading" });
    try {
      const data = await fetchJson<ConfigExportV1Response>("/api/studio/config/export");
      setExportState({ status: "loaded", data });
    } catch (err) {
      if (err instanceof StudioApiError && isExportBlocked(err)) {
        setExportState({
          status: "blocked",
          message: err.message === err.code ? "A secret reference is not sealed." : err.message,
        });
        return;
      }
      setExportState({
        status: "error",
        message: err instanceof Error ? err.message : "Could not export the workspace config.",
      });
    }
  };

  const copyExport = () => {
    if (!exportedJson) return;
    void navigator.clipboard?.writeText(exportedJson);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const downloadExport = () => {
    if (!exported) return;
    const blob = new Blob([`${exportedJson}\n`], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `connections-config-${exported.revision.slice(0, 12) || "export"}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const runDiff = async () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(diffText);
    } catch (err) {
      setDiffState({
        status: "error",
        message: `The config is not valid JSON: ${err instanceof Error ? err.message : "parse error"}`,
      });
      return;
    }
    setDiffState({ status: "loading" });
    try {
      const res = await mutateJson<ConfigDiffResponse>("/api/studio/config/diff", {
        method: "POST",
        body: { config: parsed },
      });
      setDiffState({ status: "result", view: normalizeDiff(res) });
    } catch (err) {
      if (err instanceof StudioApiError && err.status === 400) {
        const validation = asRecord(err.payload?.["validation"]);
        const issues = err.issues ?? (Array.isArray(validation["issues"]) ? validation["issues"] : []);
        const warningsRaw = err.payload?.["warnings"] ?? validation["warnings"];
        setDiffState({
          status: "invalid",
          message: err.message === err.code ? "The desired config failed validation." : err.message,
          issues,
          warnings: Array.isArray(warningsRaw) ? warningsRaw : [],
        });
        return;
      }
      if (err instanceof StudioApiError && isExportBlocked(err)) {
        setDiffState({
          status: "error",
          message: "The current workspace config holds an unsealed secret, so it cannot be compared yet.",
        });
        return;
      }
      setDiffState({
        status: "error",
        message: err instanceof Error ? err.message : "Could not preview the diff.",
      });
    }
  };

  return (
    <Card className="min-w-0">
      <CardHeader className="flex flex-row items-start justify-between gap-2">
        <div className="min-w-0">
          <CardTitle>Config-as-Code</CardTitle>
          <CardDescription>
            Export this workspace as a versioned config document and preview how an edited copy
            would differ. Nothing here applies changes. Applies run through reviewed CLI and CI
            workflows.
          </CardDescription>
        </div>
        <FileCode2 className="size-4 shrink-0 text-ds-muted" aria-hidden="true" />
      </CardHeader>
      <CardContent className="min-w-0 space-y-6">
        <section className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              disabled={exportState.status === "loading"}
              onClick={() => void runExport()}
            >
              {exportState.status === "loading" ? "Exporting…" : "Export current config"}
            </Button>
            {exported ? (
              <>
                <Button variant="secondary" size="sm" className="gap-1.5" onClick={copyExport}>
                  {copied ? (
                    <Check className="size-3.5 text-ds-success" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3.5" aria-hidden="true" />
                  )}
                  <span>{copied ? "Copied" : "Copy JSON"}</span>
                </Button>
                <Button variant="secondary" size="sm" className="gap-1.5" onClick={downloadExport}>
                  <Download className="size-3.5" aria-hidden="true" />
                  <span>Download .json</span>
                </Button>
              </>
            ) : null}
          </div>

          {exportState.status === "blocked" ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3.5 py-2.5 text-xs text-ds-danger"
            >
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <div className="min-w-0 space-y-0.5">
                <div className="font-medium">Export blocked: a raw secret is still in the config.</div>
                <p className="break-words">
                  {exportState.message} Move the value into a sealed secret reference, then export
                  again.
                </p>
              </div>
            </div>
          ) : null}
          {exportState.status === "error" ? (
            <p role="alert" className="text-xs text-ds-danger">
              {exportState.message}
            </p>
          ) : null}

          {exported ? (
            <div className="min-w-0 space-y-3">
              <dl className="grid min-w-0 gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-xs sm:grid-cols-3">
                <div className="min-w-0">
                  <dt className="text-ds-muted">Schema version</dt>
                  <dd className="aui-num mt-0.5 font-medium text-ds-foreground">
                    {exported.schema_version}
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-ds-muted">Revision</dt>
                  <dd className="aui-mono mt-0.5 break-all text-ds-foreground">{exported.revision}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-ds-muted">Content SHA-256</dt>
                  <dd className="aui-mono mt-0.5 break-all text-ds-foreground">
                    {exported.content_sha256}
                  </dd>
                </div>
              </dl>
              <button
                type="button"
                aria-expanded={previewOpen}
                onClick={() => setPreviewOpen((o) => !o)}
                className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-ds-accent hover:underline"
              >
                {previewOpen ? (
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                )}
                {previewOpen ? "Hide JSON preview" : "Show JSON preview"}
              </button>
              {previewOpen ? (
                <pre className="aui-mono max-h-[28rem] max-w-full overflow-auto rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-[0.75rem] leading-relaxed text-ds-foreground">
                  {exportedJson}
                </pre>
              ) : null}
            </div>
          ) : null}
        </section>

        <section className="min-w-0 space-y-3 border-t border-ds-line pt-5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <h3 className="flex items-center gap-1.5 text-sm font-semibold text-ds-foreground">
                <GitCompare className="size-4 text-ds-muted" aria-hidden="true" />
                Dry-run config diff
              </h3>
              <p className="text-xs text-ds-muted">
                Paste or edit a config document, then preview what would change. This is a safe,
                read-only preview available to every console role.
              </p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              disabled={!exported}
              title={exported ? undefined : "Export the current config first"}
              onClick={() => {
                setDiffText(exportedJson);
                setDiffState({ status: "idle" });
              }}
            >
              Load exported config
            </Button>
          </div>
          <textarea
            aria-label="Desired config JSON"
            value={diffText}
            onChange={(e) => setDiffText(e.target.value)}
            spellCheck={false}
            placeholder='{ "schema": "…", "schema_version": "…", … }'
            className={textareaClass}
          />
          <div>
            <Button
              variant="primary"
              size="sm"
              disabled={!diffText.trim() || diffState.status === "loading"}
              onClick={() => void runDiff()}
            >
              {diffState.status === "loading" ? "Comparing…" : "Preview diff"}
            </Button>
          </div>

          {diffState.status === "error" ? (
            <p role="alert" className="text-xs text-ds-danger">
              {diffState.message}
            </p>
          ) : null}
          {diffState.status === "invalid" ? <DiffIssues state={diffState} /> : null}
          {diffState.status === "result" ? <DiffResult view={diffState.view} /> : null}
        </section>
      </CardContent>
    </Card>
  );
}

function DiffIssues({ state }: { readonly state: Extract<DiffState, { status: "invalid" }> }) {
  return (
    <div
      role="alert"
      className="min-w-0 space-y-2 rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3.5 py-3 text-xs"
    >
      <div className="font-medium text-ds-danger">{state.message}</div>
      {state.issues.length > 0 ? (
        <ul className="space-y-1">
          {state.issues.map((issue, i) => {
            const { path, message } = describeIssue(issue);
            return (
              <li key={i} className="break-words text-ds-foreground">
                {path ? <span className="aui-mono mr-1.5 text-ds-danger">{path}</span> : null}
                {message}
              </li>
            );
          })}
        </ul>
      ) : null}
      {state.warnings.length > 0 ? (
        <ul className="space-y-1 border-t border-ds-line-soft pt-2">
          {state.warnings.map((warning, i) => {
            const { path, message } = describeIssue(warning);
            return (
              <li key={i} className="break-words text-ds-warning">
                {path ? <span className="aui-mono mr-1.5">{path}</span> : null}
                {message}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

function DiffResult({ view }: { readonly view: DiffView }) {
  const [showRaw, setShowRaw] = useState(false);
  const changed = view.changes.filter((c) => c.action !== "unchanged");
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge tone={view.hasChanges ? "warn" : "ok"}>
          {view.hasChanges ? "Changes detected" : "No changes detected"}
        </Badge>
        {view.risk ? (
          <Badge tone={RISK_TONE[view.risk.level] ?? "neutral"}>Risk: {view.risk.level}</Badge>
        ) : null}
      </div>

      {view.counts.length > 0 ? (
        <dl className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-4">
          {view.counts.map(([label, value]) => (
            <div key={label} className="rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
              <dt className="text-[0.6875rem] capitalize text-ds-muted">{label}</dt>
              <dd className="aui-num mt-0.5 text-lg font-semibold text-ds-foreground">
                {formatCount(value)}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      {view.risk && view.risk.reasons.length > 0 ? (
        <ul className="list-disc space-y-0.5 pl-5 text-xs text-ds-muted">
          {view.risk.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : null}

      {changed.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[28rem] text-left text-xs">
            <thead>
              <tr className="border-b border-ds-line text-ds-muted">
                <th className="py-2 pr-3 font-medium">Section</th>
                <th className="py-2 pr-3 font-medium">Key</th>
                <th className="py-2 font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ds-line-soft">
              {changed.map((c, i) => (
                <tr key={`${c.section}-${c.key}-${i}`}>
                  <td className="aui-mono py-2 pr-3 text-ds-muted">{c.section}</td>
                  <td className="aui-mono py-2 pr-3 break-all text-ds-foreground">{c.key}</td>
                  <td className="py-2">
                    <Badge tone={ACTION_TONE[c.action] ?? "neutral"}>{c.action}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {view.warnings.length > 0 ? (
        <ul className="space-y-1 rounded-ds-sm border border-ds-line bg-ds-subtle px-3.5 py-2.5 text-xs text-ds-warning">
          {view.warnings.map((w, i) => (
            <li key={i} className="break-words">
              {w}
            </li>
          ))}
        </ul>
      ) : null}

      <button
        type="button"
        aria-expanded={showRaw}
        onClick={() => setShowRaw((o) => !o)}
        className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-ds-accent hover:underline"
      >
        {showRaw ? (
          <ChevronDown className="size-3.5" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5" aria-hidden="true" />
        )}
        {showRaw ? "Hide full diff JSON" : "Show full diff JSON"}
      </button>
      {showRaw ? (
        <pre className="aui-mono max-h-[28rem] max-w-full overflow-auto rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-[0.75rem] leading-relaxed text-ds-foreground">
          {JSON.stringify(view.raw, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}
