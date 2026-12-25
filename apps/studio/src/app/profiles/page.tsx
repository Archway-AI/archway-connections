"use client";

import { Suspense, useCallback, useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  ChevronLeft,
  ChevronRight,
  GitMerge,
  RefreshCw,
  Search,
  Upload,
  ShieldCheck,
  Users,
  X,
} from "lucide-react";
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
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import { StatusPill } from "../../components/StatusPill.tsx";
import { useStudio } from "../../components/StudioProvider.tsx";
import {
  formatCount,
  formatCurrencyMinor,
  formatRelativeTime,
  formatTimestamp,
} from "../../lib/format.ts";
import { useStudioWriteAccess } from "../../lib/cdp-write-client.ts";
import { ReadOnlyBanner, WriteButton } from "../audiences/write-ui.tsx";
import { ImportCsvDialog } from "./ImportCsvDialog.tsx";
import type {
  IdrResponse,
  ProfileDetailResponse,
  ProfilesListResponse,
  ProfileSummary,
} from "../../lib/types.ts";

const PAGE_LIMIT = 25;

const ENDPOINT_CHANNEL_LABELS: Readonly<Record<string, string>> = {
  email: "Email",
  sms: "SMS",
  whatsapp: "WhatsApp",
  push_apns: "Push (APNs)",
  push_fcm: "Push (FCM)",
  push_web: "Web push",
  in_app_web: "In-app (web)",
  in_app_mobile: "In-app (mobile)",
};

function profileDisplayName(profile: ProfileSummary): string {
  const first =
    typeof profile.attributes["first_name"] === "string"
      ? profile.attributes["first_name"].trim()
      : "";
  const last =
    typeof profile.attributes["last_name"] === "string"
      ? profile.attributes["last_name"].trim()
      : "";
  const full = [first, last].filter(Boolean).join(" ").trim();
  if (full) return full;
  return `${profile.profile_id.slice(0, 8)}…${profile.profile_id.slice(-4)}`;
}

