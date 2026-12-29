"use client";

import { useMemo, useRef, useState } from "react";
import { DialogFooter, Button, Checkbox, Input } from "@archwayai/ui/ui";
import {
  COHORT_ADAPTER_TYPES,
  COHORT_ADAPTERS,
  serviceName,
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

  const scheduleField = (
          <Field
            label="Run every (minutes)"
            htmlFor="sync-schedule"
            hint="1 to 10,080 minutes"
            error={issues["schedule_minutes"]}
          >
            <Input
              id="sync-schedule"
              inputMode="numeric"
              value={scheduleText}
              onChange={(e) => setScheduleText(e.target.value)}
            />
          </Field>
  );

  return (
    <Modal
      width={edit ? "max-w-[620px]" : "max-w-[560px]"}
      open
      onClose={onClose}
      title={edit ? `Edit group sync` : "New group sync"}
      description={
        edit
          ? destinationType === "tiktok_custom_audience"
            ? "Leave the access token blank to keep the current connection. Advertiser ID and Audience ID are fixed."
            : "Leave all key fields blank to keep the current connection, or replace the full set."
          : "People who join or leave the group are added or removed at the destination."
      }
    >
      <form
        className={edit ? "space-y-4" : "space-y-3"}
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Name" htmlFor="sync-name" hint={edit ? "1 to 128 characters" : undefined} error={issues["name"]}>
          <Input id="sync-name" value={name} maxLength={128} onChange={(e) => setName(e.target.value)} />
        </Field>

        {edit ? (
          <dl className="grid grid-cols-[auto_1fr] gap-2 text-[13px]">
            <dt className="pl-4 text-ds-muted">Group</dt><dd className="text-right">{audienceName}</dd>
            <dt className="pl-4 text-ds-muted">Destination</dt><dd className="text-right">{serviceName(destinationType)}</dd>
          </dl>
        ) : (
          <div className="grid gap-3">
            <Field label="Group" htmlFor="sync-audience" error={issues["audience_id"]}>
              <NativeSelect
                id="sync-audience"
                value={audienceId}
                onChange={(e) => setAudienceId(e.target.value)}
              >
                <option value="">Choose a group…</option>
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
                        {serviceName(t)}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </NativeSelect>
            </Field>
          </div>
        )}

        {adapter && !edit ? (
          <fieldset className="min-w-0 space-y-3">
            <legend className="sr-only">
              {adapter.label} settings
            </legend>
            <div className={adapter.config.length === 2 ? "grid gap-3 sm:grid-cols-2" : "grid gap-3"}>
              {adapter.config.map((f) => (
                <Field
                  key={f.key}
                  label={f.key === "linkedin_version" ? "Version (optional, YYYYMM)" : f.required ? f.label : `${f.label} (optional)`}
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
            </div>
            <p className="text-[13px]! leading-4 text-ds-muted!">{adapter.type === "tiktok_custom_audience"
              ? "TikTok receives email and phone hashes." : IDENTIFIER_NOTES[adapter.identifiers]}</p>
          </fieldset>
        ) : null}

        {edit && scheduleField}
        {adapter ? (
          <fieldset className="min-w-0 space-y-1.5">
            <legend className="sr-only">Credentials</legend>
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
                  placeholder={edit ? "Enter a replacement" : f.key.includes("token") ? "Paste the token" : undefined}
                  onChange={(e) => setCredentials({ ...credentials, [f.key]: e.target.value })}
                />
              </Field>
            ))}
            {!edit && <p className="text-[13px]! leading-[18px] text-ds-dim!">Use one line per key, up to 2,048 characters. Stored keys are never shown again.</p>}
          </fieldset>
        ) : null}

        <div className="grid gap-3">
          {!edit && scheduleField}
          {!edit ? (
            <div className="flex items-center gap-2.5">
              <Checkbox id="sync-enabled" checked={enabled} onCheckedChange={value => setEnabled(value === true)} />
              <label htmlFor="sync-enabled" className="text-sm text-ds-foreground">
                Start when created
              </label>
            </div>
          ) : null}
        </div>

        <ErrorAlert code={formError ? null : action.code} message={formError ?? action.error} />
        <DialogFooter className="max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:bg-ds-card">
          <Button variant="secondary" size="sm" type="button" onClick={onClose} disabled={action.pending}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" type="submit" disabled={action.pending}>
            {action.pending ? "Saving…" : edit ? "Save" : "Create sync"}
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}
