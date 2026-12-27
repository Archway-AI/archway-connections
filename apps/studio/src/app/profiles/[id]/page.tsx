"use client";

import { LoadingList } from "../../../components/LoadingList.tsx";
import Link from "next/link";
import { MoreActions } from "../../../components/MoreActions.tsx";
import { Activity, ChevronLeft, Lock, Mail, MessageSquare, Repeat, Search, ShoppingBag, Star, Store, AlertTriangle } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useParams, useRouter } from "next/navigation";
import { PageActions } from "@archwayai/ui/frame";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DataTable,
  type DataTableColumn,
  Disclosure,
  EmptyState,
  MetricStrip,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import { useStudio } from "../../../components/StudioProvider.tsx";
import { StudioApiError } from "../../../lib/studio-client.ts";
import {
  eventLabel,
  formatCalendarDate,
  formatCurrencyMinor,
  formatRelativeTime,
  formatTimestamp,
} from "../../../lib/format.ts";
import type { AudiencesResponse, ProfileDetailResponse } from "../../../lib/types.ts";
import type {
  ObjectRecord,
  ObjectRecordsResponse,
  ObjectTypeRecord,
  ObjectTypesResponse,
} from "../../../lib/cdp-types.ts";
import { errorText, useStudioWriteAccess } from "../../../lib/cdp-write-client.ts";
import { describeJson, ErrorAlert, ReadOnlyBanner } from "../../audiences/write-ui.tsx";
import { KlaviyoSubscriptions } from "../KlaviyoSubscriptions.tsx";
import { ProfileControls, profileMergeReasonLabel } from "../ProfileControls.tsx";

interface LinkedRecords {
  readonly type: ObjectTypeRecord;
  readonly records: readonly ObjectRecord[];
}

const parent = { label: "Profiles", href: "/profiles" };
const tabs = [
  { value: "events", label: "Events" },
  { value: "traits", label: "Traits" },
  { value: "groups", label: "Groups" },
  { value: "consent", label: "Consent" },
  { value: "identities", label: "Known as" },
] as const;

