"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from "@archwayai/ui/ui";
import { useStudio } from "./StudioProvider.tsx";
import {
  ErrorAlert,
  READ_ONLY_HINT,
  ReadOnlyHint,
  describeStudioError,
  type StudioErrorView,
} from "./AddDestinationModal.tsx";
import { formatCount } from "../lib/format.ts";
import type { DestinationRecord, ReplayPayload, ReplayResponse } from "../lib/types.ts";

const RANGE_PRESETS = [
  { id: "1h", label: "Last 1h", hours: 1 },
  { id: "6h", label: "Last 6h", hours: 6 },
  { id: "24h", label: "Last 24h", hours: 24 },
  { id: "7d", label: "Last 7d", hours: 24 * 7 },
] as const;

type ReplayMode = ReplayPayload["mode"];

const CONFIRM_PHRASE = "REPLAY ALL";

/** Matches the server's `z.iso.datetime({ offset: true })`: a date, a time, and `Z` or an offset. */
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

function rangeEndingNow(hours: number): { from: string; to: string } {
  const to = new Date();
  to.setSeconds(0, 0);
  const from = new Date(to.getTime() - hours * 3_600_000);
  return { from: from.toISOString(), to: to.toISOString() };
}

type RangeCheck =
  | { readonly ok: true; readonly from: string; readonly to: string }
  | { readonly ok: false; readonly message: string };

function checkRange(from: string, to: string): RangeCheck {
  const f = from.trim();
  const t = to.trim();
  if (!ISO_WITH_OFFSET.test(f) || !ISO_WITH_OFFSET.test(t)) {
    return { ok: false, message: "Use ISO-8601 with a timezone, e.g. 2026-12-24T09:00:00Z." };
  }
  const fromMs = Date.parse(f);
  const toMs = Date.parse(t);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    return { ok: false, message: "One of the timestamps is not a real date." };
  }
  if (fromMs >= toMs) return { ok: false, message: "From must be earlier than To." };
  return { ok: true, from: f, to: t };
}

/** Labels for the counts the replay endpoint returns. Unknown numeric keys still render. */
const RECEIPT_LABELS: Readonly<Record<string, string>> = {
  examined: "Examined",
  requeued: "Requeued",
  queued: "Queued",
  reset: "Reset",
  blocked_consent: "Blocked by consent",
  skipped: "Skipped",
  filtered: "Filtered",
  left_alone: "Left alone",
  past_retention: "Past retention",
};

function receiptRows(response: ReplayResponse): readonly { key: string; label: string; value: number }[] {
  return Object.entries(response)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number")
    .map(([key, value]) => ({
      key,
      label: RECEIPT_LABELS[key] ?? key.replaceAll("_", " "),
      value,
    }));
}

