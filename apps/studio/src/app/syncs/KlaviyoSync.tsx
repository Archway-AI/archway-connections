"use client";

import { useRef, useState, type FormEvent } from "react";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input } from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount } from "../../lib/format.ts";
import { optionalColumns } from "../../lib/profile-mapping.ts";
import type { RetlRun, RetlSyncRecord } from "../../lib/types.ts";
import { ScheduleOptions } from "./ScheduleOptions.tsx";
import { confirmedCancellation } from "./run-outcome.ts";
import { RunHistory } from "./RunHistory.tsx";
import { DeleteSync } from "./DeleteSync.tsx";

type Preview = { revision: string; rows: number; marketing: number; held: number };
type ChangePreview = Preview & { added: number; updated: number; unchanged: number };
type Review =
  | { kind: "pause" | "delete"; baseRevision: string }
  | { kind: "changes"; baseRevision: string; preview: ChangePreview };
type SyncAction =
  | { action: "run" }
  | { action: "pause"; revision: string }
  | { action: "resume"; revision: string; schedule_minutes: number | null };
type Refresh = { refresh: () => Promise<void> };

const fieldStyle = "block w-full rounded-ds-sm border border-ds-line bg-ds-card px-3 py-2 text-sm text-ds-foreground";
const maxProperties = 32;

