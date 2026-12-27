"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { ArrowLeft, RefreshCw } from "lucide-react";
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
import { StatusPill } from "../../../components/StatusPill.tsx";
import { useStudio } from "../../../components/StudioProvider.tsx";
import { formatCurrencyMinor, formatRelativeTime, formatTimestamp } from "../../../lib/format.ts";
import type { ProfileDetailResponse } from "../../../lib/types.ts";
import type {
  ObjectRecord,
  ObjectRecordsResponse,
  ObjectTypeRecord,
  ObjectTypesResponse,
} from "../../../lib/cdp-types.ts";
import { errorText, useStudioWriteAccess } from "../../../lib/cdp-write-client.ts";
import { describeJson, ErrorAlert, ReadOnlyBanner } from "../../audiences/write-ui.tsx";
import { KlaviyoSubscriptions } from "../KlaviyoSubscriptions.tsx";
import { ProfileControls } from "../ProfileControls.tsx";

interface LinkedRecords {
  readonly type: ObjectTypeRecord;
  readonly records: readonly ObjectRecord[];
}

function KeyValueTable({ data, empty, computed }: {
  readonly data: Readonly<Record<string, unknown>>;
  readonly empty: string;
  readonly computed?: Readonly<Record<string, string>>;
}) {
  const entries = Object.entries(data);
  if (entries.length === 0) return <p className="text-xs text-ds-muted">{empty}</p>;
  return (
    <dl className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-4 gap-y-2 text-xs">
      {entries.map(([key, value]) => (
        <div key={key} className="contents">
          <dt className="aui-mono break-all text-ds-muted">{key}</dt>
          <dd className="text-ds-foreground">
            <span className="aui-mono break-all">{describeJson(value, 240)}</span>
            {computed && (
              <div className="mt-0.5 text-ds-muted">
                {Object.hasOwn(computed, key) ? (
                  <time dateTime={computed[key]} title={computed[key]}>Refreshed {formatTimestamp(computed[key])}</time>
                ) : "Refresh time unavailable"}
              </div>
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function consentRows(state: Readonly<Record<string, unknown>>): readonly { channel: string; status: string }[] {
  const rows: { channel: string; status: string }[] = [];
  for (const [channel, value] of Object.entries(state)) {
    rows.push({ channel, status: typeof value === "string" ? value : describeJson(value, 120) });
  }
  return rows;
}

export default function ProfileDetailPage() {
  const params = useParams<{ id: string }>();
  let profileId = "";
  if (typeof params.id === "string") {
    try {
      profileId = decodeURIComponent(params.id);
    } catch {
      profileId = params.id;
    }
  }
  const router = useRouter();
  const { fetchJson, activeWorkspaceId } = useStudio();
  const access = useStudioWriteAccess();
  const [detail, setDetail] = useState<ProfileDetailResponse | null>(null);
  const [linked, setLinked] = useState<readonly LinkedRecords[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!profileId) return;
    setLoading(true);
    setError(null);
    try {
      const data = await fetchJson<ProfileDetailResponse>(`/api/studio/profiles/${encodeURIComponent(profileId)}`);
      setDetail(data);
      try {
        const types = await fetchJson<ObjectTypesResponse>("/api/studio/objects");
        const groups = await Promise.all(
          types.types.map(async (type): Promise<LinkedRecords> => {
            try {
              const res = await fetchJson<ObjectRecordsResponse>(
                `/api/studio/objects/${encodeURIComponent(type.slug)}/records?profile_id=${encodeURIComponent(profileId)}&limit=25`,
              );
              return { type, records: res.records };
            } catch {
              return { type, records: [] };
            }
          }),
        );
        setLinked(groups.filter((g) => g.records.length > 0));
      } catch {
        setLinked([]);
      }
    } catch (err) {
      setDetail(null);
      setError(errorText(err, "Failed to load Profile 360."));
    } finally {
      setLoading(false);
    }
  }, [fetchJson, profileId]);

  useEffect(() => {
    void load();
  }, [load]);

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Link href="/profiles" className="inline-flex items-center gap-1 text-xs text-ds-muted hover:text-ds-foreground">
        <ArrowLeft className="size-3.5" aria-hidden="true" />
        <span>All profiles</span>
      </Link>
      <Button variant="secondary" size="sm" disabled={loading} onClick={() => void load()} className="gap-1.5">
        <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
        <span>Refresh</span>
      </Button>
    </div>
  );

  if (!detail) {
    return (
      <div className="flex min-w-0 flex-col gap-5">
        {header}
        {error ? <ErrorAlert message={error} /> : null}
        {loading ? (
          <p className="text-xs text-ds-muted">Loading Profile 360…</p>
        ) : error ? null : (
          <EmptyState title="Profile not found" description="This profile does not exist in the workspace." />
        )}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {header}
      <ErrorAlert message={error ?? access.error} />
      <ReadOnlyBanner canWrite={access.canWrite} loading={access.loading} />

      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>Profile 360</CardTitle>
            <StatusPill
              status={detail.suppressed ? "suppressed" : "active"}
              label={detail.suppressed ? "Suppressed" : "Active"}
            />
          </div>
          <CardDescription className="aui-mono break-all">{detail.profile_id}</CardDescription>
          <p className="text-xs text-ds-muted">
            Collection {detail.collection}. Created {formatTimestamp(detail.created_at)}, updated{" "}
            {formatRelativeTime(detail.updated_at)}.
          </p>
        </CardHeader>
        <CardContent>
          <ProfileControls
            detail={detail}
            canWrite={access.canWrite}
            workspaceId={activeWorkspaceId}
            onChanged={() => void load()}
            onMerged={(id) => {
              if (id === detail.profile_id) void load();
              else router.push(`/profiles/${encodeURIComponent(id)}`);
            }}
          />
        </CardContent>
      </Card>

      <div className="grid min-w-0 gap-5 lg:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Attributes</CardTitle>
          </CardHeader>
          <CardContent>
            <KeyValueTable data={detail.attributes} empty="No attributes." />
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Traits</CardTitle>
          </CardHeader>
          <CardContent>
            <KeyValueTable data={detail.traits} computed={detail.trait_computed_at ?? {}} empty="No computed traits." />
          </CardContent>
        </Card>
      </div>

      <div className="grid min-w-0 gap-5 lg:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Identities</CardTitle>
          </CardHeader>
          <CardContent>
            {detail.identities.length === 0 ? (
              <p className="text-xs text-ds-muted">No identities.</p>
            ) : (
              <ul className="space-y-1.5 text-xs">
                {detail.identities.map((i) => (
                  <li key={`${i.id_type}:${i.id_value_norm}`} className="flex flex-wrap items-center gap-2">
                    <Badge tone="neutral">{i.id_type}</Badge>
                    <span className="aui-mono break-all text-ds-foreground">{i.id_value_norm}</span>
                    <span className="text-ds-muted">seen {formatRelativeTime(i.last_seen_at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Endpoints and consent</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {detail.endpoints.length === 0 ? (
              <p className="text-xs text-ds-muted">No endpoints.</p>
            ) : (
              <ul className="space-y-1.5 text-xs">
                {detail.endpoints.map((e) => (
                  <li key={e.endpoint_id} className="flex flex-wrap items-center gap-2">
                    <Badge tone="neutral">{e.channel}</Badge>
                    <span className="aui-mono break-all text-ds-foreground">{e.address_or_token}</span>
                    <span className="text-ds-muted">{e.status}</span>
                  </li>
                ))}
              </ul>
            )}
            <ul className="space-y-1 text-xs">
              {consentRows(detail.consent_state).map((c) => (
                <li key={c.channel} className="flex gap-2">
                  <span className="font-medium text-ds-foreground">{c.channel}</span>
                  <span className="text-ds-muted">{c.status}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      </div>

      {!loading && detail.klaviyo_subscription_test === true && detail.profile_id === profileId.toLowerCase() && (
        <KlaviyoSubscriptions
          key={`${activeWorkspaceId}:${detail.profile_id}`}
          profileId={detail.profile_id}
          canWrite={!access.loading && access.canWrite}
        />
      )}

      <Card>
        <CardHeader>
          <CardTitle>Recent events</CardTitle>
        </CardHeader>
        <CardContent>
          {detail.recent_events.length === 0 ? (
            <p className="text-xs text-ds-muted">No recent events.</p>
          ) : (
            <ul className="divide-y divide-ds-line-soft text-xs">
              {detail.recent_events.map((ev) => (
                <li key={ev.event_id} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5">
                  <span className="aui-mono font-medium text-ds-foreground">{ev.event_name}</span>
                  <span className="aui-mono truncate text-ds-muted">{describeJson(ev.properties, 100)}</span>
                  <span className="aui-num text-ds-muted">{formatRelativeTime(ev.effective_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <div className="grid min-w-0 gap-5 lg:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Orders</CardTitle>
          </CardHeader>
          <CardContent>
            {detail.orders.length === 0 ? (
              <p className="text-xs text-ds-muted">No orders.</p>
            ) : (
              <ul className="space-y-1 text-xs">
                {detail.orders.map((o) => (
                  <li key={o.order_id} className="flex justify-between gap-2">
                    <span className="aui-mono text-ds-foreground">{o.order_id}</span>
                    <span className="text-ds-muted">
                      {formatCurrencyMinor(o.total_minor, o.currency)} · {o.status}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Merges</CardTitle>
          </CardHeader>
          <CardContent>
            {detail.merges.length === 0 ? (
              <p className="text-xs text-ds-muted">No merges.</p>
            ) : (
              <ul className="space-y-1.5 text-xs">
                {detail.merges.map((m) => (
                  <li key={m.merge_id} className="space-y-0.5">
                    <div className="aui-mono break-all text-ds-foreground">
                      {m.from_profile_id} → {m.to_profile_id}
                    </div>
                    <div className="text-ds-muted">
                      {m.reason} · {formatTimestamp(m.merged_at)}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Linked custom objects</CardTitle>
          <CardDescription>Records of custom object types that reference this profile.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {linked.length === 0 ? (
            <p className="text-xs text-ds-muted">No linked records.</p>
          ) : (
            linked.map((g) => (
              <div key={g.type.slug} className="space-y-1.5">
                <h4 className="text-xs font-medium text-ds-foreground">
                  {g.type.name} <span className="aui-mono text-ds-muted">({g.type.slug})</span>
                </h4>
                <ul className="space-y-1 text-xs">
                  {g.records.map((r) => (
                    <li key={r.record_id} className="flex flex-wrap gap-2">
                      <span className="aui-mono text-ds-foreground">{r.record_id}</span>
                      <span className="aui-mono truncate text-ds-muted">{describeJson(r.attributes, 120)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