function labelKey(key: string) {
  const text = key.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function ProfileEvent({ name }: { readonly name: string }) {
  const Icon = /ticket/.test(name) ? MessageSquare : /order|purchase/.test(name) ? ShoppingBag :
    /email/.test(name) ? Mail : /review/.test(name) ? Star : /view/.test(name) ? Store :
    /subscription|box/.test(name) ? Repeat : Activity;
  return <span className="flex items-center gap-3 font-medium">
    <span className="grid size-7 shrink-0 place-items-center rounded-ds-sm bg-ds-subtle">
      <Icon aria-hidden className="size-3.5" />
    </span>
    {labelKey(name)}
  </span>;
}

const eventColumns: DataTableColumn<ProfileDetailResponse["recent_events"][number]>[] = [
  { id: "event", label: "Event", phone: "primary", cell: (event) => <ProfileEvent name={event.event_name} /> },
  { id: "detail", label: "Detail", phone: "secondary", cell: (event) => {
    const order = event.properties?.["order_id"];
    if (typeof order === "string" || typeof order === "number") return `Order ${order}`;
    const title = event.properties?.["title"] ?? event.properties?.["product_name"];
    return typeof title === "string" ? title : "—";
  } },
  { id: "when", label: "When", phone: "value", align: "right", cell: (event) => {
    const date = new Date(event.effective_at);
    return date.toDateString() === new Date().toDateString()
      ? "Today, " + formatTimestamp(event.effective_at)
      : formatCalendarDate(event.effective_at).replace(/\s\d{4}$/, "");
  } },
];

function ProfileTabs({ value, onChange, groupCount, children }: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly groupCount?: number | undefined;
  readonly children: ReactNode;
}) {
  return (
    <Tabs value={value} onValueChange={onChange}>
      <TabsList variant="page" aria-label="Profile views">
        {tabs.map((tab) => (
          <TabsTrigger key={tab.value} value={tab.value} count={tab.value === "groups" ? groupCount : undefined}>
            {tab.label}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value={value} className="grid min-w-0 gap-4 mt-4">{children}</TabsContent>
    </Tabs>
  );
}

function GroupMemberships({ ids, compact }: { readonly ids: readonly string[]; readonly compact?: boolean }) {
  const { fetchJson } = useStudio();
  const [names, setNames] = useState<ReadonlyMap<string, string> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const hasGroups = ids.length > 0;
  useEffect(() => {
    if (!hasGroups) return;
    const controller = new AbortController();
    setError(null);
    void fetchJson<AudiencesResponse>("/api/studio/audiences", controller.signal)
      .then((data) => { if (!controller.signal.aborted) setNames(new Map(data.audiences.map((group) => [group.audience_id, group.name]))); })
      .catch(() => { if (!controller.signal.aborted) setError("Could not load group names."); });
    return () => controller.abort();
  }, [fetchJson, hasGroups, revision]);

  return (
    <Card>
      <CardHeader><CardTitle>Groups</CardTitle></CardHeader>
      <ul className="py-2 text-[13px] text-ds-muted">
        {!hasGroups && <li className="p-4">This person is not in any groups.</li>}
        {hasGroups && !names && !error && <li className="p-4" role="status">Loading groups…</li>}
        {(names || error) && ids.map((id) => (
          <li className="flex justify-between gap-3 px-4 py-1.5 leading-[18px]" key={id}>
            <span className="break-words text-ds-muted">{names?.get(id) ?? "Unknown group"}</span>
            <span className="text-ds-foreground">Member</span>
          </li>
        ))}
      </ul>
      {error && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        {error}<Button size="sm" onClick={() => setRevision((value) => value + 1)}>Try again</Button>
      </div>}
      {hasGroups && !compact && <Disclosure summary="For developers"><ul className="break-all">
        {ids.map((id) => <li key={id}>{id}</li>)}
      </ul></Disclosure>}
    </Card>
  );
}

function ProfileRecord({ profileId }: { readonly profileId: string }) {
  const router = useRouter();
  const { fetchJson, activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const [detail, setDetail] = useState<ProfileDetailResponse | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [linked, setLinked] = useState<readonly LinkedRecords[]>([]);
  const [linkedError, setLinkedError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<{ kind: "missing" } | { kind: "failed"; message: string } | null>(null);
  const [revision, setRevision] = useState(0);
  const [activeTab, setActiveTab] = useState("events");
  const refresh = () => setRevision((current) => current + 1);

  const load = useCallback(async (signal: AbortSignal) => {
    if (!profileId) return;
    setLoading(true);
    setFailure(null);
    setLinkedError(null);
    try {
      const data = await fetchJson<ProfileDetailResponse>(`/api/studio/profiles/${encodeURIComponent(profileId)}`, signal);
      if (signal.aborted) return;
      const requested = data.profile_id?.toLowerCase() === profileId.toLowerCase();
      setDetail(requested ? data : null);
      if (!requested) {
        setFailure({ kind: "failed", message: "Connections received a different profile." });
        return;
      }
      try {
        const types = await fetchJson<ObjectTypesResponse>("/api/studio/objects", signal);
        const groups = await Promise.allSettled(types.types.map(async (type): Promise<LinkedRecords> => {
          const res = await fetchJson<ObjectRecordsResponse>(
            `/api/studio/objects/${encodeURIComponent(type.slug)}/records?profile_id=${encodeURIComponent(profileId)}&limit=25`,
            signal,
          );
          return { type, records: res.records };
        }));
        if (!signal.aborted) {
          setLinked(groups.flatMap((group) =>
            group.status === "fulfilled" && group.value.records.length ? [group.value] : []));
          if (groups.some((group) => group.status === "rejected")) setLinkedError("Could not load some linked records.");
        }
      } catch {
        if (!signal.aborted) {
          setLinked([]);
          setLinkedError("Could not load linked records.");
        }
      }
    } catch (err) {
      if (!signal.aborted) {
        setDetail(null);
        setLinked([]);
        setFailure(err instanceof StudioApiError && err.status === 404
          ? { kind: "missing" }
          : { kind: "failed", message: errorText(err, "Could not load profile.") });
      }
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [fetchJson, profileId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, revision]);

  const backLink = <Link href="/profiles" className="inline-flex items-center gap-1 text-[13px]! font-medium text-ds-muted! hover:underline">
    <ChevronLeft aria-hidden className="size-3.5" />Back to Profiles
  </Link>;
  if (!detail) {
    return (
      <div className="grid min-w-0 gap-4">
        <PageActions title="Profile" back={parent}>
          <Button variant="secondary" size="sm" disabled><Lock aria-hidden className="size-3" />Export data</Button>
          <Button variant="secondary" size="sm" disabled><Lock aria-hidden className="size-3" />Erase person</Button>
          {failure?.kind === "missing" && <MoreActions onRefresh={refresh} />}
        </PageActions>
        <ProfileTabs value={activeTab} onChange={setActiveTab}>
        {loading ? <LoadingList label="Profile" rows={4} /> : failure?.kind === "failed" ? (
          <EmptyState
            icon={<AlertTriangle />} title="Could not load profile"
            description={failure.message === "The request failed. Try again." ? "Try loading this profile again." : failure.message}
            role="alert"
          >
            <div className="mt-2 flex items-center gap-4">
              <Button variant="primary" size="sm" onClick={refresh}>Try again</Button>{backLink}
            </div>
          </EmptyState>
        ) : (
          <EmptyState icon={<Search />} title="Profile not found" description="The requested profile is unavailable.">
            <div className="mt-4">{backLink}</div>
          </EmptyState>
        )}
        </ProfileTabs>
      </div>
    );
  }

  const groupIds = Object.entries(detail.audiences).flatMap(([id, member]) => member === true ? [id] : []);
  const orders = detail.orders.filter((order) => typeof order.order_id === "string");
  const spent = new Map<string, number>();
  let missingCurrency = false;
  let missingAmount = false;
  for (const order of orders) {
    if (typeof order.currency !== "string" || !/^[a-z]{3}$/i.test(order.currency)) {
      missingCurrency = true;
    } else if (Number.isSafeInteger(order.total_minor)) {
      spent.set(order.currency.toUpperCase(), (spent.get(order.currency.toUpperCase()) ?? 0) + order.total_minor);
    } else {
      missingAmount = true;
    }
  }
  const traits = [...Object.entries(detail.attributes), ...Object.entries(detail.traits)];
  const events = detail.recent_events.filter((event) => typeof event.event_id === "string" && typeof event.event_name === "string");

  return (
    <div className="grid min-w-0 gap-5">
      <ErrorAlert message={access.error} />
      <ReadOnlyBanner canWrite={access.canWrite} loading={access.loading} />
      {detail.suppressed && <div><Badge tone="bad">All channels blocked</Badge></div>}
      <MetricStrip className={activeTab === "events" ? "grid-cols-2" : "grid-cols-2 lg:grid-cols-4"} label="Recent order activity" items={[
        { label: "Spent", value: [...spent].map(([code, amount]) => formatCurrencyMinor(amount, code)).join(", ") || null },
        { label: "Orders", value: orders.length },
        { label: "Last order", value: orders[0]?.created_at ? formatRelativeTime(orders[0].created_at) : null },
        { label: "Likely to buy again", value: null },
      ]} />
      {(orders.length >= 25 || missingAmount || missingCurrency) && <p className="-mt-3 text-xs text-ds-muted">
        {orders.length >= 25 && "Figures cover up to 25 recent orders."}
        {missingCurrency && " Spent excludes orders without a currency."}
        {missingAmount && " Spent excludes orders without a valid amount."}
      </p>}
      <ProfileTabs value={activeTab} onChange={setActiveTab} groupCount={groupIds.length}>
      <ProfileControls
        detail={detail}
        canWrite={access.canWrite}
        workspaceId={activeWorkspaceId}
        activeTab={activeTab}
        loading={loading}
        onRefresh={refresh}
        onChanged={refresh}
        onMerged={(id) => {
          if (id === detail.profile_id) refresh();
          else router.push(`/profiles/${encodeURIComponent(id)}`);
        }}
      />

      {activeTab === "events" && (
        <>
          <DataTable
            label="Recent events"
            rows={events}
            rowId={(event) => event.event_id}
            columns={eventColumns}
          />
          <Disclosure summary="For developers">
            <h3>Orders</h3>
            <DataTable
              label="Recent orders"
              rows={orders}
              rowId={(order) => order.order_id}
              columns={[
                { id: "order", label: "Order", phone: "primary", cell: (order) => order.order_id },
                { id: "total", label: "Total", phone: "value", cell: (order) =>
                  order.currency ? formatCurrencyMinor(order.total_minor, order.currency) : "—" },
                { id: "status", label: "Status", phone: "state", cell: (order) => order.status ? eventLabel(order.status) : "—" },
              ]}
            />
            <p>Profile ID {detail.profile_id}. Collection {detail.collection}.</p>
            <p>Created {formatTimestamp(detail.created_at)}. Updated {formatTimestamp(detail.updated_at)}.</p>
            <pre className="whitespace-pre-wrap break-all">{JSON.stringify(events, null, 2)}</pre>
          </Disclosure>
        </>
      )}

      {!loading && detail.klaviyo_subscription_test === true && detail.profile_id === profileId.toLowerCase() && (
        <KlaviyoSubscriptions key={`${activeWorkspaceId}:${detail.profile_id}`} profileId={detail.profile_id}
          canWrite={!access.loading && access.canWrite} />
      )}
      {activeTab === "traits" && (
        <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_min(40%,380px)] md:[&_tbody_tr]:h-12">
          <DataTable
            label="Traits and attributes"
            rows={traits.map(([key, value], index) => ({ key, value, index }))}
            rowId={(row) => String(row.index)}
            columns={[
              { id: "trait", label: "Trait", phone: "primary", cell: (row) => <>{labelKey(row.key)}
                {row.index >= Object.keys(detail.attributes).length && <div className="text-[13px] text-ds-muted">
                  {detail.trait_computed_at && Object.hasOwn(detail.trait_computed_at, row.key)
                    ? "Refreshed " + formatTimestamp(detail.trait_computed_at[row.key]) : "Refresh time unavailable"}
                </div>}</> },
              { id: "value", label: "Value", phone: "secondary", align: "right", cell: (row) => <span className="break-words">{
                typeof row.value === "string" && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(row.value) &&
                  Number.isFinite(Date.parse(row.value)) ? formatCalendarDate(row.value) : describeJson(row.value, 240)
              }</span> },
            ]}
          />
          <div className="grid min-w-0 gap-5">
            <Card>
              <CardHeader className="flex-row items-center justify-between">
                <CardTitle>Linked records</CardTitle>
                {linked.length > 0 && <button type="button" className="min-h-8 px-2 text-[13px] font-medium text-ds-muted hover:underline"
                  aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>{showAll ? "Less" : "All"}</button>}
              </CardHeader>
              <CardContent className="grid gap-3 text-[13px] leading-[18px] text-ds-foreground">
                <ErrorAlert message={linkedError} />
                {linkedError && <Button variant="secondary" size="sm" onClick={refresh} disabled={loading}>Try again</Button>}
                {loading ? <p role="status">Loading linked records…</p> :
                  !linked.length && !linkedError ? <p>No linked records yet.</p> : null}
                {linked.flatMap(({ type, records }) => records.map((record) => (
                  <div key={type.slug + record.record_id} className="grid gap-2 break-words">
                    <div className="flex justify-between gap-3">
                      <span className="text-ds-muted">{type.name}</span>
                      <span>{Object.entries(record.attributes).slice(0, 1).map(([key, value]) =>
                        labelKey(key) + ": " + describeJson(value, 120))}</span>
                    </div>
                    {showAll && Object.entries(record.attributes).slice(1).map(([key, value]) => (
                      <div className="flex justify-between gap-3" key={key}>
                        <span className="text-ds-muted">{labelKey(key)}</span>
                        <span>{typeof value === "boolean" ? value ? "Yes" : "No" : describeJson(value, 120)}</span>
                      </div>
                    ))}
                  </div>
                )))}
              </CardContent>
            </Card>
            <GroupMemberships ids={groupIds} compact />
            {(linked.length > 0 || groupIds.length > 0) && <Disclosure summary="For developers">
              <pre className="whitespace-pre-wrap break-all">{JSON.stringify({ linked, groupIds }, null, 2)}</pre>
            </Disclosure>}
          </div>
        </div>
      )}
      {activeTab === "groups" && <GroupMemberships ids={groupIds} />}
      {activeTab === "identities" && (
        <Card>
          <CardHeader><CardTitle>Merges</CardTitle></CardHeader>
          {detail.merges.length ? <ul className="divide-y divide-ds-line">
            {detail.merges.map(merge => <li key={merge.merge_id} className="flex justify-between gap-4 px-4 py-3 text-[13px]">
              <span className="text-ds-muted">Profile ending {merge.from_profile_id.slice(-4)} joined this person. {profileMergeReasonLabel(merge.reason)}</span>
              <time className="text-ds-muted" dateTime={merge.merged_at}>{formatCalendarDate(merge.merged_at)}</time>
            </li>)}
          </ul> : <p className="p-4 text-sm">No merges yet.</p>}
        </Card>
      )}
      </ProfileTabs>
    </div>
  );
}

export default function ProfileDetailPage() {
  const { id } = useParams<{ id: string }>();
  return <ProfileRecord key={id} profileId={id} />;
}
