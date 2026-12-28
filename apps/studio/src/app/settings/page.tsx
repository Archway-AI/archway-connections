"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { PageActions } from "@archwayai/ui/frame";
import { TriangleAlert } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  SelectField,
  Disclosure,
  Facts,
  SettingRow,
  Input,
  Textarea,
  type BadgeTone,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { eventLabel, formatCount, formatSensitiveFields, formatTimestamp } from "../../lib/format.ts";
import { settingsSection } from "../../lib/settings-navigation.ts";
import { StudioApiError } from "../../lib/studio-client.ts";
import type {
  ConfigDiffResponse,
  ConfigExportV1Response,
  DataGraphSnapshot,
  IdrResponse,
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
  "min-h-[200px] aria-invalid:border-ds-edge! aria-invalid:text-ds-dim! w-full rounded-ds-sm border border-ds-line bg-ds-card p-3 text-sm leading-relaxed text-ds-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ds-accent";

function SettingFact({ label, description, children }: {
  readonly label: string;
  readonly description?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <dl className="flex flex-wrap items-center justify-between gap-2 border-t border-ds-line px-4 py-3.5 text-sm first-of-type:border-t-0">
      <dt>
        <span className="font-medium">{label}</span>
        {description && <span className="block text-[13px] text-ds-muted">{description}</span>}
      </dt>
      <dd className="min-w-0 break-words font-medium">{children}</dd>
    </dl>
  );
}

export default function SettingsPage() {
  const section = settingsSection(useSearchParams().get("section")).id;
  const { overview, consoleSession, activeWorkspaceId, selectWorkspaceId, fetchJson } = useStudio();
  const [dataGraph, setDataGraph] = useState<DataGraphSnapshot | null>(null);
  const [graphFailed, setGraphFailed] = useState(false);
  const [graphRevision, setGraphRevision] = useState(0);
  const [graphCdpDisabled, setGraphCdpDisabled] = useState(false);
  const [policy, setPolicy] = useState<IdrResponse | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policyRevision, setPolicyRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setGraphFailed(false);
    void fetchJson<SyncsResponse>("/api/studio/syncs", controller.signal).then((res) => {
      if (controller.signal.aborted) return;
      setDataGraph(res.data_graph);
      setGraphCdpDisabled(res.cdpDisabled === true);
    }).catch(() => {
      if (!controller.signal.aborted) setGraphFailed(true);
    });
    return () => controller.abort();
  }, [fetchJson, graphRevision]);

  useEffect(() => {
    if (section !== "matching") return;
    const controller = new AbortController();
    setPolicyError(null);
    void fetchJson<IdrResponse>("/api/studio/idr", controller.signal).then((res) => {
      if (!controller.signal.aborted) setPolicy(res);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setPolicy(null);
        setPolicyError(error instanceof Error ? error.message : "Could not load matching policy.");
      }
    });
    return () => controller.abort();
  }, [section, fetchJson, policyRevision]);

  const ws = overview?.workspace;
  const session = overview?.session_context;
  const allowed = session?.allowed_workspace_ids ?? [];
  const matching = policy?.policy;

  if (section === "transfer") return <ConfigAsCodeCard />;
  return (
    <div className="grid min-w-0 max-w-[760px] gap-5">
      {section === "general" && (
        <>
          <Card>
            <CardHeader><CardTitle>This workspace</CardTitle></CardHeader>
            <SettingFact label="Name" description="Set in Console">{ws?.name ?? "Not known"}</SettingFact>
            <SettingFact label="Shop" description={ws?.shop_domain ?? undefined}>
              {ws?.shop_domain ? <Badge tone="ok">Connected</Badge> : <Badge tone="idle">Not known</Badge>}
            </SettingFact>
            {allowed.length > 1 && (
              <SettingRow label="Authorized workspace" htmlFor="authorized-workspace">
                <SelectField id="authorized-workspace"
                  value={activeWorkspaceId ?? allowed[0] ?? ""}
                  onValueChange={selectWorkspaceId}
                  options={allowed.map((id) => ({ value: id, label: id === ws?.id ? ws.name : id }))}
                />
              </SettingRow>
            )}
          </Card>
          <Disclosure summary="For developers">
            <Facts items={[
              { label: "Workspace slug", value: ws?.slug ?? "—" },
              { label: "Workspace ID", value: ws?.id ?? activeWorkspaceId ?? "—" },
              { label: "Actor", value: session?.actor ?? consoleSession?.claims.sub ?? "—" },
              { label: "Organization ID", value: session?.org_id ?? consoleSession?.claims.orgId ?? "—" },
              { label: "Store binding", value: session?.store_id ?? consoleSession?.storeId ?? "Org-scoped" },
              { label: "Local role", value: session?.local_role ?? "—" },
              { label: "Session expires", value: consoleSession ? formatTimestamp(new Date(consoleSession.expiresAt).toISOString()) : "—" },
            ]} />
          </Disclosure>
        </>
      )}
      {section === "safety" && (
        <>
          <Card>
            <SettingFact label="Sending to destinations" description={
              overview?.dry_run_mode === true ? "Events still arrive while outbound delivery is paused." :
                overview?.dry_run_mode === false ? "Events go out when consent allows it" : undefined
            }>
              {overview?.dry_run_mode === true ? <Badge tone="warn">Paused</Badge> :
                overview?.dry_run_mode === false ? <Badge tone="ok">Live</Badge> : <Badge tone="idle">Not known</Badge>}
            </SettingFact>
            <SettingFact label="People and groups" description="Profiles, groups and journeys">
              {overview?.cdp_enabled === true ? <Badge tone="ok">On</Badge> :
                overview?.cdp_enabled === false ? <Badge tone="idle">Off</Badge> : <Badge tone="idle">Not known</Badge>}
            </SettingFact>
          </Card>
          <Card>
            <CardHeader className="flex-row items-center justify-between">
              <CardTitle>How data is shaped</CardTitle>
              {dataGraph && <span className="text-[13px] text-ds-muted">Version {dataGraph.version}</span>}
            </CardHeader>
            <CardContent>
              {graphFailed ? <div role="alert">Could not load the data graph.{" "}
                <Button variant="secondary" size="sm" onClick={() => setGraphRevision((value) => value + 1)}>Try again</Button>
              </div> : graphCdpDisabled ? <p>People features are off.</p> : dataGraph ? (
                <Facts className="py-0 [&_dd]:text-[13px]!" items={[
                  { label: "Way of working", value: dataGraph.isDefault ? "Default" : "Your own rules" },
                  { label: "Main record", value: dataGraph.graph?.parentModel ?? "Not known" },
                  { label: "Records and links", value: dataGraph.graph?.models && dataGraph.graph.relations
                    ? `${formatCount(Object.keys(dataGraph.graph.models).length)} record types, ${formatCount(dataGraph.graph.relations.length)} links`
                    : "Not known" },
                  { label: "Sensitive fields", value: formatSensitiveFields(dataGraph.graph) },
                ]} />
              ) : <p>Data graph information is unavailable.</p>}
            </CardContent>
          </Card>
          {dataGraph?.graph && <Disclosure summary="For developers">
            <pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(dataGraph.graph, null, 2)}</pre>
          </Disclosure>}
        </>
      )}
      {section === "matching" && (
        <>
          <Card>
            <CardHeader><CardTitle>When two records become one person</CardTitle></CardHeader>
            {policyError ? (
              <div className="space-y-2 p-4" role="alert">
                <p>{policyError}</p>
                <Button variant="secondary" size="sm" onClick={() => setPolicyRevision((current) => current + 1)}>Try again</Button>
              </div>
            ) : matching ? (
              <>
                <SettingFact label="Only join signed-in accounts when they are the same" description="Keeps two accounts apart on a shared computer">
                  <Badge tone={matching.strict_auth ? "ok" : "warn"}>{matching.strict_auth ? "On" : "Off"}</Badge>
                </SettingFact>
                <SettingFact label="Most devices on one person" description="More than this is refused">{formatCount(matching.max_instance_ids)}</SettingFact>
                <SettingFact label="Most emails and phone numbers" description="More than this is refused">
                  {formatCount(matching.max_email_hashes)} and {formatCount(matching.max_phone_hashes)}
                </SettingFact>
                <SettingFact label="Group people by company" description="For trade accounts">
                  <Badge tone={matching.enable_account_graph ? "ok" : "idle"}>{matching.enable_account_graph ? "On" : "Off"}</Badge>
                </SettingFact>
                <SettingFact label="Group people by home">
                  <Badge tone={matching.enable_household_graph ? "ok" : "idle"}>{matching.enable_household_graph ? "On" : "Off"}</Badge>
                </SettingFact>
                <SettingFact label="Addresses never used to join" description="Shared or test addresses">{formatCount(matching.denylist_values.length)}</SettingFact>
              </>
            ) : <p className="p-4" role="status">{policy ? "Matching policy is unavailable." : "Loading matching policy…"}</p>}
          </Card>
          {matching && <p className="text-[13px] text-ds-muted">These are set in the workspace file. See Import and export.</p>}
        </>
      )}
    </div>
  );
}

