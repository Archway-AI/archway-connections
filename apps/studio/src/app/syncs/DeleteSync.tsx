"use client";

import { useEffect, useState } from "react";
import { Button, Input } from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount } from "../../lib/format.ts";
import { StudioApiError } from "../../lib/studio-client.ts";
import {
  blockerMessages, impactFields, impactLabels, type DeletionReceipt, type DeletionReview,
} from "../../lib/sync-retirement.ts";
import type { RetlSyncRecord } from "../../lib/types.ts";

type State =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "review" | "deleting" | "unconfirmed"; review: DeletionReview };

export function DeleteSync({ sync, onCancel, onDeleted }: {
  sync: RetlSyncRecord;
  onCancel: () => void;
  onDeleted: () => void;
}) {
  const { fetchJson, mutateJson } = useStudio();
  const [state, setState] = useState<State>({ phase: "loading" });
  const [name, setName] = useState("");
  const path = `/api/studio/syncs/${encodeURIComponent(sync.id)}/retirement`;
  const review = "review" in state ? state.review : null;
  const deleting = state.phase === "deleting";
  const retry = state.phase === "unconfirmed";
  const confirmed = review?.can_delete && name === sync.name && name.length > 0;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetchJson<DeletionReview>(path, signal).then(result => {
      if (signal.aborted) return;
      if (result?.sync_id !== sync.id || result.sync_revision !== sync.klaviyo_test_revision) {
        setState({ phase: "error", message: "The sync changed. Refresh the list before reviewing deletion." });
        return;
      }
      setState({ phase: "review", review: result });
    }).catch(err => {
      if (!signal.aborted) setState({ phase: "error", message: err instanceof StudioApiError && err.status === 403
        ? "Only Console operators with owner or admin access can delete a sync."
        : "Could not review this sync. Refresh the list and check the test destination." });
    });
    return () => controller.abort();
  }, [fetchJson, path, sync.id, sync.klaviyo_test_revision]);

  async function remove() {
    if (!confirmed || !review || deleting) return;
    setState({ phase: "deleting", review });
    try {
      const receipt = await mutateJson<DeletionReceipt>(path, {
        method: "DELETE", body: { revision: review.revision, confirm: true },
      });
      if (receipt?.deleted !== true || receipt.sync_id !== sync.id || receipt.revision !== review.revision ||
          !impactFields.every(key => receipt.impact?.[key] === review.impact[key])) {
        throw new Error("Unconfirmed deletion");
      }
    } catch (err) {
      if (err instanceof StudioApiError && [400, 403, 404, 409, 428].includes(err.status)) {
        const message = err.status === 409 ? "The sync changed. Review deletion again."
          : err.status === 428 ? "Action Ledger requires a warrant. Complete this request through the owner API."
          : "Could not delete the sync. Refresh the list and check your access.";
        setState({ phase: "error", message });
      } else {
        setState({ phase: "unconfirmed", review });
      }
      return;
    }
    onDeleted();
  }

  return (
    <section aria-label="Delete sync" aria-busy={state.phase === "loading" || deleting}
      className="min-w-0 space-y-3 rounded-ds-md border border-ds-danger/40 bg-ds-card p-3 text-[13px]">
      <h3 className="text-sm font-semibold text-ds-foreground">Delete <bdi className="break-all whitespace-pre-wrap">{sync.name}</bdi>?</h3>
      {state.phase === "loading" && <p role="status">Checking for unfinished work…</p>}
      {state.phase === "error" && <p role="alert" className="text-ds-danger">{state.message.startsWith("The sync changed.") ? <>
        <span className="flex items-center gap-2"><span className="size-1.5 rounded-full bg-current" />The sync changed.</span>
        <span className="block text-ds-muted">{state.message.slice("The sync changed.".length)}</span>
      </> : state.message}</p>}
      {review && (
        <>
          <p>Deleting this test sync permanently removes its configuration and the records below.</p>
          <p>Deletion disables the source and keeps the test destination disabled. Existing events, consent decisions and Klaviyo profiles stay unchanged.</p>
          <dl aria-label="Records to remove" className="grid grid-cols-2 gap-px overflow-hidden rounded-ds-sm border border-ds-line bg-ds-line sm:grid-cols-4 [&_div]:bg-ds-card [&_div]:p-3">
            {impactFields.map(field => (
              <div key={field}>
                <dt>{impactLabels[field]}</dt>
                <dd className="aui-num text-2xl font-semibold text-ds-foreground">{formatCount(review.impact[field])}</dd>
              </div>
            ))}
          </dl>
          {review.can_delete ? (
            <label className="grid gap-2 border-t border-ds-line pt-3 font-medium text-ds-foreground">
              <span>Type <bdi className="break-all whitespace-pre-wrap">{sync.name}</bdi> to confirm.</span>
              <Input aria-label="Sync name" value={name} onChange={event => setName(event.target.value)}
                disabled={deleting || retry} autoComplete="off" autoCapitalize="off" spellCheck={false} />
            </label>
          ) : (
            <div role="alert" className="border-t border-ds-line pt-3">
              <p className="font-semibold text-ds-foreground">Before you can delete this sync</p>
              <ul className="list-disc pl-4">
                {review.blockers.map(reason => <li key={reason}>{blockerMessages[reason]}</li>)}
              </ul>
            </div>
          )}
          {retry && <p role="alert">Deletion is unconfirmed. Retry the same request or refresh the list to check this sync.</p>}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" disabled={deleting} onClick={onCancel}>Cancel</Button>
        {review?.can_delete && (
          <Button size="sm" variant="danger" disabled={deleting || !confirmed} onClick={() => void remove()}>
            {deleting ? "Deleting…" : retry ? "Retry deletion" : "Delete sync"}
          </Button>
        )}
      </div>
    </section>
  );
}
