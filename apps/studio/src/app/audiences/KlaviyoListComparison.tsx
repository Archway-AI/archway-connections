"use client";

import { useEffect, useRef, useState } from "react";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import type { CohortSyncRecord, KlaviyoMembership } from "../../lib/cdp-types.ts";
import { formatCount, formatTimestamp } from "../../lib/format.ts";
import { StudioApiError } from "../../lib/studio-client.ts";
import { ErrorAlert } from "./write-ui.tsx";

type Comparison =
  | { kind: "reading" }
  | { kind: "failed"; message: string }
  | { kind: "ready"; result: KlaviyoMembership };

function readError(error: unknown): string {
  if (error instanceof StudioApiError) {
    switch (error.code) {
      case "membership_changed":
        return "The sync changed during the check. Reload cohort syncs and compare again.";
      case "membership_unavailable":
        return "List comparison is unavailable for this sync. Check the connection and workspace settings.";
      case "membership_limit":
        return "This comparison exceeds the limit of 10,000 profiles or 100 pages. No partial counts are shown.";
      case "not_found":
        return "This Klaviyo sync is unavailable. Reload cohort syncs.";
      case "operator_token_required":
        return "List comparison requires Console sign-in on the Connections API.";
      case "forbidden":
        return "You no longer have access to this sync.";
    }
  }
  return "Couldn’t read the full Klaviyo list. Check list and profile read access, then compare again.";
}

function MembershipSummary({ result }: { result: KlaviyoMembership }) {
  const counts = [
    ["Expected", result.expected],
    ["On list", result.observed],
    ["Matched", result.matched],
    ["Missing", result.missing],
    ["Other members", result.other],
  ] as const;

  return (
    <>
      <p className="text-xs text-ds-muted">
        Checked <time dateTime={result.checked_at}>{formatTimestamp(result.checked_at)}</time>
        {" · "}{formatCount(result.pages)} {result.pages === 1 ? "page" : "pages"}
      </p>
      <dl className="divide-y divide-ds-line-soft text-sm">
        {counts.map(([label, value]) => (
          <div key={label} className="flex flex-wrap justify-between gap-1 py-1.5">
            <dt>{label}</dt>
            <dd className="aui-num font-semibold">{formatCount(value)}</dd>
          </div>
        ))}
      </dl>
      <p>
        {result.expected === 0
          ? "This sync currently expects no profiles."
          : result.missing > 0
            ? "Some expected profiles are missing from Klaviyo."
            : "All expected profiles are on the list."}
        {result.other > 0 && " Other members may come from another source."}
      </p>
      <div className="space-y-2 rounded-ds-sm border border-ds-line p-3">
        <h3 className="font-semibold">Delivery queue</h3>
        <dl className="grid gap-1 [&_div]:justify-between">
          <div className="flex gap-2">
            <dt>Pending</dt>
            <dd className="aui-num font-semibold">{formatCount(result.pending)}</dd>
          </div>
          <div className="flex gap-2">
            <dt>Failed</dt>
            <dd className="aui-num font-semibold">{formatCount(result.dead_letter)}</dd>
          </div>
        </dl>
        {(result.pending > 0 || result.dead_letter > 0) && (
          <p>Check the outbox before retrying. List membership alone can’t confirm a delivery.</p>
        )}
      </div>
    </>
  );
}

export function KlaviyoListComparison({ sync, disabled }: { sync: CohortSyncRecord; disabled: boolean }) {
  const { fetchJson } = useStudio();
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  function onOpenChange(open: boolean) {
    if (open) {
      void compare();
    } else {
      request.current?.abort();
      setComparison(null);
    }
  }

  async function compare() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setComparison({ kind: "reading" });
    try {
      const result = await fetchJson<KlaviyoMembership>(
        `/api/studio/audience-syncs/${encodeURIComponent(sync.sync_id)}/klaviyo-membership`,
        controller.signal,
      );
      if (!controller.signal.aborted) setComparison({ kind: "ready", result });
    } catch (error) {
      if (!controller.signal.aborted) setComparison({ kind: "failed", message: readError(error) });
    }
  }

  return (
    <Dialog open={comparison !== null} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button size="sm" variant="ghost" disabled={disabled}>Compare list</Button>
      </DialogTrigger>
      {comparison && (
        <DialogContent className="max-h-[88vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="pr-5">Klaviyo list comparison</DialogTitle>
            <DialogDescription>
              Compare the latest sync membership with the current list. This check sends no changes.
            </DialogDescription>
          </DialogHeader>
          <section aria-label="Klaviyo list comparison" className="min-w-0 space-y-3 text-xs text-ds-foreground">
            <p className="break-words font-semibold">{sync.name}{!sync.enabled && " · Paused"}</p>
            <div aria-live="polite" className="space-y-3">
              {comparison.kind === "reading" && <p>Reading list membership…</p>}
              {comparison.kind === "ready" && <MembershipSummary result={comparison.result} />}
            </div>
            {comparison.kind === "failed" && <ErrorAlert message={comparison.message} />}
            <p className="text-ds-muted">List membership does not grant marketing consent.</p>
          </section>
          <div className="mt-4 flex flex-wrap justify-end gap-2 border-t border-ds-line pt-3">
            <DialogClose asChild>
              <Button size="sm" variant="secondary">Done</Button>
            </DialogClose>
            <Button size="sm" variant="ink" onClick={compare} disabled={comparison.kind === "reading"}>
              Compare again
            </Button>
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}
