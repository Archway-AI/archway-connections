"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { LoadingList } from "../../components/LoadingList.tsx";
import { InventoryControls } from "../../components/InventoryControls.tsx";
import { LockKeyhole } from "lucide-react";
import { PageActions } from "@archwayai/ui/frame";
import {
  Button,
  DataTable,
  FilterChips,
  EmptyState,
  Input,
  Card,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { eventLabel, formatCalendarDate } from "../../lib/format.ts";
import {
  SUPPRESSION_CHANNELS,
  type SuppressionChannel,
  type SuppressionRecord,
  type SuppressionsResponse,
  type UnsuppressBody,
} from "../../lib/cdp-types.ts";
import {
  cdpWrite,
  downloadStudioCsv,
  errorText,
  useStudioWriteAccess,
} from "../../lib/cdp-write-client.ts";
import {
  ConfirmDialog,
  ErrorAlert,
  Field,
  ReadOnlyBanner,
  WriteButton,
} from "../audiences/write-ui.tsx";
import { BulkSuppressDialog } from "./BulkSuppressDialog.tsx";

const PAGE_SIZE = 50;

interface Filters {
  readonly channel: string;
  readonly reason: string;
  readonly source: string;
  readonly since: string;
  readonly until: string;
}

const EMPTY_FILTERS: Filters = { channel: "", reason: "", source: "", since: "", until: "" };

function filterQuery(filters: Filters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.channel) params.set("channel", filters.channel);
  if (filters.reason.trim()) params.set("reason", filters.reason.trim());
  if (filters.source.trim()) params.set("source", filters.source.trim());
  if (filters.since) params.set("since", new Date(`${filters.since}T00:00:00.000Z`).toISOString());
  if (filters.until) params.set("until", new Date(`${filters.until}T23:59:59.999Z`).toISOString());
  return params;
}

function contactLabel(row: SuppressionRecord): string {
  return row.email ?? row.phone ?? "Contact without an address";
}

function channelLabel(c: SuppressionChannel): string {
  return { all: "All channels", email: "Email", sms: "Text", push: "Push" }[c];
}

