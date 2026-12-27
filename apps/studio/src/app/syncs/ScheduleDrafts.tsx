"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Badge, Button, Input } from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatTimestamp } from "../../lib/format.ts";
import { StudioApiError } from "../../lib/studio-client.ts";
import type { RetlScheduleDraft as Draft, RetlScheduleDraftPage, RetlSyncRecord } from "../../lib/types.ts";
import { ScheduleOptions, scheduleLabel } from "./ScheduleOptions.tsx";

type Decision = "approve" | "reject";
type Review = { draft: Draft; decision?: Decision };
type Filter = "" | Draft["status"];
const selectStyle = "block w-full rounded-ds-sm border border-ds-line bg-ds-card px-3 py-2 text-sm text-ds-foreground";
const labels = { pending: "Pending", approved: "Approved", rejected: "Rejected" };

function draftPath(syncId: string) {
  return `/api/studio/syncs/${encodeURIComponent(syncId)}/drafts`;
}

function Proposal({ sync, disabled, submit }: {
  sync: RetlSyncRecord;
  disabled: boolean;
  submit: (minutes: number | null) => void;
}) {
  const [selection, setSelection] = useState(String(sync.schedule_minutes ?? ""));
  const [custom, setCustom] = useState("");
  const minutes = selection === "" ? null : Number(selection === "custom" ? custom : selection);
  const valid = minutes === null || (Number.isInteger(minutes) && minutes >= 1 && minutes <= 10080);
  const changed = valid && minutes !== sync.schedule_minutes;

  function propose(event: FormEvent) {
    event.preventDefault();
    if (changed && !disabled) submit(minutes);
  }

  return (
    <form onSubmit={propose} className="space-y-2 border-b border-ds-line pb-3">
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
        <Button size="sm" variant="ink" type="submit" disabled={disabled || !changed}>Submit for review</Button>
      </div>
      <p>Current schedule · {scheduleLabel(sync.schedule_minutes)}. Another operator must approve the change.</p>
    </form>
  );
}

