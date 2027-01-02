"use client";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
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
import type { syncGroupChoices } from "../../lib/group-review.ts";
import { formatCount } from "../../lib/format.ts";
import { ErrorAlert, Field, Modal, NativeSelect, useAction } from "./write-ui.tsx";

const DEFAULT_SCHEDULE_MINUTES = 60;
const GROUPS = ["Ads", "CRM", "Email", "Webhook"] as const;

export type SyncGroups = ReturnType<typeof syncGroupChoices> & {
  readonly status: "ready" | "loading" | "failed";
  readonly refresh: () => void;
  readonly page: "idle" | "loading" | "failed";
  readonly loadMore: (() => void) | undefined;
};

// A later page can change the eligibility of an already selected group.
export function syncGroupsReady(groups: SyncGroups): boolean {
  return groups.status === "ready" && groups.page === "idle";
}

export function GroupPages({ groups, needed, picker = false }: {
  groups: SyncGroups; needed: boolean; picker?: boolean;
}) {
  const keyboard = useRef<HTMLButtonElement | null>(null);
  const status = useRef<HTMLSpanElement>(null);
  const refreshing = groups.status !== "ready";
  const state = refreshing ? groups.status : groups.page;
  const busy = state === "loading";
  const failed = state === "failed";
  const show = refreshing ? picker : (needed || busy || failed) && !!groups.loadMore;
  useLayoutEffect(() => {
    const button = keyboard.current;
    if (!button || busy) return;
    keyboard.current = null;
    if (failed || refreshing) return;
    if (document.activeElement === button || (!button.isConnected && document.activeElement === document.body)) {
      if (picker) document.getElementById("sync-audience")?.focus();
      else if (!button.isConnected) status.current?.focus();
    }
  }, [busy, failed, refreshing, picker]);
  return (
    <div className={show ? "flex flex-wrap items-center gap-2 text-sm" : "sr-only focus-within:not-sr-only"}>
      <span role="status" ref={status} tabIndex={-1} className="text-ds-muted">
        {!refreshing && `${formatCount(groups.names.size)} ${groups.names.size === 1 ? "group" : "groups"} loaded`}
      </span>
      {show && <>
        {failed && <ErrorAlert message={refreshing ? "Could not refresh groups." : "Could not load more groups."} />}
        <Button type="button" variant="secondary" size="sm" aria-busy={busy} aria-disabled={busy}
          onClick={event => {
            if (busy) return;
            keyboard.current = event.detail === 0 ? event.currentTarget : null;
            if (refreshing) groups.refresh();
            else groups.loadMore?.();
          }}>
          {refreshing ? (busy ? "Refreshing groups…" : "Retry refresh")
            : busy ? "Loading more groups…" : failed ? "Try again" : "Load more groups"}
        </Button>
      </>}
    </div>
  );
}

interface Props {
  readonly mode: "create" | "edit";
  readonly sync?: CohortSyncRecord | undefined;
  readonly groups: SyncGroups;
  readonly workspaceId: string | null;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}

type GroupSelection = {
  id: string;
  label: string;
  revision: string | undefined;
  invalidated?: true;
};

export function CohortSyncDialog({ mode, sync, groups, workspaceId, onClose, onSaved }: Props) {
  const action = useAction();
  const [name, setName] = useState(sync?.name ?? "");
  const [groupQuery, setGroupQuery] = useState("");
  const [selection, setSelection] = useState<GroupSelection | null>(null);
  const audienceId = sync?.audience_id ?? selection?.id ?? "";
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
  const audienceName = groups.names.get(audienceId);
  const query = groupQuery.trim().toLowerCase();
  const choices = useMemo(() => {
    if (!query) return groups.names;
    const matches = new Map<string, string>();
    for (const [id, label] of groups.names) {
      if (groups.searchNames.get(id)?.includes(query) || label.toLowerCase().includes(query)) matches.set(id, label);
    }
    return matches;
  }, [groups.names, groups.searchNames, query]);
  const changed = !!selection && (selection.label !== audienceName || selection.revision !== groups.revisions.get(audienceId));
  const unavailable = !audienceName || groups.blocked.has(audienceId);
  const invalidGroup = !edit && !!selection && (selection.invalidated || changed || unavailable || !choices.has(audienceId));
  // A later refresh or a broader search must never reselect a discarded choice.
  useLayoutEffect(() => {
    if (invalidGroup && selection && !selection.invalidated) setSelection({ ...selection, invalidated: true });
  }, [invalidGroup, selection]);
  const blocked = !edit && (!syncGroupsReady(groups) || invalidGroup);

  const submit = async () => {
    if (blocked) return;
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
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-2 text-[13px]">
            <dt className="pl-4 text-ds-muted">Group</dt><dd className="min-w-0 break-words text-right">
              {groups.status !== "ready" ? "Group not loaded" : audienceName ?? (groups.loadMore ? "Group not loaded" : "Group unavailable")}
              <GroupPages groups={groups} needed={!audienceName} />
            </dd>
            <dt className="pl-4 text-ds-muted">Destination</dt><dd className="text-right">{serviceName(destinationType)}</dd>
          </dl>
        ) : (
          <div className="grid gap-3">
            <Field label="Group" htmlFor="sync-audience" error={invalidGroup
              ? unavailable ? "Choose another group. This one is no longer available for syncing."
                : changed ? "This group changed. Check the new details and select it again."
                : "Select a group again to continue."
              : issues["audience_id"]}>
              {(groups.names.size > 20 || groups.loadMore || groupQuery) && (
                <Input type="search" disabled={groups.status !== "ready"} aria-label="Search loaded groups" placeholder="Search loaded groups"
                  value={groupQuery}
                  onChange={event => setGroupQuery(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      document.getElementById("sync-audience")?.focus();
                    }
                  }} />
              )}
              <NativeSelect
                id="sync-audience"
                disabled={groups.status !== "ready"}
                value={invalidGroup ? "" : audienceId}
                onChange={e => {
                  const id = e.target.value;
                  const label = groups.names.get(id);
                  setSelection(label ? { id, label, revision: groups.revisions.get(id) } : null);
                }}
              >
                <option value="">Choose a group…</option>
                {Array.from(choices, ([id, label]) => (
                  <option key={id} value={id} disabled={groups.blocked.has(id)}>
                    {label}{groups.blocked.has(id) ? ` (${groups.blocked.get(id)})` : ""}
                  </option>
                ))}
              </NativeSelect>
              {query && <p role="status" className="text-sm text-ds-muted">
                {choices.size ? `${formatCount(choices.size)} ${choices.size === 1 ? "match" : "matches"}`
                  : groups.loadMore ? "No matches in the groups loaded so far." : "No matching groups."}
              </p>}
              <GroupPages groups={groups} needed picker />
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
        <DialogFooter>
          <Button variant="secondary" size="sm" type="button" onClick={onClose} disabled={action.pending}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" type="submit" disabled={action.pending || blocked}>
            {action.pending ? "Saving…" : edit ? "Save" : "Create sync"}
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}
