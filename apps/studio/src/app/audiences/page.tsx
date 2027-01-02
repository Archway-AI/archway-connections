"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Users, TriangleAlert } from "lucide-react";
import { PageActions } from "@archwayai/ui/frame";
import { MoreActions } from "../../components/MoreActions.tsx";
import {
  Badge,
  Button,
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
import type { AudienceRecord, StaticListRecord } from "../../lib/types.ts";
import { createAudienceCatalog, initialCatalog } from "../../lib/audience-catalog.ts";
import { downloadStudioCsv, errorText, useStudioWriteAccess } from "../../lib/cdp-write-client.ts";
import { getOidcSessionEpoch } from "../../lib/oidc-session.ts";
import { CohortSyncsPanel, useCohortSyncs } from "./CohortSyncsPanel.tsx";
import { canLoadListName, editableGroup, groupActionId, groupDescription, catalogLabels, syncGroupChoices, type GroupEdit } from "../../lib/group-review.ts";
import { GroupEditDialog } from "./GroupEditDialog.tsx";
import { ConfirmDialog, ErrorAlert, WriteButton } from "./write-ui.tsx";

export default function AudiencesPage() {
  const { activeWorkspaceId } = useStudio();
  return <WorkspaceAudiences key={`${activeWorkspaceId}:${getOidcSessionEpoch()}`} />;
}

function WorkspaceAudiences() {
  const { fetchJson, activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const [editing, setEditing] = useState<{ group: GroupEdit; label: string; epoch: number } | null>(null);
  const [saved, setSaved] = useState(false);
  const [groupExport, setGroupExport] = useState<{
    id: string; name: string; workspaceId: string | null; epoch: number; snapshot: readonly AudienceRecord[];
  } | null>(null);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState("audiences");
  const syncs = useCohortSyncs();
  const syncCount = syncs.error || syncs.data?.cdpDisabled ? undefined : syncs.data?.syncs.length;
  const [catalog, setCatalog] = useState(initialCatalog);
  const { data, loading, error } = catalog;
  const currentCatalog = loading || error ? null : data;
  // A new snapshot may rename a group or restrict it on a later page.
  // Keep the old rows readable, but never reuse their export confirmation.
  const currentGroups = catalog.audiences === "idle" ? currentCatalog?.audiences : undefined;
  const exportCurrent = !!currentGroups && groupExport?.snapshot === currentGroups;
  const groups = useMemo(() => syncGroupChoices(data?.audiences ?? []), [data?.audiences]);
  const keyboardPage = useRef<{
    section: "audiences" | "lists"; tab: string; button: HTMLElement; target: () => HTMLElement | null | undefined;
  } | null>(null);
  const { reload: loadCatalog, more, cancel } = useMemo(
    () => createAudienceCatalog(fetchJson, setCatalog), [fetchJson],
  );

  useEffect(() => {
    void loadCatalog();
    return cancel;
  }, [loadCatalog, cancel]);

  function refresh() {
    void loadCatalog();
    void syncs.load();
  }

  // Focus the first appended row, or the rule that replaced an inline list button.
  useEffect(() => {
    const pending = keyboardPage.current;
    if (!pending) return;
    const { section, tab, button, target } = pending;
    if (tab === activeTab && catalog[section] === "loading") return;
    keyboardPage.current = null;
    if (tab !== activeTab || catalog[section] !== "idle" || loading) return;
    if (document.activeElement === button || (!button.isConnected && document.activeElement === document.body)) {
      target()?.focus();
    }
  }, [activeTab, catalog, loading]);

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
      disabled={exportingId !== null || (kind === "audience_id" ? !currentGroups : !currentCatalog)}
      aria-label={`Export ${name} as CSV`}
      onClick={() => {
        if (exportingId !== null || !currentCatalog) return;
        if (kind === "list_id") {
          if (!currentCatalog.listsUnavailable) void exportCsv(kind, id);
        } else if (currentGroups) setGroupExport({ id, name, workspaceId: activeWorkspaceId, epoch: getOidcSessionEpoch(), snapshot: currentGroups });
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

  // An explicit empty sync result supersedes the catalog. A failed sync
  // request can fall back to the catalog only after every group page arrived.
  const deliveryNames = currentCatalog ? groups.names : null;
  const outbox = syncs.loading ? null : syncs.error ? currentCatalog?.cohort_outbox : syncs.data?.outbox;
  const lists = data?.lists ?? [];
  const listRows = catalog.retainedLists ?? lists;
  const listActions = currentCatalog && !currentCatalog.listsUnavailable;
  const groupNames = groups.names;
  const listNames = catalogLabels(lists, list => list.list_id);
  const rowLabels = catalog.retainedLists ? catalogLabels(listRows, list => list.list_id) : listNames;
  const groupLabel = (group: AudienceRecord) => groupNames.get(group.audience_id) ?? group.name;
  const state = loading && !data ? "loading" : error && !data ? "failed" : "ready";
  const describeGroup = (group: AudienceRecord) => {
    if (!canLoadListName(group, listNames, !!data?.lists_next_cursor)) return groupDescription(group, lists, listNames);
    const busy = catalog.lists === "loading";
    const failed = catalog.lists === "failed";
    const action = busy ? "Loading more lists…" : failed ? "Try again" : "Load more lists";
    return (
      <>
        {failed ? "Could not load lists. " : "List not loaded. "}
        <button type="button" className="min-h-6 cursor-pointer font-medium text-ds-foreground underline underline-offset-2"
          aria-label={`${action} for ${groupLabel(group)}`} disabled={loading || !!error} aria-busy={busy} aria-disabled={busy || loading || !!error}
          onClick={event => {
            if (busy || loading) return;
            const button = event.currentTarget;
            const summary = button.parentElement;
            if (event.detail === 0) keyboardPage.current = {
              section: "lists", tab: activeTab, button, target: () => button.isConnected ? button : summary,
            };
            void more("lists");
          }}>
          {action}
        </button>
      </>
    );
  };

  const loadMore = (section: "audiences" | "lists") => {
    const label = section === "audiences" ? "groups" : "lists";
    const busy = catalog[section] === "loading";
    const count = data?.[section].length;
    const hasMore = data?.[`${section}_next_cursor`];
    return (
      <>
        <div role="status" className="sr-only">
          {busy ? `Loading more ${label}…` : count ? `${formatCount(count)} ${label} shown.` : ""}
        </div>
        {hasMore && (
          <div className="mt-4 flex flex-col items-center gap-2">
            <ErrorAlert message={catalog[section] === "failed" ? `Could not load more ${label}. Try again.` : null} />
            <Button type="button" variant="secondary" className="w-full sm:w-auto"
              disabled={loading || !!error} aria-busy={busy} aria-disabled={busy || loading || !!error}
              onClick={event => {
                if (busy || loading) return;
                const button = event.currentTarget;
                const panel = button.closest('[role="tabpanel"]');
                if (event.detail === 0 && panel) keyboardPage.current = {
                  section, tab: activeTab, button,
                  target: () => {
                    const names = panel.querySelectorAll<HTMLElement>("[data-catalog-name]");
                    return names[count ?? 0] ?? (button.isConnected ? button : names[names.length - 1]);
                  },
                };
                void more(section);
              }}>
              {busy ? `Loading more ${label}…` : `Load more ${label}`}
            </Button>
          </div>
        )}
      </>
    );
  };

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      {(activeTab !== "lists" || (error && !data?.listsUnavailable)) && activeTab !== "outbox" && !(activeTab === "journeys" && data?.journeysUnavailable) && (
        <PageActions><MoreActions onRefresh={refresh} refreshing={loading || syncs.loading} /></PageActions>
      )}
      <TabsList variant="page">
        <TabsTrigger value="audiences" count={data?.audiences_next_cursor ? `${data.audiences.length}+` : data?.audiences.length}>Groups</TabsTrigger>
        <TabsTrigger value="lists" count={data?.listsUnavailable ? undefined : data?.lists_next_cursor ? `${data.lists.length}+` : data?.lists.length}>Lists</TabsTrigger>
        <TabsTrigger value="journeys" count={data?.journeysUnavailable ? undefined : data?.journeys.length}>Journeys</TabsTrigger>
        <TabsTrigger value="outbox" count={syncCount}>Syncs</TabsTrigger>
      </TabsList>
      <ErrorAlert message={exportError ?? (data || activeTab === "outbox" ? error : null)} />

      {saved && <Toast tone="ok" title="Group rule saved." onDismiss={() => setSaved(false)} />}
      {groupExport && access.canWrite && groupExport.workspaceId === activeWorkspaceId &&
        groupExport.epoch === getOidcSessionEpoch() && (
        <ConfirmDialog key={groupExport.id} open title="Export saved membership?"
          description={`The CSV uses saved membership for “${groupExport.name}”. It may include people who no longer qualify or omit new matches. Membership can change during download.`}
          confirmLabel="Download CSV"
          blocked={!exportCurrent}
          blockedLabel="The group list changed or is refreshing. Cancel and check the group again before exporting."
          onClose={() => setGroupExport((current) => current === groupExport ? null : current)}
          onConfirm={async () => {
            if (!exportCurrent || groupExport.epoch !== getOidcSessionEpoch()) {
              setGroupExport(null);
              return;
            }
            await exportCsv("audience_id", groupExport.id);
          }} />
      )}
      {editing && access.canWrite && editing.group.workspaceId === activeWorkspaceId && editing.epoch === getOidcSessionEpoch() && (
        <GroupEditDialog original={editing.group} label={editing.label}
          onClose={() => setEditing(null)}
          onReload={() => { setEditing(null); refresh(); }}
          onSaved={() => { setEditing(null); setSaved(true); refresh(); }} />
      )}
      <TabsContent value="audiences" className="m-0 [--aui-table-actions-width:11rem] md:[&_tbody_tr]:h-[60px]">
        <DataTable<AudienceRecord>
          label="Groups"
          rows={data?.audiences ?? []}
          state={state}
          loadingRows={4}
          message={error ?? undefined}
          onRetry={refresh}
          rowId={(group) => group.audience_id}
          columns={[
            { id: "name", label: "Group", width: "32%", phone: "primary", cell: (group) => (
              <>
                <span data-catalog-name tabIndex={-1} className="font-medium">{groupLabel(group)}</span>
                <span tabIndex={-1} className="block text-[13px] leading-[18px] font-normal text-ds-muted">{describeGroup(group)}</span>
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
            const editable = data?.listsUnavailable ? null : editableGroup(group, activeWorkspaceId, lists);
            return (
              <div className="flex flex-wrap gap-2">
                {editable && <WriteButton canWrite={access.canWrite} size="sm" variant="secondary" aria-label={`Edit ${groupLabel(group)}`}
                  disabled={!currentGroups} onClick={() => { setSaved(false); setEditing({ group: editable, label: groupLabel(group), epoch: getOidcSessionEpoch() }); }}>Edit</WriteButton>}
                {exportButton("audience_id", target, groupLabel(group))}
              </div>
            );
          }} : {})}
        />
        {loadMore("audiences")}
      </TabsContent>

      <TabsContent value="lists" className="m-0">
        {catalog.retainedLists && (
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <p role="status" className="text-sm text-ds-muted">
              {loading ? "Refreshing lists…" : "Could not refresh lists. Previously loaded lists are read-only."}
            </p>
            <Button size="sm" variant="secondary" disabled={loading} onClick={refresh}>Try again</Button>
          </div>
        )}
        <DataTable<StaticListRecord>
          label="Lists"
          rows={listRows}
          state={data?.listsUnavailable && !catalog.retainedLists ? (loading ? "loading" : "failed") : state}
          loadingRows={3}
          message={data?.listsUnavailable ? "Could not load lists. Try again." : error ?? undefined}
          onRetry={refresh}
          rowId={(list) => list.list_id}
          columns={[
            { id: "name", label: "List", phone: "primary", cell: (list) => (
              <span data-catalog-name tabIndex={-1}>{rowLabels.get(list.list_id) ?? list.name}</span>
            ) },
            { id: "purpose", label: "What it is for", phone: "secondary", cell: (list) => list.description || "—" },
            { id: "people", label: "People", phone: "secondary", align: "right", cell: () => "—" },
            { id: "updated", label: "Updated", phone: "value", align: "right", cell: (list) => formatCalendarDate(list.updated_at, false) },
          ]}
          {...(access.canWrite && listActions ? { rowActions: (list) => exportButton("list_id", list.list_id, listNames.get(list.list_id) ?? list.name) } : {})}
        />
        {!data?.listsUnavailable && loadMore("lists")}
      </TabsContent>

      <TabsContent value="journeys" className="grid min-w-0 gap-5">
        {data?.journeysUnavailable ? (
          <EmptyState
            role="alert"
            icon={<TriangleAlert aria-hidden="true" />}
            title="Could not load journeys"
            description={data.listsUnavailable ? "Groups are available." : "Groups and lists are available."}
            {...(!loading ? { primaryLabel: "Try again", onPrimary: refresh } : {})}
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
            onRetry={refresh}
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
        {syncs.error && !outbox && !loading && !data?.journeysUnavailable && (
          <ErrorAlert message="Could not load delivery totals. Refresh to try again." />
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
                { id: "group", label: "Group", phone: "secondary", cell: (row) => deliveryNames?.get(row.audience_id) ?? "Unknown group" },
                { id: "status", label: "Status", phone: "state", cell: (row) => <StatusPill status={row.status} label={row.status === "delivered" ? "Accepted" : undefined} /> },
                { id: "attempts", label: "Tries", align: "right", cell: (row) => formatCount(row.attempts) },
                { id: "error", label: "Last error", phone: "extra", cell: (row) => <span className="break-words">{row.last_error ?? "—"}</span> },
              ]}
            />
          </>
        )}
      </TabsContent>

      <TabsContent value="outbox" className="m-0 space-y-5">
        <CohortSyncsPanel key={`${activeWorkspaceId}:${getOidcSessionEpoch()}`} syncsState={syncs}
          groups={{ ...groups, status: error ? "failed" : loading || !data ? "loading" : "ready",
            refresh: loadCatalog, page: catalog.audiences,
            loadMore: data?.audiences_next_cursor ? () => void more("audiences") : undefined }}
          onOpenGroups={() => setActiveTab("audiences")} />
      </TabsContent>
    </Tabs>
  );
}
