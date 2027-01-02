"use client";

import { StatusPill } from "../../components/StatusPill.tsx";
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, LockKeyhole, Users } from "lucide-react";
import { PageActions } from "@archwayai/ui/frame";
import { MoreActions } from "../../components/MoreActions.tsx";
import {
  Badge,
  Button,
  DataTable,
  Card,
  MetricStrip,
  Popover,
  PopoverContent,
  PopoverTrigger,
  EmptyState,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount, formatRelativeTime, formatTimestamp } from "../../lib/format.ts";
import {
  serviceName,
  type CohortSyncRecord,
  type CohortSyncsResponse,
} from "../../lib/cdp-types.ts";
import {
  cdpWrite,
  errorText,
  StudioWriteError,
  useStudioWriteAccess,
} from "../../lib/cdp-write-client.ts";
import { KlaviyoListComparison } from "./KlaviyoListComparison.tsx";
import { CohortSyncDialog, GroupPages, syncGroupsReady, type SyncGroups } from "./CohortSyncDialog.tsx";
import {
  ConfirmDialog,
  ErrorAlert,
  ReadOnlyBanner,
  WriteButton,
} from "./write-ui.tsx";

interface RunResult {
  readonly delivered: number;
  readonly pending: number;
  readonly dead_letter: number;
}

function syncInterval(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes < 1) return "—";
  if (minutes % 1440 === 0) return minutes === 1440 ? "Every day" : `Every ${formatCount(minutes / 1440)} days`;
  if (minutes % 60 === 0) return minutes === 60 ? "Every hour" : `Every ${formatCount(minutes / 60)} hours`;
  return `Every ${formatCount(minutes)} min`;
}

type Dialog =
  | { readonly kind: "create" }
  | { readonly kind: "edit"; readonly sync: CohortSyncRecord }
  | { readonly kind: "pause"; readonly sync: CohortSyncRecord }
  | { readonly kind: "delete"; readonly sync: CohortSyncRecord }
  | { readonly kind: "run"; readonly sync: CohortSyncRecord; readonly result: RunResult };

export function useCohortSyncs() {
  const { fetchJson } = useStudio();
  type Syncs = Omit<CohortSyncsResponse, "audiences">;
  const [data, setData] = useState<Syncs | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    setLoading(true);
    setError(null);
    try {
      const next = await fetchJson<Syncs>("/api/studio/audience-syncs?view=syncs", signal);
      if (signal.aborted) return;
      if (!Array.isArray(next?.syncs)) {
        throw new Error("Could not load group syncs.");
      }
      setData(next);
    } catch (err) {
      if (!signal.aborted) setError(errorText(err, "Failed to load cohort syncs."));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [fetchJson]);

  useEffect(() => {
    void load();
    return () => pending.current?.abort();
  }, [load]);

  return { data, error, loading, load };
}

