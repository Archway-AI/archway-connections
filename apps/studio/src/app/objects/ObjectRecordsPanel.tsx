"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Search } from "lucide-react";
import { PageActions } from "@archwayai/ui/frame";
import { MoreActions } from "../../components/MoreActions.tsx";
import {
  Badge,
  Button,
  DataTable,
  Disclosure,
  DialogFooter,
  FilterChips,
  Input,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { eventLabel, formatCalendarDate } from "../../lib/format.ts";
import type {
  ObjectRecord,
  ObjectRecordInput,
  ObjectRecordsResponse,
  ObjectRecordsUpsertBody,
  ObjectRecordsUpsertResponse,
  ObjectTypeRecord,
} from "../../lib/cdp-types.ts";
import { cdpWrite, errorText, newIdempotencyKey, StudioWriteError } from "../../lib/cdp-write-client.ts";
import {
  bodyRowIssues,
  ErrorAlert,
  Field,
  isPlainRecord,
  Modal,
  ReadOnlyBanner,
  TextArea,
  useAction,
  WriteButton,
} from "../audiences/write-ui.tsx";

const PAGE_SIZE = 25;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function ObjectRecordsPanel({
  type,
  canWrite,
  accessLoading,
  accessError,
}: {
  readonly type: ObjectTypeRecord;
  readonly canWrite: boolean;
  readonly accessLoading: boolean;
  readonly accessError?: string | null;
}) {
  const { fetchJson, activeWorkspaceId } = useStudio();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [records, setRecords] = useState<readonly ObjectRecord[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [pages, setPages] = useState<readonly (string | null)[]>([null]);
  const latestRead = useRef(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [profileInput, setProfileInput] = useState("");
  const [profileFilter, setProfileFilter] = useState("");
  const [upsertOpen, setUpsertOpen] = useState(false);

  const slug = type.slug;
  const load = useCallback(
    async (nextPages: readonly (string | null)[] = [null]) => {
      const read = ++latestRead.current;
      const after = nextPages.at(-1);
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
        if (after) params.set("cursor", after);
        if (profileFilter) params.set("profile_id", profileFilter);
        const res = await fetchJson<ObjectRecordsResponse>(
          `/api/studio/objects/${encodeURIComponent(slug)}/records?${params.toString()}`,
        );
        if (latestRead.current !== read) return;
        setRecords(res.records);
        setPages(nextPages);
        setCursor(res.next_cursor);
      } catch (err) {
        if (latestRead.current === read) setError(errorText(err, "Failed to load records."));
      } finally {
        if (latestRead.current === read) setLoading(false);
      }
    },
    [fetchJson, slug, profileFilter],
  );

  useEffect(() => {
    setRecords([]);
    setCursor(null);
    void load();
  }, [load]);

  const applyFilter = () => {
    const trimmed = profileInput.trim();
    if (trimmed && !UUID_RE.test(trimmed)) {
      setError("Profile filter must be a profile UUID.");
      return;
    }
    setProfileFilter(trimmed.toLowerCase());
  };

  return (
    <section className="grid min-w-0 gap-5">
      <PageActions title={type.name} back={{ label: "Record types", href: "/objects" }}>
        <MoreActions actions={records.length ? [
          { label: "For developers", onSelect: () => setDetailsOpen(true), disabled: false },
        ] : []} onRefresh={() => void load(pages)} refreshing={loading} />
        <WriteButton canWrite={canWrite} variant="primary" size="sm" className="gap-1.5" onClick={() => setUpsertOpen(true)}>
          <span>Add records</span>
        </WriteButton>
      </PageActions>
      <ReadOnlyBanner canWrite={canWrite} loading={accessLoading} error={accessError} />
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          applyFilter();
        }}
      >
        <div className="relative w-full max-w-[360px]">
          <Search aria-hidden="true" className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ds-muted" />
        <Input
          aria-label="Filter by profile ID"
          placeholder="Filter by profile ID"
          value={profileInput}
          onChange={(e) => setProfileInput(e.target.value)}
          className="pl-9"
        />
        </div>
        <Button type="submit" variant="secondary" size="sm">
          Apply
        </Button>
        {(
          <Button type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              setProfileInput("");
              setProfileFilter("");
            }}
          >
            Clear
          </Button>
        )}
      </form>
      {error && records.length > 0 && <div className="flex flex-wrap items-center gap-2">
        <ErrorAlert message={error} />
        <Button variant="secondary" size="sm" onClick={() => void load(pages)}>Try again</Button>
      </div>}
      <DataTable<ObjectRecord>
        label={`${type.name} records`}
        rows={records}
        rowId={(record) => record.record_id}
        state={loading ? "loading" : records.length ? "ready" : error ? "failed" : "empty"}
        message={error ?? "Add records to see them here."}
        onRetry={() => void load(pages)}
        columns={[
          { id: "record", label: "Record", width: "13%", phone: "primary", cell: (record) =>
            <span className="block truncate py-1" title={record.record_id} tabIndex={0}>{record.record_id}</span> },
          { id: "profile", label: "Person", width: "21%", phone: "secondary", cell: (record) => record.profile_id ?
            <Link href={`/profiles/${encodeURIComponent(record.profile_id)}`} className="block wrap-anywhere underline-offset-2 hover:underline" title={record.profile_id}>{record.profile_id}</Link> : "—" },
          ...Object.keys(type.fields).map((key) => ({
            id: `field-${key}`, label: eventLabel(key), phone: "extra" as const,
            ...(key === "status" ? { width: "14%" } : {}),
            cell: (record: ObjectRecord) => {
              const value = record.attributes[key];
              if (key === "status" && typeof value === "string") return <Badge tone={/declined|failed/i.test(value) ? "bad" : /^(active|on)$/i.test(value) ? "ok" : "idle"}>{eventLabel(value)}</Badge>;
              if (typeof value === "boolean") return value ? "Yes" : "No";
              if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value) && Number.isFinite(Date.parse(value))) {
              return formatCalendarDate(value, false);
            }
            if (typeof value === "string" || typeof value === "number") {
                return <span className="block wrap-anywhere" title={String(value)} tabIndex={0}>{value}</span>;
              }
              return value == null ? "—" : "See details";
            },
          })),
          { id: "updated", label: "Updated", width: "12%", align: "right", phone: "value", cell: (record) => formatCalendarDate(record.updated_at, false) },
        ]}
      />
      {records.length > 0 && <div className="flex justify-end gap-2">
        <Button variant="secondary" size="sm" disabled={loading || pages.length < 2} onClick={() => void load(pages.slice(0, -1))}>Previous</Button>
        <Button variant="secondary" size="sm" disabled={loading || !cursor} onClick={() => cursor && void load([...pages, cursor])}>Next</Button>
      </div>}
      {detailsOpen && <Modal open onClose={() => setDetailsOpen(false)} title="For developers">
        {records.map((record) => <Disclosure key={record.record_id} summary={record.record_id}>
          {record.profile_id && <p>Profile ID {record.profile_id}</p>}
          <pre className="whitespace-pre-wrap break-words">{JSON.stringify(record.attributes, null, 2)}</pre>
        </Disclosure>)}
      </Modal>}
      {upsertOpen ? (
        <UpsertRecordsDialog
          slug={type.slug}
          workspaceId={activeWorkspaceId}
          onClose={() => setUpsertOpen(false)}
          onDone={() => { void load(); }}
        />
      ) : null}
    </section>
  );
}

