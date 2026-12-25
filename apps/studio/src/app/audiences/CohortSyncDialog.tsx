"use client";

import { useMemo, useRef, useState } from "react";
import { Button, Input, Switch } from "@archwayai/ui/ui";
import {
  COHORT_ADAPTER_TYPES,
  COHORT_ADAPTERS,
  cohortAdapter,
  cohortConfigBody,
  cohortCredentialsBody,
  IDENTIFIER_NOTES,
  validateCohortSyncDraft,
  type CohortSyncCreateBody,
  type CohortSyncRecord,
  type CohortSyncUpdateBody,
} from "../../lib/cdp-types.ts";
import { cdpWrite, newIdempotencyKey } from "../../lib/cdp-write-client.ts";
import { ErrorAlert, Field, Modal, NativeSelect, useAction } from "./write-ui.tsx";

const DEFAULT_SCHEDULE_MINUTES = 60;
const GROUPS = ["Ads", "CRM", "Email", "Webhook"] as const;

interface Props {
  readonly mode: "create" | "edit";
  readonly sync?: CohortSyncRecord | undefined;
  readonly audiences: readonly { readonly audience_id: string; readonly name: string }[];
  readonly workspaceId: string | null;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}

export function CohortSyncDialog({ mode, sync, audiences, workspaceId, onClose, onSaved }: Props) {
  const action = useAction();
  const [name, setName] = useState(sync?.name ?? "");
  const [audienceId, setAudienceId] = useState(sync?.audience_id ?? "");
  const [destinationType, setDestinationType] = useState(sync?.destination_type ?? "");
  const [config, setConfig] = useState<Readonly<Record<string, string>>>({});
  const [credentials, setCredentials] = useState<Readonly<Record<string, string>>>({});
  const [scheduleText, setScheduleText] = useState(String(sync?.schedule_minutes ?? DEFAULT_SCHEDULE_MINUTES));
  const [enabled, setEnabled] = useState(true);
  const [issues, setIssues] = useState<Readonly<Record<string, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const attemptKey = useRef<string | null>(null);

  const adapter = cohortAdapter(destinationType);
  const edit = mode === "edit";
  const audienceName = useMemo(
    () => audiences.find((a) => a.audience_id === audienceId)?.name ?? audienceId,
    [audiences, audienceId],
  );

  const submit = async () => {
    const schedule = Number(scheduleText);
    const draft = {
      audience_id: audienceId,
      name,
      destination_type: destinationType,
      config,
      credentials,
      schedule_minutes: schedule,
    };
    const found = validateCohortSyncDraft(draft, mode);
    const byField: Record<string, string> = {};
    for (const issue of found) byField[issue.field] = issue.message;
    setIssues(byField);
    setFormError(null);
    if (found.length > 0 || !adapter) return;

    if (edit && sync) {
      const body: {
        name?: string;
        schedule_minutes?: number;
        credentials?: Readonly<Record<string, string>>;
      } = {};
      if (name.trim() !== sync.name) body.name = name.trim();
      if (schedule !== sync.schedule_minutes) body.schedule_minutes = schedule;
      const creds = cohortCredentialsBody(adapter.type, credentials);
      if (Object.keys(creds).length > 0) body.credentials = creds;
      if (Object.keys(body).length === 0) {
        setFormError("Nothing changed.");
        return;
      }
      const patch: CohortSyncUpdateBody = body;
      const ok = await action.run(async () => {
        try {
          await cdpWrite(`/api/studio/audience-syncs/${encodeURIComponent(sync.sync_id)}`, {
            method: "PATCH",
            workspaceId,
            json: patch,
          });
        } finally {
          setCredentials({});
        }
        return true;
      });
      if (ok) onSaved();
      return;
    }

    const payload: CohortSyncCreateBody = {
      audience_id: audienceId,
      name: name.trim(),
      destination_type: adapter.type,
      config: cohortConfigBody(adapter.type, config),
      credentials: cohortCredentialsBody(adapter.type, credentials),
      enabled,
      schedule_minutes: schedule,
    };
    attemptKey.current ??= newIdempotencyKey("cohort-sync");
    const key = attemptKey.current;
    const ok = await action.run(async () => {
      try {
        await cdpWrite("/api/studio/audience-syncs", {
          method: "POST",
          workspaceId,
          json: payload,
          idempotencyKey: key,
        });
      } finally {
        setCredentials({});
      }
      return true;
    });
    if (ok) onSaved();
  };

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title={edit ? `Edit cohort sync` : "New cohort sync"}
      description={
        edit
          ? "Change the name, schedule or credentials. The audience and destination cannot be changed."
          : "Push an audience's members to an ad platform, CRM or webhook. Credentials are stored encrypted and never shown again."
      }
    >
      <form
        className="space-y-4"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Name" htmlFor="sync-name" error={issues["name"]}>
          <Input id="sync-name" value={name} maxLength={128} onChange={(e) => setName(e.target.value)} />
        </Field>

        {edit ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Audience" htmlFor="sync-audience-ro" hint="Read-only after creation.">
              <Input id="sync-audience-ro" value={audienceName} readOnly />
            </Field>
            <Field label="Destination" htmlFor="sync-destination-ro" hint="Read-only after creation.">
              <Input
                id="sync-destination-ro"
                value={adapter?.label ?? destinationType}
                readOnly
              />
            </Field>
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Audience" htmlFor="sync-audience" error={issues["audience_id"]}>
              <NativeSelect
                id="sync-audience"
                value={audienceId}
                onChange={(e) => setAudienceId(e.target.value)}
              >
                <option value="">Choose an audience…</option>
                {audiences.map((a) => (
                  <option key={a.audience_id} value={a.audience_id}>
                    {a.name}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="Destination" htmlFor="sync-destination" error={issues["destination_type"]}>
              <NativeSelect
                id="sync-destination"
                value={destinationType}
                onChange={(e) => {
                  setDestinationType(e.target.value);
                  setConfig({});
                  setCredentials({});
                }}
              >
                <option value="">Choose a destination…</option>
                {GROUPS.map((group) => (
                  <optgroup key={group} label={group}>
                    {COHORT_ADAPTER_TYPES.filter((t) => COHORT_ADAPTERS[t].group === group).map((t) => (
                      <option key={t} value={t}>
                        {COHORT_ADAPTERS[t].label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </NativeSelect>
            </Field>
          </div>
        )}

        {adapter && !edit ? (
          <fieldset className="space-y-3 rounded-ds-sm border border-ds-line p-3">
            <legend className="px-1 text-xs font-medium text-ds-foreground">
              {adapter.label} settings
            </legend>
            <p className="text-[0.6875rem] text-ds-muted">
              {IDENTIFIER_NOTES[adapter.identifiers]}
            </p>
            {adapter.config.map((f) => (
              <Field
                key={f.key}
                label={f.required ? f.label : `${f.label} (optional)`}
                htmlFor={`sync-config-${f.key}`}
                hint={f.hint}
                error={issues[`config.${f.key}`]}
              >
                <Input
                  id={`sync-config-${f.key}`}
                  value={config[f.key] ?? ""}
                  onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })}
                  autoComplete="off"
                />
              </Field>
            ))}
          </fieldset>
        ) : null}

        {adapter ? (
          <fieldset className="space-y-3 rounded-ds-sm border border-ds-line p-3">
            <legend className="px-1 text-xs font-medium text-ds-foreground">Credentials</legend>
            {edit ? (
              <p className="text-[0.6875rem] text-ds-muted">
                Stored credentials are never shown. Leave a field blank to keep the stored value.
              </p>
            ) : null}
            {adapter.credentials.map((f) => (
              <Field
                key={f.key}
                label={f.label}
                htmlFor={`sync-cred-${f.key}`}
                hint={f.hint}
                error={issues[`credentials.${f.key}`]}
              >
                <Input
                  id={`sync-cred-${f.key}`}
                  type="password"
                  autoComplete="off"
                  value={credentials[f.key] ?? ""}
                  placeholder={edit ? "Unchanged" : undefined}
                  onChange={(e) => setCredentials({ ...credentials, [f.key]: e.target.value })}
                />
              </Field>
            ))}
          </fieldset>
        ) : null}

        <div className="grid items-end gap-3 sm:grid-cols-2">
          <Field
            label="Schedule (minutes)"
            htmlFor="sync-schedule"
            hint="How often the sync runs, 1 to 10080."
            error={issues["schedule_minutes"]}
          >
            <Input
              id="sync-schedule"
              inputMode="numeric"
              value={scheduleText}
              onChange={(e) => setScheduleText(e.target.value)}
            />
          </Field>
          {!edit ? (
            <div className="flex items-center gap-2 pb-2">
              <Switch id="sync-enabled" checked={enabled} onCheckedChange={setEnabled} />
              <label htmlFor="sync-enabled" className="text-xs text-ds-foreground">
                Enabled on creation
              </label>
            </div>
          ) : null}
        </div>

        <ErrorAlert message={formError ?? action.error} />
        <div className="flex justify-end gap-2">
          <Button variant="secondary" size="sm" type="button" onClick={onClose} disabled={action.pending}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" type="submit" disabled={action.pending}>
            {action.pending ? "Saving…" : edit ? "Save changes" : "Create sync"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