export function CohortSyncsPanel({ groups, onOpenGroups, syncsState }: {
  readonly groups: SyncGroups;
  readonly onOpenGroups: () => void;
  readonly syncsState: ReturnType<typeof useCohortSyncs>;
}) {
  const { data, error, loading, load } = syncsState;
  const { activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [rowErrors, setRowErrors] = useState<Readonly<Record<string, string>>>({});
  const busy = useRef(new Set<string>());
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [menuId, setMenuId] = useState<string | null>(null);

  const refresh = () => {
    void load();
    groups.refresh();
  };

  const syncsReady = !!data && !loading && !error;
  const ready = syncGroupsReady(groups) && syncsReady;
  const canDeliver = (sync: CohortSyncRecord) =>
    ready && groups.names.has(sync.audience_id) && !groups.blocked.has(sync.audience_id);
  const audienceName = (id: string): string => {
    if (groups.status !== "ready") return "Group not loaded";
    return groups.names.get(id) ?? (groups.loadMore ? "Group not loaded" : "Group unavailable");
  };

  const start = (id: string) => {
    if (busy.current.has(id)) return false;
    busy.current.add(id);
    setBusyIds(new Set(busy.current));
    setRowErrors((current) => ({ ...current, [id]: "" }));
    return true;
  };
  const finish = (id: string) => {
    busy.current.delete(id);
    setBusyIds(new Set(busy.current));
  };

  const canRun = (sync: CohortSyncRecord) =>
    sync.enabled ? canDeliver(sync) : syncsReady && data.syncs.includes(sync);

  const runNow = async (sync: CohortSyncRecord) => {
    if (!canRun(sync) || !start(sync.sync_id)) return;
    const operation = sync.enabled ? "run" : "run-removals";
    try {
      const result = await cdpWrite<RunResult>(
        `/api/studio/audience-syncs/${encodeURIComponent(sync.sync_id)}/${operation}`,
        { method: "POST", workspaceId: activeWorkspaceId },
      );
      setDialog({ kind: "run", sync, result });
      refresh();
    } catch (err) {
      const conflict = !sync.enabled && err instanceof StudioWriteError && err.status === 409;
      if (conflict) refresh();
      const message = conflict && err.code === "sync_not_paused"
        ? "This sync has resumed. Check its current status before running it."
        : conflict && err.code === "sync_busy"
          ? "This sync is busy. Wait for the current run to finish, then try again."
          : `${sync.enabled ? "Run now" : "Send removals"} failed: ${errorText(err)}`;
      setRowErrors((current) => ({ ...current, [sync.sync_id]: message }));
    } finally {
      finish(sync.sync_id);
    }
  };

  const resume = async (sync: CohortSyncRecord) => {
    if (!canDeliver(sync) || !start(sync.sync_id)) return;
    try {
      await cdpWrite(`/api/studio/audience-syncs/${encodeURIComponent(sync.sync_id)}`, {
        method: "PATCH",
        workspaceId: activeWorkspaceId,
        json: { enabled: true },
      });
      refresh();
    } catch (err) {
      setRowErrors((current) => ({ ...current, [sync.sync_id]: `Resume failed: ${errorText(err)}` }));
    } finally {
      finish(sync.sync_id);
    }
  };

  const syncs = data?.syncs ?? [];

  const showDetails = Object.values(rowErrors).some(Boolean) ||
    (groups.status === "ready" && syncs.some(sync => groups.blocked.has(sync.audience_id)));
  const noGroups = groups.status === "ready" && groups.names.size === 0;
  return (
    <div className={`grid min-w-0 gap-4 ${showDetails ? "md:[--aui-table-actions-width:22%]" : ""}`}>
      <PageActions>
        {(!noGroups || syncs.length > 0) && <MoreActions actions={dialog?.kind === "run" ? [{ label: "Close run summary", disabled: false, onSelect: () => setDialog(null) }] : []} onRefresh={refresh} refreshing={loading} />}
        <WriteButton canWrite={access.canWrite} variant={noGroups ? "secondary" : "primary"} size="sm" disabled={!ready || noGroups}
          onClick={() => setDialog({ kind: "create" })}>
          {(noGroups || !access.canWrite) && <LockKeyhole aria-hidden="true" className="size-3.5" />}
          New sync
        </WriteButton>
      </PageActions>
      <ReadOnlyBanner access={access} />
      <ErrorAlert message={access.error ?? (data ? error : null)} />
      <GroupPages groups={groups} needed={syncs.some(sync => !groups.names.has(sync.audience_id))} />
      {!loading && noGroups && !syncs.length && !error ? (
        <EmptyState icon={<Users aria-hidden="true" />} title="No groups to sync"
          description="Save a group before creating a sync." primaryLabel="Open groups" onPrimary={onOpenGroups} />
      ) : (
        <DataTable<CohortSyncRecord>
          label="Group syncs"
          rows={syncs}
          rowId={(sync) => sync.sync_id}
          state={loading && !data ? "loading" : error && !data ? "failed" : "ready"}
          loadingRows={3}
          onRetry={refresh}
          message={error ?? undefined}
          columns={[
            { id: "name", label: "Sync", width: "23%", phone: "primary", cell: (sync) => {
            const pending = busyIds.has(sync.sync_id);
            const pick = (next: Dialog) => { setMenuId(null); setDialog(next); };
            return (
              <>
                <Popover open={menuId === sync.sync_id} onOpenChange={(open) => setMenuId(open ? sync.sync_id : null)}>
                  <PopoverTrigger asChild><button type="button" className="block max-w-full cursor-pointer truncate text-left hover:underline" title={sync.name} aria-label={`More for ${sync.name}`} disabled={pending}>{sync.name}</button></PopoverTrigger>
                  <PopoverContent align="start" className="grid w-auto min-w-36 gap-1 p-1">
                    <p className="px-2 py-1 text-xs text-ds-muted">Generation {formatCount(sync.last_generation)}</p>
                    {sync.destination_type === "klaviyo_list" && <KlaviyoListComparison sync={sync} disabled={pending || !ready} />}
                    {access.canWrite && <>
                    <Button variant="ghost" size="sm" disabled={!ready} onClick={() => pick({ kind: "edit", sync })}>Edit</Button>
                    {sync.enabled ? (
                      <Button variant="ghost" size="sm" onClick={() => pick({ kind: "pause", sync })}>Pause</Button>
                    ) : (
                      <Button variant="ghost" size="sm" disabled={!canRun(sync)} onClick={() => { setMenuId(null); void runNow(sync); }}>Send removals</Button>
                    )}
                    <Button variant="ghost" size="sm" onClick={() => pick({ kind: "delete", sync })}>Delete</Button>
                    </>}
                  </PopoverContent>
                </Popover>
              </>
            );
          } },
            { id: "group", label: "Group", width: "16%", phone: "secondary", cell: (sync) => <span className="block max-w-[12rem] truncate" title={audienceName(sync.audience_id)} tabIndex={0}>{audienceName(sync.audience_id)}</span> },
            { id: "destination", label: "Sends to", cell: (sync) => serviceName(sync.destination_type) },
            { id: "schedule", label: "How often", phone: "extra", cell: (sync) => syncInterval(sync.schedule_minutes) },
            { id: "last", label: "Last sync", phone: "value", cell: (sync) => formatRelativeTime(sync.last_synced_at) },
            { id: "status", label: "Status", phone: "state", cell: (sync) =>
              <Badge tone={sync.enabled ? "ok" : "idle"}>{sync.enabled ? "On" : "Paused"}</Badge> },
          ]}
          rowActions={(sync) => {
            const pending = busyIds.has(sync.sync_id);
            const reason = groups.status === "ready" && groups.blocked.get(sync.audience_id);
            return (
              <div className="grid w-full gap-2 sm:justify-items-end">
                {reason && <p className="text-sm text-ds-muted whitespace-normal">
                  {reason === "needs rebuild"
                    ? "Rebuild this group to send new members. Scheduled removals can still run."
                    : "Resolve the similar group names before sending."}
                </p>}
                {rowErrors[sync.sync_id] && <p role="alert" className="rounded-ds-sm border border-ds-line p-2 text-left text-sm whitespace-normal">
                  <AlertTriangle aria-hidden className="mr-2 inline-block size-4 align-text-bottom text-ds-warning" />
                  {rowErrors[sync.sync_id]}
                </p>}
                {access.canWrite && <Button variant={pending || rowErrors[sync.sync_id] ? "primary" : "secondary"} className="shrink-0 whitespace-nowrap max-sm:w-full" size="sm" disabled={pending || !canDeliver(sync)}
                  onClick={() => void (sync.enabled ? runNow(sync) : resume(sync))}>
                  {pending ? sync.enabled ? "Running…" : "Working…" : sync.enabled ? "Run now" : "Resume"}
                </Button>}
              </div>
            );
          }}
        />
      )}

      {dialog?.kind === "create" || dialog?.kind === "edit" ? (
        <CohortSyncDialog
          mode={dialog.kind}
          sync={dialog.kind === "edit" ? dialog.sync : undefined}
          groups={groups}
          workspaceId={activeWorkspaceId}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            refresh();
          }}
        />
      ) : null}

      {dialog?.kind === "pause" ? (
        <ConfirmDialog
          open
          onClose={() => setDialog(null)}
          title={`Pause ${dialog.sync.name} to ${serviceName(dialog.sync.destination_type)}?`}
          description={`Pausing removes current group members from ${serviceName(dialog.sync.destination_type)}. Resume adds them back.`}
          confirmLabel="Pause sync"
          onConfirm={async () => {
            await cdpWrite(`/api/studio/audience-syncs/${encodeURIComponent(dialog.sync.sync_id)}`, {
              method: "PATCH",
              workspaceId: activeWorkspaceId,
              json: { enabled: false },
            });
            refresh();
          }}
        />
      ) : null}

      {dialog?.kind === "delete" ? (
        <DeleteSyncDialog
          sync={dialog.sync}
          workspaceId={activeWorkspaceId}
          onClose={() => setDialog(null)}
          onDeleted={refresh}
        />
      ) : null}

      {dialog?.kind === "run" ? (
        <section className="grid gap-3" aria-live="polite">
          <h2 className="sr-only">Run summary for {dialog.sync.name}</h2>
          <MetricStrip label="Run result" items={[
            { label: "Sent in this run", value: formatCount(dialog.result.delivered) },
            { label: "Waiting", value: formatCount(dialog.result.pending) },
            { label: "Failed for good", value: formatCount(dialog.result.dead_letter) },
          ]} />
          {data?.outbox && <Card><DataTable label="Membership changes"
            rows={data.outbox.rows.filter((row) => row["sync_id"] === dialog.sync.sync_id)}
            rowId={(row) => String(row["id"])}
            columns={[
              { id: "action", label: "Membership change", phone: "primary", cell: (row) => row["action"] === "add" ? "Added" : row["action"] === "remove" ? "Removed" : "—" },
              { id: "group", label: "Group", phone: "secondary", cell: () => audienceName(dialog.sync.audience_id) },
              { id: "status", label: "Status", phone: "state", cell: (row) => <StatusPill status={String(row["status"] ?? "—")} label={row["status"] === "delivered" ? "Accepted" : undefined} /> },
              { id: "tries", label: "Tries", cell: (row) => typeof row["attempts"] === "number" ? formatCount(row["attempts"]) : "—" },
              { id: "error", label: "Last error", cell: (row) => String(row["last_error"] ?? "—") },
              { id: "time", label: "Updated", phone: "value", cell: (row) => formatTimestamp(String(row["updated_at"] ?? "")) },
            ]} />
          <p className="aui-table__footer">Across all syncs · {formatCount(data.outbox.counts.pending)} waiting · {formatCount(data.outbox.counts.leased)} being sent · {formatCount(data.outbox.counts.delivered)} accepted</p></Card>}
        </section>
      ) : null}
    </div>
  );
}

