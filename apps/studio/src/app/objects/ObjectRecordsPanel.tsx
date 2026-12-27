"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Plus, RefreshCw } from "lucide-react";
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  Input,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatRelativeTime } from "../../lib/format.ts";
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
  describeJson,
  ErrorAlert,
  Field,
  isPlainRecord,
  Modal,
  NativeSelect,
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
  onRecordsChanged,
}: {
  readonly type: ObjectTypeRecord;
  readonly canWrite: boolean;
  readonly accessLoading: boolean;
  readonly onRecordsChanged: () => void;
}) {
  const { fetchJson, activeWorkspaceId } = useStudio();
  const [records, setRecords] = useState<readonly ObjectRecord[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [profileInput, setProfileInput] = useState("");
  const [profileFilter, setProfileFilter] = useState("");
  const [upsertOpen, setUpsertOpen] = useState(false);

  const slug = type.slug;
  const load = useCallback(
    async (after: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
        if (after) params.set("cursor", after);
        if (profileFilter) params.set("profile_id", profileFilter);
        const res = await fetchJson<ObjectRecordsResponse>(
          `/api/studio/objects/${encodeURIComponent(slug)}/records?${params.toString()}`,
        );
        setRecords((prev) => (after ? [...prev, ...res.records] : res.records));
        setCursor(res.next_cursor);
      } catch (err) {
        setError(errorText(err, "Failed to load records."));
      } finally {
        setLoading(false);
      }
    },
    [fetchJson, slug, profileFilter],
  );

  useEffect(() => {
    setRecords([]);
    setCursor(null);
    void load(null);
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
    <Card className="min-w-0">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle>{type.name} records</CardTitle>
          <CardDescription className="aui-mono">{type.slug}</CardDescription>
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load(null)} className="gap-1.5">
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            <span>Refresh</span>
          </Button>
          <WriteButton canWrite={canWrite} variant="primary" size="sm" className="gap-1.5" onClick={() => setUpsertOpen(true)}>
            <Plus className="size-3.5" aria-hidden="true" />
            <span>Upsert records</span>
          </WriteButton>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <ReadOnlyBanner canWrite={canWrite} loading={accessLoading} />
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            applyFilter();
          }}
        >
          <Input
            aria-label="Filter by profile ID"
            placeholder="Filter by profile UUID"
            value={profileInput}
            onChange={(e) => setProfileInput(e.target.value)}
            className="max-w-sm"
          />
          <Button type="submit" variant="secondary" size="sm">
            Filter
          </Button>
          {profileFilter ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setProfileInput("");
                setProfileFilter("");
              }}
            >
              Clear
            </Button>
          ) : null}
        </form>
        <ErrorAlert message={error} />
        {!loading && records.length === 0 ? (
          <EmptyState title="No records" description="Upsert records to see them here." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[40rem] text-left text-xs">
              <thead>
                <tr className="border-b border-ds-line text-ds-muted">
                  <th className="py-2 pr-3 font-medium">Record ID</th>
                  <th className="py-2 pr-3 font-medium">Profile</th>
                  <th className="py-2 pr-3 font-medium">Attributes</th>
                  <th className="py-2 text-right font-medium">Updated</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ds-line-soft">
                {records.map((rec) => (
                  <tr key={rec.record_id}>
                    <td className="aui-mono py-2.5 pr-3 text-ds-foreground">{rec.record_id}</td>
                    <td className="py-2.5 pr-3">
                      {rec.profile_id ? (
                        <Link
                          href={`/profiles/${encodeURIComponent(rec.profile_id)}`}
                          className="aui-mono text-ds-accent underline-offset-2 hover:underline"
                        >
                          {rec.profile_id.slice(0, 8)}…
                        </Link>
                      ) : (
                        <span className="text-ds-muted">-</span>
                      )}
                    </td>
                    <td className="aui-mono max-w-xs truncate py-2.5 pr-3 text-ds-muted" title={describeJson(rec.attributes, 500)}>
                      {describeJson(rec.attributes, 90)}
                    </td>
                    <td className="aui-num py-2.5 text-right text-ds-muted">{formatRelativeTime(rec.updated_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {cursor ? (
          <div className="flex justify-center">
            <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load(cursor)}>
              {loading ? "Loading…" : "Load more"}
            </Button>
          </div>
        ) : null}
      </CardContent>

      {upsertOpen ? (
        <UpsertRecordsDialog
          slug={type.slug}
          workspaceId={activeWorkspaceId}
          onClose={() => setUpsertOpen(false)}
          onDone={() => {
            void load(null);
            onRecordsChanged();
          }}
        />
      ) : null}
    </Card>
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
    <Modal open onClose={onClose} wide title="Upsert records" description="Create or update records of this type. Batches are all or nothing.">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Mode" htmlFor="upsert-mode">
          <NativeSelect id="upsert-mode" value={mode} onChange={(e) => setMode(e.target.value === "batch" ? "batch" : "single")}>
            <option value="single">One record</option>
            <option value="batch">Batch (JSON array, up to 500)</option>
          </NativeSelect>
        </Field>
        {mode === "single" ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Record ID" htmlFor="upsert-record-id">
                <Input id="upsert-record-id" value={recordId} onChange={(e) => setRecordId(e.target.value)} />
              </Field>
              <Field label="Profile ID (optional)" htmlFor="upsert-profile-id" hint="Links the record to a profile.">
                <Input id="upsert-profile-id" value={profileId} onChange={(e) => setProfileId(e.target.value)} />
              </Field>
            </div>
            <Field label="Attributes (JSON object)" htmlFor="upsert-attributes">
              <TextArea id="upsert-attributes" rows={8} value={attributesText} onChange={(e) => setAttributesText(e.target.value)} />
            </Field>
          </>
        ) : (
          <Field
            label="Records (JSON array)"
            htmlFor="upsert-batch"
            hint="Each item: record_id, optional profile_id, optional attributes."
          >
            <TextArea id="upsert-batch" rows={12} value={batchText} onChange={(e) => setBatchText(e.target.value)} />
          </Field>
        )}
        <ErrorAlert message={formError ?? action.error} />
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
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
            {result ? "Close" : "Cancel"}
          </Button>
          <Button type="submit" variant="primary" size="sm" disabled={action.pending}>
            {action.pending ? "Saving…" : "Upsert"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
