"use client";

import { useState } from "react";
import { DialogFooter, Button, Input, SelectField } from "@archwayai/ui/ui";
import {
  SUPPRESSION_CHANNELS,
  type SuppressionChannel,
  type SuppressionsBulkBody,
  type SuppressionsBulkResponse,
} from "../../lib/cdp-types.ts";
import { cdpWrite, newIdempotencyKey, StudioWriteError } from "../../lib/cdp-write-client.ts";
import {
  bodyRowIssues,
  ErrorAlert,
  Field,
  Modal,
  ReasonField,
  TextArea,
  useAction,
} from "../audiences/write-ui.tsx";
import { validateAuditReason } from "../../lib/cdp-write-client.ts";

const MAX_BULK_ENTRIES = 10_000;

function channelFrom(value: string): SuppressionChannel {
  return SUPPRESSION_CHANNELS.find((c) => c === value) ?? "email";
}

export function BulkSuppressDialog({
  workspaceId,
  onClose,
  onDone,
}: {
  readonly workspaceId: string | null;
  readonly onClose: () => void;
  readonly onDone: () => void;
}) {
  const action = useAction();
  const [lines, setLines] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [channel, setChannel] = useState<SuppressionChannel>("email");
  const [source, setSource] = useState("studio");
  const [reason, setReason] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<readonly { row: number; message: string }[]>([]);
  const [result, setResult] = useState<SuppressionsBulkResponse | null>(null);

  const values = lines.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const submit = async () => {
    setFormError(null);
    setRowErrors([]);
    setResult(null);
    const problem = validateAuditReason(reason);
    if (problem) {
      setFormError(problem);
      return;
    }
    const trimmedSource = source.trim();
    const key = newIdempotencyKey("suppressions");
    let options: Parameters<typeof cdpWrite>[1];
    if (file) {
      if (file.size > 8 * 1024 * 1024) {
        setFormError("The CSV file exceeds the 8 MiB limit.");
        return;
      }
      const text = await file.text();
      if (!text.trim()) {
        setFormError("The CSV file is empty.");
        return;
      }
      options = {
        method: "POST",
        workspaceId,
        csv: text,
        query: { channel, source: trimmedSource || undefined },
        reason: reason.trim(),
        idempotencyKey: key,
      };
    } else {
      if (values.length === 0) {
        setFormError("Paste at least one email or phone number, or choose a CSV file.");
        return;
      }
      if (values.length > MAX_BULK_ENTRIES) {
        setFormError(`Paste at most ${MAX_BULK_ENTRIES} lines, or upload a CSV file.`);
        return;
      }
      const body: SuppressionsBulkBody = {
        entries: values.map((v) => (v.includes("@") ? { email: v } : { phone: v })),
        channel,
        ...(trimmedSource ? { source: trimmedSource } : {}),
      };
      options = { method: "POST", workspaceId, json: body, reason: reason.trim(), idempotencyKey: key };
    }
    const res = await action.run(async () => {
      try {
        return await cdpWrite<SuppressionsBulkResponse>("/api/studio/suppressions", options);
      } catch (err) {
        if (err instanceof StudioWriteError) setRowErrors(bodyRowIssues(err.body));
        throw err;
      }
    });
    if (res) {
      setResult(res);
      setRowErrors(res.errors);
      onDone();
    }
  };

  return (
    <Modal
      width="max-w-[560px]"
      open
      onClose={onClose}
      title="Add contacts to do not contact"
      description="This blocks future delivery on the selected channel."
    >
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Channel" htmlFor="bulk-channel">
            <SelectField id="bulk-channel" value={channel} onValueChange={(value) => setChannel(channelFrom(value))}
              options={SUPPRESSION_CHANNELS.map((value) => ({
                value, label: { all: "All channels", email: "Email", sms: "Text", push: "Push" }[value],
              }))} />
          </Field>
          <Field label="Source" htmlFor="bulk-source">
            <Input id="bulk-source" value={source} maxLength={64} onChange={(e) => setSource(e.target.value)} />
          </Field>
        </div>
        <ReasonField id="bulk-reason" value={reason} onChange={setReason} disabled={action.pending} />
        <Field
          label="Emails or phone numbers, one per line"
          htmlFor="bulk-lines"
        >
          <TextArea
            plain
            className="block h-[72px]"
            id="bulk-lines"
            rows={3}
            value={lines}
            disabled={file !== null}
            onChange={(e) => setLines(e.target.value)}
          />
        </Field>
        <div className="grid justify-items-start gap-2">
          <label htmlFor="bulk-file" className="text-[13px]! leading-4 text-ds-muted!">
            Or upload CSV with email or phone. The file replaces the pasted contacts.
          </label>
          <label className="relative inline-flex min-h-8 max-w-full cursor-pointer items-center rounded-ds-sm border border-ds-edge px-3 py-1 text-[13px] font-medium focus-within:ring-2">
            <span className="truncate">{file?.name || "Choose file"}</span>
            <input
            id="bulk-file"
            type="file"
            accept=".csv,text/csv"
            className="absolute inset-0 w-full cursor-pointer opacity-0"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
          </label>
        </div>
        <ErrorAlert code={formError ? null : action.code} message={formError ?? action.error} />
        {result ? (
          <p role="status" className="rounded-ds-sm border border-ds-ok/40 bg-ds-ok-soft px-3 py-2 text-xs text-ds-foreground">
            Suppressed {result.suppressed}, skipped {result.skipped}, erased {result.erased}, new profiles {result.created_profiles}.
          </p>
        ) : null}
        {rowErrors.length > 0 ? (
          <div className="max-h-40 overflow-y-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="text-ds-muted">
                  <th className="pr-3 font-medium">Row</th>
                  <th className="font-medium">Problem</th>
                </tr>
              </thead>
              <tbody>
                {rowErrors.map((e, i) => (
                  <tr key={`${e.row}-${i}`}>
                    <td className="aui-num pr-3 text-ds-muted">{e.row}</td>
                    <td className="text-ds-danger">{e.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
            {result ? "Close" : "Cancel"}
          </Button>
          <Button type="submit" variant="primary" size="sm" disabled={action.pending}>
            {action.pending ? "Adding…" : file || !values.length ? "Add contacts" :
              `Add ${values.length} ${values.length === 1 ? "contact" : "contacts"}`}
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}
