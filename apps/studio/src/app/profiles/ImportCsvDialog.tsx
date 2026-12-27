"use client";

import { useState } from "react";
import { Button, Input } from "@archwayai/ui/ui";
import {
  CONSENT_DEFAULTS,
  previewProfileCsv,
  type CsvPreview,
  type ProfileImportResponse,
} from "../../lib/cdp-types.ts";
import { cdpWrite, errorText, StudioWriteError } from "../../lib/cdp-write-client.ts";
import { bodyRowIssues, ErrorAlert, Field, Modal, NativeSelect, useAction } from "../audiences/write-ui.tsx";

/** "" leaves existing consent alone: a default would overwrite every row without a consent column, including subscribed contacts. */
type ConsentDefault = (typeof CONSENT_DEFAULTS)[number] | "";

function consentFrom(value: string): ConsentDefault {
  return CONSENT_DEFAULTS.find((c) => c === value) ?? "";
}

function ConsentOptions() {
  return (
    <>
      <option value="">Leave unchanged</option>
      {CONSENT_DEFAULTS.map((c) => (
        <option key={c} value={c}>
          {c}
        </option>
      ))}
    </>
  );
}

function IssueTable({ title, rows, tone }: { readonly title: string; readonly rows: readonly { row: number; message: string }[]; readonly tone: "err" | "warn" }) {
  if (rows.length === 0) return null;
  return (
    <div className="space-y-1">
      <h4 className={`text-xs font-medium ${tone === "err" ? "text-ds-danger" : "text-ds-foreground"}`}>
        {title} ({rows.length})
      </h4>
      <div className="max-h-40 overflow-y-auto">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="text-ds-muted">
              <th className="pr-3 font-medium">Row</th>
              <th className="font-medium">Message</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={`${r.row}-${i}`}>
                <td className="aui-num pr-3 text-ds-muted">{r.row}</td>
                <td className="text-ds-foreground">{r.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ImportCsvDialog({
  workspaceId,
  onClose,
  onImported,
}: {
  readonly workspaceId: string | null;
  readonly onClose: () => void;
  readonly onImported: () => void;
}) {
  const action = useAction();
  const [text, setText] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [source, setSource] = useState("csv_import");
  const [emailConsent, setEmailConsent] = useState<ConsentDefault>("");
  const [smsConsent, setSmsConsent] = useState<ConsentDefault>("");
  const [tcpaSenderId, setTcpaSenderId] = useState("");
  const [tcpaDisclosureHash, setTcpaDisclosureHash] = useState("");
  const [readError, setReadError] = useState<string | null>(null);
  const [result, setResult] = useState<ProfileImportResponse | null>(null);
  const [failedRows, setFailedRows] = useState<readonly { row: number; message: string }[]>([]);

  const needsTcpaProof =
    smsConsent === "subscribed" ||
    Boolean(preview?.columns.some((c) => c.name.toLowerCase() === "sms_consent"));

  const onFile = async (file: File | null) => {
    setResult(null);
    setFailedRows([]);
    setReadError(null);
    if (!file) {
      setText(null);
      setPreview(null);
      setFileName("");
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      setText(null);
      setPreview(null);
      setFileName("");
      setReadError("CSV file exceeds the 8 MiB limit.");
      return;
    }
    try {
      const content = await file.text();
      setText(content);
      setFileName(file.name);
      setPreview(previewProfileCsv(content));
    } catch (err) {
      setText(null);
      setPreview(null);
      setReadError(errorText(err, "Could not read the file."));
    }
  };

  const upload = async () => {
    if (text === null || !preview || preview.fatal) return;
    setResult(null);
    setFailedRows([]);
    const res = await action.run(async () => {
      try {
        return await cdpWrite<ProfileImportResponse>("/api/studio/profiles/import-csv", {
          method: "POST",
          workspaceId,
          csv: text,
          query: {
            source: source.trim() || undefined,
            report: "skips",
            default_email_consent: emailConsent || undefined,
            default_sms_consent: smsConsent || undefined,
            tcpa_sender_id: tcpaSenderId.trim() || undefined,
            tcpa_disclosure_hash: tcpaDisclosureHash.trim() || undefined,
          },
        });
      } catch (err) {
        if (err instanceof StudioWriteError) setFailedRows(bodyRowIssues(err.body));
        throw err;
      }
    });
    if (res) {
      setResult(res);
      onImported();
    }
  };

  return (
    <Modal open onClose={onClose} wide title="Import profiles from CSV" description="Upload a CSV with at least one identifier column: email, phone, external_id or customer_id.">
      <div className="space-y-3">
        <Field label="CSV file" htmlFor="import-file" hint="Up to 8 MiB and 10,000 rows. Other columns become traits.">
          <input
            id="import-file"
            type="file"
            accept=".csv,text/csv"
            className="block text-xs text-ds-muted"
            onChange={(e) => void onFile(e.target.files?.[0] ?? null)}
          />
        </Field>
        <ErrorAlert message={readError} />

        {preview ? (
          <div className="space-y-2 rounded-ds-sm border border-ds-line p-3 text-xs">
            <p className="text-ds-foreground">
              {fileName}: {preview.rowCount.toLocaleString("en-US")} rows, {preview.columns.length} columns.
            </p>
            {preview.fatal ? (
              <p role="alert" className="text-ds-danger">
                {preview.fatal}
              </p>
            ) : null}
            {preview.columns.length > 0 ? (
              <ul className="flex flex-wrap gap-1.5">
                {preview.columns.map((c) => (
                  <li key={c.name} className="rounded-ds-sm bg-ds-subtle px-2 py-0.5">
                    <span className="aui-mono text-ds-foreground">{c.name}</span>{" "}
                    <span className="text-ds-muted">{c.role}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {preview.widthMismatches.length > 0 ? (
              <p className="text-ds-danger">
                Rows with a different number of columns than the header: {preview.widthMismatches.join(", ")}
              </p>
            ) : null}
            {preview.sample.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr className="text-ds-muted">
                      {preview.columns.map((c) => (
                        <th key={c.name} className="pr-3 font-medium">
                          {c.name}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.sample.map((row, i) => (
                      <tr key={i}>
                        {row.map((cell, j) => (
                          <td key={j} className="max-w-[10rem] truncate pr-3 text-ds-foreground">
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Source" htmlFor="import-source">
            <Input id="import-source" value={source} maxLength={48} onChange={(e) => setSource(e.target.value)} />
          </Field>
          <Field label="Default email consent" htmlFor="import-email-consent">
            <NativeSelect id="import-email-consent" value={emailConsent} onChange={(e) => setEmailConsent(consentFrom(e.target.value))}>
              <ConsentOptions />
            </NativeSelect>
          </Field>
          <Field label="Default SMS consent" htmlFor="import-sms-consent">
            <NativeSelect id="import-sms-consent" value={smsConsent} onChange={(e) => setSmsConsent(consentFrom(e.target.value))}>
              <ConsentOptions />
            </NativeSelect>
          </Field>
        </div>
        {needsTcpaProof ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="TCPA sender ID" htmlFor="import-tcpa-sender" hint="Required when importing SMS subscribed rows.">
              <Input id="import-tcpa-sender" value={tcpaSenderId} maxLength={64} placeholder="+18005550100" onChange={(e) => setTcpaSenderId(e.target.value)} />
            </Field>
            <Field label="TCPA disclosure SHA-256" htmlFor="import-tcpa-hash" hint="64-character hex SHA-256 of the opt-in disclosure.">
              <Input id="import-tcpa-hash" value={tcpaDisclosureHash} maxLength={64} placeholder="64-hex SHA-256" onChange={(e) => setTcpaDisclosureHash(e.target.value)} />
            </Field>
          </div>
        ) : null}
        <p className="text-[0.6875rem] text-ds-muted">
          Defaults apply to rows without an email_consent or sms_consent column value. Only mark rows subscribed when you hold that consent.
        </p>

        <ErrorAlert message={action.error} />
        {result ? (
          <p role="status" className="rounded-ds-sm border border-ds-ok/40 bg-ds-ok-soft px-3 py-2 text-xs text-ds-foreground">
            Imported {result.imported}, updated {result.updated}, skipped {result.skipped}. Invalid rows {result.errors.length}.
            {result.skip_counts && result.skipped > 0 ? (
              <span className="mt-1 block">
                Duplicates {result.skip_counts.duplicate} · Unchanged {result.skip_counts.unchanged} · Refused {result.skip_counts.refused}
              </span>
            ) : null}
          </p>
        ) : null}
        <IssueTable title="Errors" rows={result?.errors ?? failedRows} tone="err" />
        <IssueTable title="Warnings" rows={result?.warnings ?? []} tone="warn" />

        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
            {result ? "Close" : "Cancel"}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => void upload()}
            disabled={action.pending || !preview || preview.fatal !== null || result !== null}
          >
            {action.pending ? "Importing…" : "Import"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
