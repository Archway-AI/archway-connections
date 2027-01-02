"use client";

import { Suspense, useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Users } from "lucide-react";
import { PageActions } from "@archwayai/ui/frame";
import { InventoryControls } from "../../components/InventoryControls.tsx";
import { MoreActions } from "../../components/MoreActions.tsx";
import {
  Badge,
  Button,
  DataTable,
  EmptyState,
  Disclosure,
  Input,
  SidePanel,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import {
  eventLabel,
  formatCount,
  formatCurrencyMinor,
  formatCalendarDate,
  formatTimestamp,
  profileDisplayName,
} from "../../lib/format.ts";
import { useStudioWriteAccess } from "../../lib/cdp-write-client.ts";
import { ErrorAlert, ReadOnlyBanner, WriteButton } from "../audiences/write-ui.tsx";
import { ImportCsvDialog } from "./ImportCsvDialog.tsx";
import type {
  IdrConflict,
  IdrResponse,
  ProfileDetailResponse,
  ProfilesListResponse,
  ProfileSummary,
} from "../../lib/types.ts";

const PAGE_LIMIT = 7;

type ProfileFilters = { readonly email: string; readonly customerId: string };
const EMPTY_FILTERS: ProfileFilters = { email: "", customerId: "" };

function contactEmail(profile: ProfileSummary | null): string | null {
  const email = profile?.attributes["email"];
  return typeof email === "string" && email.trim() ? email : null;
}

function personName(profile: ProfileSummary): string {
  return profileDisplayName(profile, contactEmail(profile) ?? "Unnamed person");
}

function knownBy(count: number | undefined, unknown = "—"): string {
  return typeof count !== "number" || !Number.isFinite(count) ? unknown : `${formatCount(count)} ${count === 1 ? "way" : "ways"}`;
}

function updatedDate(iso: string): string {
  const date = new Date(iso);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return `Today, ${formatTimestamp(iso)}`;
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return formatCalendarDate(iso, date.getFullYear() !== today.getFullYear());
}

const peopleColumns = [
  { id: "person", label: "Person", width: "58%", phone: "primary", cell: (row: ProfileSummary) => {
    const name = personName(row);
    const email = contactEmail(row);
    return <span className="flex min-w-0 items-center gap-2.5">
      <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-ds-subtle text-[11px] font-semibold text-ds-muted">
        {name === "Unnamed person" ? "?" : name.split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase()).join("")}
      </span>
      <span className="min-w-0">
        <span className="block truncate" title={name}>{name}</span>
        {email && email !== name && <span className="block truncate text-[13px] font-normal text-ds-muted" title={email}>{email}</span>}
        {row.suppressed && <Badge tone="warn">Contact blocked</Badge>}
      </span>
    </span>;
  } },
  { id: "known", label: "Known by", width: "14%", phone: "secondary", cell: (row: ProfileSummary) => knownBy(row.identity_count) },
  { id: "groups", label: "In groups", width: "11%", phone: "extra", cell: (row: ProfileSummary) =>
    formatCount(Object.values(row.audiences).filter((member) => member === true).length) },
  { id: "updated", label: "Updated", phone: "value", align: "right", cell: (row: ProfileSummary) =>
    updatedDate(row.updated_at) },
] satisfies React.ComponentProps<typeof DataTable<ProfileSummary>>["columns"];

function conflictReason(reason: string): string {
  switch (reason) {
    case "cardinality_cap": return "Identity limit reached";
    case "strict_auth_collision": return "Account sign-ins do not match";
    case "denylisted_identifier": return "Identifier is excluded";
    default: return "The match was refused";
  }
}

