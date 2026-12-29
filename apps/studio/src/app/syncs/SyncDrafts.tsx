"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Badge, Button, Checkbox, Input } from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatTimestamp } from "../../lib/format.ts";
import {
  mappingIssue, matchesDraftChange, optionalColumns, type DraftProposal, type ProfileField,
} from "../../lib/profile-mapping.ts";
import { StudioApiError } from "../../lib/studio-client.ts";
import {
  decisions, draftActions, matchesDecision, matchesQueryChange, verifiedSql,
  type DraftDecision as Decision, type DraftSql,
} from "../../lib/sync-draft.ts";
import { canExport, matchesExport, matchesReceipt, type Promotion } from "../../lib/sync-promotion.ts";
import type { RetlSyncDraft as Draft, RetlSyncDraftPage, RetlSyncRecord } from "../../lib/types.ts";
import { ModelProposal, QueryReview, type QueryProposal } from "./ModelSql.tsx";
import { PromotionProposal, type ReviewedPromotion } from "./PromotionProposal.tsx";
import { ScheduleOptions, scheduleLabel } from "./ScheduleOptions.tsx";

type Review = { draft: Draft; decision?: Decision; sql?: DraftSql };
type Submission = DraftProposal | ReviewedPromotion | QueryProposal;
type Filter = "" | Draft["status"];
const selectStyle = "block w-full rounded-ds-sm border border-ds-line bg-ds-card px-3 py-2 text-sm text-ds-foreground";
const labels = { pending: "Pending", approved: "Approved", rejected: "Rejected", withdrawn: "Withdrawn" };

function draftPath(syncId: string) {
  return `/api/studio/syncs/${encodeURIComponent(syncId)}/drafts`;
}

type ProposalProps = {
  sync: RetlSyncRecord;
  disabled: boolean;
  restore?: string;
  submit: (change: Submission) => void;
};

function Proposal(props: ProposalProps) {
  const [kind, setKind] = useState(props.restore ? "query" : "schedule");
  return (
    <div className="space-y-3 border-b border-ds-line pb-3">
      <label className="block max-w-48 space-y-1 font-medium text-ds-foreground">
        <span>Draft type</span>
        <select className={selectStyle} value={kind} disabled={props.disabled}
          onChange={event => setKind(event.target.value)}>
          <option value="schedule">Schedule</option>
          <option value="mapping">Profile mapping</option>
          <option value="query">Model SQL</option>
          <option value="promotion">Import change</option>
        </select>
      </label>
      {kind === "mapping" && <MappingProposal {...props} />}
      {kind === "schedule" && <ScheduleProposal {...props} />}
      {kind === "query" && <ModelProposal current={props.sync.query_sql} restore={props.restore}
        disabled={props.disabled} submit={props.submit} />}
      {kind === "promotion" && <PromotionProposal {...props} />}
    </div>
  );
}