function DraftReview({ review, disabled, choose, decide }: {
  review: Review;
  disabled: boolean;
  choose: (review: Review) => void;
  decide: (decision: Decision) => void;
}) {
  const { canWrite } = useStudio();
  const { draft, decision } = review;
  const pending = draft.status === "pending";
  const reviewer = canWrite && pending && !draft.is_author;
  const approve = reviewer && !draft.stale && draft.can_approve;
  const reject = reviewer && draft.can_reject;

  return (
    <div className="space-y-2 rounded-ds-sm border border-ds-line bg-ds-card p-3">
      <dl className="grid gap-2 sm:grid-cols-3">
        {[
          ["At submission", scheduleLabel(draft.before_schedule_minutes)],
          ["Proposed", scheduleLabel(draft.proposed_schedule_minutes)],
          ["Current", scheduleLabel(draft.current_schedule_minutes)],
        ].map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className="aui-num font-semibold text-ds-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      <p>Draft ID <span className="aui-mono break-all">{draft.id}</span></p>
      {draft.decided_at && <p className="aui-num">{labels[draft.status]} {formatTimestamp(draft.decided_at)}</p>}
      {pending && draft.stale && <p className="font-medium text-ds-foreground">This draft is out of date.</p>}
      {pending && draft.is_author && <p>Another operator must review your draft.</p>}
      {reviewer && !approve && !draft.stale && <p>Approval is unavailable. Refresh drafts to check again.</p>}
      {!decision && (approve || reject) && (
        <div className="flex flex-wrap gap-2">
          {approve && <Button size="sm" variant="ink" disabled={disabled}
            onClick={() => choose({ draft, decision: "approve" })}>Approve change</Button>}
          {reject && <Button size="sm" variant="secondary" disabled={disabled}
            onClick={() => choose({ draft, decision: "reject" })}>Reject change</Button>}
        </div>
      )}
      {decision && (decision === "approve" ? approve : reject) && (
        <>
          <p className="text-ds-foreground">
            {decision === "reject" ? "Reject this draft and leave the current schedule unchanged?"
              : draft.proposed_schedule_minutes === null
                ? "Stop scheduled runs? This test sync will only run manually."
                : `Change the test schedule to “${scheduleLabel(draft.proposed_schedule_minutes)}”? An overdue run may start immediately.`}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant={decision === "approve" ? "ink" : "danger"} disabled={disabled}
              onClick={() => decide(decision)}>
              {decision === "approve" ? "Confirm approval" : "Confirm rejection"}
            </Button>
            <Button size="sm" variant="secondary" disabled={disabled} onClick={() => choose({ draft })}>Go back</Button>
          </div>
        </>
      )}
    </div>
  );
}

export function ScheduleDrafts({ sync, syncs, refresh }: {
  sync?: RetlSyncRecord;
  syncs: readonly RetlSyncRecord[];
  refresh: () => Promise<void>;
}) {
  const { fetchJson, mutateJson, canWrite } = useStudio();
  const [status, setStatus] = useState<Filter>(sync ? "" : "pending");
  const [page, setPage] = useState<RetlScheduleDraftPage | null>(null);
  const [trail, setTrail] = useState<string[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const latest = useRef(0);
  const syncId = sync?.id;

  const load = useCallback(async (filter: Filter, cursors: string[]) => {
    const request = ++latest.current;
    setBusy(true);
    setReview(null);
    setError(null);
    setPage(null);
    setStatus(filter);
    const path = syncId ? draftPath(syncId) : "/api/studio/syncs/drafts";
    const params = new URLSearchParams({ limit: "10" });
    if (filter) params.set("status", filter);
    const cursor = cursors.at(-1);
    if (cursor) params.set("cursor", cursor);
    try {
      const result = await fetchJson<RetlScheduleDraftPage>(`${path}?${params}`);
      if (request !== latest.current) return;
      if (!Array.isArray(result.drafts) || result.drafts.some(draft => syncId && draft.sync_id !== syncId)) {
        throw new Error("Invalid draft list");
      }
      setPage(result);
      setTrail(cursors);
    } catch {
      if (request === latest.current) setError("Could not load schedule drafts. Refresh drafts to try again.");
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
        setReceipt(`Another operator already ${draft.status} this draft.`);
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

  async function write(action: { schedule_minutes: number | null } | { draft: Draft; decision: Decision }) {
    if (busy || !canWrite) return;
    setBusy(true);
    setError(null);
    setReceipt(null);
    try {
      if ("draft" in action) {
        const { draft, decision } = action;
        const saved = await mutateJson<Draft>(`${draftPath(draft.sync_id)}/${encodeURIComponent(draft.id)}/${decision}`, {
          method: "POST", body: { draft_version: draft.draft_version, resource_version: draft.resource_version },
        });
        const expected = decision === "approve" ? "approved" : "rejected";
        if (saved.id !== draft.id || saved.sync_id !== draft.sync_id ||
            saved.draft_version !== draft.draft_version || saved.is_author || saved.status !== expected) {
          throw new Error("Unconfirmed decision");
        }
        setReceipt(`Schedule change ${expected}.`);
      } else {
        if (!sync?.enabled || !sync.klaviyo_test_revision) return;
        const saved = await mutateJson<Draft>(draftPath(sync.id), {
          method: "POST", body: { ...action, revision: sync.klaviyo_test_revision },
        });
        if (saved.sync_id !== sync.id || !saved.is_author || saved.status !== "pending" ||
            saved.proposed_schedule_minutes !== action.schedule_minutes) throw new Error("Unconfirmed submission");
        setReceipt("Draft submitted for review.");
      }
      await refresh();
      await load("draft" in action ? status : "", []);
    } catch (err) {
      if (err instanceof StudioApiError && err.status === 409) {
        setError("draft" in action ? "This draft or sync changed. Refresh drafts before deciding."
          : "Refresh the sync and check for a pending draft before submitting again.");
      } else if (err instanceof StudioApiError && err.status === 428) {
        setError("Action Ledger requires a warrant. Complete this change through the owner API.");
      } else if (err instanceof StudioApiError && err.status === 403) {
        setError("You do not have permission to make this change.");
      } else {
        setError("Could not confirm this change. Refresh drafts to check the result.");
      }
    } finally {
      setReview(null);
      setBusy(false);
    }
  }

  const next = page?.next_cursor;
  const canPropose = page && trail.length === 0 && (status === "" || status === "pending") &&
    !page.drafts.some(draft => draft.status === "pending");
  return (
    <section aria-label={sync ? `Schedule drafts for ${sync.name}` : "Schedule drafts"}
      className="my-3 min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-subtle/40 p-3 text-xs text-ds-muted">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-ds-foreground">
          {sync ? "Schedule changes" : "Schedule drafts for this workspace"}
        </h3>
        <Button size="sm" variant="ghost" disabled={busy}
          onClick={() => {
            setReceipt(null);
            void refresh();
            void load(status, []);
          }}>Refresh drafts</Button>
      </div>
      {sync?.enabled && canWrite && canPropose && (
        <Proposal sync={sync} key={sync.klaviyo_test_revision} disabled={busy || !!error}
          submit={schedule_minutes => void write({ schedule_minutes })} />
      )}
      <label className="flex flex-wrap items-center gap-2">
        <span>Draft status</span>
        <select className={selectStyle + " max-w-40"} disabled={busy} value={status}
          onChange={event => { setReceipt(null); void load(event.target.value as Filter, []); }}>
          <option value="">All statuses</option>
          <option value="pending">Pending</option>
          <option value="approved">Approved</option>
          <option value="rejected">Rejected</option>
        </select>
      </label>
      {receipt && <p role="status" className="font-medium text-ds-foreground">{receipt}</p>}
      {error && <p role="alert" className="text-ds-danger">{error}</p>}
      {busy && <p role="status">Updating drafts…</p>}
      {page?.drafts.length === 0 && <p>No matching drafts.</p>}
      <ol className="divide-y divide-ds-line">
        {page?.drafts.map(draft => {
          const open = review?.draft.id === draft.id;
          const pending = draft.status === "pending";
          return (
            <li key={draft.id} className="min-w-0 space-y-2 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  {!sync && <strong className="break-all text-ds-foreground">
                    {syncs.find(item => item.id === draft.sync_id)?.name ?? draft.sync_id}
                  </strong>}
                  <Badge tone={pending ? "warn" : draft.status === "approved" ? "ok" : "neutral"}>{labels[draft.status]}</Badge>
                  <span className="aui-num">{scheduleLabel(draft.before_schedule_minutes)} → {scheduleLabel(draft.proposed_schedule_minutes)}</span>
                  <time className="aui-num" dateTime={draft.created_at}>{formatTimestamp(draft.created_at)}</time>
                </div>
                <Button variant="secondary" size="sm" aria-expanded={open} disabled={busy}
                  onClick={() => open ? setReview(null) : void inspect(draft)}>
                  {open ? "Close draft" : pending ? "Review draft" : "View draft"}
                </Button>
              </div>
              {open && <DraftReview review={review} disabled={busy} choose={setReview}
                decide={decision => void write({ draft: review.draft, decision })} />}
            </li>
          );
        })}
      </ol>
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
