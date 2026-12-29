"use client";

import { TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  Input,
  Label,
  RadioGroup,
  SelectField,
} from "@archwayai/ui/ui";
import { useStudio } from "./StudioProvider.tsx";
import {
  READ_ONLY_HINT,
  ReadOnlyHint,
  describeStudioError,
  type StudioErrorView,
} from "./AddDestinationModal.tsx";
import { formatCount } from "../lib/format.ts";
import type { DestinationRecord, ReplayPayload, ReplayResponse } from "../lib/types.ts";

const RANGE_PRESETS = [
  { id: "1h", label: "Last hour", hours: 1 },
  { id: "6h", label: "Last 6 hours", hours: 6 },
  { id: "24h", label: "Last 24 hours", hours: 24 },
  { id: "7d", label: "Last 7 days", hours: 24 * 7 },
] as const;

type ReplayMode = ReplayPayload["mode"];

const CONFIRM_PHRASE = "REPLAY ALL";

function localDateTime(date: Date): string {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function rangeEndingNow(hours: number): { from: string; to: string } {
  const to = new Date();
  to.setSeconds(0, 0);
  const from = new Date(to.getTime() - hours * 3_600_000);
  return { from: localDateTime(from), to: localDateTime(to) };
}

type RangeCheck =
  | { readonly ok: true; readonly from: string; readonly to: string }
  | { readonly ok: false; readonly message: string };

function checkRange(from: string, to: string): RangeCheck {
  if ([from, to].some(value => !value || value.startsWith("T") || value.endsWith("T"))) return { ok: false, message: "Enter both dates and times." };
  const start = new Date(from);
  const end = new Date(to);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || localDateTime(start) !== from || localDateTime(end) !== to) {
    return { ok: false, message: "Choose a date and time that exists in your time zone." };
  }
  if (start >= end) return { ok: false, message: "From must be earlier than To." };
  return { ok: true, from: start.toISOString(), to: end.toISOString() };
}

/** Labels for the counts the replay endpoint returns. Unknown numeric keys still render. */
const RECEIPT_LABELS: Readonly<Record<string, string>> = {
  examined: "Examined",
  requeued: "Requeued",
  queued: "Queued",
  reset: "Reset",
  skipped: "Skipped",
  blocked_consent: "Blocked by consent",
  filtered: "Filtered",
  left_alone: "Left alone",
  past_retention: "Past retention",
};

