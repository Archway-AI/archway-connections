"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Ban, Download, Plus, RefreshCw } from "lucide-react";
import {
  Badge,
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
  NativeSelect,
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

function channelLabel(c: SuppressionChannel): string {
  return c === "all" ? "All channels" : c;
}

export default function SuppressionsPage() {
  const { fetchJson, activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const [draft, setDraft] = useState<Filters>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<Filters>(EMPTY_FILTERS);
  const [rows, setRows] = useState<readonly SuppressionRecord[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [cdpDisabled, setCdpDisabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [removing, setRemoving] = useState<SuppressionRecord | null>(null);

  const load = useCallback(
    async (after: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const params = filterQuery(applied);
        params.set("limit", String(PAGE_SIZE));
        if (after) params.set("cursor", after);
        const res = await fetchJson<SuppressionsResponse>(`/api/studio/suppressions?${params.toString()}`);
        setCdpDisabled(res.cdpDisabled === true);
        setRows((prev) => (after ? [...prev, ...res.suppressions] : res.suppressions));
        setCursor(res.next_cursor);
      } catch (err) {
        setError(errorText(err, "Failed to load suppressions."));
      } finally {
        setLoading(false);
      }
    },
    [fetchJson, applied],
  );

  useEffect(() => {
    void load(null);
  }, [load]);

  const exportCsv = async () => {
    setExporting(true);
    setError(null);
    try {
      const params = filterQuery(applied).toString();
      await downloadStudioCsv(`/api/studio/suppressions/export${params ? `?${params}` : ""}`, activeWorkspaceId);
    } catch (err) {
      setError(errorText(err, "Export failed."));
    } finally {
      setExporting(false);
    }
  };

  if (cdpDisabled) {
    return (
      <EmptyState
        eyebrow="Composable CDP"
        icon={<Ban className="size-5 text-ds-muted" aria-hidden="true" />}
        title="Suppressions require Composable CDP"
        description="CDP is currently disabled on this Connections backend. Enable CDP to manage suppressed contacts."
      />
    );
  }

  const set = (patch: Partial<Filters>) => setDraft((prev) => ({ ...prev, ...patch }));

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <ReadOnlyBanner canWrite={access.canWrite} loading={access.loading} />
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle>Suppressions</CardTitle>
            <CardDescription>
              Contacts that must not receive messages. Suppressing a profile blocks sends on the channel.
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load(null)} className="gap-1.5">
              <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
              <span>Refresh</span>
            </Button>
            <WriteButton
              canWrite={access.canWrite}
              variant="secondary"
              size="sm"
              className="gap-1.5"
              disabled={exporting}
              onClick={() => void exportCsv()}
            >
              <Download className="size-3.5" aria-hidden="true" />
              <span>{exporting ? "Exporting…" : "Export CSV"}</span>
            </WriteButton>
            <WriteButton canWrite={access.canWrite} variant="primary" size="sm" className="gap-1.5" onClick={() => setBulkOpen(true)}>
              <Plus className="size-3.5" aria-hidden="true" />
              <span>Bulk suppress</span>
            </WriteButton>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <form
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5"
            onSubmit={(e) => {
              e.preventDefault();
              setApplied(draft);
            }}
          >
            <Field label="Channel" htmlFor="sup-channel">
              <NativeSelect id="sup-channel" value={draft.channel} onChange={(e) => set({ channel: e.target.value })}>
                <option value="">Any</option>
                {SUPPRESSION_CHANNELS.map((c) => (
                  <option key={c} value={c}>
                    {channelLabel(c)}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="Reason" htmlFor="sup-reason">
              <Input id="sup-reason" value={draft.reason} onChange={(e) => set({ reason: e.target.value })} />
            </Field>
            <Field label="Source" htmlFor="sup-source">
              <Input id="sup-source" value={draft.source} onChange={(e) => set({ source: e.target.value })} />
            </Field>
            <Field label="Since" htmlFor="sup-since">
              <Input id="sup-since" type="date" value={draft.since} onChange={(e) => set({ since: e.target.value })} />
            </Field>
            <Field label="Until" htmlFor="sup-until">
              <Input id="sup-until" type="date" value={draft.until} onChange={(e) => set({ until: e.target.value })} />
            </Field>
            <div className="flex gap-2 sm:col-span-2 lg:col-span-5">
              <Button type="submit" variant="primary" size="sm" disabled={loading}>
                Apply filters
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setDraft(EMPTY_FILTERS);
                  setApplied(EMPTY_FILTERS);
                }}
              >
                Clear
              </Button>
            </div>
          </form>

          <ErrorAlert message={error ?? access.error} />

          {!loading && rows.length === 0 ? (
            <EmptyState
              icon={<Ban className="size-5 text-ds-muted" aria-hidden="true" />}
              title="No suppressions"
              description="No suppressed contacts match these filters."
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[44rem] text-left text-xs">
                <thead>
                  <tr className="border-b border-ds-line text-ds-muted">
                    <th className="py-2 pr-3 font-medium">Contact</th>
                    <th className="py-2 pr-3 font-medium">Channel</th>
                    <th className="py-2 pr-3 font-medium">Reason</th>
                    <th className="py-2 pr-3 font-medium">Source</th>
                    <th className="py-2 pr-3 text-right font-medium">Since</th>
                    <th className="py-2 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ds-line-soft">
                  {rows.map((row) => (
                    <tr key={`${row.profile_id}:${row.channel}`}>
                      <td className="py-2.5 pr-3">
                        <div className="text-ds-foreground">{row.email ?? row.phone ?? "-"}</div>
                        <Link
                          href={`/profiles/${encodeURIComponent(row.profile_id)}`}
                          className="aui-mono text-[0.6875rem] text-ds-accent underline-offset-2 hover:underline"
                        >
                          {row.profile_id.slice(0, 8)}…
                        </Link>
                      </td>
                      <td className="py-2.5 pr-3">
                        <Badge tone="neutral">{channelLabel(row.channel)}</Badge>
                      </td>
                      <td className="py-2.5 pr-3 text-ds-muted">{row.reason ?? "-"}</td>
                      <td className="py-2.5 pr-3 text-ds-muted">{row.source}</td>
                      <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">{formatRelativeTime(row.since)}</td>
                      <td className="py-2.5 text-right">
                        <WriteButton
                          canWrite={access.canWrite}
                          variant="secondary"
                          size="sm"
                          aria-label={`Unsuppress ${row.email ?? row.phone ?? row.profile_id} on ${channelLabel(row.channel)}`}
                          onClick={() => setRemoving(row)}
                        >
                          Unsuppress
                        </WriteButton>
                      </td>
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
      </Card>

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
          title="Unsuppress this contact?"
          description={`${removing.email ?? removing.phone ?? removing.profile_id} will be able to receive messages on ${channelLabel(removing.channel)} again, if consent allows.`}
          confirmLabel="Unsuppress"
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