function MappingProposal({ sync, disabled, submit }: ProposalProps) {
  const [field, setField] = useState<ProfileField>("first_name");
  const [source, setSource] = useState("");
  const [remove, setRemove] = useState(false);
  const current = sync.column_mapping?.[field] ?? null;
  const column = remove ? null : source.trim();
  const issue = mappingIssue(sync, field, column);

  function propose(event: FormEvent) {
    event.preventDefault();
    if (!disabled && !issue) submit({ mapping_change: { field, column } });
  }

  return (
    <form onSubmit={propose} className="min-w-0 space-y-3">
      <div className="grid min-w-0 max-w-md gap-2">
        <label className="min-w-0 space-y-1 font-medium text-ds-foreground">
          <span>Profile field</span>
          <select className={selectStyle} value={field} disabled={disabled}
            onChange={event => {
              setField(event.target.value as ProfileField);
              setSource("");
              setRemove(false);
            }}>
            {optionalColumns.map(([label, value]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label className="min-w-0 space-y-1 font-medium text-ds-foreground">
          <span>Warehouse column</span>
          <Input value={remove ? "" : source} maxLength={128} disabled={disabled || remove}
            required={!remove} autoComplete="off" spellCheck={false} onChange={event => setSource(event.target.value)} />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 break-all">Current column · <strong>{current ?? "Not mapped"}</strong></p>
        {current !== null && (
          <div className="flex items-center gap-2 font-medium text-ds-foreground">
            <Checkbox id={`remove-mapping-${sync.id}`} checked={remove} disabled={disabled}
              onCheckedChange={value => setRemove(value === true)} />
            <label htmlFor={`remove-mapping-${sync.id}`}>Remove mapping</label>
          </div>
        )}
      </div>
      {issue && column !== "" && <p role="alert" className="text-ds-danger">{issue}</p>}
      <p>{remove ? "Removing a mapping leaves existing values in Klaviyo untouched."
        : "Enter a column from the saved query. Submitting checks the column without sending profiles."}{" "}
        Another operator must approve the change before a run can use it.</p>
      <Button size="sm" variant="ink" type="submit" disabled={disabled || !!issue}>Submit for review</Button>
    </form>
  );
}

function ScheduleProposal({ sync, disabled, submit }: ProposalProps) {
  const [selection, setSelection] = useState(String(sync.schedule_minutes ?? ""));
  const [custom, setCustom] = useState("");
  const minutes = selection === "" ? null : Number(selection === "custom" ? custom : selection);
  const valid = minutes === null || (Number.isInteger(minutes) && minutes >= 1 && minutes <= 10080);
  const changed = valid && minutes !== sync.schedule_minutes;

  function propose(event: FormEvent) {
    event.preventDefault();
    if (changed && !disabled) submit({ schedule_minutes: minutes });
  }

  return (
    <form onSubmit={propose} className="space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-0 space-y-1 font-medium text-ds-foreground">
          <span>Proposed schedule</span>
          <select className={selectStyle} value={selection} disabled={disabled}
            onChange={event => setSelection(event.target.value)}>
            <ScheduleOptions saved={sync.schedule_minutes} />
            <option value="custom">Custom interval</option>
          </select>
        </label>
        {selection === "custom" && (
          <label className="min-w-0 space-y-1 font-medium text-ds-foreground">
            <span>Minutes between runs</span>
            <Input type="number" min={1} max={10080} required disabled={disabled}
              value={custom} onChange={event => setCustom(event.target.value)} />
          </label>
        )}
      </div>
      <p>Current schedule · {scheduleLabel(sync.schedule_minutes)}. Another operator must approve the change.</p>
      <Button size="sm" variant="ink" type="submit" disabled={disabled || !changed}>Submit for review</Button>
    </form>
  );
}

function draftValues(draft: Exclude<Draft, { query_change: unknown }>) {
  if ("mapping_change" in draft) {
    const { field, before, after, current } = draft.mapping_change;
    const label = optionalColumns.find(([, key]) => field === key)?.[0] ?? field;
    return {
      label, before: before ?? "Not mapped", after: after ?? "Not mapped",
      current: draft.mapping_change.current_hidden ? "Column name hidden" : current ?? "Not mapped",
    };
  }
  return {
    label: "Schedule",
    before: scheduleLabel(draft.before_schedule_minutes),
    after: scheduleLabel(draft.proposed_schedule_minutes),
    current: scheduleLabel(draft.current_schedule_minutes),
  };
}

function confirmation(draft: Draft, decision: Decision) {
  if (decision === "withdraw") return "Withdraw your draft? The sync stays unchanged. You can submit a new draft.";
  if ("query_change" in draft) {
    return decision === "reject" ? "Reject this draft and keep the current query?"
      : "Use the proposed SQL from the next run? Approval checks both queries again and keeps the checkpoint.";
  }
  if ("mapping_change" in draft) {
    if (decision === "reject") return "Reject this draft and keep the current mapping?";
    const { label, after } = draftValues(draft);
    return draft.mapping_change.after === null
      ? `Remove the mapping for ${label} from future runs? Values already sent to Klaviyo will remain.`
      : `Use “${after}” for ${label} from the next run? Changed profiles may be sent to the test destination.`;
  }
  if (decision === "reject") return "Reject this draft? The current schedule stays unchanged.";
  return draft.proposed_schedule_minutes === null
    ? "Stop scheduled runs? This test sync will only run manually."
    : `Change the test schedule to “${scheduleLabel(draft.proposed_schedule_minutes)}”? An overdue run may start immediately.`;
}

function DraftReview({ review, disabled, choose, decide, download, inspectQuery, restore }: {
  review: Review;
  disabled: boolean;
  choose: (review: Review) => void;
  decide: (decision: Decision) => void;
  download?: () => void;
  inspectQuery: () => void;
  restore?: (sql: string) => void;
}) {
  const { canWrite } = useStudio();
  const { draft, decision } = review;
  const pending = draft.status === "pending";
  const actions = draftActions(draft, canWrite);
  const needsSql = "query_change" in draft && !review.sql;
  const values = "query_change" in draft ? null : draftValues(draft);

  return (
    <div className="space-y-2 rounded-ds-sm border border-ds-line bg-ds-card p-3">
      {"query_change" in draft && <QueryReview change={draft.query_change} disabled={disabled}
        inspect={canWrite ? inspectQuery : undefined} sql={canWrite ? review.sql : undefined}
        restore={draft.status === "approved" ? restore : undefined} />}
      {"mapping_change" in draft && <p className="font-semibold text-ds-foreground">{values?.label} · Warehouse column</p>}
      {values && <dl className="grid gap-2 [&_div]:flex [&_div]:justify-between [&_div]:gap-3 [&_dd]:text-right">
        {[
          ["At submission", values.before],
          ["Proposed", values.after],
          ["Current", values.current],
        ].map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt>{label}</dt>
            <dd className="aui-num break-words font-semibold text-ds-foreground">{value}</dd>
          </div>
        ))}
      </dl>}
      {"mapping_change" in draft && draft.status === "approved" && (
        <p>To undo this change, {draft.mapping_change.before === null ? "choose Remove mapping" : "use the original column"} in a new draft and ask {draft.review_policy === "owners" ? "another Console owner" : "another operator"} to approve it.</p>
      )}
      <p>Draft ID <span className="aui-mono break-all">{draft.id}</span></p>
      {draft.decided_at && <p className="aui-num">{labels[draft.status]} {formatTimestamp(draft.decided_at)}</p>}
      {canWrite && download && canExport(draft) && (
        <div className="space-y-2">
          <p>Move just this change to another test sync. The file leaves out column names, connections and approvals.</p>
          <Button size="sm" variant="secondary" disabled={disabled} onClick={download}>Export change</Button>
        </div>
      )}
      {pending && draft.stale && <p className="font-medium text-ds-foreground">This draft is out of date. The sync changed since submission. Refresh drafts before deciding.</p>}
      {pending && draft.review_policy === "owners" && <p>Only a Console owner other than the author can approve or reject this draft.</p>}
      {pending && draft.is_author && !draft.review_policy && <p>Another operator must review your draft.</p>}
      {actions.reject && !actions.approve && !draft.stale && <p>Approval is unavailable. Refresh drafts to check again.</p>}
      {!decision && (actions.approve || actions.reject || actions.withdraw) && (
        <div className="flex flex-wrap gap-2">
          {actions.approve && <Button size="sm" variant="ink" disabled={disabled || needsSql}
            onClick={() => choose({ ...review, decision: "approve" })}>Approve change</Button>}
          {actions.reject && <Button size="sm" variant="secondary" disabled={disabled}
            onClick={() => choose({ ...review, decision: "reject" })}>Reject change</Button>}
          {actions.withdraw && <Button size="sm" variant="secondary" disabled={disabled}
            onClick={() => choose({ ...review, decision: "withdraw" })}>Withdraw draft</Button>}
        </div>
      )}
      {decision && actions[decision] && (
        <>
          <p className="whitespace-pre-line break-words text-ds-foreground">{confirmation(draft, decision).replace("? ", "?\n")}</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant={decision === "approve" ? "ink" : "danger"} disabled={disabled}
              onClick={() => decide(decision)}>
              {decisions[decision].confirm}
            </Button>
            <Button size="sm" variant="secondary" disabled={disabled} onClick={() => choose({ draft, sql: review.sql })}>Go back</Button>
          </div>
        </>
      )}
    </div>
  );
}

export function SyncDrafts({ sync, syncs, refresh }: {
  sync?: RetlSyncRecord;
  syncs: readonly RetlSyncRecord[];
  refresh: () => Promise<void>;
}) {
  const { fetchJson, mutateJson, canWrite } = useStudio();
  const [status, setStatus] = useState<Filter>(sync ? "" : "pending");
  const [page, setPage] = useState<RetlSyncDraftPage | null>(null);
  const [trail, setTrail] = useState<string[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const [restore, setRestore] = useState<{ revision: string; sql: string } | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | { field: string } | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const latest = useRef(0);
  const syncId = sync?.id;
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: "center" });
  }, [syncId]);

  const load = useCallback(async (filter: Filter, cursors: string[], previous?: { revision: string; sql: string }) => {
    const request = ++latest.current;
    setBusy(true);
    setReview(null);
    setRestore(null);
    setError(null);
    setPage(null);
    setStatus(filter);
    setTrail(cursors);
    const path = syncId ? draftPath(syncId) : "/api/studio/syncs/drafts";
    const params = new URLSearchParams({ limit: "10" });
    if (filter) params.set("status", filter);
    const cursor = cursors.at(-1);
    if (cursor) params.set("cursor", cursor);
    try {
      const result = await fetchJson<RetlSyncDraftPage>(`${path}?${params}`);
      if (request !== latest.current) return;
      if (!Array.isArray(result.drafts) || result.drafts.some(draft => syncId && draft.sync_id !== syncId)) {
        throw new Error("Invalid draft list");
      }
      setPage(result);
      if (previous) {
        if (result.drafts.some(draft => draft.status === "pending")) {
          setError("Resolve the pending draft before proposing the previous SQL.");
        } else setRestore(previous);
      }
    } catch {
      if (request === latest.current) setError("Could not load sync drafts.");
    } finally {
      if (request === latest.current) setBusy(false);
    }
  }, [fetchJson, syncId]);

  useEffect(() => {
    void load(syncId ? "" : "pending", []);
    return () => { latest.current++; };
  }, [load, syncId]);

  async function inspect(row: Draft) {
    const request = ++latest.current;
    setBusy(true);
    setError(null);
    setReceipt(null);
    setReview(null);
    try {
      const draft = await fetchJson<Draft>(`${draftPath(row.sync_id)}/${encodeURIComponent(row.id)}`);
      if (request !== latest.current) return;
      if (draft.id !== row.id || draft.sync_id !== row.sync_id) throw new Error("Unexpected draft");
      if (row.status === "pending" && draft.status !== "pending") {
        setReceipt(draft.status === "withdrawn" ? "The author already withdrew this draft." : `Another operator already ${draft.status} this draft.`);
        await Promise.all([refresh(), load(status, [])]);
        return;
      }
      setPage(current => current && {
        ...current,
        drafts: current.drafts.map(item => item.id === row.id ? draft : item),
      });
      setReview({ draft });
    } catch {
      if (request === latest.current) setError("Could not open this draft. Refresh drafts to try again.");
    } finally {
      if (request === latest.current) setBusy(false);
    }
  }

  async function inspectQuery(draft: Draft) {
    if (busy || !canWrite || !("query_change" in draft)) return;
    const request = ++latest.current;
    setBusy(true);
    setError(null);
    try {
      const result = await fetchJson<unknown>(`${draftPath(draft.sync_id)}/${encodeURIComponent(draft.id)}/query`);
      const sql = await verifiedSql(draft, result);
      if (!sql) throw new Error("Unconfirmed SQL");
      if (request === latest.current) setReview({ draft, sql });
    } catch {
      if (request === latest.current) setError("Could not verify both queries. Refresh drafts and check your access.");
    } finally {
      if (request === latest.current) setBusy(false);
    }
  }

  async function download(draft: Draft) {
    if (busy || !canWrite || !canExport(draft)) return;
    const request = ++latest.current;
    setBusy(true);
    setError(null);
    try {
      const change = await fetchJson<Promotion>(`${draftPath(draft.sync_id)}/${encodeURIComponent(draft.id)}/export`);
      if (request !== latest.current) return;
      if (!matchesExport(draft, change)) throw new Error("Unexpected sync change");
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([JSON.stringify(change, null, 2)], { type: "application/json" }));
      link.download = "sync-change.json";
      link.click();
      URL.revokeObjectURL(link.href);
    } catch {
      if (request === latest.current) setError("Could not export this change. Refresh drafts and check that it is still in effect.");
    } finally {
      if (request === latest.current) setBusy(false);
    }
  }

  async function write(action: Submission | { draft: Draft; decision: Decision }) {
    if (busy || !canWrite) return;
    setBusy(true);
    setError(null);
    setReceipt(null);
    try {
      if ("draft" in action) {
        const { draft, decision } = action;
        if (!draftActions(draft, canWrite)[decision]) return;
        if (decision === "approve" && "query_change" in draft &&
            (!review?.sql || !await verifiedSql(draft, review.sql))) throw new Error("Unconfirmed SQL");
        const saved = await mutateJson<Draft>(`${draftPath(draft.sync_id)}/${encodeURIComponent(draft.id)}/${decision}`, {
          method: "POST", body: {
            draft_version: draft.draft_version, resource_version: draft.resource_version,
            ...("query_change" in draft && { query_sha256: draft.query_change.after_sha256 }),
            ...("mapping_change" in draft && {
              mapping_change: { field: draft.mapping_change.field, column: draft.mapping_change.after },
            }),
          },
        });
        if (!matchesDecision(saved, draft, decision)) throw new Error("Unconfirmed decision");
        const subject = "query_change" in draft ? "SQL" : "mapping_change" in draft ? "Mapping" : "Schedule";
        setReceipt(`${subject} change ${decisions[decision].status}.`);
      } else if ("preview" in action) {
        if (!sync?.enabled || sync.id !== action.preview.sync_id) return;
        const saved = await mutateJson<Draft>(draftPath(sync.id), {
          method: "POST", body: { ...action.request, preview_version: action.preview.preview_version },
        });
        if (!matchesReceipt(saved, action.preview)) throw new Error("Unconfirmed promotion");
        setReceipt("Imported change submitted for review.");
      } else {
        if (!sync?.enabled || !sync.klaviyo_test_revision) return;
        const saved = await mutateJson<Draft>(draftPath(sync.id), {
          method: "POST", body: { ...action, revision: sync.klaviyo_test_revision },
        });
        const matches = "query_sql" in action
          ? "query_change" in saved && await matchesQueryChange(saved.query_change, sync.query_sql, action.query_sql)
          : !("query_change" in saved) && matchesDraftChange(saved, action);
        if (saved.sync_id !== sync.id || !saved.is_author || saved.status !== "pending" || !matches) {
          throw new Error("Unconfirmed submission");
        }
        const subject = "query_sql" in action ? "SQL" : "mapping_change" in action ? "Mapping" : "Draft";
        setReceipt(`${subject} submitted for review.`);
      }
      await refresh();
      await load("draft" in action ? status : "", []);
    } catch (err) {
      if (err instanceof StudioApiError && err.code === "query_preview_changed") {
        setError("The model results changed. Reject or withdraw this draft and submit the SQL for a fresh review.");
      } else if ("query_sql" in action && err instanceof StudioApiError && err.status === 400) {
        setError({ field: "Check the SQL, row keys, customer matches and consent before resubmitting." });
      } else if (err instanceof StudioApiError && err.status === 409) {
        setError("draft" in action ? "This draft or sync changed. Refresh drafts before deciding."
          : "Refresh the sync and check for a pending draft before submitting again.");
      } else if (err instanceof StudioApiError && err.status === 428) {
        setError("Action Ledger requires a warrant. Complete this change through the owner API.");
      } else if (err instanceof StudioApiError && err.status === 403) {
        setError("You do not have permission to make this change.");
      } else if (("mapping_change" in action || ("preview" in action && "mapping_change" in action.preview)) &&
          err instanceof StudioApiError && [400, 422].includes(err.status)) {
        setError({ field: "Check that the saved query returns the column and its values fit the profile field." });
      } else {
        setError("Could not confirm this change. Refresh drafts to check the result.");
      }
    } finally {
      setReview(null);
      setBusy(false);
    }
  }

  const loadFailed = page === null && error !== null;
  const next = page?.next_cursor;
  const canPropose = page && trail.length === 0 && (status === "" || status === "pending") &&
    !page.drafts.some(draft => draft.status === "pending");
  return (
    <section ref={panel} tabIndex={-1} aria-label={sync ? `Sync drafts for ${sync.name}` : "Sync drafts"}
      className="my-3 min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-card p-4 text-[13px] text-ds-muted">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-medium text-ds-foreground">
          {sync ? "Schedule, profile and SQL changes" : "Sync drafts for this workspace"}
        </h3>
      </div>
      {sync?.enabled && canWrite && canPropose && (
        <div onChange={() => { if (error && typeof error !== "string") setError(null); }}>
          <Proposal sync={sync} key={sync.klaviyo_test_revision} disabled={busy || typeof error === "string"}
            restore={restore && restore.revision === sync.klaviyo_test_revision ? restore.sql : undefined}
            submit={change => void write(change)} />
        </div>
      )}
      <label className="flex flex-wrap items-center gap-2">
        <span>Draft status</span>
        <select className={selectStyle + " max-w-40"} disabled={busy} value={status}
          onChange={event => { setReceipt(null); void load(event.target.value as Filter, []); }}>
          <option value="">All statuses</option>
          {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      {receipt && <p role="status" className="font-medium text-ds-foreground">{receipt}</p>}
      {error && <p role="alert" className="text-ds-danger">{typeof error === "string" ? error : error.field}</p>}
      {busy && <p role="status">Updating drafts…</p>}
      {page?.drafts.length === 0 && <p>No matching drafts.</p>}
      {!sync && !!page?.drafts.length && <div aria-hidden="true" className="hidden grid-cols-[2fr_1fr_2fr_1fr_8rem] gap-2 border-b border-ds-line py-2 text-xs text-ds-dim sm:grid">
        <span>Sync</span><span>Status</span><span>Change</span><span>Submitted</span>
      </div>}
      <ol className="divide-y divide-ds-line">
        {page?.drafts.map(draft => {
          const open = review?.draft.id === draft.id;
          const pending = draft.status === "pending";
          const values = "query_change" in draft ? null : draftValues(draft);
          return (
            <li key={draft.id} className="min-w-0 space-y-2 py-2">
              <div className={sync ? "flex flex-wrap items-center justify-between gap-2" : "flex flex-wrap items-center gap-2 sm:grid sm:grid-cols-[2fr_1fr_2fr_1fr_8rem]"}>
                <div className="contents">
                  {!sync && <strong className="break-all text-ds-foreground">
                    {syncs.find(item => item.id === draft.sync_id)?.name ?? draft.sync_id}
                  </strong>}
                  <Badge tone={pending ? "warn" : draft.status === "approved" ? "ok" : "neutral"}>{labels[draft.status]}</Badge>
                  <span className="aui-num min-w-0 break-words">{values
                    ? `${values.label} · ${values.before} → ${values.after}`
                    : "Model SQL"}</span>
                  <time className="aui-num" dateTime={draft.created_at}><span className={sync ? "" : "sm:sr-only"}>Submitted </span>{formatTimestamp(draft.created_at)}</time>
                </div>
                <Button variant="secondary" size="sm" aria-expanded={open} disabled={busy}
                  onClick={() => open ? setReview(null) : void inspect(draft)}>
                  {open ? "Close draft" : pending ? "Review draft" : "View draft"}
                </Button>
              </div>
              {open && <DraftReview review={review} disabled={busy} choose={setReview}
                inspectQuery={() => void inspectQuery(review.draft)}
                restore={sync?.enabled && sync.klaviyo_test_revision && canWrite ? sql => {
                  setReceipt(null);
                  void load("", [], { revision: sync.klaviyo_test_revision!, sql });
                } : undefined}
                download={syncs.some(item => item.id === draft.sync_id && item.enabled && item.klaviyo_test_revision)
                  ? () => void download(review.draft) : undefined}
                decide={decision => void write({ draft: review.draft, decision })} />}
            </li>
          );
        })}
      </ol>
      <Button size="sm" variant={loadFailed ? "primary" : "secondary"} disabled={busy}
        onClick={() => {
          setReceipt(null);
          if (loadFailed) panel.current?.focus();
          else void refresh();
          void load(status, loadFailed ? trail : []);
        }}>{loadFailed ? "Try again" : "Refresh drafts"}</Button>
      {page && (next || trail.length > 0) && (
        <div className="flex flex-wrap gap-2">
          {trail.length > 0 && <Button variant="secondary" size="sm" disabled={busy}
            onClick={() => void load(status, trail.slice(0, -1))}>Newer drafts</Button>}
          {next && <Button variant="secondary" size="sm" disabled={busy}
            onClick={() => void load(status, [...trail, next])}>Older drafts</Button>}
        </div>
      )}
    </section>
  );
}
