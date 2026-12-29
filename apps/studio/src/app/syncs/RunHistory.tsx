"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@archwayai/ui/ui";
import { StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount, formatTimestamp } from "../../lib/format.ts";
import { StudioApiError } from "../../lib/studio-client.ts";
import type { RetlRun, RetlRunPage, RetlSyncRecord } from "../../lib/types.ts";
import { warehouseOutcome } from "./run-outcome.ts";

const runNotes = {
  reading: "Reading the warehouse model.",
  applying: "Applying changes. This run can no longer be cancelled.",
  completed: "Check delivery outcomes in Destinations.",
  cancelled: "Stopped before applying changes. The saved checkpoint is unchanged.",
  expired: "The worker lease expired. Some changes may have been saved.",
  failed: "The run failed. Some changes may have been saved.",
};

function RunDetails({ run }: { run: RetlRun }) {
  const summary = run.status === "completed" ? run.summary : null;
  return (
    <div className="space-y-1 rounded-ds-sm bg-ds-card p-3">
      <p>Run ID <span className="aui-mono break-all text-ds-foreground">{run.id}</span></p>
      {run.finished_at && <p className="aui-num">Finished {formatTimestamp(run.finished_at)}</p>}
      {summary && (
        <>
          <p className="aui-num">
            {formatCount(summary.rows_scanned)} scanned · {formatCount(summary.added)} new ·{" "}
            {formatCount(summary.updated)} updated · {formatCount(summary.removed)} removed ·{" "}
            {formatCount(summary.unchanged)} unchanged
          </p>
          <p className="aui-num">
            {formatCount(summary.events_accepted)} events accepted · {formatCount(summary.events_rejected)} rejected
            {summary.queued_for_test != null && <> · {formatCount(summary.queued_for_test)} queued for test</>}
            {summary.held_by_consent != null && <> · {formatCount(summary.held_by_consent)} held by consent</>}
            {" "}· {formatCount(summary.duration_ms)} ms
          </p>
        </>
      )}
      <p>{runNotes[run.status]}</p>
    </div>
  );
}