export default function SuppressionsPage() {
  const { fetchJson, activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const [query, setQuery] = useState("");
  const [requestingMore, setRequestingMore] = useState(false);
  const latestRead = useRef(0);
  const [draft, setDraft] = useState<Filters>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<Filters>(EMPTY_FILTERS);
  const [rows, setRows] = useState<readonly SuppressionRecord[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [cdpDisabled, setCdpDisabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [removing, setRemoving] = useState<SuppressionRecord | null>(null);

  const load = useCallback(
    async (after: string | null) => {
      const read = ++latestRead.current;
      setLoading(!after);
      setRequestingMore(Boolean(after));
      if (!after) {
        setRows([]);
        setCursor(null);
      }
      setError(null);
      try {
        const params = filterQuery(applied);
        params.set("limit", String(PAGE_SIZE));
        if (after) params.set("cursor", after);
        const res = await fetchJson<SuppressionsResponse>(`/api/studio/suppressions?${params.toString()}`);
        if (latestRead.current !== read) return;
        setCdpDisabled(res.cdpDisabled === true);
        setRows((prev) => (after ? [...prev, ...res.suppressions] : res.suppressions));
        setCursor(res.next_cursor);
      } catch (err) {
        if (latestRead.current === read) setError(errorText(err, "Could not load contact blocks."));
      } finally {
        if (latestRead.current === read) {
          setLoading(false);
          setRequestingMore(false);
        }
      }
    },
    [fetchJson, applied],
  );

  useEffect(() => {
    void load(null);
  }, [load]);

  const exportCsv = async () => {
    setExporting(true);
    setExportError(null);
    try {
      const params = filterQuery(applied).toString();
      await downloadStudioCsv(`/api/studio/suppressions/export${params ? `?${params}` : ""}`, activeWorkspaceId);
    } catch (err) {
      setExportError(errorText(err, "Export failed."));
    } finally {
      setExporting(false);
    }
  };

  if (cdpDisabled) {
    return (
      <EmptyState
        icon={<LockKeyhole className="size-5 text-ds-muted" aria-hidden="true" />}
        title="Contact blocks are turned off"
        description="Ask your workspace administrator to turn on people features to manage contact blocks."
      />
    );
  }

  const setDraftField = (patch: Partial<Filters>) => setDraft((prev) => ({ ...prev, ...patch }));
  const needle = query.trim().toLowerCase();
  const visibleRows = needle
    ? rows.filter((row) => [row.email, row.phone, row.profile_id].some((value) => value?.toLowerCase().includes(needle)))
    : rows;

  const filtered = !!needle || filterQuery(applied).size > 0;
  const empty = !loading && !error && !filtered && !rows.length && !cursor;
  const addContacts = <WriteButton canWrite={access.canWrite} variant="primary" size="sm"
    onClick={() => setBulkOpen(true)}>Add contacts</WriteButton>;
  return (
    <div className="grid min-w-0 gap-5">
      <PageActions>
        <WriteButton canWrite={access.canWrite} variant="secondary" size="sm" disabled={exporting || loading}
          onClick={() => void exportCsv()}>{exporting ? "Exporting…" : "Export CSV"}</WriteButton>
        {!empty && addContacts}
      </PageActions>
      <ReadOnlyBanner canWrite={access.canWrite} loading={access.loading} error={access.error} />
      <ErrorAlert message={access.error} />
      <ErrorAlert message={exportError} />
      {error && rows.length > 0 && <div className="flex flex-wrap items-center gap-2">
        <ErrorAlert message={error} />
        <Button variant="secondary" size="sm" onClick={() => void load(null)}>Try again</Button>
      </div>}

      <InventoryControls inlineFilters filterTitle="Filter contacts" label="Search loaded contacts" placeholder="Search contacts" query={query} onSearch={setQuery}
        filters={
          <form className="grid min-w-0 grid-cols-2 gap-3" onSubmit={(event) => {
            event.preventDefault();
            setApplied(draft);
          }}>
            <Field label="Reason" htmlFor="sup-reason">
              <Input id="sup-reason" placeholder="All reasons" value={draft.reason} onChange={(event) => setDraftField({ reason: event.target.value })} />
            </Field>
            <Field label="Source" htmlFor="sup-source">
              <Input id="sup-source" placeholder="All sources" value={draft.source} onChange={(event) => setDraftField({ source: event.target.value })} />
            </Field>
            <Field label="Since" htmlFor="sup-since">
              <div className="relative">
                <Input id="sup-since" type="date" className="peer" value={draft.since} onChange={(event) => setDraftField({ since: event.target.value })} />
                <span className="pointer-events-none absolute inset-px flex items-center rounded-ds-sm bg-ds-ground px-3 text-sm peer-focus:hidden">
                  {draft.since ? new Date(draft.since + "T12:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : <span className="text-ds-dim">Choose date</span>}
                </span>
              </div>
            </Field>
            <Field label="Until" htmlFor="sup-until">
              <div className="relative">
                <Input id="sup-until" type="date" className="peer" value={draft.until} onChange={(event) => setDraftField({ until: event.target.value })} />
                <span className="pointer-events-none absolute inset-px flex items-center rounded-ds-sm bg-ds-ground px-3 text-sm peer-focus:hidden">
                  {draft.until ? new Date(draft.until + "T12:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : <span className="text-ds-dim">Choose date</span>}
                </span>
              </div>
            </Field>
            <div className="col-span-2 flex flex-wrap gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => {
                setDraft(EMPTY_FILTERS);
                setApplied(EMPTY_FILTERS);
              }}>Clear</Button>
              <Button type="submit" variant="primary" size="sm" disabled={loading}>Apply filters</Button>
            </div>
          </form>
        }>
        <FilterChips label="Channel" options={[
          { value: "", label: "All", ...(!loading && !error && !cursor && !filtered ? { count: rows.length, showZero: true } : {}) },
          ...SUPPRESSION_CHANNELS.map((channel) => ({ value: channel, label: channelLabel(channel) })),
        ]} value={applied.channel} onValueChange={(channel) => {
          setDraftField({ channel: channel === "any" ? "" : channel });
          setApplied((previous) => ({ ...previous, channel }));
        }} />
      </InventoryControls>

      {loading ? <LoadingList label="Loading contacts" rows={4} /> : error && !rows.length ? (
        <div className="space-y-2 text-sm">
          <p className="text-[13px] text-ds-muted">Could not load contacts</p>
          <ErrorAlert message={error} />
          <Button variant="primary" size="sm" onClick={() => void load(null)}>Try again</Button>
        </div>
      ) : empty ? (
        <div className="space-y-2 text-sm">
          <h2 className="font-medium">No contacts blocked</h2>
          <p className="text-[13px] text-ds-muted">Blocked addresses and phone numbers appear here.</p>
          {addContacts}
        </div>
      ) : !visibleRows.length ? (
        <div role="status" className="space-y-2 text-sm">
          <h2 className="font-medium">No matching contacts</h2>
          <p className="text-[13px] text-ds-muted">Clear the filters or change your search.</p>
          <Button size="sm" variant="secondary" onClick={() => {
            setDraft(EMPTY_FILTERS);
            setApplied(EMPTY_FILTERS);
            setQuery("");
          }}>Clear filters</Button>
          {cursor && <Button size="sm" variant="secondary" disabled={requestingMore} onClick={() => void load(cursor)}>Show more</Button>}
        </div>
      ) : <Card>
        <DataTable<SuppressionRecord>
          label="Contacts"
          rows={visibleRows}
          rowId={(row) => `${row.profile_id}:${row.channel}`}
          rowHref={(row) => `/profiles/${encodeURIComponent(row.profile_id)}`}
          rowLabel={(row) => contactLabel(row)}
          onShowMore={cursor ? () => void load(cursor) : undefined}
          loadingMore={requestingMore}
          columns={[
            { id: "contact", label: "Contact", width: "24%", phone: "primary", cell: (row) => <span className="block break-words">{contactLabel(row)}</span> },
            { id: "channel", label: "Channel", width: "14%", phone: "secondary", cell: (row) => channelLabel(row.channel) },
            { id: "reason", label: "Why", width: "24%", phone: "extra", cell: (row) => row.reason ?? "—" },
            { id: "source", label: "Added by", width: "17%", phone: "extra", cell: (row) => row.source === "csv" ? "CSV" : eventLabel(row.source) },
            { id: "since", label: "Since", phone: "value", cell: (row) => formatCalendarDate(row.since, false) },
          ]}
          {...(access.canWrite ? { rowActions: (row) => (
            <Button variant="secondary" size="sm"
              aria-label={`Allow ${contactLabel(row)} again on ${channelLabel(row.channel)}`}
              onClick={() => setRemoving(row)}>Allow again</Button>
          ) } : {})}
        />
        {visibleRows.length > 0 && !loading && !cursor && <p role="status" className="aui-table__footer">
          {visibleRows.length} {visibleRows.length === 1 ? "contact" : "contacts"}
        </p>}
      </Card>}
      {query && <p className="text-sm text-ds-muted">Search covers the contacts already loaded.</p>}

      {bulkOpen ? (
        <BulkSuppressDialog
          workspaceId={activeWorkspaceId}
          onClose={() => setBulkOpen(false)}
          onDone={() => void load(null)}
        />
      ) : null}

      {removing ? (
        <ConfirmDialog
          open
          onClose={() => setRemoving(null)}
          title={`Allow messages to ${contactLabel(removing)} again?`}
          description={`${contactLabel(removing)} will be able to receive messages on ${channelLabel(removing.channel)} again, if consent allows.`}
          confirmLabel="Allow again"
          requireReason
          onConfirm={async (reason) => {
            const body: UnsuppressBody = { profile_id: removing.profile_id, channel: removing.channel };
            await cdpWrite("/api/studio/suppressions", {
              method: "DELETE",
              workspaceId: activeWorkspaceId,
              json: body,
              reason,
            });
            await load(null);
          }}
        />
      ) : null}
    </div>
  );
}
