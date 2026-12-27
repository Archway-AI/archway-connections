"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Button } from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { StudioApiError } from "../../lib/studio-client.ts";
import type { RetlSyncRecord } from "../../lib/types.ts";

const path = "/api/studio/syncs/triggers";
const modes = {
  incremental: { label: "Changes only", effect: "Send new and changed eligible profiles to the test destination." },
  full_resync: {
    label: "Full resync",
    effect: "Resend every eligible profile to the test destination, including unchanged profiles.",
  },
  reset_cdc: {
    label: "Reset baseline",
    effect: "Save the current rows without sending profiles. Future incremental runs skip these changes. Withdrawals still apply.",
  },
};
const statuses = {
  queued: "Queued", running: "Running", completed: "Completed", failed: "Failed", cancelled: "Cancelled", stale: "Stale",
};
type Mode = keyof typeof modes;
type Pending = { request_id: string; mode: Mode; revision: string };
type RunView = {
  sync_id: string;
  sync_slug: string | null;
  revision: string;
  running: boolean;
  can_trigger: boolean;
  request: { id: string; mode: Mode; status: keyof typeof statuses; run_id: string | null } | null;
};

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
}

function isMode(value: unknown): value is Mode {
  return typeof value === "string" && Object.hasOwn(modes, value);
}

function validateView(view: RunView, syncId: string) {
  const request = view?.request;
  if (view?.sync_id !== syncId || typeof view.revision !== "string" || !/^[0-9a-f]{64}$/.test(view.revision) ||
      typeof view.can_trigger !== "boolean" || typeof view.running !== "boolean" ||
      (view.sync_slug !== null && (typeof view.sync_slug !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(view.sync_slug)))) {
    throw new Error("Unexpected custom run response");
  }
  if (request !== null && (!isUuid(request?.id) || !isMode(request.mode) ||
      typeof request.status !== "string" || !Object.hasOwn(statuses, request.status) ||
      (request.run_id !== null && !isUuid(request.run_id)))) {
    throw new Error("Unexpected custom run receipt");
  }
}

// Keep the original key through a lost reply or reload. A retry always requires a fresh status read and confirmation.
function readPending(key: string, view: RunView): Pending | null {
  const raw = sessionStorage.getItem(key);
  if (!raw) return null;
  const pending: Pending = JSON.parse(raw);
  if (pending.revision !== view.revision || pending.request_id === view.request?.id) {
    sessionStorage.removeItem(key);
    return null;
  }
  if (!isMode(pending.mode) || !isUuid(pending.request_id)) {
    throw new Error("Invalid custom run retry");
  }
  return pending;
}

