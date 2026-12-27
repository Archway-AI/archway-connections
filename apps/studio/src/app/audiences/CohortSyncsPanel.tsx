"use client";

import { useCallback, useEffect, useState } from "react";
import { Pencil, Pause, Play, Plus, RefreshCw, Trash2, Zap } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import { formatCount, formatRelativeTime } from "../../lib/format.ts";
import {
  cohortAdapter,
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
import { CohortSyncDialog } from "./CohortSyncDialog.tsx";
import {
  ConfirmDialog,
  describeJson,
  ErrorAlert,
  isPlainRecord,
  Modal,
  ReadOnlyBanner,
  WriteButton,
} from "./write-ui.tsx";

type Dialog =
  | { readonly kind: "create" }
  | { readonly kind: "edit"; readonly sync: CohortSyncRecord }
  | { readonly kind: "pause"; readonly sync: CohortSyncRecord }
  | { readonly kind: "delete"; readonly sync: CohortSyncRecord }
  | { readonly kind: "run"; readonly sync: CohortSyncRecord; readonly result: Readonly<Record<string, unknown>> };

function deleteFailureMessage(err: unknown): string {
  if (err instanceof StudioWriteError && err.status === 409 && err.code === "drain_required") {
    const detail = err.body && typeof err.body["detail"] === "string" ? ` ${err.body["detail"]}` : "";
    return `This sync still has members downstream, so it cannot be deleted yet. Pause it and wait for the removals to drain from the outbox, then delete it.${detail}`;
  }
  return errorText(err);
}

export function CohortSyncsPanel({ onChanged }: { readonly onChanged?: () => void }) {
  const { fetchJson, activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const [data, setData] = useState<CohortSyncsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [rowError, setRowError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fetchJson<CohortSyncsResponse>("/api/studio/audience-syncs"));
    } catch (err) {
      setError(errorText(err, "Failed to load cohort syncs."));
    } finally {
      setLoading(false);
    }
  }, [fetchJson]);

  useEffect(() => {
    void load();
  }, [load]);

  const changed = () => {
    void load();
    onChanged?.();
  };

  const audienceName = (id: string): string =>
    data?.audiences.find((a) => a.audience_id === id)?.name ?? `${id.slice(0, 8)}…`;

  const runNow = async (sync: CohortSyncRecord) => {
    setBusyId(sync.sync_id);
    setRowError(null);
    try {
      const result = await cdpWrite<Readonly<Record<string, unknown>>>(
        `/api/studio/audience-syncs/${encodeURIComponent(sync.sync_id)}/run`,
        { method: "POST", workspaceId: activeWorkspaceId },
      );
      setDialog({ kind: "run", sync, result });
      changed();
    } catch (err) {
      setRowError(`Run now failed for ${sync.name}: ${errorText(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const resume = async (sync: CohortSyncRecord) => {
    setBusyId(sync.sync_id);
    setRowError(null);
    try {
      await cdpWrite(`/api/studio/audience-syncs/${encodeURIComponent(sync.sync_id)}`, {
        method: "PATCH",
        workspaceId: activeWorkspaceId,
        json: { enabled: true },
      });
      changed();
    } catch (err) {
      setRowError(`Resume failed for ${sync.name}: ${errorText(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const syncs = data?.syncs ?? [];

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle>Cohort syncs</CardTitle>
          <CardDescription>
            Keep ad platforms, CRMs and webhooks in step with an audience&apos;s members.
          </CardDescription>
        </div>
        <div className="flex gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void load()}
            disabled={loading}
            className="gap-1.5"
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            <span>Reload</span>
          </Button>
          <WriteButton
            canWrite={access.canWrite}
            variant="primary"
            size="sm"
            className="gap-1.5"
            onClick={() => setDialog({ kind: "create" })}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            <span>New cohort sync</span>
          </WriteButton>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <ReadOnlyBanner canWrite={access.canWrite} loading={access.loading} />
        <ErrorAlert message={error ?? rowError ?? access.error} />
        {!loading && syncs.length === 0 ? (
          <EmptyState
            title="No cohort syncs yet"
            description="Create a sync to push an audience to Meta, Google, TikTok, HubSpot, Klaviyo or a signed webhook."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[56rem] text-left text-xs">
              <thead>
                <tr className="border-b border-ds-line text-ds-muted">
                  <th className="py-2 pr-3 font-medium">Name</th>
                  <th className="py-2 pr-3 font-medium">Audience</th>
                  <th className="py-2 pr-3 font-medium">Destination</th>
                  <th className="py-2 pr-3 font-medium">Status</th>
                  <th className="py-2 pr-3 text-right font-medium">Schedule</th>
                  <th className="py-2 pr-3 text-right font-medium">Last synced</th>
                  <th className="py-2 pr-3 text-right font-medium">Generation</th>
                  <th className="py-2 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ds-line-soft">
                {syncs.map((sync) => {
                  const busy = busyId === sync.sync_id;
                  return (
                    <tr key={sync.sync_id}>
                      <td className="py-2.5 pr-3">
                        <div className="font-medium text-ds-foreground">{sync.name}</div>
                        <div className="aui-mono text-[0.6875rem] text-ds-muted">
                          {sync.sync_id.slice(0, 8)}…
                        </div>
                        {sync.destination_type === "klaviyo_list" && (
                          <KlaviyoListComparison sync={sync} disabled={busy || loading} />
                        )}
                      </td>
                      <td className="py-2.5 pr-3 text-ds-foreground">{audienceName(sync.audience_id)}</td>
                      <td className="py-2.5 pr-3 text-ds-muted">
                        {cohortAdapter(sync.destination_type)?.label ?? sync.destination_type}
                      </td>
                      <td className="py-2.5 pr-3">
                        <Badge tone={sync.enabled ? "ok" : "neutral"}>
                          {sync.enabled ? "Enabled" : "Paused"}
                        </Badge>
                      </td>
                      <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                        every {formatCount(sync.schedule_minutes)} min
                      </td>
                      <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                        {formatRelativeTime(sync.last_synced_at)}
                      </td>
                      <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                        {formatCount(sync.last_generation)}
                      </td>
                      <td className="py-2.5 text-right">
                        <div className="flex flex-wrap justify-end gap-1">
                          <WriteButton
                            canWrite={access.canWrite}
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            aria-label={`Edit ${sync.name}`}
                            onClick={() => setDialog({ kind: "edit", sync })}
                          >
                            <Pencil className="size-3.5" aria-hidden="true" />
                          </WriteButton>
                          {sync.enabled ? (
                            <WriteButton
                              canWrite={access.canWrite}
                              variant="ghost"
                              size="sm"
                              disabled={busy}
                              aria-label={`Pause ${sync.name}`}
                              onClick={() => setDialog({ kind: "pause", sync })}
                            >
                              <Pause className="size-3.5" aria-hidden="true" />
                            </WriteButton>
                          ) : (
                            <WriteButton
                              canWrite={access.canWrite}
                              variant="ghost"
                              size="sm"
                              disabled={busy}
                              aria-label={`Resume ${sync.name}`}
                              onClick={() => void resume(sync)}
                            >
                              <Play className="size-3.5" aria-hidden="true" />
                            </WriteButton>
                          )}
                          <WriteButton
                            canWrite={access.canWrite}
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            aria-label={`Run ${sync.name} now`}
                            onClick={() => void runNow(sync)}
                          >
                            <Zap className="size-3.5" aria-hidden="true" />
                            <span className="ml-1">{busy ? "Running…" : "Run now"}</span>
                          </WriteButton>
                          <WriteButton
                            canWrite={access.canWrite}
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            aria-label={`Delete ${sync.name}`}
                            onClick={() => setDialog({ kind: "delete", sync })}
                          >
                            <Trash2 className="size-3.5 text-ds-danger" aria-hidden="true" />
                          </WriteButton>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>

      {dialog?.kind === "create" || dialog?.kind === "edit" ? (
        <CohortSyncDialog
          mode={dialog.kind}
          sync={dialog.kind === "edit" ? dialog.sync : undefined}
          audiences={data?.audiences ?? []}
          workspaceId={activeWorkspaceId}
          onClose={() => setDialog(null)}
          onSaved={() => {
            setDialog(null);
            changed();
          }}
        />
      ) : null}

      {dialog?.kind === "pause" ? (
        <ConfirmDialog
          open
          onClose={() => setDialog(null)}
          title={`Pause ${dialog.sync.name}?`}
          description="Pausing removes this audience's current members from the destination. They are added back when you resume the sync."
          confirmLabel="Pause sync"
          destructive
          onConfirm={async () => {
            await cdpWrite(`/api/studio/audience-syncs/${encodeURIComponent(dialog.sync.sync_id)}`, {
              method: "PATCH",
              workspaceId: activeWorkspaceId,
              json: { enabled: false },
            });
            changed();
          }}
        />
      ) : null}

      {dialog?.kind === "delete" ? (
        <DeleteSyncDialog
          sync={dialog.sync}
          workspaceId={activeWorkspaceId}
          onClose={() => setDialog(null)}
          onDeleted={changed}
        />
      ) : null}

      {dialog?.kind === "run" ? (
        <Modal
          open
          onClose={() => setDialog(null)}
          title={`Run summary for ${dialog.sync.name}`}
          description="The result of the run you just started."
        >
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
            {Object.entries(dialog.result).map(([key, value]) => (
              <div key={key} className="contents">
                <dt className="text-ds-muted">{key}</dt>
                <dd className="aui-mono break-all text-ds-foreground">
                  {isPlainRecord(value) || Array.isArray(value) ? describeJson(value, 200) : String(value)}
                </dd>
              </div>
            ))}
          </dl>
          <div className="flex justify-end">
            <Button variant="primary" size="sm" onClick={() => setDialog(null)}>
              Close
            </Button>
          </div>
        </Modal>
      ) : null}
    </Card>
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
  return (
    <ConfirmDialog
      open
      onClose={onClose}
      title={`Delete ${sync.name}?`}
      description="Deleting a sync stops all deliveries to this destination. This cannot be undone."
      confirmLabel="Delete sync"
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
          throw new Error(deleteFailureMessage(err), { cause: err });
        }
        onDeleted();
      }}
    />
  );
}