export function RunHistory({ sync, cancelRun }: {
  sync: RetlSyncRecord;
  cancelRun?: (id: string) => Promise<RetlRun>;
}) {
  const { fetchJson } = useStudio();
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<RetlRunPage | null>(null);
  const [cursors, setCursors] = useState<string[]>([]);
  const [detail, setDetail] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastRead = useRef(0);
  const path = `/api/studio/syncs/${encodeURIComponent(sync.id)}/runs`;
  const nextCursor = page?.next_cursor;

  const load = useCallback(async (trail: string[]) => {
    const request = ++lastRead.current;
    setLoading(true);
    setError(null);
    setDetail(null);
    setConfirm(null);
    const query = new URLSearchParams({ limit: "10" });
    const cursor = trail.at(-1);
    if (cursor) query.set("cursor", cursor);
    try {
      const result = await fetchJson<RetlRunPage>(`${path}?${query}`);
      if (request !== lastRead.current) return;
      if (!Array.isArray(result.runs) || result.runs.some(run => run.sync_id !== sync.id)) {
        throw new Error("Invalid run history");
      }
      setPage(result);
      setCursors(trail);
    } catch {
      if (request === lastRead.current) setError("Could not load run history. Refresh history to try again.");
    } finally {
      if (request === lastRead.current) setLoading(false);
    }
  }, [fetchJson, path, sync.id]);

  useEffect(() => {
    if (open) void load([]);
    return () => { lastRead.current++; };
  }, [open, load, sync.last_run_at, sync.last_run_status]);

  function updateRow(run: RetlRun) {
    setPage(current => current && {
      ...current,
      runs: current.runs.map(row => row.id === run.id ? run : row),
    });
  }

  async function inspect(id: string) {
    const request = ++lastRead.current;
    setLoading(true);
    setError(null);
    setConfirm(null);
    try {
      const run = await fetchJson<RetlRun>(`${path}/${encodeURIComponent(id)}`);
      if (request !== lastRead.current) return;
      if (run.sync_id !== sync.id || run.id !== id) throw new Error("Run does not match the request");
      updateRow(run);
      setDetail(id);
    } catch {
      if (request === lastRead.current) setError("Could not load run details. Refresh history to try again.");
    } finally {
      if (request === lastRead.current) setLoading(false);
    }
  }

  async function cancel(id: string) {
    if (!cancelRun || confirm !== id || cancelling) return;
    lastRead.current++;
    setLoading(false);
    setCancelling(true);
    setError(null);
    try {
      const run = await cancelRun(id);
      lastRead.current++;
      setLoading(false);
      updateRow(run);
    } catch (err) {
      setError(err instanceof StudioApiError && err.status === 409
        ? "This run can no longer be cancelled. Refresh history for its current status."
        : "Cancellation could not be confirmed. Refresh history before trying again.");
    } finally {
      setConfirm(null);
      setCancelling(false);
    }
  }

  return (
    <div className="mt-3 space-y-2 text-xs text-ds-muted">
      <Button size="sm" variant="secondary" aria-expanded={open} disabled={cancelling}
        onClick={() => {
          setPage(null);
          setOpen(!open);
        }}>Run history</Button>
      {open && (
        <section aria-label={`Run history for ${sync.name}`} className="space-y-2 rounded-ds-md border border-ds-line bg-ds-card p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p>Newest runs first. Previews and silent baselines are excluded.</p>
            <Button size="sm" variant="ghost" disabled={cancelling}
              onClick={() => void load([])}>Refresh history</Button>
          </div>
          {error && <p role="alert" className="text-ds-danger">{error}</p>}
          {loading && <p role="status">Loading run history…</p>}
          {page?.runs.length === 0 && !loading && <p role="status">No recorded runs yet.</p>}
          <ol className="divide-y divide-ds-line">
            {page?.runs.map(run => {
              const expanded = detail === run.id;
              const canCancel = cancelRun && run.can_cancel && run.status === "reading";
              return (
                <li key={run.id} className="min-w-0 space-y-2 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span aria-live="polite"><StatusPill status={run.status} /></span>
                      <span>{run.trigger === "scheduled" ? "Scheduled" : "Manual"}</span>
                      <time className="aui-num" dateTime={run.started_at}>{formatTimestamp(run.started_at)}</time>
                      {run.status === "completed" && run.summary && (
                        <span className="aui-num">{formatCount(run.summary.rows_scanned)} scanned
                          {run.summary.added != null && <> · {formatCount(run.summary.added)} new</>}
                          {run.summary.updated != null && <> · {formatCount(run.summary.updated)} updated</>}
                          {run.summary.queued_for_test != null && <> · {formatCount(run.summary.queued_for_test)} queued for test</>}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="ghost" aria-expanded={expanded} disabled={loading || cancelling}
                        onClick={() => expanded ? setDetail(null) : void inspect(run.id)}>
                        {expanded ? "Hide details" : "View details"}
                      </Button>
                      {canCancel && confirm !== run.id && (
                        <Button size="sm" variant="secondary" disabled={cancelling || !!error}
                          onClick={() => setConfirm(run.id)}>Cancel run</Button>
                      )}
                    </div>
                  </div>
                  {run.status === "cancelled" && <p role="status">{warehouseOutcome(run)}</p>}
                  {expanded && <RunDetails run={run} />}
                  {canCancel && confirm === run.id && (
                    <div className="space-y-2 rounded-ds-sm bg-ds-card p-3">
                      <p>Cancel this test run before changes apply?</p>
                      <p>Connections will try to stop the warehouse query.
                        The saved checkpoint and schedule stay unchanged.</p>
                      <div className="flex flex-wrap gap-2">
                        <Button size="sm" variant="danger" disabled={cancelling}
                          onClick={() => void cancel(run.id)}>Confirm cancellation</Button>
                        <Button size="sm" variant="secondary" disabled={cancelling}
                          onClick={() => setConfirm(null)}>Keep running</Button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
          {(cursors.length > 0 || nextCursor) && (
            <div className="flex flex-wrap items-center gap-2">
              {cursors.length > 0 && (
                <Button size="sm" variant="secondary" disabled={loading || cancelling}
                  onClick={() => void load(cursors.slice(0, -1))}>Newer runs</Button>
              )}
              {nextCursor && (
                <Button size="sm" variant="secondary" disabled={loading || cancelling}
                  onClick={() => void load([...cursors, nextCursor])}>Older runs</Button>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