export function CustomRun({ sync }: { sync: RetlSyncRecord }) {
  const { fetchJson, mutateJson, overview, activeWorkspaceId, canWrite } = useStudio();
  const key = JSON.stringify(["connections:custom-run", overview?.session_context?.actor, activeWorkspaceId, sync.id]);
  const [view, setView] = useState<RunView | null>(null);
  const [mode, setMode] = useState<Mode>("incremental");
  const [retry, setRetry] = useState<Pending | null>(null);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const checkStatus = useCallback(async (signal?: AbortSignal) => {
    setBusy(true);
    setReview(false);
    setError(null);
    try {
      const current = await fetchJson<RunView>(`${path}?sync_id=${encodeURIComponent(sync.id)}`, signal);
      if (signal?.aborted) return;
      validateView(current, sync.id);
      setView(current);
      if (canWrite) {
        try {
          const pending = readPending(key, current);
          setRetry(pending);
          if (pending) setMode(pending.mode);
        } catch {
          setError("Could not read the saved request. Check browser session storage before queuing another run.");
        }
      }
    } catch (err) {
      if (signal?.aborted) return;
      setView(null);
      setError(err instanceof StudioApiError && err.status === 403
        ? "Custom runs require a Console session with access to this workspace."
        : "Could not check this sync. Refresh the sync list or check status again.");
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }, [canWrite, fetchJson, key, sync.id]);

  useEffect(() => {
    const controller = new AbortController();
    void checkStatus(controller.signal);
    return () => controller.abort();
  }, [checkStatus]);

  const request = view?.request;
  const allowed = !error && canWrite && view?.can_trigger && request?.status !== "queued";

  async function confirmQueue() {
    if (!allowed || !view || busy || !review) return;
    setBusy(true);
    setReview(false);
    try {
      const request_id = retry?.request_id ?? crypto.randomUUID();
      const intent = { request_id, mode, revision: view.revision };
      sessionStorage.setItem(key, JSON.stringify(intent));
      const result = await mutateJson<RunView>(path, {
        method: "POST", body: { sync_id: sync.id, ...intent, confirm: true },
      });
      validateView(result, sync.id);
      if (result.request?.id !== request_id || result.request.mode !== mode) throw new Error("Unconfirmed request");
      sessionStorage.removeItem(key);
      setView(result);
      setRetry(null);
      setMode("incremental");
    } catch (err) {
      setView(null);
      if (err instanceof StudioApiError && [400, 403, 409, 428].includes(err.status)) {
        sessionStorage.removeItem(key);
        if (err.status === 403) setError("Only Console operators can queue a run.");
        else if (err.status === 428) setError("Action Ledger requires a warrant. Complete this request through the owner API.");
        else setError("The request was rejected. Check status and review the sync before trying again.");
      } else {
        setError("Could not confirm the request. Check status before retrying.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Custom run" aria-busy={busy}
      className="my-3 min-w-0 space-y-3 rounded-ds-md border border-ds-line bg-ds-subtle/40 p-3 text-xs text-ds-muted">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-ds-foreground">Custom run</h3>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void checkStatus()}>Check status</Button>
      </div>
      {error && <p role="alert" className="text-ds-danger">{error}</p>}
      {busy && !view && <p role="status">Checking run status…</p>}
      {view && (
        <>
          <p>Sync <span className="aui-mono break-all">{view.sync_slug ?? sync.id}</span> · Klaviyo test only</p>
          <div role="status" className="flex flex-wrap items-center gap-2">
            {request ? (
              <>
                <span>Request · {modes[request.mode].label}</span>
                <Badge tone="neutral">{statuses[request.status]}</Badge>
                <span className="aui-mono break-all">{request.id}</span>
              </>
            ) : "No custom runs requested."}
          </div>
          {view.running && <p>A run is in progress. Queued requests wait until it finishes.</p>}
          {request?.status === "stale" && <p>The sync changed. Review the current settings before requesting another run.</p>}
          {request?.run_id && <p>See run history for run <span className="aui-mono break-all">{request.run_id}</span>.</p>}
          {!canWrite && <p>Only operators can queue a run.</p>}
          {canWrite && !view.can_trigger && request?.status !== "queued" && (
            <p>Queuing is unavailable. Check the latest status and the test destination.</p>
          )}
          {allowed && (
            <>
              {retry && <p role="status">The previous request is unconfirmed. Retrying uses the same request ID.</p>}
              <div className="flex flex-wrap items-end gap-2">
                <label className="min-w-0 space-y-1 font-medium text-ds-foreground">
                  <span>Run mode</span>
                  <select value={mode} disabled={busy || review || !!retry}
                    onChange={event => { if (isMode(event.target.value)) setMode(event.target.value); }}
                    className="block w-full rounded-ds-sm border border-ds-line bg-ds-card px-3 py-2 text-sm text-ds-foreground">
                    {Object.entries(modes).map(([value, option]) => <option key={value} value={value}>{option.label}</option>)}
                  </select>
                </label>
                {!review && <Button size="sm" variant="ink" disabled={busy} onClick={() => setReview(true)}>Queue run</Button>}
              </div>
              <p>{modes[mode].effect}</p>
              {review && (
                <div className="space-y-2 rounded-ds-sm border border-ds-line bg-ds-card p-3">
                  <p className="font-medium text-ds-foreground">Queue {modes[mode].label} for {sync.name}?</p>
                  <p>The warehouse worker picks this up on its next poll after any active run finishes. Your schedule stays unchanged.</p>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="secondary" onClick={() => setReview(false)}>Go back</Button>
                    <Button size="sm" variant="ink" disabled={busy} onClick={() => void confirmQueue()}>Confirm queue</Button>
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
