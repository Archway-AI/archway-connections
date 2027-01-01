"use client";

import { useCallback, useEffect, useState } from "react";
import { Users, TriangleAlert } from "lucide-react";
import { PageActions } from "@archwayai/ui/frame";
import { MoreActions } from "../../components/MoreActions.tsx";
import {
  Badge,
  DataTable,
  Disclosure,
  EmptyState,
  MetricStrip,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Toast,
} from "@archwayai/ui/ui";
import { StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import { eventLabel, formatCalendarDate, formatCount, formatTimestamp } from "../../lib/format.ts";
import type { AudienceRecord, AudiencesResponse, StaticListRecord } from "../../lib/types.ts";
import { downloadStudioCsv, errorText, useStudioWriteAccess } from "../../lib/cdp-write-client.ts";
import { getOidcSessionEpoch } from "../../lib/oidc-session.ts";
import { CohortSyncsPanel, useCohortSyncs } from "./CohortSyncsPanel.tsx";
import { editableGroup, groupActionId, groupDescription, catalogLabels, type GroupEdit } from "../../lib/group-review.ts";
import { GroupEditDialog } from "./GroupEditDialog.tsx";
import { ConfirmDialog, ErrorAlert, WriteButton } from "./write-ui.tsx";

export default function AudiencesPage() {
  const { fetchJson, activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const [editing, setEditing] = useState<{ group: GroupEdit; label: string; epoch: number } | null>(null);
  const [saved, setSaved] = useState(false);
  const [groupExport, setGroupExport] = useState<{
    id: string; name: string; workspaceId: string | null; epoch: number;
  } | null>(null);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState("audiences");
  const syncs = useCohortSyncs();
  const syncCount = syncs.error || syncs.data?.cdpDisabled ? undefined : syncs.data?.syncs.length;
  const [data, setData] = useState<AudiencesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadAudiences = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchJson<AudiencesResponse>("/api/studio/audiences");
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load audiences.");
    } finally {
      setLoading(false);
    }
  }, [fetchJson]);

  useEffect(() => {
    void loadAudiences();
  }, [loadAudiences]);

  const exportCsv = async (kind: "audience_id" | "list_id", id: string) => {
    setExportingId(id);
    setExportError(null);
    try {
      await downloadStudioCsv(
        `/api/studio/profiles/export?${kind}=${encodeURIComponent(id)}`,
        activeWorkspaceId,
      );
    } catch (err) {
      // The group dialog owns its failure so the operator can retry in place.
      if (kind === "audience_id") throw err;
      setExportError(errorText(err, "Export failed."));
    } finally {
      setExportingId(null);
    }
  };

  const exportButton = (kind: "audience_id" | "list_id", id: string, name: string) => (
    <WriteButton
      canWrite={access.canWrite}
      variant="secondary"
      size="sm"
      className="gap-1"
      disabled={exportingId !== null}
      aria-label={`Export ${name} as CSV`}
      onClick={() => {
        if (kind === "list_id") void exportCsv(kind, id);
        else setGroupExport({ id, name, workspaceId: activeWorkspaceId, epoch: getOidcSessionEpoch() });
      }}
    >
      <span>{exportingId === id ? "Exporting…" : "Export CSV"}</span>
    </WriteButton>
  );

  if (data?.cdpDisabled) {
    return (
      <EmptyState
        icon={<Users aria-hidden="true" />}
        title="Groups are turned off"
        description="Ask your workspace administrator to turn on people features to use groups, lists and journeys."
      />
    );
  }

  const outbox = data?.cohort_outbox ?? null;
  const lists = data?.lists ?? [];
  const groupNames = catalogLabels(data?.audiences ?? [], group => group.audience_id);
  const listNames = catalogLabels(lists, list => list.list_id);
  const groupLabel = (group: AudienceRecord) => groupNames.get(group.audience_id) ?? group.name;
  const state = loading && !data ? "loading" : error && !data ? "failed" : "ready";

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      {activeTab !== "lists" && activeTab !== "outbox" && !(activeTab === "journeys" && data?.journeysUnavailable) && (
        <PageActions><MoreActions onRefresh={() => void loadAudiences()} refreshing={loading} /></PageActions>
      )}
      <TabsList variant="page">
        <TabsTrigger value="audiences" count={data?.audiences.length}>Groups</TabsTrigger>
        <TabsTrigger value="lists" count={data?.lists.length}>Lists</TabsTrigger>
        <TabsTrigger value="journeys" count={data?.journeysUnavailable ? undefined : data?.journeys.length}>Journeys</TabsTrigger>
        <TabsTrigger value="outbox" count={syncCount}>Syncs</TabsTrigger>
      </TabsList>
      <ErrorAlert message={exportError ?? (data ? error : null)} />

      {saved && <Toast tone="ok" title="Group rule saved." onDismiss={() => setSaved(false)} />}
      {groupExport && access.canWrite && groupExport.workspaceId === activeWorkspaceId &&
        groupExport.epoch === getOidcSessionEpoch() && (
        <ConfirmDialog key={groupExport.id} open title="Export saved membership?"
          description={`The CSV uses saved membership for “${groupExport.name}”. It may include people who no longer qualify or omit new matches. Membership can change during download.`}
          confirmLabel="Download CSV"
          onClose={() => setGroupExport((current) => current === groupExport ? null : current)}
          onConfirm={async () => {
            if (groupExport.epoch !== getOidcSessionEpoch()) {
              setGroupExport(null);
              return;
            }
            await exportCsv("audience_id", groupExport.id);
          }} />
      )}
      {editing && access.canWrite && editing.group.workspaceId === activeWorkspaceId && editing.epoch === getOidcSessionEpoch() && (
        <GroupEditDialog original={editing.group} label={editing.label}
          onClose={() => setEditing(null)}
          onReload={() => { setEditing(null); void loadAudiences(); }}
          onSaved={() => { setEditing(null); setSaved(true); void loadAudiences(); }} />
      )}
      <TabsContent value="audiences" className="m-0 [--aui-table-actions-width:11rem] md:[&_tbody_tr]:h-[60px]">
        <DataTable<AudienceRecord>
          label="Groups"
          rows={data?.audiences ?? []}
          state={state}
          loadingRows={4}
          message={error ?? undefined}
          onRetry={loadAudiences}
          rowId={(group) => group.audience_id}
          columns={[
            { id: "name", label: "Group", width: "32%", phone: "primary", cell: (group) => (
              <>
                <span className="font-medium">{groupLabel(group)}</span>
                <span className="block text-[13px] leading-[18px] font-normal text-ds-muted">{groupDescription(group, lists, listNames)}</span>
                {group.name_conflict_off_page && (
                  <span className="block text-[13px] leading-[18px] font-normal">
                    A group on another page has a similar name. Editing and CSV export are unavailable.
                  </span>
                )}
              </>
            ) },
            { id: "portability", label: "Data level", width: "17%", phone: "secondary", cell: (group) => eventLabel(group.portability_tier) },
            { id: "graph", label: "State", phone: "state", cell: (group) => (
              <Badge className="text-[13px]! font-normal! text-ds-muted!" tone={group.graph_usable ? "ok" : "warn"}>{group.graph_usable ? "Rule ready" : "Needs rebuild"}</Badge>
            ) },
            { id: "held", label: "Held back", align: "right", cell: (group) => group.holdout_pct ? `${group.holdout_pct}%` : "None" },
            { id: "updated", label: "Updated", phone: "value", cell: (group) => formatCalendarDate(group.updated_at, false) },
          ]}
          {...(access.canWrite ? { rowActions: (group) => {
            const target = groupActionId(group);
            if (!target) return null;
            const editable = editableGroup(group, activeWorkspaceId, lists);
            return (
              <div className="flex flex-wrap gap-2">
                {editable && <WriteButton canWrite={access.canWrite} size="sm" variant="secondary" aria-label={`Edit ${groupLabel(group)}`}
                  disabled={loading || !!error} onClick={() => { setSaved(false); setEditing({ group: editable, label: groupLabel(group), epoch: getOidcSessionEpoch() }); }}>Edit</WriteButton>}
                {exportButton("audience_id", target, groupLabel(group))}
              </div>
            );
          }} : {})}
        />
      </TabsContent>

      <TabsContent value="lists" className="m-0">
        <DataTable<StaticListRecord>
          label="Lists"
          rows={data?.lists ?? []}
          state={state}
          loadingRows={3}
          message={error ?? undefined}
          onRetry={loadAudiences}
          rowId={(list) => list.list_id}
          columns={[
            { id: "name", label: "List", phone: "primary", cell: (list) => listNames.get(list.list_id) ?? list.name },
            { id: "purpose", label: "What it is for", phone: "secondary", cell: (list) => list.description || "—" },
            { id: "people", label: "People", phone: "secondary", align: "right", cell: () => "—" },
            { id: "updated", label: "Updated", phone: "value", align: "right", cell: (list) => formatCalendarDate(list.updated_at, false) },
          ]}
          {...(access.canWrite ? { rowActions: (list) => exportButton("list_id", list.list_id, listNames.get(list.list_id) ?? list.name) } : {})}
        />
      </TabsContent>

      <TabsContent value="journeys" className="grid min-w-0 gap-5">
        {data?.journeysUnavailable ? (
          <EmptyState
            role="alert"
            icon={<TriangleAlert aria-hidden="true" />}
            title="Could not load journeys"
            description="Groups and lists are available."
            {...(!loading ? { primaryLabel: "Try again", onPrimary: () => void loadAudiences() } : {})}
            secondaryLabel="Open groups"
            onSecondary={() => setActiveTab("audiences")}
          />
        ) : (
          <DataTable
            label="Journeys"
            rows={data?.journeys ?? []}
            state={state}
            loadingRows={3}
            message={error ?? undefined}
            onRetry={loadAudiences}
            rowId={(journey) => journey.journey_id}
            columns={[
              { id: "journey", label: "Journey", phone: "primary", cell: (journey) => journey.name },
              { id: "status", label: "Status", phone: "state", cell: (journey) => <StatusPill status={journey.status} label={journey.status === "active" ? "On" : eventLabel(journey.status)} /> },
              { id: "version", label: "Version", align: "right", cell: (journey) => journey.latest_version_num ?? "—" },
              { id: "people", label: "People in it", phone: "value", align: "right", cell: () =>
                <span title="The number of distinct people is unavailable.">—</span> },
            ]}
          />
        )}
        {!data?.journeysUnavailable && !!data?.journeys.length && (
          <Disclosure summary="Run counts and update times" className="[&_summary]:font-medium!">
            <p>One person may have several runs. The number of distinct people is unavailable.</p>
            {data.journeys.map((journey) => <p key={journey.journey_id}>
              {journey.name} · Active runs {formatCount(journey.active_runs)} · Updated {formatTimestamp(journey.updated_at)}
            </p>)}
          </Disclosure>
        )}
        {outbox && !data?.journeysUnavailable && (
          <>
            <MetricStrip label="Group membership deliveries" items={[
              { label: "Sends waiting", value: formatCount(outbox.counts.pending) },
              { label: "Being sent", value: formatCount(outbox.counts.leased) },
              { label: "Accepted", value: formatCount(outbox.counts.delivered) },
              { label: "Gave up", value: formatCount(outbox.counts.dead_letter) },
            ]} />
            <DataTable
              label="Recent group membership changes"
              rows={outbox.rows}
              rowId={(entry) => entry.id}
              columns={[
                { id: "action", label: "Recent group membership changes", phone: "primary", cell: (row) => row.action === "add" ? "Added 1 person" : row.action === "remove" ? "Removed 1 person" : row.action },
                { id: "group", label: "Group", phone: "secondary", cell: (row) => groupNames.get(row.audience_id) ?? "Unknown group" },
                { id: "status", label: "Status", phone: "state", cell: (row) => <StatusPill status={row.status} label={row.status === "delivered" ? "Accepted" : undefined} /> },
                { id: "attempts", label: "Tries", align: "right", cell: (row) => formatCount(row.attempts) },
                { id: "error", label: "Last error", phone: "extra", cell: (row) => <span className="break-words">{row.last_error ?? "—"}</span> },
              ]}
            />
          </>
        )}
      </TabsContent>

      <TabsContent value="outbox" className="m-0 space-y-5">
        <CohortSyncsPanel key={`${activeWorkspaceId}:${getOidcSessionEpoch()}`} syncsState={syncs} onChanged={() => void loadAudiences()} onOpenGroups={() => setActiveTab("audiences")} />
      </TabsContent>
    </Tabs>
  );
}