function receiptRows(response: ReplayResponse): readonly { key: string; label: string; value: number }[] {
  const order = Object.keys(RECEIPT_LABELS);
  const rank = (key: string) => key in RECEIPT_LABELS ? order.indexOf(key) : order.length;
  return Object.entries(response)
    .sort(([a], [b]) => rank(a) - rank(b))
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
  const [presetId, setPresetId] = useState("24h");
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
  const canSubmit = canWrite && !submitting && !receipt && range.ok && confirmed;

  const submit = async () => {
    if (!canSubmit || !range.ok) return;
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

  const showRange = presetId === "custom" || submitting || Boolean(receipt) || Boolean(error);
  const rows = receipt ? receiptRows(receipt) : [];

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!submitting) onOpenChange(next); }}>
      <DialogContent className={`flex max-h-[90vh] w-[calc(100vw-1.5rem)] ${showRange ? "max-w-[560px]" : "max-w-[480px]"} flex-col gap-2.5 overflow-y-auto [&_input[type=text]:disabled]:opacity-100! [&_label:has(:disabled)]:opacity-100! `}>
        <DialogHeader className="gap-2 pb-0">
          <DialogTitle className={showRange && mode === "failed" ? "border-b border-ds-line pb-3 pr-8 text-sm! font-medium!" : "pr-8"}>{mode === "all" ? `Replay all events to ${destination.name}?` : showRange ? "Replay deliveries" : `Replay deliveries to ${destination.name}`}</DialogTitle>
          <DialogDescription>
            {mode === "all" && <span className="mb-2 block">{destination.name} may count accepted events twice.</span>}
            <span className={showRange ? "text-[13px]" : undefined}>
              {destination.needs_reauth && `Sign in to ${destination.name} first. `}
              Connections checks routing, consent and filters again{showRange && mode === "failed" ? ` for ${destination.name}` : ""}.
            </span>
          </DialogDescription>
        </DialogHeader>

        {!canWrite ? <ReadOnlyHint /> : null}

        <div className="min-w-0 space-y-2">
          {showRange ? (
            <div role="group" aria-label="Time range" className="flex flex-wrap gap-1">
              {RANGE_PRESETS.map(({ id, hours }) => (
                <Button type="button" key={id} variant="ghost" size="sm" className="font-normal! text-ds-muted! disabled:opacity-100!" disabled={submitting || Boolean(receipt)}
                  onClick={() => {
                    const next = rangeEndingNow(hours);
                    setFrom(next.from);
                    setTo(next.to);
                  }}>{hours === 168 ? "7 days" : `${hours} h`}</Button>
              ))}
            </div>
          ) : <>
          <Label htmlFor="replay-range">Time range</Label>
          <SelectField
            id="replay-range"
            aria-label="Time range"
            options={[...RANGE_PRESETS.map(({ id, label }) => ({ value: id, label })), { value: "custom", label: "Choose dates" }]}
            value={presetId}
            disabled={submitting || Boolean(receipt)}
            onValueChange={(id) => {
              setPresetId(id);
              const preset = RANGE_PRESETS.find((item) => item.id === id);
              if (preset) {
                const next = rangeEndingNow(preset.hours);
                setFrom(next.from);
                setTo(next.to);
              }
            }}
          />
          </>}
          {showRange && (
            <div className="grid min-w-0 gap-3">
              {([["From", from, setFrom], ["To", to, setTo]] as const).map(([label, value, update]) => {
                const [date = "", time = ""] = value.split("T");
                return (
                  <div className="min-w-0 space-y-1.5" key={label}>
                    <Label>{label} · <span className="relative">{date ? new Date(date + "T12:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "Choose date"}
                      <Input aria-label={`${label} date`} type="date" className="absolute inset-0 h-full cursor-pointer opacity-0 disabled:opacity-0! focus-visible:relative focus-visible:w-40 focus-visible:opacity-100" value={date} disabled={submitting || Boolean(receipt)}
                        onChange={(e) => update(`${e.target.value}T${time}`)} />
                    </span></Label>
                    <Input aria-label={`${label} time`} type="text" maxLength={5} placeholder="HH:mm" className={label === "From" && !range.ok ? "border-ds-danger!" : ""} value={time} disabled={submitting || Boolean(receipt)}
                      aria-invalid={label === "From" && !range.ok} aria-describedby={!range.ok ? "replay-range-error" : "replay-time-zone"}
                      onChange={(e) => update(`${date}T${e.target.value}`)} />
                    {label === "From" && !range.ok && <p id="replay-range-error" className="text-[13px] text-ds-danger">{range.message}</p>}
                  </div>
                );
              })}
              <p id="replay-time-zone" className="text-[13px] text-ds-muted">
                Time zone · {Intl.DateTimeFormat().resolvedOptions().timeZone}
              </p>
            </div>
          )}
        </div>

        <div className={showRange ? "[&_label>span]:text-[13px] [&_label>span]:text-ds-muted" : undefined}>
          <RadioGroup
            legend={<span className={showRange ? "text-sm font-medium" : "sr-only"}>Replay mode</span>}
            name="replay-mode"
            value={mode}
            disabled={submitting || Boolean(receipt)}
            options={[
              { value: "failed", label: "Failed only", ...(showRange ? { description: `Includes events that did not reach ${destination.name}.` } : {}) },
              { value: "all", label: "All events", description: showRange ? `${destination.name} may count accepted events twice.` : `Includes accepted events. ${destination.name} may count them twice.` },
            ]}
            onValueChange={(value) => {
              setMode(value === "all" ? "all" : "failed");
              setConfirmText("");
            }}
          />
        </div>

        {mode === "all" ? (
          <div className="min-w-0 space-y-2">
            <Label htmlFor="replay-confirm" className="block text-[13px]">
              Type {CONFIRM_PHRASE} to confirm
            </Label>
            <Input
              id="replay-confirm"
              className="focus-visible:outline-none! focus-visible:ring-1! focus-visible:ring-offset-0!"
              value={confirmText}
              disabled={submitting || Boolean(receipt)}
              autoComplete="off"
              onChange={(e) => setConfirmText(e.target.value)}
            />
          </div>
        ) : null}

        {error && <div role="alert" className="rounded-ds-md border border-ds-line bg-ds-subtle px-3 py-2 text-sm">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="inline-flex items-center gap-2 font-medium">
              <TriangleAlert className="size-4 text-ds-danger" aria-hidden />Replay failed
            </span>
            <span className="text-[13px] text-ds-muted">{error.message}</span>
          </div>
          {error.issues.map((issue, index) => <p key={index}>{issue}</p>)}
        </div>}

        {receipt ? (
          <div role="status" className="min-w-0 rounded-ds-md border border-ds-line">
            <p className="border-b border-ds-line px-4 py-3 text-sm font-medium text-ds-foreground">Replay result</p>
            {rows.length === 0 ? (
              <p className="p-4 text-xs text-ds-muted">The server returned no counts.</p>
            ) : (
              <dl className="grid gap-2 p-4">
                {rows.map((row) => (
                  <div key={row.key} className="flex min-w-0 justify-between gap-3">
                    <dt className="text-[13px] text-ds-muted">{row.label}</dt>
                    <dd className="aui-num text-[13px] text-ds-foreground">
                      {formatCount(row.value)}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        ) : null}

        <DialogFooter className="max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:bg-ds-card">
          <Button type="button" variant="secondary" size="sm" disabled={submitting} onClick={() => onOpenChange(false)}>
            {receipt ? "Done" : "Cancel"}
          </Button>
          {!receipt && <Button
            type="button"
            size="sm"
            variant="primary"
            className="gap-1.5"
            disabled={!canSubmit}
            title={!canWrite ? READ_ONLY_HINT : undefined}
            onClick={() => void submit()}
          >
            {submitting ? "Replaying…" : mode === "all" ? "Replay all events" : "Replay failed"}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