function UpsertRecordsDialog({
  slug,
  workspaceId,
  onClose,
  onDone,
}: {
  readonly slug: string;
  readonly workspaceId: string | null;
  readonly onClose: () => void;
  readonly onDone: () => void;
}) {
  const action = useAction();
  const [mode, setMode] = useState<"single" | "batch">("single");
  const [recordId, setRecordId] = useState("");
  const [profileId, setProfileId] = useState("");
  const [attributesText, setAttributesText] = useState("{}");
  const [batchText, setBatchText] = useState('[\n  { "record_id": "", "attributes": {} }\n]');
  const [formError, setFormError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<readonly { row: number; message: string }[]>([]);
  const [result, setResult] = useState<ObjectRecordsUpsertResponse | null>(null);

  const buildBody = (): ObjectRecordsUpsertBody | null => {
    if (mode === "batch") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(batchText);
      } catch {
        setFormError("The batch is not valid JSON.");
        return null;
      }
      if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 500) {
        setFormError("The batch must be a JSON array of 1 to 500 records.");
        return null;
      }
      const items: ObjectRecordInput[] = [];
      for (const [i, item] of (parsed as unknown[]).entries()) {
        if (!isPlainRecord(item) || typeof item["record_id"] !== "string" || !item["record_id"]) {
          setFormError(`Item ${i + 1} needs a string record_id.`);
          return null;
        }
        items.push(item as unknown as ObjectRecordInput);
      }
      return { records: items };
    }
    if (!recordId.trim()) {
      setFormError("Record ID is required.");
      return null;
    }
    let attributes: unknown;
    try {
      attributes = JSON.parse(attributesText || "{}");
    } catch {
      setFormError("Attributes are not valid JSON.");
      return null;
    }
    if (!isPlainRecord(attributes)) {
      setFormError("Attributes must be a JSON object.");
      return null;
    }
    if (profileId.trim() && !UUID_RE.test(profileId.trim())) {
      setFormError("Profile ID must be a UUID.");
      return null;
    }
    return {
      record_id: recordId.trim(),
      ...(profileId.trim() ? { profile_id: profileId.trim().toLowerCase() } : {}),
      attributes,
    };
  };

  const submit = async () => {
    setFormError(null);
    setRowErrors([]);
    setResult(null);
    const body = buildBody();
    if (!body) return;
    const key = newIdempotencyKey("object-records");
    const res = await action.run(async () => {
      try {
        return await cdpWrite<ObjectRecordsUpsertResponse>(
          `/api/studio/objects/${encodeURIComponent(slug)}/records`,
          { method: "POST", workspaceId, json: body, idempotencyKey: key },
        );
      } catch (err) {
        if (err instanceof StudioWriteError) setRowErrors(bodyRowIssues(err.body));
        throw err;
      }
    });
    if (res) {
      setResult(res);
      onDone();
    }
  };

  return (
    <Modal open onClose={onClose} width="max-w-[560px]" title="Add or change records" description="Existing record IDs may be overwritten. Review the record IDs before saving. Batches are all or nothing.">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <FilterChips label="Number of records" value={mode} onValueChange={setMode} options={[
          { value: "single", label: "One record" },
          { value: "batch", label: "Up to 500 at once" },
        ]} />
        {mode === "single" ? (
          <>
            <div className="grid gap-3 sm:grid-cols-[175px_1fr]">
              <Field label="Record" htmlFor="upsert-record-id">
                <Input id="upsert-record-id" value={recordId} onChange={(e) => setRecordId(e.target.value)} />
              </Field>
              <Field label="Profile ID, if it belongs to a person" htmlFor="upsert-profile-id">
                <Input id="upsert-profile-id" value={profileId} onChange={(e) => setProfileId(e.target.value)} />
              </Field>
            </div>
            <Field label="Values" htmlFor="upsert-attributes">
              <TextArea plain className="min-h-[72px]" id="upsert-attributes" rows={2} placeholder="Enter a JSON object." value={attributesText} onChange={(e) => setAttributesText(e.target.value)} />
            </Field>
          </>
        ) : (
          <Field
            label="Records"
            htmlFor="upsert-batch"
            hint="Use a JSON array with a record ID, optional profile ID and optional attributes for each record."
          >
            <TextArea id="upsert-batch" rows={5} value={batchText} onChange={(e) => setBatchText(e.target.value)} />
          </Field>
        )}
        <ErrorAlert code={formError ? null : action.code} message={formError ?? action.error} />
        {rowErrors.length > 0 ? (
          <ul className="max-h-40 space-y-0.5 overflow-y-auto text-xs text-ds-danger">
            {rowErrors.map((e, i) => (
              <li key={`${e.row}-${i}`}>
                {e.row > 0 ? `Item ${e.row}: ` : ""}
                {e.message}
              </li>
            ))}
          </ul>
        ) : null}
        {result ? (
          <p role="status" className="rounded-ds-sm border border-ds-ok/40 bg-ds-ok-soft px-3 py-2 text-xs text-ds-foreground">
            Created {result.created}, updated {result.updated}, unchanged {result.unchanged}.
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
            {result ? "Close" : "Cancel"}
          </Button>
          <Button type="submit" variant="primary" size="sm" disabled={action.pending}>
            {action.pending ? "Saving…" : mode === "batch" ? "Save records" : "Save record"}
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}
