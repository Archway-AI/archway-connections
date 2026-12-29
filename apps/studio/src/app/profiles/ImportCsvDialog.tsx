"use client";

import { useRef, useState } from "react";
import { Lock } from "lucide-react";
import { Button, DialogFooter, Disclosure, Input } from "@archwayai/ui/ui";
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
          {c === "subscribed" ? "Subscribed" : c === "unsubscribed" ? "Unsubscribed" : "Not subscribed"}
        </option>
      ))}
    </>
  );
}

function IssueTable({ title, rows, tone }: { readonly title: string; readonly rows: readonly { row: number; message: string }[]; readonly tone: "err" | "warn" }) {
  const [limit, setLimit] = useState(tone === "err" ? 2 : 3);
  if (rows.length === 0) return null;
  return (
    <div className={tone === "err" ? "grid overflow-hidden rounded-ds-md border border-ds-line [&>div]:border-0 [&>button]:border-t [&>button]:border-ds-line [&>button]:p-3" : "grid gap-2"}>
      <h4 className={`sr-only ${tone}`}>
        {title} ({rows.length})
      </h4>
      <div className="max-h-60 overflow-y-auto rounded-ds-md border border-ds-line">
        <table className="w-full text-left text-[14px]! [&_th]:px-4 [&_th]:h-9 [&_td]:px-4 [&_td]:h-12 [&_td]:text-[14px]!">
          <thead className="border-b border-ds-line text-xs">
            <tr className="text-ds-dim">
              <th className="w-20 font-normal">Row</th>
              <th className="font-normal">Problem</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-ds-line [&_td]:py-2">
            {rows.slice(0, limit).map((r, i) => (
              <tr key={`${r.row}-${i}`}>
                <td className="aui-num pr-3 text-ds-foreground">{r.row}</td>
                <td className="text-ds-foreground">{r.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button type="button" disabled={limit >= rows.length} onClick={() => setLimit(limit + 10)}
        title={limit < rows.length ? "Show more" : undefined}
        className="text-left text-[13px]! font-normal text-ds-muted enabled:cursor-pointer enabled:hover:underline">
        {Math.min(limit, rows.length)} of {rows.length} {title === "Rows that will be skipped" ? "shown. These rows are skipped." : `${title.toLowerCase()} shown`}
      </button>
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
  const fileRead = useRef(0);
  const [reading, setReading] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [source, setSource] = useState<"csv_import" | "BigQuery" | "custom">("csv_import");
  const [sourceName, setSourceName] = useState("");
  const [emailConsent, setEmailConsent] = useState<ConsentDefault>("");
  const [smsConsent, setSmsConsent] = useState<ConsentDefault>("");
  const [tcpaSenderId, setTcpaSenderId] = useState("");
  const [tcpaDisclosureHash, setTcpaDisclosureHash] = useState("");
  const [readError, setReadError] = useState<string | null>(null);
  const [result, setResult] = useState<ProfileImportResponse | null>(null);
  const [failedRows, setFailedRows] = useState<readonly { row: number; message: string }[]>([]);

  const needsTcpaProof = Boolean(preview?.hasTextSubscriptions ||
    (smsConsent === "subscribed" && preview?.hasPhonesWithoutTextConsent));
  const proofMissing = needsTcpaProof && (!tcpaSenderId.trim() || !/^[a-f0-9]{64}$/i.test(tcpaDisclosureHash.trim()));
  const importableRows = preview ? preview.rowCount - preview.rowIssues.length : 0;

  const onFile = async (file: File | null) => {
    const read = ++fileRead.current;
    setResult(null);
    setFailedRows([]);
    setReadError(null);
    setReading(false);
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
    setReading(true);
    try {
      const content = await file.text();
      if (read !== fileRead.current) return;
      setText(content);
      setFileName(file.name);
      setPreview(previewProfileCsv(content));
    } catch (err) {
      if (read !== fileRead.current) return;
      setText(null);
      setPreview(null);
      setReadError(errorText(err, "Could not read the file."));
    } finally {
      if (read === fileRead.current) setReading(false);
    }
  };

  const upload = async () => {
    if (reading || proofMissing || !importableRows || text === null || !preview || preview.fatal) return;
    setResult(null);
    setFailedRows([]);
    const res = await action.run(async () => {
      try {
        return await cdpWrite<ProfileImportResponse>("/api/studio/profiles/import-csv", {
          method: "POST",
          workspaceId,
          csv: text,
          query: {
            report: "skips",
            source: source === "custom" ? sourceName.trim() || undefined : source,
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

  if (result) return (
    <Modal open onClose={onClose} width="max-w-[40rem]" title="Import results" description={fileName}>
      <div className="grid gap-4">
        <dl role="status" className="grid grid-cols-3 divide-x divide-ds-line rounded-ds-md border border-ds-line">
          {([["Imported", result.imported], ["Updated", result.updated], ["Skipped", result.skipped]] as const).map(([label, count]) => (
            <div key={label} className="p-4">
              <dt className="text-[13px] text-ds-muted">{label}</dt>
              <dd className="aui-num text-2xl font-semibold">{count.toLocaleString("en-US")}</dd>
            </div>
          ))}
        </dl>
        <p className="text-sm">Invalid rows {result.errors.length}{result.skip_counts && result.skipped > 0 &&
          <> · Duplicates {result.skip_counts.duplicate} · Unchanged {result.skip_counts.unchanged} · Refused {result.skip_counts.refused}</>}</p>
        <IssueTable title="Errors" rows={result.errors} tone="err" />
        {result.warnings.length === 1 && result.warnings[0] ? (
          <p className="break-words text-[13px] text-ds-muted">
            Row {result.warnings[0].row} · {result.warnings[0].message}
          </p>
        ) : <IssueTable title="Warnings" rows={result.warnings} tone="warn" />}
      </div>
      <DialogFooter className="max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:bg-ds-card"><Button variant="primary" size="sm" onClick={onClose}>Close</Button></DialogFooter>
    </Modal>
  );

  const columnDetails = preview?.columns.length ? (
    <Disclosure summary="For developers">
      {needsTcpaProof && <p>Opt-in proof uses 64 hexadecimal characters (SHA-256).</p>}
      {preview.columns.map((column) => <p key={column.name}>{column.name} · {column.role}</p>)}
    </Disclosure>
  ) : null;

  return (
    <Modal open onClose={() => { if (!action.pending) onClose(); }} width="max-w-[40rem]" title="Import people from a CSV file" description="Use a CSV up to 8 MiB and 10,000 rows. Include an email, phone, customer number or external ID.">
      <div className="space-y-3">
        <Field label="File" htmlFor="import-file">
          <label className="relative flex w-full cursor-pointer items-center rounded-ds-sm border border-ds-muted px-3 py-2 text-sm has-[:focus-visible]:ring-2">
            <span className="truncate">{fileName || "Choose file"}</span>
            <input
            id="import-file"
            type="file"
            accept=".csv,text/csv"
            disabled={action.pending}
            className="absolute inset-0 w-full cursor-pointer opacity-0"
            onChange={(e) => void onFile(e.target.files?.[0] ?? null)}
          />
          </label>
        </Field>
        <ErrorAlert message={readError} />

        {reading && <p role="status" className="text-[13px]! text-ds-muted">Reading file…</p>}
        {preview && !reading && <div className="grid gap-1 text-[13px] text-ds-dim">
          <p>{preview.rowCount.toLocaleString("en-US")} rows{preview.rowIssues.length ?
            `, ${preview.rowIssues.length.toLocaleString("en-US")} with errors` : ""}</p>
          {preview.fatal && <p role="alert" className="text-ds-danger">{preview.fatal}</p>}
        </div>}

        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Source" htmlFor="import-source">
            <NativeSelect className="text-sm!" id="import-source" value={source} disabled={action.pending}
              onChange={e => {
                const value = e.target.value;
                setSource(value === "custom" || value === "BigQuery" ? value : "csv_import");
                setSourceName("");
              }}>
              <option value="csv_import">CSV import</option>
              <option value="BigQuery">BigQuery</option>
              <option value="custom">Other source</option>
            </NativeSelect>
            {source === "custom" && <Input aria-label="Source name" placeholder="Source" value={sourceName} maxLength={48} disabled={action.pending} onChange={(e) => setSourceName(e.target.value)} />}
          </Field>
          <Field label="Email consent" htmlFor="import-email-consent">
            <NativeSelect className="text-sm!" id="import-email-consent" value={emailConsent} disabled={action.pending} onChange={(e) => setEmailConsent(consentFrom(e.target.value))}>
              <ConsentOptions />
            </NativeSelect>
          </Field>
          <Field label="Text consent" htmlFor="import-sms-consent">
            <NativeSelect className="text-sm!" id="import-sms-consent" value={smsConsent} disabled={action.pending} onChange={(e) => setSmsConsent(consentFrom(e.target.value))}>
              <ConsentOptions />
            </NativeSelect>
          </Field>
        </div>
        <p className="text-[13px]! text-ds-muted">
          Defaults fill blank consent cells. Subscribe someone only when they agreed to receive messages.
        </p>
        {needsTcpaProof ? <>
          <p className="text-[13px]! text-ds-muted">Text subscriptions need proof of consent.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Text sender ID" htmlFor="import-tcpa-sender" hint="Required. Up to 64 characters.">
              <Input id="import-tcpa-sender" value={tcpaSenderId} maxLength={64} placeholder="Enter sender ID"
                disabled={action.pending} onChange={(event) => setTcpaSenderId(event.target.value)} />
            </Field>
            <Field label="Opt-in proof" htmlFor="import-tcpa-hash" hint="Required. Use the proof from your sign-up form."
              error={tcpaDisclosureHash && !/^[a-f0-9]{64}$/i.test(tcpaDisclosureHash.trim()) ? "Enter 64 hexadecimal characters (SHA-256)." : undefined}>
              <Input id="import-tcpa-hash" value={tcpaDisclosureHash} maxLength={64} placeholder="Enter proof"
                disabled={action.pending} onChange={(event) => setTcpaDisclosureHash(event.target.value)} />
            </Field>
          </div>
        </> : <p className="text-[13px]! text-ds-muted">Subscribing people to texts requires a sender ID and proof of their opt-in.</p>}
        {preview && <IssueTable title="Rows that will be skipped" rows={preview.rowIssues} tone="warn" />}

        <ErrorAlert code={action.code} message={action.error} />
        <IssueTable title="Errors" rows={failedRows} tone="err" />
        {columnDetails}
      </div>
      <DialogFooter className="max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:bg-ds-card">
          {preview && preview.rowIssues.length > 0 && <span className="mr-auto self-center text-[13px] text-ds-muted sm:hidden">
            {preview.rowIssues.length} skipped
          </span>}
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => void upload()}
            disabled={reading || action.pending || !preview || preview.fatal !== null || !importableRows || proofMissing}
          >
            {proofMissing && <Lock aria-hidden className="size-3.5" />}
            {action.pending ? "Importing…" : importableRows ? `Import ${importableRows.toLocaleString("en-US")} rows` : "Import"}
          </Button>
      </DialogFooter>
    </Modal>
  );
}
