"use client";

import { useRef, useState, type FormEvent } from "react";
import { Button, Input } from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { mappingIssue, optionalColumns } from "../../lib/profile-mapping.ts";
import { StudioApiError } from "../../lib/studio-client.ts";
import {
  readPromotion, type Promotion, type PromotionPreview, type PromotionRequest,
} from "../../lib/sync-promotion.ts";
import type { RetlSyncRecord } from "../../lib/types.ts";
import { scheduleLabel } from "./ScheduleOptions.tsx";

export type ReviewedPromotion = { request: PromotionRequest; preview: PromotionPreview };

function LocalDiff({ preview }: { preview: PromotionPreview }) {
  const [before, after] = "mapping_change" in preview
    ? [preview.mapping_change.before ?? "Not mapped", preview.mapping_change.after ?? "Not mapped"]
    : [scheduleLabel(preview.before_schedule_minutes), scheduleLabel(preview.proposed_schedule_minutes)];
  return (
    <dl className="grid min-w-0 gap-2 rounded-ds-sm border border-ds-line bg-ds-card p-3 [&_div]:flex [&_div]:justify-between [&_dd]:text-right">
      <div className="min-w-0">
        <dt>Current here</dt>
        <dd className="aui-num break-words font-semibold text-ds-foreground">{before}</dd>
      </div>
      <div className="min-w-0">
        <dt>Proposed here</dt>
        <dd className="aui-num break-words font-semibold text-ds-foreground">{after}</dd>
      </div>
    </dl>
  );
}

export function PromotionProposal({ sync, disabled, submit }: {
  sync: RetlSyncRecord;
  disabled: boolean;
  submit: (change: ReviewedPromotion) => void;
}) {
  const { mutateJson } = useStudio();
  const [promotion, setPromotion] = useState<Promotion | null>(null);
  const [column, setColumn] = useState("");
  const [review, setReview] = useState<ReviewedPromotion | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);
  const mapping = promotion && "mapping_change" in promotion ? promotion.mapping_change : null;
  const field = optionalColumns.find(([, key]) => key === mapping?.field)?.[0];
  const bind = mapping?.operation === "set";
  const issue = mapping ? mappingIssue(sync, mapping.field, bind ? column.trim() : null) : null;

  function clearPreview() {
    latest.current++;
    setReview(null);
    setError(null);
    setLoading(false);
  }

  async function selectFile(file: File | undefined) {
    clearPreview();
    setPromotion(null);
    setColumn("");
    if (!file) return;
    if (file.size > 4096) {
      setError("Choose a sync change file of 4 KiB or less.");
      return;
    }
    const token = latest.current;
    try {
      const text = await file.text();
      if (token === latest.current) setPromotion(readPromotion(text));
    } catch {
      if (token === latest.current) setError("Choose a valid sync change JSON file exported from an approved draft.");
    }
  }

  async function proceed(event: FormEvent) {
    event.preventDefault();
    if (!promotion || loading || disabled || issue) return;
    if (review) {
      setReview(null);
      submit(review);
      return;
    }
    const request = bind ? { promotion, column: column.trim() } : { promotion };
    const token = ++latest.current;
    setLoading(true);
    setError(null);
    try {
      const preview = await mutateJson<PromotionPreview>(`/api/studio/syncs/${encodeURIComponent(sync.id)}/drafts/preview`, {
        method: "POST", body: request,
      });
      if (token === latest.current) setReview({ request, preview });
    } catch (err) {
      if (token !== latest.current) return;
      if (err instanceof StudioApiError && err.status === 409) {
        setError("Refresh drafts. This change may already be in place, or another draft may be pending.");
      } else if (err instanceof StudioApiError && err.status === 403) {
        setError("You do not have permission to preview this change.");
      } else {
        setError("Could not preview this change. Check the file and target sync, then try again.");
      }
    } finally {
      if (token === latest.current) setLoading(false);
    }
  }

  return (
    <form onSubmit={proceed} className="min-w-0 space-y-3">
      <p>Import one change into <strong className="break-all">{sync.name}</strong>. This sync keeps its query,
        warehouse and test destination. Another operator here must approve the change.</p>
      <label className="block min-w-0 space-y-1 font-medium text-ds-foreground">
        <span>Change file</span>
        <input type="file" accept=".json,application/json" disabled={disabled}
          className="block w-full min-w-0 text-sm file:mr-3 file:cursor-pointer file:rounded-ds-sm file:border file:border-ds-line file:px-3 file:py-2"
          onChange={event => void selectFile(event.target.files?.[0])} />
      </label>
      {mapping && <p>Profile mapping · <strong>{field}</strong></p>}
      {promotion && "schedule_minutes" in promotion && <p>Schedule · <strong>{scheduleLabel(promotion.schedule_minutes)}</strong></p>}
      {bind && (
        <label className="block min-w-0 space-y-1 font-medium text-ds-foreground">
          <span>Target warehouse column</span>
          <Input value={column} required maxLength={128} disabled={disabled} autoComplete="off" spellCheck={false}
            onChange={event => { clearPreview(); setColumn(event.target.value); }} />
        </label>
      )}
      {mapping?.operation === "remove" && <p>Removing this mapping leaves existing values in Klaviyo untouched.</p>}
      {issue && (!bind || column) && <p role="alert" className="text-ds-danger">{issue}</p>}
      {error && <p role="alert" className="text-ds-danger">{error}</p>}
      {review && <>
        <h4 className="font-medium text-ds-foreground">Preview change</h4>
        <LocalDiff preview={review.preview} />
        <p>Another operator must approve this change before a run can use it.</p>
      </>}
      {promotion && (
        <Button size="sm" variant="ink" type="submit" disabled={disabled || loading || !!issue}>
          {review ? "Submit for review" : loading ? "Checking…" : "Preview change"}
        </Button>
      )}
    </form>
  );
}