function ProfilesInner() {
  const searchParams = useSearchParams();
  const initialSearch = searchParams.get("search") ?? "";

  const { fetchJson, activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const [importOpen, setImportOpen] = useState(false);
  const [activeTab, setActiveTab] = useState("directory");
  const [searchInput, setSearchInput] = useState(initialSearch);
  const [appliedSearch, setAppliedSearch] = useState(initialSearch);
  const [offset, setOffset] = useState(0);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [filterDraft, setFilterDraft] = useState(EMPTY_FILTERS);

  // Import completion can arrive after the user has already changed the query.
  const [listRevision, refreshList] = useReducer((n: number) => n + 1, 0);
  const [listData, setListData] = useState<ProfilesListResponse | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProfileDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailRead = useRef<AbortController | null>(null);

  const [idrData, setIdrData] = useState<IdrResponse | null>(null);
  const [idrLoading, setIdrLoading] = useState(false);
  const [idrError, setIdrError] = useState<string | null>(null);

  const loadProfiles = useCallback(async (signal?: AbortSignal, pageOffset = 0) => {
    setListLoading(true);
    setListError(null);
    try {
      const params = new URLSearchParams({ limit: String(PAGE_LIMIT), offset: String(pageOffset) });
      if (appliedSearch.trim()) params.set("search", appliedSearch.trim());
      if (filters.email.trim()) params.set("email", filters.email.trim());
      if (filters.customerId.trim()) params.set("customer_id", filters.customerId.trim());
      const data = await fetchJson<ProfilesListResponse>(`/api/studio/profiles?${params}`, signal);
      if (!signal?.aborted) {
        setListData((previous) => pageOffset && previous
          ? { ...data, profiles: [...previous.profiles, ...data.profiles] }
          : data);
        setOffset(pageOffset);
      }
    } catch (err) {
      if (!signal?.aborted) setListError(err instanceof Error ? err.message : "Could not load profiles.");
    } finally {
      if (!signal?.aborted) setListLoading(false);
    }
  }, [fetchJson, appliedSearch, filters]);

  const listRead = useRef<AbortController | null>(null);
  const readPage = useCallback((pageOffset: number) => {
    listRead.current?.abort();
    const controller = new AbortController();
    listRead.current = controller;
    void loadProfiles(controller.signal, pageOffset);
  }, [loadProfiles]);

  const closeDetail = useCallback(() => {
    detailRead.current?.abort();
    setSelectedProfileId(null);
    setDetail(null);
  }, []);

  const showPeople = useCallback(() => {
    setActiveTab("directory");
    setSearchInput(initialSearch);
    setAppliedSearch(initialSearch);
    setFilters(EMPTY_FILTERS);
    setFilterDraft(EMPTY_FILTERS);
    closeDetail();
  }, [initialSearch, closeDetail]);

  useLayoutEffect(showPeople, [showPeople]);

  useEffect(() => {
    function repeatSearch() {
      showPeople();
      if (listError) refreshList();
    }
    window.addEventListener("studio-repeat-profile-search", repeatSearch);
    return () => window.removeEventListener("studio-repeat-profile-search", repeatSearch);
  }, [showPeople, listError]);

  useLayoutEffect(() => {
    closeDetail();
    setListData(null);
    readPage(0);
    return () => {
      listRead.current?.abort();
      detailRead.current?.abort();
    };
  }, [readPage, closeDetail, listRevision]);

  const loadDetail = useCallback(
    async (profileId: string) => {
      detailRead.current?.abort();
      const controller = new AbortController();
      detailRead.current = controller;
      setSelectedProfileId(profileId);
      setDetail(null);
      setDetailLoading(true);
      setDetailError(null);
      try {
        const data = await fetchJson<ProfileDetailResponse>(
          `/api/studio/profiles/${encodeURIComponent(profileId)}`, controller.signal,
        );
        if (!controller.signal.aborted) setDetail(data);
      } catch (err) {
        if (!controller.signal.aborted) setDetailError(err instanceof Error ? err.message : "Could not load this person.");
      } finally {
        if (!controller.signal.aborted) setDetailLoading(false);
      }
    },
    [fetchJson],
  );

  const loadIdr = useCallback(async () => {
    setIdrLoading(true);
    setIdrError(null);
    try {
      const data = await fetchJson<IdrResponse>("/api/studio/idr");
      setIdrData(data);
    } catch (err) {
      setIdrError(err instanceof Error ? err.message : "Failed to load identity resolution policy.");
    } finally {
      setIdrLoading(false);
    }
  }, [fetchJson]);

  useEffect(() => {
    void loadIdr();
  }, [loadIdr]);

  const cdpDisabled = listData?.cdpDisabled === true || idrData?.cdpDisabled === true;
  const profiles = listData?.profiles ?? [];
  const hasNextPage = listData?.count === PAGE_LIMIT;
  const selected = profiles.find((profile) => profile.profile_id === selectedProfileId);
  const searching = Boolean(appliedSearch || filters.email || filters.customerId);

  const peopleCount = listError ? "—" : searching ? undefined
    : listLoading || hasNextPage ? "…" : formatCount(profiles.length);

  if (cdpDisabled) {
    return (
      <EmptyState
        icon={<Users aria-hidden="true" />}
        title="Profiles are turned off"
        description="Connections still routes events. Ask your workspace administrator to turn on people features to use profiles."
      />
    );
  }

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      <PageActions>
        <MoreActions onRefresh={() => {
          if (activeTab === "directory") readPage(0);
          else void loadIdr();
        }} refreshing={activeTab === "directory" ? listLoading : idrLoading} />
        <WriteButton canWrite={access.canWrite} variant="primary" size="sm" onClick={() => setImportOpen(true)}>
          Import CSV
        </WriteButton>
      </PageActions>
      <TabsList variant="page" className="min-w-0 flex-wrap">
        <TabsTrigger value="directory" aria-label="People"
          count={peopleCount}>
          People
        </TabsTrigger>
        <TabsTrigger value="idr" aria-label="May be the same person"
          count={idrLoading ? "…" : idrError || !idrData ? "—" : formatCount(idrData.conflicts.length)}>
          May be the same person
        </TabsTrigger>
      </TabsList>
      <ReadOnlyBanner access={access} />
      <ErrorAlert message={access.error} />
      {importOpen && (
        <ImportCsvDialog workspaceId={activeWorkspaceId} onClose={() => setImportOpen(false)}
          onImported={refreshList} />
      )}
      <TabsContent value="directory" className="m-0 space-y-5">
        <InventoryControls
          label="Search profiles"
          placeholder="Search people" title="Email, customer number, external ID, profile ID or name"
          query={searchInput}
          onSearch={(value) => {
            setSearchInput(value);
            if (!value) setAppliedSearch("");
          }}
          onSubmit={() => {
            if (appliedSearch === searchInput) readPage(0);
            else setAppliedSearch(searchInput);
          }}
          filterTitle="Filter people"
          onClearFilters={() => { setFilters(EMPTY_FILTERS); setFilterDraft(EMPTY_FILTERS); }}
          filters={
            <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); setFilters(filterDraft); }}>
              <label className="grid gap-1">Email
                <Input type="email" value={filterDraft.email}
                  onChange={(event) => setFilterDraft({ ...filterDraft, email: event.target.value })} />
              </label>
              <label className="grid gap-1">Customer number
                <Input value={filterDraft.customerId}
                  onChange={(event) => setFilterDraft({ ...filterDraft, customerId: event.target.value })} />
              </label>
              <Button variant="secondary" size="sm" type="submit">Apply filters</Button>
            </form>
          }
        />
        <div className="overflow-hidden rounded-ds-md border border-ds-line [&_[data-slot=table-open]]:max-w-full [&>[data-slot=data-table]]:border-0! [&>[data-slot=data-table]]:rounded-none!">
        <DataTable<ProfileSummary>
          label="People" rows={profiles} rowId={(row) => row.profile_id} rowLabel={personName}
          onOpen={(row) => void loadDetail(row.profile_id)} currentId={selectedProfileId ?? undefined}
          keyboardNavigation
          columns={selectedProfileId ? peopleColumns.slice(0, 2) : peopleColumns}
          state={listError && !profiles.length ? "failed" : listLoading && !profiles.length ? "loading" :
            profiles.length ? "ready" : searching ? "nothing" : "empty"}
          message={listError ?? (searching ? "No people match your search." : "People appear when events carry the information needed to identify them.")}
          onRetry={() => {
            if (listError) readPage(0);
            else { setSearchInput(""); setAppliedSearch(""); setFilters(EMPTY_FILTERS); setFilterDraft(EMPTY_FILTERS); }
          }}
        />
        {listError && profiles.length > 0 && (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
            {listError}<Button variant="secondary" size="sm" onClick={() => readPage(0)}>Try again</Button>
          </div>
        )}
        {profiles.length > 0 && (
          <div className="flex items-center justify-between min-h-12 gap-3 border-t border-ds-line px-4 py-2 text-[13px] text-ds-muted">
            <span>{formatCount(profiles.length)} {profiles.length === 1 ? "person" : "people"}</span>
            {hasNextPage && (
              <Button variant="secondary" size="sm" disabled={listLoading} onClick={() => readPage(offset + PAGE_LIMIT)}>
                {listLoading ? "Loading…" : "Show more"}
              </Button>
            )}
          </div>
        )}
        </div>
        {selectedProfileId && (
          <SidePanel title={selected ? personName(selected) : "Person"} recordKey={selectedProfileId}
            onClose={closeDetail}
            footer={<Link href={`/profiles/${encodeURIComponent(selectedProfileId)}`}
              className="inline-flex w-fit rounded-ds-sm bg-ds-brand px-3 py-2 text-[13px] font-medium text-ds-on-brand focus-visible:outline-2 focus-visible:outline-offset-2">
              Open full profile
            </Link>}>
            {detailError && (
              <div role="alert" className="grid gap-2 text-sm">
                <p>{detailError}</p>
                <Button variant="secondary" size="sm" onClick={() => void loadDetail(selectedProfileId)}>Try again</Button>
              </div>
            )}
            {detail?.suppressed && <p role="status" className="text-sm text-ds-warning">Contact blocked</p>}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-3 px-4 py-2 text-[13px] leading-[18px]">
              <dt className="text-ds-muted">Email</dt>
              <dd className="break-all text-right">{detail?.endpoints.find((endpoint) => endpoint.channel === "email")?.address_or_token ?? contactEmail(selected ?? null) ?? "Not known"}</dd>
              <dt className="text-ds-muted">Known as</dt>
              <dd className="text-right">{knownBy(detail?.identities.length ?? selected?.identity_count, "Not known")}</dd>
              <dt className="text-ds-muted">Last seen</dt>
              <dd className="text-right">{detail?.recent_events[0] ? formatTimestamp(detail.recent_events[0].effective_at) : "Not known"}</dd>
            </dl>
            <div className="overflow-hidden rounded-ds-md border border-ds-line [&_td]:h-12 [&_td]:px-4 [&_th]:px-4">
              {detailLoading ? <p role="status">Loading recent events…</p> : detail && (
                <table aria-label="Recent events" className="w-full table-fixed text-left text-sm">
                  <thead className="border-b border-ds-line text-xs text-ds-dim">
                    <tr><th scope="col" className="h-9 font-normal">Event</th><th scope="col" className="w-[42%] font-normal">When</th></tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line">
                    {detail.recent_events.map(event => {
                      const order = event.properties?.["order_id"];
                      return (
                        <tr key={event.event_id}>
                          <td className="break-words py-2">
                            {eventLabel(event.event_name)}
                            {(typeof order === "string" || typeof order === "number") && `, order ${order}`}
                          </td>
                          <td>{formatTimestamp(event.effective_at)}</td>
                        </tr>
                      );
                    })}
                    {!detail.recent_events.length && <tr><td colSpan={2}>No recent events.</td></tr>}
                  </tbody>
                </table>
              )}
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-3 px-4 py-2 text-[13px] leading-[18px]">
              <dt className="text-ds-muted">Last order</dt>
              <dd className="text-right">{detail?.orders[0] ? formatCurrencyMinor(detail.orders[0].total_minor, detail.orders[0].currency) : "Not known"}</dd>
              <dt className="text-ds-muted">Groups</dt>
              <dd className="text-right text-sm">{detail ? formatCount(Object.values(detail.audiences).filter((member) => member === true).length) : "Not known"}</dd>
              <dt className="text-ds-muted">Profiles joined</dt>
              <dd className="text-right text-sm">{detail ? formatCount(detail.merges.length) : "Not known"}</dd>
            </dl>
          </SidePanel>
        )}
      </TabsContent>

      <TabsContent value="idr" className="m-0 overflow-hidden rounded-ds-md border border-ds-line [&>[data-slot=data-table]]:border-0! [&>[data-slot=data-table]]:rounded-none! [&>details]:p-3">
        <div className="flex items-center justify-between gap-2 border-b border-ds-line px-4 py-3">
          <h2 className="font-medium">Why profiles stayed separate</h2>
          <Link className="rounded-ds-sm border border-ds-line px-3 py-1.5 text-[13px] font-medium" href="/settings?section=matching">Open policy</Link>
        </div>
        <DataTable<IdrConflict> label="Refused matches" rows={idrData?.conflicts ?? []}
          rowId={(conflict) => conflict.conflict_id}
          state={idrError ? "failed" : idrLoading ? "loading" : idrData?.conflicts?.length ? "ready" : "empty"}
          onRetry={loadIdr} message={idrError ?? "No refused matches recorded."}
          columns={[
            { id: "reason", width: "52%", label: "Reason", phone: "primary", cell: (row) => conflictReason(row.reason) },
            { id: "identity", label: "Identity type", phone: "secondary", cell: (row) => {
              if (row.id_type === "instance_id") return "Device or browser";
              if (row.id_type === "email_hash") return "Email";
              if (row.id_type === "phone_hash") return "Phone";
              if (row.id_type === "customer_id") return "Customer number";
              return eventLabel(row.id_type);
            } },
            { id: "reported", label: "Reported identifier", phone: "state", cell: (row) => row.id_value_hash ? <span className="tracking-wide">··· {row.id_value_hash.slice(-4)}</span> : "—" },
            { id: "time", label: "Detected", phone: "value", cell: (row) => formatTimestamp(row.created_at) },
          ]} />
        {Boolean(idrData?.conflicts?.length) && <Disclosure summary="For developers">
          <ul className="grid gap-2">
            {idrData?.conflicts?.map((conflict) => <li key={conflict.conflict_id}>
              {conflict.graph_type} · {conflict.reason} · {conflict.id_type} · {conflict.id_value_hash.slice(0, 16)}…
            </li>)}
          </ul>
        </Disclosure>}
      </TabsContent>
    </Tabs>
  );
}

export default function ProfilesPage() {
  return (
    <Suspense
      fallback={<DataTable<ProfileSummary> label="Loading people" state="loading" rows={[]}
        rowId={(row) => row.profile_id} columns={peopleColumns} />}
    >
      <ProfilesInner />
    </Suspense>
  );
}