function ConfigAsCodeCard() {
  const { fetchJson, mutateJson, activeWorkspaceId } = useStudio();
  const [lastExport, setLastExport] = useState<{
    workspace: typeof activeWorkspaceId;
    made: string;
    version: string;
    revision: string;
  } | null>(null);
  const [exportState, setExportState] = useState<ExportState>({ status: "idle" });
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [diffText, setDiffText] = useState("");
  const [diffState, setDiffState] = useState<DiffState>({ status: "idle" });

  const facts = lastExport?.workspace === activeWorkspaceId ? lastExport : null;
  const exported = facts && exportState.status === "loaded" ? exportState.data : null;
  const exportedJson = exported ? JSON.stringify(exported.config, null, 2) : "";

  const runExport = async () => {
    setCopied(false);
    setExportState({ status: "loading" });
    setCopyFailed(false);
    try {
      const data = await fetchJson<ConfigExportV1Response>("/api/studio/config/export");
      setLastExport({ workspace: activeWorkspaceId, made: new Date().toISOString(), version: data.schema_version, revision: data.revision });
      setExportState({ status: "loaded", data });
    } catch (err) {
      if (err instanceof StudioApiError && isExportBlocked(err)) {
        setExportState({
          status: "blocked",
          message: err.code === "export_blocked_raw_secret"
            ? "The export contains an unprotected secret."
            : err.message === err.code ? "A secret reference is not sealed." : err.message,
        });
        return;
      }
      setExportState({
        status: "error",
        message: err instanceof Error ? err.message : "Could not export the workspace config.",
      });
    }
  };

  const copyExport = async () => {
    if (!exportedJson) return;
    try {
      await navigator.clipboard.writeText(exportedJson);
      setCopyFailed(false);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
      setCopyFailed(true);
    }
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
    } catch {
      setDiffState({
        status: "error",
        message: diffText.trimStart().startsWith("{") && diffText.trimEnd().endsWith("[") ? "Close the list and object" : "Check the JSON. Close each list and object.",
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

  const result = diffState.status === "result" ? diffState.view : null;
  return (
    <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
      <PageActions>
        <Button variant="secondary" size="sm" disabled={!exported} onClick={downloadExport}>Download JSON</Button>
        <Button variant="secondary" size="sm" disabled={exportState.status === "loading"} onClick={() => void runExport()}>
          {exportState.status === "loading" ? "Exporting…" : "Export settings"}
        </Button>
      </PageActions>
      <Card className="min-w-0">
        <CardHeader className="flex-row flex-wrap items-center justify-between">
          <CardTitle>Check a change</CardTitle>
          <Button variant="secondary" size="sm" disabled={!exported} onClick={() => {
            setDiffText(exportedJson);
            setDiffState({ status: "idle" });
          }}>Load last export</Button>
        </CardHeader>
        <CardContent className="grid min-w-0 gap-3">
          <label className="text-[13px] font-medium" htmlFor="settings-candidate">Edited settings file</label>
          <Textarea id="settings-candidate" className={textareaClass} value={diffText}
            placeholder="Paste the file here" spellCheck={false}
            aria-invalid={diffState.status === "invalid" || diffState.status === "error" || undefined}
            onChange={(event) => setDiffText(event.target.value)} />
          <div>
            <Button variant="secondary" size="sm" disabled={!diffText.trim() || diffState.status === "loading"} onClick={() => void runDiff()}>
              {diffState.status === "loading" ? "Comparing…" : "Show what changes"}
            </Button>
          </div>
          <p className="text-[13px] text-ds-muted">This only shows the difference. It changes nothing.</p>
          {diffState.status === "error" && <SettingsAlert>{diffState.message}</SettingsAlert>}
          {diffState.status === "invalid" && <DiffIssues state={diffState} />}
        </CardContent>
      </Card>
      <div className="grid min-w-0 gap-5">
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle>Last export</CardTitle>
            <Button variant="secondary" size="sm" disabled={!exported} onClick={() => void copyExport()}>
              {copied ? "Copied" : "Copy"}
            </Button>
          </CardHeader>
          <CardContent className="grid gap-3 py-3!">
            {(facts || exportState.status === "blocked") && <Facts className="py-0 [&_dd]:text-[13px]!" items={facts ? [
              { label: "Made", value: formatTimestamp(facts.made) },
              { label: "Version", value: facts.version },
              { label: "Revision", value: <span className="break-all">{facts.revision}</span> },
              { label: "Protected references", value: "Included when configured" },
            ] : ["Made", "Version", "Revision", "Protected references"].map(label => ({ label, value: "Not known" }))} />}
            {exportState.status === "blocked" && (
              <SettingsAlert warning>
                <p><span>Save credentials as protected references before exporting.</span>{" "}{exportState.message}</p>
              </SettingsAlert>
            )}
            {exportState.status === "error" && <SettingsAlert>{exportState.message}</SettingsAlert>}
            {exportState.status === "idle" && <p className="text-sm text-ds-muted">No export in this session.</p>}
            {copyFailed && exported && (
              <>
                <label className="text-[13px] font-medium" htmlFor="settings-copy">Settings file</label>
                <Input id="settings-copy" value={JSON.stringify(exported.config)} readOnly />
                <SettingsAlert warning>Copy failed. Select the text to copy it.</SettingsAlert>
              </>
            )}
          </CardContent>
        </Card>
        {result && <DiffResult view={result} />}
        {(exported || result) && <Disclosure summary="For developers">
          {exported && <>
            <p className="break-all">Content SHA-256 {exported.content_sha256}</p>
            <pre className="max-h-[28rem] overflow-auto whitespace-pre-wrap break-all text-xs">{exportedJson}</pre>
          </>}
          {result && <>
            <p>{result.counts.map(([key, value]) => `${eventLabel(key)} ${formatCount(value)}`).join(", ")}</p>
            <pre className="max-h-[28rem] overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(result.raw, null, 2)}</pre>
          </>}
        </Disclosure>}
      </div>
    </div>
  );
}

function SettingsAlert({ children, warning }: { children: ReactNode; warning?: boolean }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-ds-sm border border-ds-line bg-ds-subtle px-4 py-3 text-sm">
      <TriangleAlert aria-hidden="true" className={`mt-0.5 size-4 shrink-0 ${warning ? "text-ds-warning" : "text-ds-danger"}`} />
      <div className="min-w-0 space-y-1 break-words font-medium">{children}</div>
    </div>
  );
}

function DiffIssues({ state }: { readonly state: Extract<DiffState, { status: "invalid" }> }) {
  return (
    <SettingsAlert>
      {(!state.issues.length || state.message !== "Check the config. The supplied value is invalid.") && <div className="font-medium">{state.message}</div>}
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
    </SettingsAlert>
  );
}

function DiffResult({ view }: { readonly view: DiffView }) {
  const changed = view.changes.filter((c) => c.action !== "unchanged");
  return (
    <Card className="min-w-0">
      <CardHeader className="flex-row items-center justify-between">
        <CardTitle>What would change</CardTitle>
        {view.risk && <Badge tone={RISK_TONE[view.risk.level] ?? "neutral"}>Risk: {view.risk.level}</Badge>}
      </CardHeader>
      {!changed.length && <CardContent>{view.hasChanges ? "Changes detected" : "No changes detected"}</CardContent>}
      {view.risk && view.risk.reasons.length > 0 ? (
        <ul className="list-disc space-y-0.5 p-4 pl-8 text-xs text-ds-muted">
          {view.risk.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : null}

      {changed.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-ds-line text-ds-dim">
                <th className="w-[70%] px-4 py-2 text-xs font-normal">Part</th>
                <th className="px-4 py-2 text-xs font-normal">Change</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ds-line">
              {changed.map((c, i) => (
                <tr key={`${c.section}-${c.key}-${i}`}>
                  <td className="px-4 py-3.5 break-words">{eventLabel(c.section)}, {c.key}</td>
                  <td className="px-4 py-3.5">
                    {eventLabel(c.action)}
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
    </Card>
  );
}