export function KlaviyoSetup({ refresh, open, onClose }: Refresh & { open: boolean; onClose: () => void }) {
  const { mutateJson, refreshOverview } = useStudio();

  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [customId, setCustomId] = useState(false);
  const [propertyRows, setPropertyRows] = useState<number[]>([]);

  function invalidatePreview() {
    setPreview(null);
    setError(null);
  }

  function changeRows(rows: number[]) {
    setPropertyRows(rows);
    invalidatePreview();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const properties = propertyRows.map(id => [
      String(form.get(`property_${id}`)).trim(),
      form.get(`column_${id}`),
    ] as const);
    if (new Set(properties.map(([name]) => name.toLowerCase())).size !== properties.length) {
      setError("Use a different name for each Klaviyo property.");
      return;
    }
    const definition = {
      name: form.get("name"),
      driver: form.get("driver"),
      connection_ref: "test_warehouse",
      query_sql: form.get("sql"),
      primary_key_column: form.get("primary_key"),
      column_mapping: {
        user_id: form.get("user_id") || undefined,
        email: form.get("email"),
        consent_scope: form.get("consent_scope"),
        ...Object.fromEntries(optionalColumns.map(([, name]) => [name, form.get(name) || undefined])),
        ...(properties.length > 0 && { traits: Object.fromEntries(properties) }),
      },
      schedule_minutes: Number(form.get("schedule")) || null,
    };
    setBusy(true);
    setError(null);
    try {
      const result = await mutateJson<Preview>("/api/studio/syncs", {
        method: "POST",
        body: preview ? { action: "start", definition, revision: preview.revision } : { action: "preview", definition },
      });
      if (!preview) {
        setPreview(result);
        return;
      }
      setPreview(null);
      changeRows([]);
      setReceipt(`Silent baseline saved. ${formatCount(result.rows)} ${result.rows === 1 ? "row" : "rows"}, 0 events emitted.`);
      setCustomId(false);
      onClose();
      await Promise.all([refresh(), refreshOverview()]);
    } catch (err) {
      setPreview(null);
      setError(err instanceof Error ? err.message : "Unable to review the warehouse model.");
    } finally {
      setBusy(false);
    }
  }

  if (!open) return receipt ? <p role="status" className="text-sm">{receipt}</p> : null;

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>Warehouse → Klaviyo</CardTitle>
            <Badge tone="neutral">Test mode</Badge>
          </div>
          <Button size="sm" variant="secondary" disabled={busy}
            onClick={() => {
              setReceipt(null);
              setCustomId(false);
              onClose();
              changeRows([]);
            }}>Cancel</Button>
        </div>
        <p className="text-sm text-ds-muted">
          Preview a local PostgreSQL model or BigQuery fixture. Test runs leave production routing unchanged.
        </p>

      </CardHeader>
      <CardContent>
        <form onSubmit={submit} onChange={invalidatePreview}>
          <fieldset disabled={busy} className="min-w-0 space-y-4">
            <div className="grid gap-3 text-xs font-medium sm:grid-cols-2 lg:grid-cols-4">
              <label className="min-w-0 space-y-1">
                <span>Sync name</span>
                <Input name="name" required maxLength={96} defaultValue="Warehouse profiles" />
              </label>
              <label className="min-w-0 space-y-1">
                <span>Warehouse</span>
                <select name="driver" className={fieldStyle}>
                  <option value="postgres">PostgreSQL</option>
                  <option value="bigquery">BigQuery</option>
                </select>
              </label>
              <label className="min-w-0 space-y-1">
                <span>Warehouse connection</span>
                <Input readOnly value="test_warehouse" />
              </label>
              <label className="min-w-0 space-y-1">
                <span>Schedule</span>
                <select name="schedule" className={fieldStyle}>
                  <ScheduleOptions />
                </select>
              </label>
            </div>
            <label className="block space-y-1 text-xs font-medium">
              <span>Model SQL</span>
              <textarea name="sql" required rows={3} maxLength={16384} className={`${fieldStyle} aui-mono`}
                defaultValue="SELECT user_id, email, first_name, consent_scope FROM warehouse_profiles" />
            </label>
            <div className="grid gap-3 text-xs font-medium sm:grid-cols-2">
              <label className="min-w-0 space-y-1">
                <span>Primary key</span>
                <Input name="primary_key" required defaultValue="user_id" maxLength={128} />
              </label>
              <label className="min-w-0 space-y-1">
                <span>Klaviyo external ID column</span>
                <select className={fieldStyle} value={customId ? "custom" : "primary"}
                  onChange={event => setCustomId(event.target.value === "custom")}>
                  <option value="primary">Use primary key</option>
                  <option value="custom">Use another column</option>
                </select>
              </label>
              {customId && <label className="min-w-0 space-y-1">
                <span>External ID column name</span>
                <Input name="user_id" required pattern=".*\S.*" maxLength={128} />
              </label>}
            </div>
            <p className="text-xs text-ds-muted">
              The primary key tracks changes to each row. Klaviyo matches customers by external ID.
              Use a unique, stable value for each. Choose Use primary key to use the same column for both.
            </p>
            <div className="grid gap-3 text-xs font-medium sm:grid-cols-2">
              <label className="min-w-0 space-y-1">
                <span>Email column</span>
                <Input name="email" defaultValue="email" required maxLength={128} />
              </label>
              <label className="min-w-0 space-y-1">
                <span>Consent column</span>
                <Input name="consent_scope" defaultValue="consent_scope" required maxLength={128} />
              </label>
            </div>
            <p className="text-xs text-ds-muted">Only marketing consent qualifies for Klaviyo.</p>
            <fieldset className="min-w-0 space-y-2">
              <legend className="text-sm font-semibold">Optional profile fields</legend>
              <p className="text-xs text-ds-muted">
                Enter column names from your query. Leave a field blank to omit it. Use text for postal codes to keep leading zeros.
              </p>
              <div className="grid gap-3 text-xs font-medium sm:grid-cols-3">
                {optionalColumns.map(([label, name]) => (
                  <label className="min-w-0 space-y-1" key={name}>
                    <span>{label} column</span>
                    <Input name={name} defaultValue={name === "first_name" ? name : ""} maxLength={128} />
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset className="min-w-0 space-y-3">
              <legend className="text-sm font-semibold">Custom profile properties</legend>
              <p className="text-xs text-ds-muted">
                Map up to {maxProperties} extra columns from your query. Keep IDs, consent and standard profile fields separate.
                Null values leave existing properties unchanged.
              </p>
              {propertyRows.map((id, index) => (
                <div key={id} className="grid items-end gap-2 text-xs font-medium sm:grid-cols-[1fr_1fr_auto]">
                  <label className="min-w-0 space-y-1">
                    <span>Warehouse column {index + 1}</span>
                    <Input name={`column_${id}`} required autoFocus maxLength={128} placeholder="tier" pattern=".*\S.*" />
                  </label>
                  <label className="min-w-0 space-y-1">
                    <span>Klaviyo property {index + 1}</span>
                    <Input name={`property_${id}`} required maxLength={64} placeholder="Loyalty tier"
                      pattern="[A-Za-z][A-Za-z0-9 _\-]*"
                      title="Start with a letter. Use letters, numbers, spaces, underscores or hyphens." />
                  </label>
                  <Button type="button" size="sm" variant="ghost" className="justify-self-end"
                    aria-label={`Remove property ${index + 1}`}
                    onClick={() => changeRows(propertyRows.filter(row => row !== id))}>
                    Remove
                  </Button>
                </div>
              ))}
              <Button type="button" size="sm" variant="secondary" disabled={propertyRows.length >= maxProperties}
                onClick={() => changeRows([...propertyRows, (propertyRows.at(-1) ?? 0) + 1])}>
                Add property
              </Button>
            </fieldset>
            {preview ? (
              <div role="status" className="space-y-1 rounded-ds-sm border border-ds-line p-3 text-sm">
                <h3 className="font-medium">Preview</h3>
                <p className="aui-num font-semibold">
                  {formatCount(preview.rows)} {preview.rows === 1 ? "row" : "rows"} · {formatCount(preview.marketing)} marketing · {formatCount(preview.held)} held by consent
                </p>
                <p className="text-xs text-ds-muted">
                  The baseline records these rows without sending anything. Future runs test new and changed profiles only.
                </p>
              </div>
            ) : null}
            {error ? <p role="alert" className="text-xs text-ds-danger">{error}</p> : null}
            <Button type="submit" size="sm" variant="ink" disabled={busy}>
              {busy ? "Working…" : preview ? "Start with silent baseline" : "Preview profiles"}
            </Button>
          </fieldset>
        </form>
      </CardContent>
    </Card>
  );
}

export function KlaviyoProfileColumns({ sync }: { sync: RetlSyncRecord }) {
  const mapping = sync.column_mapping;
  if (!mapping?.email) return null;
  return (
    <details className="mt-2 text-xs">
      <summary className="cursor-pointer font-medium">Profile mappings</summary>
      <dl className="mt-2 grid gap-2 sm:grid-cols-2">
        {([["Email", "email"], ...optionalColumns, ["Consent", "consent_scope"]] as const).map(([label, key]) =>
          mapping[key] && (
            <div key={key}>
              <dt className="text-ds-muted">{label}</dt>
              <dd className="aui-mono break-all">{mapping[key]}</dd>
            </div>
          ))}
        {Object.entries(mapping.traits ?? {}).map(([name, column]) => (
          <div key={name}>
            <dt className="break-all text-ds-muted">{name}</dt>
            <dd className="aui-mono break-all">{column}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

export function KlaviyoSyncControls({ sync, refresh, onDeleted }: Refresh & { sync: RetlSyncRecord; onDeleted: () => void }) {
  const { mutateJson, refreshOverview, canWrite } = useStudio();
  const [schedule, setSchedule] = useState(sync.schedule_minutes);
  const [review, setReview] = useState<Review | null>(null);
  const [pending, setPending] = useState<SyncAction["action"] | "preview" | null>(null);
  const activeRequest = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const revision = sync.klaviyo_test_revision;
  const busy = pending !== null;
  const stale = review && review.baseRevision !== revision;
  const preview = !stale && review?.kind === "changes" ? review.preview : null;
  const pausing = !stale && review?.kind === "pause";

  function resetReview(minutes: number | null) {
    setSchedule(minutes);
    setReview(null);
    setError(null);
  }

  async function previewChanges() {
    if (!canWrite || busy || !revision) return;
    activeRequest.current++;
    setPending("preview");
    resetReview(schedule);
    try {
      const result = await mutateJson<ChangePreview>("/api/studio/syncs", {
        method: "POST",
        body: { action: "preview_changes", id: sync.id, ...(!sync.enabled && { schedule_minutes: schedule }) },
      });
      if (!result?.revision || ![result.rows, result.added, result.updated, result.unchanged, result.marketing, result.held]
        .every(count => Number.isSafeInteger(count) && count >= 0)) {
        throw new Error("The preview was incomplete. Review changes again.");
      }
      setReview({ kind: "changes", baseRevision: revision, preview: result });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to preview changes.");
    } finally {
      setPending(null);
    }
  }

  async function execute(input: SyncAction) {
    if (!canWrite || busy || !revision) return;
    const request = ++activeRequest.current;
    setPending(input.action);
    setError(null);
    try {
      await mutateJson("/api/studio/syncs", { method: "POST", body: { ...input, id: sync.id } });
    } catch (err) {
      if (request === activeRequest.current) {
        setError(err instanceof Error ? err.message : "Unable to update the sync.");
      }
    }
    if (request !== activeRequest.current) return;
    setReview(null);
    await Promise.all([refresh(), refreshOverview()]);
    if (request === activeRequest.current) setPending(null);
  }

  async function cancelRun(id: string) {
    const request = activeRequest.current;
    const run = await mutateJson<RetlRun>(
      `/api/studio/syncs/${encodeURIComponent(sync.id)}/runs/${encodeURIComponent(id)}/cancel`,
      { method: "POST", body: {} },
    );
    if (run.sync_id !== sync.id || run.id !== id || !confirmedCancellation(run)) {
      throw new Error("Unconfirmed cancellation");
    }
    if (request === activeRequest.current) {
      if (pending === "run" && run.trigger === "manual") {
        activeRequest.current++;
        setPending(null);
      }
      setReview(null);
      setError(null);
    }
    void refresh();
    return run;
  }

  const cancelled = sync.last_run_status === "cancelled";
  const failed = sync.last_run_status === "error";
  let guidance = "Only new or changed profiles enter the test pipeline. Check delivery outcomes in Destinations.";
  if (pausing) {
    guidance = "Stop future runs and disable this test destination. Previously processed profiles stay unchanged.";
  } else if (cancelled) {
    guidance = "Run cancelled. The saved checkpoint and schedule are unchanged.";
  } else if (failed) {
    guidance = "Check the model and warehouse connection, then retry from the saved checkpoint.";
  }

  return (
    <div className="mt-3 space-y-2 text-xs text-ds-muted">
      {sync.enabled ? (
        <p>{guidance}</p>
      ) : (
        <p role="status" className="text-ds-foreground">Paused. Production routing is unchanged.</p>
      )}
      {canWrite && revision && !sync.enabled && !stale && review?.kind === "delete" ? (
        <DeleteSync sync={sync} onCancel={() => resetReview(sync.schedule_minutes)} onDeleted={onDeleted} />
      ) : canWrite && revision ? (
        <>
          {!sync.enabled ? (
            <>
              <p>{schedule === null
                ? "After resuming, choose Run changes to process updates from the saved checkpoint."
                : "The next run uses the saved checkpoint. If the schedule is overdue, that run can start immediately."}</p>
              <div className="flex flex-wrap items-end gap-2">
                <label className="min-w-0 space-y-1 font-medium text-ds-foreground">
                  <span>Resume schedule</span>
                  <select className={fieldStyle} value={schedule ?? ""} disabled={busy}
                    onChange={event => resetReview(Number(event.target.value) || null)}>
                    <ScheduleOptions saved={sync.schedule_minutes} />
                  </select>
                </label>
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void previewChanges()}>
                  {pending === "preview" ? "Previewing…" : "Review resume"}
                </Button>
                {!review && schedule === sync.schedule_minutes && !error && (
                  <Button size="sm" variant="ghost" disabled={busy}
                    onClick={() => setReview({ kind: "delete", baseRevision: revision })}>Review deletion</Button>
                )}
              </div>
            </>
          ) : null}
          {preview ? (
            <div role="status" className="space-y-1 rounded-ds-sm bg-ds-card p-3">
              <p className="font-semibold text-ds-foreground">Changes since the saved checkpoint</p>
              <p className="aui-num text-ds-foreground">
                {formatCount(preview.rows)} {preview.rows === 1 ? "row" : "rows"} · {formatCount(preview.added)} added ·{" "}
                {formatCount(preview.updated)} updated · {formatCount(preview.unchanged)} unchanged
              </p>
              <p className="aui-num">
                Model consent for changed profiles · {formatCount(preview.marketing)} eligible for marketing · {formatCount(preview.held)} held by consent
              </p>
              <p>The next run reads the model again. Delivery checks current consent.</p>
              {!sync.enabled && preview.held > 0 ? (
                <p className="rounded-ds-sm border border-ds-line p-3 font-medium text-ds-foreground">
                  {formatCount(preview.held)} held by consent. Confirming applies these consent holds immediately across the test workspace, including to queued deliveries and replays.
                  {" "}Applied holds remain in place if the resume is interrupted.
                </p>
              ) : null}
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {pausing ? (
              <Button size="sm" variant="ink" disabled={busy}
                onClick={() => void execute({ action: "pause", revision })}>Confirm pause</Button>
            ) : sync.enabled ? (
              <>
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void previewChanges()}>
                  {pending === "preview" ? "Previewing…" : "Preview changes"}
                </Button>
                <Button size="sm" variant="ink" disabled={busy} onClick={() => void execute({ action: "run" })}>
                  {pending === "run" ? "Working…" : failed || cancelled ? "Retry changes" : "Run changes"}
                </Button>
                <Button size="sm" variant="secondary" disabled={busy}
                  onClick={() => {
                    setError(null);
                    setReview({ kind: "pause", baseRevision: revision });
                  }}>Pause sync</Button>
              </>
            ) : preview ? (
              <Button size="sm" variant="ink" disabled={busy}
                onClick={() => void execute({ action: "resume", revision: preview.revision, schedule_minutes: schedule })}>
                {pending === "resume" ? "Resuming…" : "Confirm resume"}
              </Button>
            ) : null}
            {review || (!sync.enabled && (error || schedule !== sync.schedule_minutes)) ? (
              <Button size="sm" variant="secondary" className="order-first" disabled={busy}
                onClick={() => resetReview(sync.schedule_minutes)}>Cancel</Button>
            ) : null}
          </div>
          {stale ? <p role="alert">The sync changed. Review it again before continuing.</p> : null}
          {error ? <p role="alert" className="text-ds-danger">{error}</p> : null}
        </>
      ) : null}
      <RunHistory sync={sync} cancelRun={canWrite && revision ? cancelRun : undefined} />
    </div>
  );
}
