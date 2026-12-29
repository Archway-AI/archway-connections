"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Checkbox, SelectField } from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { MAX_IMPORT_BYTES, parseSegmentImport } from "../../lib/segment-import.ts";
import { importSegmentFiles } from "../../lib/workspace-snapshot.ts";
import { StudioApiError } from "../../lib/studio-client.ts";
import type { SourceRecord } from "../../lib/types.ts";
import { Field, TextArea } from "../audiences/write-ui.tsx";
import { WorkspaceReview } from "./WorkspaceReview.tsx";

const example = `{
  "schema_version": "1",
  "destination": "Klaviyo",
  "subscriptions": [
    { "trigger": "Identify", "enabled": true },
    { "trigger": "Product Added", "enabled": true },
    { "trigger": "Product Viewed", "enabled": true },
    { "trigger": "Checkout Started", "enabled": false },
    { "trigger": "Order Completed", "enabled": false }
  ]
}`;

type Mapping = { trigger: string; event: string; enabled: boolean; action: string | null };
type Owner = "segment" | "direct";
type Preview = {
  revision: string;
  comparison: { both: number; segment_only: number; direct_only: number; neither: number };
  segment: Record<string, number>;
  direct: Record<string, number>;
  unsettled: number;
};
type Migration =
  | { state: "empty" }
  | { state: "review"; mappings: Mapping[]; revision: string }
  | { state: "ready"; mappings: Mapping[]; owner: Owner; result?: Preview }
  | { state: "preview"; mappings: Mapping[]; owner: Owner; result: Preview };

type Projection = Extract<ReturnType<typeof parseSegmentImport>, { ok: true }>;
type Draft = { kind: "text"; text: string } | { kind: "reading" } | { kind: "loaded"; projection: Projection };
type PanelState =
  | Exclude<Migration, { state: "review" }>
  | (Extract<Migration, { state: "review" }> & { projection: Projection; acknowledged: boolean });

const messages: Record<string, string> = {
  website_test_workspace_required: "Choose an isolated test workspace without production sources. Consent applies across the workspace.",
  test_pixel_required: "Choose an enabled test Pixel source. Marketing consent must be explicit.",
  website_route_conflict: "This source has a conflicting route or edited mappings. Check Destinations before continuing.",
  invalid_website_migration: "Unsupported mappings. Use each trigger in the example once and enable at least one.",
  website_adapters_unavailable: "This workspace needs both Segment and Klaviyo adapters.",
  invalid_handoff_state: "The active route changed. Refresh to review the current owner.",
  stale_preview: "Settings changed since your review. Refresh and preview again.",
  unsettled_deliveries: "Deliveries are still open. Resolve them and preview again.",
  destination_paused: "The next destination is paused. Check its status in Destinations.",
};

function errorMessage(err: unknown) {
  const message = err instanceof StudioApiError && messages[err.code];
  if (message) return message;
  return "Couldn’t load the migration. Refresh to check the saved routes.";
}

function Comparison({ result }: { result: Preview }) {
  const { comparison, segment, direct, unsettled } = result;
  const sample = comparison.both + comparison.segment_only + comparison.direct_only + comparison.neither;
  return (
    <div className="space-y-3 border-t border-ds-line pt-4">
      <div>
        <h3 className="text-sm font-semibold">Current eligibility · {sample} recent {sample === 1 ? "event" : "events"}</h3>
        <p className="mt-1 text-xs text-ds-muted">Uses the latest consent decisions for up to 100 events. Withdrawing consent can change eligibility after delivery.</p>
      </div>
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-ds-md border border-ds-line bg-ds-line sm:grid-cols-4">
        {[
          ["Both routes", comparison.both],
          ["Segment only", comparison.segment_only],
          ["Klaviyo only", comparison.direct_only],
          ["Neither route", comparison.neither],
        ].map(([label, count]) => (
          <div key={label} className="bg-ds-card px-3 py-2">
            <dt className="text-xs text-ds-muted">{label}</dt>
            <dd className="text-lg font-semibold tabular-nums">{count}</dd>
          </div>
        ))}
      </dl>
      {(comparison.segment_only > 0 || comparison.direct_only > 0) && (
        <p className="text-sm text-ds-muted">Some events qualify for only one route. Review their identity and integration settings in Activity.</p>
      )}
      <p className="text-sm tabular-nums">
        Delivery history · Segment {segment.delivered ?? 0} · Klaviyo {direct.delivered ?? 0} · Dry runs {(segment.dry_run ?? 0) + (direct.dry_run ?? 0)} · Blocked by consent {(segment.blocked_consent ?? 0) + (direct.blocked_consent ?? 0)} · Open {unsettled}
      </p>
      {unsettled > 0 && (
        <p role="alert" className="text-sm text-ds-danger">
          Wait for open deliveries to finish or resolve them in <Link className="underline" href="/destinations">Destinations</Link>, then preview again.
        </p>
      )}
    </div>
  );
}