export function DestinationReplayDrawer({
  destination,
  open,
  onOpenChange,
  onReplayed,
}: {
  readonly destination: DestinationRecord;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onReplayed: () => void;
}) {
  const { mutateJson, canWrite } = useStudio();
  const [presetId, setPresetId] = useState<string | null>("24h");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [mode, setMode] = useState<ReplayMode>("failed");
  const [confirmText, setConfirmText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<StudioErrorView | null>(null);
  const [receipt, setReceipt] = useState<ReplayResponse | null>(null);

  useEffect(() => {
    if (!open) return;
    const range = rangeEndingNow(24);
    setPresetId("24h");
    setFrom(range.from);
    setTo(range.to);
    setMode("failed");
    setConfirmText("");
    setError(null);
    setReceipt(null);
  }, [open]);

  const range = checkRange(from, to);
  const confirmed = mode === "failed" || confirmText.trim() === CONFIRM_PHRASE;
  const canSubmit = canWrite && !submitting && range.ok && confirmed;

  const submit = async () => {
    if (!range.ok || !confirmed) return;
    const body: ReplayPayload = { from: range.from, to: range.to, mode };
    setSubmitting(true);
    setError(null);
    try {
      const response = await mutateJson<ReplayResponse>(
        `/api/studio/destinations/${encodeURIComponent(destination.id)}/replay`,
        { method: "POST", body },
      );
      setReceipt(response);
      onReplayed();
    } catch (err) {
      setError(describeStudioError(err, "Replay failed."));
    } finally {
      setSubmitting(false);
    }
  };

  const rows = receipt ? receiptRows(receipt) : [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90vh] w-[calc(100vw-1.5rem)] max-w-xl flex-col gap-4 overflow-y-auto">
        <DialogHeader className="pr-8">
          <DialogTitle>Replay deliveries</DialogTitle>
          <DialogDescription>
            Re-route events in a time window to {destination.name}. Routing, consent, and filters
            are evaluated again.
          </DialogDescription>
        </DialogHeader>

        {!canWrite ? <ReadOnlyHint /> : null}

        <div className="min-w-0 space-y-2">
          <p className="text-xs font-semibold text-ds-foreground">Time range</p>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Range presets">
            {RANGE_PRESETS.map((preset) => (
              <Button
                key={preset.id}
                type="button"
                size="sm"
                variant={presetId === preset.id ? "ink" : "secondary"}
                aria-pressed={presetId === preset.id}
                onClick={() => {
                  const next = rangeEndingNow(preset.hours);
                  setPresetId(preset.id);
                  setFrom(next.from);
                  setTo(next.to);
                }}
              >
                {preset.label}
              </Button>
            ))}
          </div>
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="replay-from">From</Label>
              <Input
                id="replay-from"
                value={from}
                onChange={(e) => {
                  setFrom(e.target.value);
                  setPresetId(null);
                }}
                className="aui-num"
              />
            </div>
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="replay-to">To</Label>
              <Input
                id="replay-to"
                value={to}
                onChange={(e) => {
                  setTo(e.target.value);
                  setPresetId(null);
                }}
                className="aui-num"
              />
            </div>
          </div>
          {!range.ok ? <p className="text-[0.6875rem] text-ds-danger">{range.message}</p> : null}
        </div>

        <div className="min-w-0 space-y-2">
          <p className="text-xs font-semibold text-ds-foreground">Replay mode</p>
          <div className="grid min-w-0 gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Replay mode">
            {(
              [
                {
                  id: "failed",
                  title: "Failed only",
                  body: "Events with no delivery yet, and deliveries that ended dead, dropped, skipped, or blocked.",
                },
                {
                  id: "all",
                  title: "All events",
                  body: "Also re-sends events already delivered. Vendors may count them twice.",
                },
              ] as const
            ).map((option) => {
              const selected = mode === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => {
                    setMode(option.id);
                    setConfirmText("");
                  }}
                  className={`min-w-0 rounded-ds-sm border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ds-foreground ${
                    selected
                      ? "border-ds-accent bg-ds-accent-soft"
                      : "border-ds-line bg-ds-card hover:bg-ds-subtle"
                  }`}
                >
                  <span className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-ds-foreground">
                    {option.title}
                    {option.id === "failed" ? <Badge tone="ok">Recommended</Badge> : null}
                  </span>
                  <span className="mt-1 block text-[0.6875rem] text-ds-muted">{option.body}</span>
                </button>
              );
            })}
          </div>
        </div>

        {mode === "all" ? (
          <div className="min-w-0 space-y-2 rounded-ds-sm border border-ds-warning/40 bg-ds-warning-soft p-3">
            <p className="flex items-center gap-1.5 text-xs font-medium text-ds-warning">
              <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
              This replays every event in the range, including ones already delivered.
            </p>
            <Label htmlFor="replay-confirm" className="text-xs">
              Type <span className="aui-mono">{CONFIRM_PHRASE}</span> to confirm
            </Label>
            <Input
              id="replay-confirm"
              value={confirmText}
              autoComplete="off"
              onChange={(e) => setConfirmText(e.target.value)}
              className="aui-mono"
            />
          </div>
        ) : null}

        <ErrorAlert error={error} />

        {receipt ? (
          <div role="status" className="min-w-0 space-y-2 rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
            <p className="text-xs font-semibold text-ds-foreground">Replay receipt</p>
            {rows.length === 0 ? (
              <p className="text-xs text-ds-muted">The server returned no counts.</p>
            ) : (
              <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {rows.map((row) => (
                  <div key={row.key} className="min-w-0">
                    <dt className="truncate text-[0.6875rem] text-ds-muted">{row.label}</dt>
                    <dd className="aui-num text-base font-semibold text-ds-foreground">
                      {formatCount(row.value)}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        ) : null}

        <div className="flex flex-wrap justify-end gap-2 border-t border-ds-line pt-4">
          <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
            {receipt ? "Done" : "Cancel"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={mode === "all" ? "danger" : "primary"}
            className="gap-1.5"
            disabled={!canSubmit}
            title={!canWrite ? READ_ONLY_HINT : undefined}
            onClick={() => void submit()}
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            {submitting ? "Replaying…" : mode === "all" ? "Replay all events" : "Replay failed"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