function DeleteSyncDialog({
  sync,
  workspaceId,
  onClose,
  onDeleted,
}: {
  readonly sync: CohortSyncRecord;
  readonly workspaceId: string | null;
  readonly onClose: () => void;
  readonly onDeleted: () => void;
}) {
  const [blocked, setBlocked] = useState(false);
  return (
    <ConfirmDialog
      open
      onClose={onClose}
      title={`Delete ${sync.name} to ${serviceName(sync.destination_type)}?`}
      description="Pause the sync and let pending membership removals finish before deleting. Deleting stops future deliveries and cannot be undone."
      confirmLabel="Delete sync"
      cancelLabel={blocked ? "Cancel" : "Keep sync"}
      blockedLabel="Members still synced"
      reasonLabel="Reason"
      blocked={blocked}
      destructive
      requireReason
      onConfirm={async (reason) => {
        try {
          await cdpWrite(`/api/studio/audience-syncs/${encodeURIComponent(sync.sync_id)}`, {
            method: "DELETE",
            workspaceId,
            reason,
          });
        } catch (err) {
          if (err instanceof StudioWriteError && err.status === 409 && err.code === "drain_required") {
            setBlocked(true);
            throw new Error(`${serviceName(sync.destination_type)} still has members from this sync.`, { cause: err });
          }
          throw err;
        }
        onDeleted();
      }}
    />
  );
}