function MigrationPanel({ sourceId }: { sourceId: string }) {
  const { mutateJson, refreshOverview } = useStudio();
  const [state, setState] = useState<PanelState | null>(null);
  const [draft, setDraft] = useState<Draft>({ kind: "text", text: "" });
  const fileInput = useRef<HTMLInputElement>(null);
  const fileVersion = useRef(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const request = useCallback(async (
    action: "inspect" | "review" | "setup" | "preview" | "apply",
    { projection, ...params }: { projection?: Projection; to?: Owner; revision?: string } = {},
    signal?: AbortSignal,
  ) => {
    if (action === "inspect") {
      fileVersion.current++;
      setDraft({ kind: "text", text: "" });
      setState(null);
    }
    setBusy(true);
    setError(null);
    try {
      const body = {
        source_id: sourceId, action, ...params,
        ...(projection && { manifest: projection.manifest }),
      };
      const next = await mutateJson<Migration>("/api/studio/migration", { method: "POST", body, signal });
      if (signal?.aborted) return;
      if (next.state === "review") {
        if (!projection || action !== "review") throw new Error("Unexpected review");
        setState({ ...next, projection, acknowledged: false });
      } else {
        setState(next);
      }
      if (action === "apply" || action === "setup") void refreshOverview();
    } catch (err) {
      if (!signal?.aborted) {
        setError(errorMessage(err));
        if (action !== "review") setState(null);
      }
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }, [mutateJson, sourceId, refreshOverview]);

  useEffect(() => {
    const controller = new AbortController();
    void request("inspect", {}, controller.signal);
    return () => {
      fileVersion.current++;
      controller.abort();
    };
  }, [request]);

  function editText(text: string) {
    fileVersion.current++;
    setError(null);
    setDraft({ kind: "text", text });
  }

  async function loadFiles(files: File[]) {
    const version = ++fileVersion.current;
    setError(null);
    setDraft({ kind: "reading" });
    try {
      if (files.length > 100 || files.reduce((sum, file) => sum + file.size, 0) > MAX_IMPORT_BYTES) {
        setError("Choose up to 100 JSON files with a combined size of 256 KiB or less.");
      } else {
        const pages = await Promise.all(files.map(file => file.text()));
        if (version !== fileVersion.current) return;
        const result = importSegmentFiles(pages);
        if (result.ok) {
          setDraft({ kind: "loaded", projection: result });
          return;
        }
        setError(result.error);
      }
    } catch {
      if (version !== fileVersion.current) return;
      setError("Studio couldn’t read the selection. Choose the JSON files again or paste the mappings.");
    }
    setDraft({ kind: "text", text: "" });
  }

  function review() {
    if (draft.kind === "reading") return;
    const projection = draft.kind === "text" ? parseSegmentImport(draft.text) : draft.projection;
    if (!projection.ok) {
      setDraft({ kind: "text", text: "" });
      setError(projection.error);
      return;
    }
    if (projection.source === "segment") setDraft({ kind: "loaded", projection });
    void request("review", { projection });
  }

  const configured = state?.state === "ready" || state?.state === "preview";
  const reviewing = state?.state === "review";
  const direct = configured && state.owner === "direct";
  const to = direct ? "segment" : "direct";
  return (
    <>
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <CardTitle>{configured ? "Test delivery" : reviewing ? "Review Klaviyo mappings" : "Import Segment mappings"}</CardTitle>
          <CardDescription>
            {configured
              ? "Only future events move. Earlier deliveries stay with their original route."
              : reviewing
                ? "Check which triggers will send test data. Missing triggers start disabled."
                : "Use the subscriptions response for one Segment Klaviyo destination or a version 1 manifest. Only trigger names and enabled states leave this browser."}
          </CardDescription>
        </div>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void request("inspect")}>Refresh</Button>
      </CardHeader>
      <CardContent className="space-y-4" aria-busy={busy}>
        {error && <p role="alert" className="text-sm text-ds-danger">{error}</p>}
        {state === null && busy && <p role="status" className="text-sm text-ds-muted">Checking saved routes…</p>}
        {state?.state === "empty" && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <input
                hidden ref={fileInput} type="file" multiple accept=".json,application/json"
                aria-label="Import Segment JSON" disabled={busy}
                onChange={event => {
                  const files = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  if (files.length) void loadFiles(files);
                }}
              />
              <Button variant="secondary" disabled={busy} onClick={() => fileInput.current?.click()}>Import Segment JSON</Button>
              <Button variant="ghost" disabled={busy} onClick={() => editText(example)}>Load example</Button>
            </div>
            {draft.kind === "reading" && <p role="status" className="text-sm text-ds-muted">Reading JSON…</p>}
            {draft.kind === "loaded" && (
              <p role="status" className="text-sm font-medium tabular-nums">
                {draft.projection.imported} {draft.projection.imported === 1 ? "subscription" : "subscriptions"} loaded.
              </p>
            )}
            <Field htmlFor="segment-mappings" label="Segment mappings" hint="Select all pages together, up to 256 KiB total. Omit keys, customer data and full workspace exports.">
              <TextArea
                id="segment-mappings" rows={draft.kind === "loaded" ? 3 : 8} spellCheck={false} autoComplete="off"
                placeholder={draft.kind === "loaded" ? "Paste JSON to replace these mappings" : "Or paste JSON here"}
                value={draft.kind === "text" ? draft.text : ""} disabled={busy} onChange={e => editText(e.target.value)}
              />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" disabled={busy || draft.kind === "reading" || (draft.kind === "text" && !draft.text.trim())} onClick={review}>Review mappings</Button>
            </div>
          </>
        )}
        {configured && (
          <p role="status" className="text-sm font-semibold">
            {direct ? "Klaviyo owns test delivery" : "Segment owns test delivery"}
          </p>
        )}
        {state && state.state !== "empty" && (
          <>
            <ul className="divide-y divide-ds-line">
              {state.mappings.map(m => (
                <li key={m.event} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm">
                  <span className="font-medium">{m.trigger}</span>
                  <span className="flex flex-wrap items-center gap-2 text-xs text-ds-muted">
                    {m.enabled && m.action}
                    {reviewing && state.projection.missing.includes(m.trigger) && <span>Missing from export</span>}
                    <Badge tone={m.enabled ? "ok" : "neutral"}>{m.enabled ? "Enabled" : "Disabled"}</Badge>
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-sm text-ds-muted">Both routes require a user ID and marketing consent. Profile updates leave subscriptions unchanged.</p>
            {state.mappings.some(m => m.enabled && m.event === "purchase_observed") && (
              <p className="text-sm text-ds-muted">
                Order Completed records a browser observation. It does not confirm payment. When a commerce engine is active, its verified order takes priority.
              </p>
            )}
          </>
        )}
        {state?.state === "review" && (
          <>
            {state.projection.source === "segment" && (
              <div className="space-y-2 text-sm">
                <h3 className="font-medium">Review field mappings</h3>
                <p id="mapping-differences" className="text-ds-muted">
                  Only trigger settings carry over. Archway uses the user ID as Klaviyo’s external ID, maps product details to item fields and uses its own event ID for retries.
                </p>
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="accept-mappings" aria-describedby="mapping-differences" disabled={busy} checked={state.acknowledged}
                    onCheckedChange={value => setState({ ...state, acknowledged: value === true })}
                  />
                  <label htmlFor="accept-mappings" className="font-medium">Use Archway field mappings</label>
                </div>
              </div>
            )}
            <p className="text-sm">Segment starts active. Klaviyo stays paused until you switch.</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" disabled={busy} onClick={() => setState({ state: "empty" })}>Edit mappings</Button>
              <Button
                variant="primary" disabled={busy || (state.projection.source === "segment" && !state.acknowledged)}
                onClick={() => void request("setup", { projection: state.projection, revision: state.revision })}
              >
                Set up test routes
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
        {state?.state === "preview" && <Comparison result={state.result} />}
        {configured && (
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={busy} onClick={() => void request("preview", { to })}>
              {direct ? "Preview rollback" : "Preview switch"}
            </Button>
            {state.state === "preview" && (
              <Button variant="primary" disabled={busy || state.result.unsettled > 0} onClick={() => void request("apply", { to, revision: state.result.revision })}>
                {direct ? "Return to Segment" : "Switch to Klaviyo"}
              </Button>
            )}
          </div>
        )}
    </>
  );
}

export default function MigrationPage() {
  const { canWrite, fetchJson, activeWorkspaceId } = useStudio();
  const [sources, setSources] = useState<SourceRecord[] | null>(null);
  const [selected, setSelected] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setSources(null);
    setFailed(false);
    void fetchJson<SourceRecord[]>("/api/studio/sources", controller.signal).then(rows => {
      if (controller.signal.aborted) return;
      const eligible = rows.filter(s => s.kind === "pixel" && s.environment === "test" && !s.disabled && s.default_consent_scope !== "marketing");
      setSources(eligible);
      setSelected(eligible[0]?.id ?? "");
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [fetchJson]);

  return (
    <div className="flex w-full min-w-0 max-w-3xl flex-col gap-5">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>Website → Klaviyo</CardTitle>
            <Badge tone="warn">Test only</Badge>
          </div>
          <CardDescription>Rehearse a switch from Segment with a test Pixel. Production routing stays unchanged.</CardDescription>
        </CardHeader>
        <CardContent>
          {failed ? <p role="alert">Couldn’t load website sources. Reload this page to retry.</p>
            : sources === null ? <p>Loading sources…</p>
            : !sources.length ? <p className="text-sm">No test Pixel is available. <Link href="/sources" className="underline">Add a test Pixel</Link> with default consent set to Unknown.</p>
            : <SelectField aria-label="Website source" value={selected} onValueChange={setSelected} options={sources.map(s => ({ value: s.id, label: s.name }))} className="w-full" />}
          {!canWrite && <p className="mt-2 text-xs text-ds-muted">You need an operator role to review and switch test routes.</p>}
        </CardContent>
      </Card>
      {canWrite && selected && sources && <MigrationPanel key={selected} sourceId={selected} />}
      {activeWorkspaceId && <WorkspaceReview key={activeWorkspaceId} />}
    </div>
  );
}