function flattenConsentState(
  state: Readonly<Record<string, unknown>>,
): ReadonlyArray<{ readonly channel: string; readonly purpose: string; readonly status: string }> {
  const rows: { readonly channel: string; readonly purpose: string; readonly status: string }[] = [];
  for (const [channel, value] of Object.entries(state)) {
    if (typeof value === "string") {
      rows.push({ channel, purpose: "default", status: value });
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      if (typeof rec["status"] === "string") {
        rows.push({
          channel,
          purpose: typeof rec["purpose"] === "string" ? rec["purpose"] : "default",
          status: rec["status"],
        });
      } else {
        for (const [purpose, subVal] of Object.entries(rec)) {
          if (typeof subVal === "string") {
            rows.push({ channel, purpose, status: subVal });
          } else if (subVal && typeof subVal === "object" && !Array.isArray(subVal)) {
            const subRec = subVal as Record<string, unknown>;
            if (typeof subRec["status"] === "string") {
              rows.push({ channel, purpose, status: subRec["status"] });
            }
          }
        }
      }
    }
  }
  return rows;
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

  const [listData, setListData] = useState<ProfilesListResponse | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProfileDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [idrData, setIdrData] = useState<IdrResponse | null>(null);
  const [idrLoading, setIdrLoading] = useState(false);
  const [idrError, setIdrError] = useState<string | null>(null);

  const loadProfiles = useCallback(async () => {
    setListLoading(true);
    setListError(null);
    try {
      const params = new URLSearchParams({
        limit: String(PAGE_LIMIT),
        offset: String(offset),
      });
      if (appliedSearch.trim()) params.set("search", appliedSearch.trim());
      const data = await fetchJson<ProfilesListResponse>(
        `/api/studio/profiles?${params.toString()}`,
      );
      setListData(data);
    } catch (err) {
      setListError(err instanceof Error ? err.message : "Failed to load profiles.");
    } finally {
      setListLoading(false);
    }
  }, [fetchJson, appliedSearch, offset]);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  const loadDetail = useCallback(
    async (profileId: string) => {
      setSelectedProfileId(profileId);
      setDetailLoading(true);
      setDetailError(null);
      try {
        const data = await fetchJson<ProfileDetailResponse>(
          `/api/studio/profiles/${encodeURIComponent(profileId)}`,
        );
        setDetail(data);
      } catch (err) {
        setDetail(null);
        setDetailError(err instanceof Error ? err.message : "Failed to load Profile 360.");
      } finally {
        setDetailLoading(false);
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
    if (activeTab === "idr") {
      void loadIdr();
    }
  }, [activeTab, loadIdr]);

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    setOffset(0);
    setAppliedSearch(searchInput);
  };

  const cdpDisabled = listData?.cdpDisabled === true || idrData?.cdpDisabled === true;
  const profiles = listData?.profiles ?? [];
  const hasNextPage = profiles.length === PAGE_LIMIT;

  if (cdpDisabled) {
    return (
      <EmptyState
        icon={<Users className="size-5 text-ds-muted" aria-hidden="true" />}
        title="CDP Profiles module is disabled"
        description="This Connections workspace is running in event-routing mode without the customer data platform (CDP) enabled. Enable CDP on the Connections server to inspect unified profiles, identity graphs, and IDR policies."
      />
    );
  }

  const consentRows = detail ? flattenConsentState(detail.consent_state) : [];

  return (
    <Tabs value={activeTab} onValueChange={setActiveTab} className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList>
          <TabsTrigger value="directory">Directory</TabsTrigger>
          <TabsTrigger value="idr">Identity Policy &amp; Conflicts</TabsTrigger>
        </TabsList>
        <div className="flex gap-2">
          <WriteButton
            canWrite={access.canWrite}
            variant="secondary"
            size="sm"
            className="gap-1.5"
            onClick={() => setImportOpen(true)}
          >
            <Upload className="size-3.5" aria-hidden="true" />
            <span>Import CSV</span>
          </WriteButton>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              if (activeTab === "directory") void loadProfiles();
              else void loadIdr();
            }}
            className="gap-1.5"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            <span>Refresh</span>
          </Button>
        </div>
      </div>
      <ReadOnlyBanner canWrite={access.canWrite} loading={access.loading} />
      {importOpen ? (
        <ImportCsvDialog
          workspaceId={activeWorkspaceId}
          onClose={() => setImportOpen(false)}
          onImported={() => void loadProfiles()}
        />
      ) : null}

      <TabsContent value="directory" className="m-0 space-y-5">
        <div
          className={`grid min-w-0 gap-5 ${selectedProfileId ? "xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]" : ""}`}
        >
          <Card className="min-w-0">
            <CardHeader>
              <CardTitle>Profile directory</CardTitle>
              <CardDescription>
                Search unified profiles by email, customer ID, external ID, profile UUID, or name.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <form onSubmit={handleSearchSubmit} className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[14rem] flex-1">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
                    aria-hidden="true"
                  />
                  <Input
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder="Email, customer_id, external_id, profile UUID, or name…"
                    aria-label="Search profiles"
                    className="pl-8"
                  />
                </div>
                <Button variant="primary" size="sm" type="submit" disabled={listLoading}>
                  Search
                </Button>
                {appliedSearch ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={() => {
                      setSearchInput("");
                      setAppliedSearch("");
                      setOffset(0);
                    }}
                  >
                    Clear
                  </Button>
                ) : null}
              </form>

              {listError ? (
                <p role="alert" className="text-xs text-ds-danger">
                  {listError}
                </p>
              ) : null}

              {!listLoading && profiles.length === 0 ? (
                <EmptyState
                  icon={<Users className="size-5 text-ds-muted" aria-hidden="true" />}
                  title="No profiles found"
                  description={
                    appliedSearch
                      ? "No unified profile matched that identifier or name."
                      : "Unified profiles will appear here once events carry identity keys."
                  }
                />
              ) : (
                <>
                  <div className="overflow-x-auto">
                    <table
                      className={`w-full text-left text-xs ${
                        selectedProfileId ? "table-fixed" : "min-w-[30rem]"
                      }`}
                    >
                      <thead>
                        <tr className="border-b border-ds-line text-ds-muted">
                          <th className="py-2 pr-3 font-medium">Profile</th>
                          {!selectedProfileId ? (
                            <th className="py-2 pr-3 font-medium">Collection</th>
                          ) : null}
                          <th
                            className={`py-2 pr-3 font-medium ${selectedProfileId ? "w-24" : ""}`}
                          >
                            Status
                          </th>
                          {!selectedProfileId ? (
                            <th className="py-2 pr-3 text-right font-medium">Audiences</th>
                          ) : null}
                          <th
                            className={`py-2 text-right font-medium ${selectedProfileId ? "w-20" : ""}`}
                          >
                            Updated
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-ds-line-soft">
                        {profiles.map((prof) => {
                          const isSelected = prof.profile_id === selectedProfileId;
                          const activeAudiences = Object.values(prof.audiences).filter(
                            (v) => v === true,
                          ).length;
                          return (
                            <tr
                              key={prof.profile_id}
                              onClick={() => void loadDetail(prof.profile_id)}
                              className={`cursor-pointer transition-colors ${
                                isSelected ? "bg-ds-accent-soft" : "hover:bg-ds-subtle/60"
                              }`}
                            >
                              <td className="min-w-0 py-2.5 pr-3">
                                <div className="truncate font-medium text-ds-foreground">
                                  <Link
                                    href={`/profiles/${encodeURIComponent(prof.profile_id)}`}
                                    onClick={(e) => e.stopPropagation()}
                                    className="hover:underline"
                                  >
                                    {profileDisplayName(prof)}
                                  </Link>
                                </div>
                                <div className="aui-mono truncate text-[0.6875rem] text-ds-muted">
                                  {prof.profile_id}
                                </div>
                              </td>
                              {!selectedProfileId ? (
                                <td className="py-2.5 pr-3 text-ds-muted">{prof.collection}</td>
                              ) : null}
                              <td className="whitespace-nowrap py-2.5 pr-3">
                                <StatusPill
                                  status={prof.suppressed ? "suppressed" : "active"}
                                  label={prof.suppressed ? "Suppressed" : "Active"}
                                />
                              </td>
                              {!selectedProfileId ? (
                                <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                                  {formatCount(activeAudiences)}
                                </td>
                              ) : null}
                              <td className="aui-num whitespace-nowrap py-2.5 text-right text-ds-muted">
                                {formatRelativeTime(prof.updated_at)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div className="flex items-center justify-between border-t border-ds-line pt-3 text-xs">
                    <span className="aui-num text-ds-muted">
                      Showing {offset + 1}–{offset + profiles.length}
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={offset === 0 || listLoading}
                        onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_LIMIT))}
                        className="gap-1"
                      >
                        <ChevronLeft className="size-3.5" aria-hidden="true" />
                        <span>Previous</span>
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={!hasNextPage || listLoading}
                        onClick={() => setOffset((prev) => prev + PAGE_LIMIT)}
                        className="gap-1"
                      >
                        <span>Next</span>
                        <ChevronRight className="size-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          {/* Profile 360 & Identity Graph Inspector */}
          {selectedProfileId ? (
            <Card className="min-w-0">
              <CardHeader className="flex flex-row items-start justify-between gap-2 border-b border-ds-line">
                <div className="min-w-0">
                  <CardTitle className="text-sm">Profile 360 &amp; Identity Graph</CardTitle>
                  <CardDescription className="aui-mono mt-0.5 truncate text-xs">
                    {selectedProfileId}
                  </CardDescription>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label="Close Profile 360"
                  onClick={() => {
                    setSelectedProfileId(null);
                    setDetail(null);
                  }}
                >
                  <X className="size-4" aria-hidden="true" />
                </Button>
              </CardHeader>
              <CardContent className="max-h-[44rem] space-y-5 overflow-y-auto pt-4">
                {detailLoading ? (
                  <p className="text-xs text-ds-muted">Loading profile graph…</p>
                ) : detailError ? (
                  <p role="alert" className="text-xs text-ds-danger">
                    {detailError}
                  </p>
                ) : detail ? (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusPill
                        status={detail.suppressed ? "suppressed" : "active"}
                        label={detail.suppressed ? "Suppressed" : "Active"}
                      />
                      <Badge tone="neutral">{detail.collection}</Badge>
                      <span className="aui-num text-[0.6875rem] text-ds-muted">
                        Updated {formatRelativeTime(detail.updated_at)}
                      </span>
                    </div>

                    {/* Identity Graph */}
                    <section className="space-y-2">
                      <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ds-foreground">
                        <GitMerge className="size-3.5 text-ds-accent" aria-hidden="true" />
                        <span>Identity Graph ({detail.identities.length})</span>
                      </h3>
                      {detail.identities.length === 0 ? (
                        <p className="text-xs text-ds-muted">No identities attached.</p>
                      ) : (
                        <div className="overflow-x-auto rounded-ds-sm border border-ds-line">
                          <table className="w-full text-left text-xs">
                            <thead>
                              <tr className="border-b border-ds-line bg-ds-subtle text-ds-muted">
                                <th className="px-3 py-1.5 font-medium">Type</th>
                                <th className="px-3 py-1.5 font-medium">Normalized / Hashed</th>
                                <th className="px-3 py-1.5 text-right font-medium">Pri</th>
                                <th className="px-3 py-1.5 text-right font-medium">Last seen</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-ds-line-soft">
                              {detail.identities.map((id, idx) => (
                                <tr key={`${id.id_type}-${id.id_value_norm}-${idx}`}>
                                  <td className="px-3 py-2">
                                    <Badge tone="neutral">{id.id_type}</Badge>
                                  </td>
                                  <td className="aui-mono max-w-[14rem] truncate px-3 py-2 text-[0.75rem] text-ds-foreground">
                                    {id.id_value_norm}
                                  </td>
                                  <td className="aui-num px-3 py-2 text-right text-ds-muted">
                                    {id.priority}
                                  </td>
                                  <td className="aui-num px-3 py-2 text-right text-ds-muted">
                                    {formatRelativeTime(id.last_seen_at)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </section>

                    {/* Consent State Matrix */}
                    <section className="space-y-2">
                      <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ds-foreground">
                        <ShieldCheck className="size-3.5 text-ds-accent" aria-hidden="true" />
                        <span>Consent state ({consentRows.length})</span>
                      </h3>
                      {consentRows.length === 0 ? (
                        <p className="text-xs text-ds-muted">No explicit consent entries recorded.</p>
                      ) : (
                        <div className="flex flex-wrap gap-2">
                          {consentRows.map((row, idx) => (
                            <div
                              key={`${row.channel}-${row.purpose}-${idx}`}
                              className="flex items-center gap-1.5 rounded-ds-sm border border-ds-line bg-ds-subtle px-2.5 py-1.5 text-xs"
                            >
                              <span className="font-medium capitalize text-ds-foreground">
                                {row.channel}
                              </span>
                              <span className="text-ds-dim">/</span>
                              <span className="text-ds-muted">{row.purpose}</span>
                              <StatusPill status={row.status} />
                            </div>
                          ))}
                        </div>
                      )}
                    </section>

                    {/* Channel Endpoints */}
                    <section className="space-y-2">
                      <h3 className="text-xs font-semibold text-ds-foreground">
                        Channel endpoints ({detail.endpoints.length})
                      </h3>
                      {detail.endpoints.length === 0 ? (
                        <p className="text-xs text-ds-muted">No channel endpoints registered.</p>
                      ) : (
                        <div className="divide-y divide-ds-line-soft rounded-ds-sm border border-ds-line">
                          {detail.endpoints.map((ep) => (
                            <div
                              key={ep.endpoint_id}
                              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                            >
                              <div className="min-w-0">
                                <span className="font-medium text-ds-muted">
                                  {ENDPOINT_CHANNEL_LABELS[ep.channel] ?? ep.channel}
                                </span>
                                <span className="aui-mono ml-2 text-ds-foreground">
                                  {ep.address_or_token}
                                </span>
                              </div>
                              <StatusPill status={ep.status} />
                            </div>
                          ))}
                        </div>
                      )}
                    </section>

                    {/* Commerce Orders */}
                    <section className="space-y-2">
                      <h3 className="text-xs font-semibold text-ds-foreground">
                        Commerce orders ({detail.orders.length})
                      </h3>
                      {detail.orders.length === 0 ? (
                        <p className="text-xs text-ds-muted">No orders linked to this profile.</p>
                      ) : (
                        <div className="divide-y divide-ds-line-soft rounded-ds-sm border border-ds-line">
                          {detail.orders.map((order) => (
                            <div
                              key={order.order_id}
                              className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                            >
                              <div>
                                <span className="aui-mono font-medium text-ds-foreground">
                                  {order.order_id}
                                </span>
                                <span className="aui-num ml-2 text-[0.6875rem] text-ds-muted">
                                  {formatRelativeTime(order.created_at)}
                                </span>
                              </div>
                              <div className="flex items-center gap-2">
                                <StatusPill status={order.status} />
                                <span className="aui-num font-semibold text-ds-foreground">
                                  {formatCurrencyMinor(order.total_minor, order.currency)}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>

                    {/* Recent Events */}
                    <section className="space-y-2">
                      <h3 className="text-xs font-semibold text-ds-foreground">
                        Recent events ({detail.recent_events.length})
                      </h3>
                      {detail.recent_events.length === 0 ? (
                        <p className="text-xs text-ds-muted">No recent CDP events.</p>
                      ) : (
                        <div className="divide-y divide-ds-line-soft rounded-ds-sm border border-ds-line">
                          {detail.recent_events.slice(0, 12).map((ev) => (
                            <div
                              key={ev.event_id}
                              className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                            >
                              <span className="font-medium text-ds-foreground">
                                {ev.event_name}
                              </span>
                              <span className="aui-num text-ds-muted">
                                {formatTimestamp(ev.effective_at)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>

                    {/* Audiences & Merge History */}
                    <div className="grid gap-4 sm:grid-cols-2">
                      <section className="space-y-2">
                        <h3 className="text-xs font-semibold text-ds-foreground">Audiences</h3>
                        {Object.entries(detail.audiences).filter(([, v]) => v === true).length ===
                        0 ? (
                          <p className="text-xs text-ds-muted">Not a member of any audience.</p>
                        ) : (
                          <div className="flex flex-wrap gap-1.5">
                            {Object.entries(detail.audiences)
                              .filter(([, v]) => v === true)
                              .map(([aid]) => (
                                <span
                                  key={aid}
                                  className="aui-mono rounded bg-ds-accent-soft px-2 py-0.5 text-[0.6875rem] text-ds-accent"
                                >
                                  {aid.slice(0, 8)}…
                                </span>
                              ))}
                          </div>
                        )}
                      </section>

                      <section className="space-y-2">
                        <h3 className="text-xs font-semibold text-ds-foreground">
                          Merge history ({detail.merges.length})
                        </h3>
                        {detail.merges.length === 0 ? (
                          <p className="text-xs text-ds-muted">No profile merges recorded.</p>
                        ) : (
                          <div className="space-y-1.5">
                            {detail.merges.map((m) => (
                              <div
                                key={m.merge_id}
                                className="rounded-ds-sm border border-ds-line bg-ds-subtle px-2.5 py-1.5 text-[0.75rem]"
                              >
                                <div className="font-medium text-ds-foreground">{m.reason}</div>
                                <div className="aui-mono text-[0.6875rem] text-ds-muted">
                                  {m.from_profile_id.slice(0, 8)} → {m.to_profile_id.slice(0, 8)}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </section>
                    </div>
                  </>
                ) : null}
              </CardContent>
            </Card>
          ) : null}
        </div>
      </TabsContent>

      {/* Sub-tab 2: Identity Policy & Conflicts */}
      <TabsContent value="idr" className="m-0 space-y-5">
        {idrError ? (
          <p role="alert" className="text-xs text-ds-danger">
            {idrError}
          </p>
        ) : null}

        {idrData?.policy ? (
          <Card>
            <CardHeader>
              <CardTitle>Identity resolution (IDR) policy</CardTitle>
              <CardDescription>
                Guardrails controlling automatic identity stitching and link caps.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <dl className="grid gap-4 text-xs sm:grid-cols-2 lg:grid-cols-3">
                <div className="rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
                  <dt className="text-ds-muted">Strict auth stitching</dt>
                  <dd className="mt-1">
                    <Badge tone={idrData.policy.strict_auth ? "ok" : "warn"}>
                      {idrData.policy.strict_auth ? "Enabled" : "Permissive"}
                    </Badge>
                  </dd>
                </div>
                <div className="rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
                  <dt className="text-ds-muted">Max instance IDs / profile</dt>
                  <dd className="aui-num mt-1 text-base font-semibold text-ds-foreground">
                    {formatCount(idrData.policy.max_instance_ids)}
                  </dd>
                </div>
                <div className="rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
                  <dt className="text-ds-muted">Max email / phone hashes</dt>
                  <dd className="aui-num mt-1 text-base font-semibold text-ds-foreground">
                    {formatCount(idrData.policy.max_email_hashes)} /{" "}
                    {formatCount(idrData.policy.max_phone_hashes)}
                  </dd>
                </div>
                <div className="rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
                  <dt className="text-ds-muted">Account graph</dt>
                  <dd className="mt-1">
                    <Badge tone={idrData.policy.enable_account_graph ? "ok" : "neutral"}>
                      {idrData.policy.enable_account_graph ? "Enabled" : "Disabled"}
                    </Badge>
                  </dd>
                </div>
                <div className="rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
                  <dt className="text-ds-muted">Household graph</dt>
                  <dd className="mt-1">
                    <Badge tone={idrData.policy.enable_household_graph ? "ok" : "neutral"}>
                      {idrData.policy.enable_household_graph ? "Enabled" : "Disabled"}
                    </Badge>
                  </dd>
                </div>
                <div className="rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
                  <dt className="text-ds-muted">Denylisted values</dt>
                  <dd className="aui-num mt-1 text-base font-semibold text-ds-foreground">
                    {formatCount(idrData.policy.denylist_values.length)}
                  </dd>
                </div>
              </dl>
            </CardContent>
          </Card>
        ) : null}

        <Card>
          <CardHeader>
            <CardTitle>Identity resolution conflicts</CardTitle>
            <CardDescription>
              Refused identity links that tripped cap, denylist, or strict auth rules.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {idrLoading ? (
              <p className="text-xs text-ds-muted">Loading conflicts…</p>
            ) : (idrData?.conflicts ?? []).length === 0 ? (
              <EmptyState
                title="No IDR conflicts recorded"
                description="All observed identity links conformed to your workspace IDR policy."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[42rem] text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Reason</th>
                      <th className="py-2 pr-3 font-medium">Graph</th>
                      <th className="py-2 pr-3 font-medium">Identity type</th>
                      <th className="py-2 pr-3 font-medium">Hash / Profile</th>
                      <th className="py-2 text-right font-medium">Detected</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {(idrData?.conflicts ?? []).map((conflict) => (
                      <tr key={conflict.conflict_id}>
                        <td className="py-2.5 pr-3 font-medium text-ds-danger">
                          {conflict.reason}
                        </td>
                        <td className="py-2.5 pr-3 text-ds-muted">{conflict.graph_type}</td>
                        <td className="py-2.5 pr-3">
                          <Badge tone="neutral">{conflict.id_type}</Badge>
                        </td>
                        <td className="aui-mono py-2.5 pr-3 text-[0.75rem] text-ds-muted">
                          {conflict.id_value_hash.slice(0, 16)}…
                        </td>
                        <td className="aui-num py-2.5 text-right text-ds-muted">
                          {formatTimestamp(conflict.created_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </TabsContent>
    </Tabs>
  );
}

export default function ProfilesPage() {
  return (
    <Suspense
      fallback={
        <div className="h-64 rounded-ds-md border border-ds-line bg-ds-card p-6 text-xs text-ds-muted">
          Loading profiles…
        </div>
      }
    >
      <ProfilesInner />
    </Suspense>
  );
}
