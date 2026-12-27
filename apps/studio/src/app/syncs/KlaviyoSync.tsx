"use client";

import { useState, type FormEvent } from "react";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input } from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount } from "../../lib/format.ts";
import type { RetlSyncRecord } from "../../lib/types.ts";

type Preview = { revision: string; rows: number; marketing: number; held: number };
type Refresh = { refresh: () => Promise<void> };

const fieldStyle = "block w-full rounded-ds-sm border border-ds-line bg-ds-card px-3 py-2 text-sm text-ds-foreground";
const maxProperties = 32;
const optionalColumns = [
  ["First name", "first_name"],
  ["Last name", "last_name"],
  ["City", "city"],
  ["Region", "region"],
  ["Postal code", "postal_code"],
  ["Country", "country"],
] as const;

export function KlaviyoSetup({ refresh }: Refresh) {
  const { mutateJson, refreshOverview } = useStudio();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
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
      setReceipt(`Silent baseline saved. ${formatCount(result.rows)} ${result.rows === 1 ? "row" : "rows"}, 0 events emitted.`);
      setOpen(false);
      await Promise.all([refresh(), refreshOverview()]);
    } catch (err) {
      setPreview(null);
      setError(err instanceof Error ? err.message : "Unable to review the warehouse model.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>Warehouse → Klaviyo</CardTitle>
            <Badge tone="neutral">Test mode</Badge>
          </div>
          <Button size="sm" variant={open ? "secondary" : "ink"} disabled={busy} aria-expanded={open}
            onClick={() => {
              setOpen(!open);
              setReceipt(null);
              changeRows([]);
            }}>
            {open ? "Cancel" : "New Klaviyo sync"}
          </Button>
        </div>
        <p className="text-sm text-ds-muted">
          Preview a local PostgreSQL model or BigQuery fixture. Test runs leave production routing unchanged.
        </p>
        {receipt ? <p role="status" className="text-sm font-medium text-ds-foreground">{receipt}</p> : null}
      </CardHeader>
      {open ? (
        <CardContent>
          <form onSubmit={submit} onChange={invalidatePreview}>
            <fieldset disabled={busy} className="min-w-0 space-y-4">
              <div className="grid gap-3 text-xs font-medium sm:grid-cols-2 lg:grid-cols-4">
                <label className="min-w-0 space-y-1">
                  <span>Sync name</span>
                  <Input name="name" required maxLength={96} defaultValue="Warehouse profiles" />
                </label>
                <label className="min-w-0 space-y-1">
                  <span>Warehouse driver</span>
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
                    <option value="">Manual</option>
                    <option value="15">Every 15 minutes</option>
                    <option value="60">Hourly</option>
                    <option value="1440">Daily</option>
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
                  <Input name="user_id" placeholder="Use primary key" maxLength={128} />
                </label>
              </div>
              <p className="text-xs text-ds-muted">
                The primary key tracks changes to each row. Klaviyo matches customers by external ID.
                Use a unique, stable value for each. Leave the external ID column blank to use the primary key for both.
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
                <div role="status" className="space-y-1 rounded-ds-sm bg-ds-subtle p-3 text-sm">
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
      ) : null}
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

export function KlaviyoSyncControls({ sync, refresh }: Refresh & { sync: RetlSyncRecord }) {
  const { mutateJson, refreshOverview, canWrite } = useStudio();
  const [pauseRevision, setPauseRevision] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function execute(action: "run" | "pause") {
    setBusy(true);
    setError(null);
    try {
      await mutateJson("/api/studio/syncs", {
        method: "POST",
        body: { action, id: sync.id, ...(action === "pause" && { revision: pauseRevision }) },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to update the sync.");
    } finally {
      setPauseRevision(null);
      await Promise.all([refresh(), refreshOverview()]);
      setBusy(false);
    }
  }

  if (!sync.enabled) return <p role="status" className="mt-3 text-xs">Paused. Production routing is unchanged.</p>;
  return (
    <div className="mt-3 space-y-2 text-xs text-ds-muted">
      <p>{pauseRevision
        ? "Stop future runs and disable this test destination. Previously processed profiles stay unchanged."
        : sync.last_run_status === "error"
          ? "Check the model and warehouse connection, then retry from the saved checkpoint."
          : "Only new or changed profiles enter the test pipeline. Check delivery outcomes in Destinations."}</p>
      {canWrite ? (
        <div className="flex flex-wrap gap-2">
          {pauseRevision ? (
            <>
              <Button size="sm" variant="ink" disabled={busy} onClick={() => void execute("pause")}>Confirm pause</Button>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => setPauseRevision(null)}>Cancel</Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="ink" disabled={busy} onClick={() => void execute("run")}>
                {busy ? "Working…" : sync.last_run_status === "error" ? "Retry changes" : "Run changes"}
              </Button>
              <Button size="sm" variant="secondary" disabled={busy}
                onClick={() => setPauseRevision(sync.klaviyo_test_revision ?? null)}>Pause sync</Button>
            </>
          )}
        </div>
      ) : null}
      {error ? <p role="alert" className="text-ds-danger">{error}</p> : null}
    </div>
  );
}
