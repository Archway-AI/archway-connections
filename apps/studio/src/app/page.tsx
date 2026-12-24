"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import {
  Activity,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Database,
  GitBranch,
  Inbox,
  RefreshCw,
  Send,
  ShieldCheck,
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
  KpiCard,
} from "@archwayai/ui/ui";
import { ConsentPill, StatusPill } from "../components/StatusPill.tsx";
import { useStudio } from "../components/StudioProvider.tsx";
import {
  deriveDay0Lifecycle,
  formatCount,
  formatRate,
  formatRelativeTime,
  humanizeConsentScope,
  humanizeDestinationType,
  humanizeSourceKind,
  humanizeSourceName,
} from "../lib/format.ts";

export default function StudioOverviewPage() {
  const { overview, overviewLoading, refreshOverview } = useStudio();
  const [setupExpanded, setSetupExpanded] = useState(false);

  const lifecycle = useMemo(
    () => deriveDay0Lifecycle(overview?.counts ?? null),
    [overview?.counts],
  );

  const volumeBars = useMemo(() => {
    const raw = overview?.event_volume_daily ?? [];
    const maxVal = raw.reduce((m, item) => (item.events > m ? item.events : m), 0);
    return { items: raw, maxVal };
  }, [overview?.event_volume_daily]);

  const topEventsMax = useMemo(() => {
    const items = overview?.top_event_names ?? [];
    return items.reduce((m, item) => (item.count > m ? item.count : m), 0);
  }, [overview?.top_event_names]);

  const consentTotal = useMemo(() => {
    return (overview?.consent_breakdown ?? []).reduce((sum, item) => sum + item.count, 0);
  }, [overview?.consent_breakdown]);

  if (!overview && overviewLoading) {
    return (
      <div className="space-y-6" aria-label="Loading overview">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3, 4, 5, 6].map((i) => (
            <div
              key={i}
              className="space-y-3 rounded-ds-md border border-ds-line bg-ds-card p-4"
            >
              <div className="h-3 w-24 rounded bg-ds-surface-strong" />
              <div className="h-7 w-20 rounded bg-ds-surface-strong" />
            </div>
          ))}
        </div>
        <div className="h-44 rounded-ds-md border border-ds-line bg-ds-card" />
      </div>
    );
  }

  if (!overview) {
    return (
      <EmptyState
        eyebrow="Connections Studio"
        title="Workspace snapshot unavailable"
        description="We could not retrieve pipeline telemetry for this workspace yet."
        primaryLabel="Retry"
        onPrimary={() => void refreshOverview()}
      />
    );
  }

  const c = overview.counts;
  const showExpandedSetup = lifecycle.isDay0 || setupExpanded;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {/* Quiet Day-0 -> Active Lifecycle Banner */}
      {lifecycle.isDay0 ? (
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Badge tone="accent">Day-0 setup</Badge>
                <span className="aui-num text-xs text-ds-muted">
                  {lifecycle.completedCount} of {lifecycle.totalSteps} complete
                </span>
              </div>
              <CardTitle>Activate your Connections pipeline</CardTitle>
              <CardDescription>
                Complete these three checks to verify end-to-end event ingestion and downstream
                delivery.
              </CardDescription>
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void refreshOverview()}
              disabled={overviewLoading}
              className="gap-1.5"
            >
              <RefreshCw
                className={`size-3.5 ${overviewLoading ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>Refresh</span>
            </Button>
          </CardHeader>
          <CardContent>
            <div className="grid gap-3 md:grid-cols-3">
              {lifecycle.steps.map((step, index) => (
                <div
                  key={step.id}
                  className="flex flex-col justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-subtle p-4"
                >
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="aui-num text-xs font-medium text-ds-muted">
                        Step {index + 1}
                      </span>
                      {step.completed ? (
                        <CheckCircle2
                          className="size-4 text-ds-success"
                          aria-label="Completed"
                        />
                      ) : (
                        <Circle className="size-4 text-ds-dim" aria-label="Pending" />
                      )}
                    </div>
                    <h4 className="text-sm font-semibold text-ds-foreground">{step.title}</h4>
                    <p className="text-xs leading-relaxed text-ds-muted">{step.description}</p>
                  </div>
                  <Link
                    href={step.href}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-ds-accent hover:underline"
                  >
                    <span>{step.actionLabel}</span>
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </Link>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="rounded-ds-md border border-ds-line bg-ds-card">
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2.5 text-xs">
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full bg-ds-success"
              />
              <span className="font-medium text-ds-foreground">Pipeline active</span>
              <span className="text-ds-dim" aria-hidden="true">
                ·
              </span>
              <span className="aui-num text-ds-muted">
                {formatCount(c.sources_active)} active{" "}
                {c.sources_active === 1 ? "source" : "sources"}
              </span>
              <span className="text-ds-dim" aria-hidden="true">
                ·
              </span>
              <span className="aui-num text-ds-muted">
                {formatCount(c.events_total)} events
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void refreshOverview()}
                disabled={overviewLoading}
                className="gap-1.5"
              >
                <RefreshCw
                  className={`size-3.5 ${overviewLoading ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                <span>Refresh</span>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={showExpandedSetup}
                onClick={() => setSetupExpanded((prev) => !prev)}
                className="gap-1 text-ds-muted"
              >
                <span>{setupExpanded ? "Hide setup" : "View setup"}</span>
                {setupExpanded ? (
                  <ChevronUp className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                )}
              </Button>
            </div>
          </div>
          {setupExpanded ? (
            <div className="grid gap-3 border-t border-ds-line p-4 md:grid-cols-3">
              {lifecycle.steps.map((step) => (
                <div
                  key={step.id}
                  className="flex items-start justify-between gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-ds-foreground">
                      {step.completed ? (
                        <CheckCircle2 className="size-3.5 text-ds-success" aria-hidden="true" />
                      ) : (
                        <Circle className="size-3.5 text-ds-dim" aria-hidden="true" />
                      )}
                      <span>{step.title}</span>
                    </div>
                    <p className="text-[0.75rem] text-ds-muted">{step.description}</p>
                  </div>
                  <Link
                    href={step.href}
                    className="shrink-0 text-xs font-medium text-ds-accent hover:underline"
                  >
                    Open
                  </Link>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      )}

      {/* Hero KPI Grid (Instrument Sans tabular-nums; unavailable renders "-") */}
      <section aria-label="Workspace metrics">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <KpiCard
            label="CDP Profiles"
            value={overview.cdp_enabled ? formatCount(c.cdp_profiles_total) : undefined}
            unavailable={!overview.cdp_enabled || c.cdp_profiles_total === null}
            caption={
              overview.cdp_enabled
                ? `${formatCount(c.cdp_commerce_orders_total)} commerce orders`
                : "CDP module disabled"
            }
          />
          <KpiCard
            label="Identities"
            value={overview.cdp_enabled ? formatCount(c.cdp_identities_total) : undefined}
            unavailable={!overview.cdp_enabled || c.cdp_identities_total === null}
            caption={
              overview.cdp_enabled
                ? `${formatCount(c.cdp_consent_total)} consent ledger entries`
                : "CDP module disabled"
            }
          />
          <KpiCard
            label="Events"
            value={formatCount(c.events_total)}
            caption={`${formatCount(c.events_24h)} in last 24h`}
          />
          <KpiCard
            label="Attributed Orders"
            value={formatCount(c.order_attribution_total)}
            caption={`${formatCount(c.retl_syncs_enabled)} active warehouse syncs`}
          />
          <KpiCard
            label="Active Sources"
            value={formatCount(c.sources_active)}
            caption={`of ${formatCount(c.sources_total)} configured`}
          />
          <KpiCard
            label="Destinations"
            value={formatCount(c.destinations_enabled)}
            caption={
              c.destinations_paused > 0
                ? `of ${formatCount(c.destinations_total)} · ${formatCount(c.destinations_paused)} paused`
                : `of ${formatCount(c.destinations_total)} configured`
            }
          />
          <KpiCard
            label="Failed / DLQ"
            value={formatCount(c.deliveries_dead_total)}
            delta={c.deliveries_failed_24h > 0 ? `${formatCount(c.deliveries_failed_24h)} in 24h` : "0 in 24h"}
            deltaTone={c.deliveries_failed_24h > 0 || c.deliveries_dead_total > 0 ? "err" : "ok"}
            caption={`${formatCount(c.deliveries_pending)} pending · ${formatCount(c.deliveries_blocked_consent_24h)} consent-blocked`}
          />
          <KpiCard
            label="Deliveries (24h)"
            value={formatCount(c.deliveries_delivered_24h)}
            caption={`${formatCount(c.tracking_plans_active)} active tracking ${c.tracking_plans_active === 1 ? "plan" : "plans"}`}
          />
        </div>
      </section>

      {/* Visual Pipeline Flow */}
      <Card>
        <CardHeader>
          <CardTitle>Pipeline flow</CardTitle>
          <CardDescription>
            Live signal flow from storefront and commerce sources through identity unification to
            connected destinations.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid items-stretch gap-4 md:grid-cols-[1fr_auto_1fr_auto_1fr]">
            <Link
              href="/sources"
              className="group flex flex-col justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-subtle p-4 transition-colors hover:border-ds-accent"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-ds-foreground">
                  <Inbox className="size-4 text-ds-accent" aria-hidden="true" />
                  <span>Sources</span>
                </div>
                <ArrowRight
                  className="size-3.5 text-ds-dim transition-transform group-hover:translate-x-0.5 group-hover:text-ds-accent"
                  aria-hidden="true"
                />
              </div>
              <div>
                <p className="aui-num text-2xl font-semibold tracking-tight text-ds-foreground">
                  {formatCount(c.sources_active)}
                </p>
                <p className="aui-num mt-0.5 text-xs text-ds-muted">
                  active of {formatCount(c.sources_total)} · {formatCount(c.events_24h)} events /
                  24h
                </p>
              </div>
            </Link>

            <div className="hidden items-center justify-center text-ds-dim md:flex" aria-hidden="true">
              <ArrowRight className="size-5" />
            </div>

            <Link
              href="/debugger"
              className="group flex flex-col justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-subtle p-4 transition-colors hover:border-ds-accent"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-ds-foreground">
                  <GitBranch className="size-4 text-ds-accent" aria-hidden="true" />
                  <span>Pipeline &amp; Unify</span>
                </div>
                <ArrowRight
                  className="size-3.5 text-ds-dim transition-transform group-hover:translate-x-0.5 group-hover:text-ds-accent"
                  aria-hidden="true"
                />
              </div>
              <div>
                <p className="aui-num text-2xl font-semibold tracking-tight text-ds-foreground">
                  {formatCount(c.events_total)}
                </p>
                <p className="aui-num mt-0.5 text-xs text-ds-muted">
                  {overview.cdp_enabled
                    ? `${formatCount(c.cdp_profiles_total)} profiles · `
                    : ""}
                  {formatCount(c.tracking_violations_24h)} violations ·{" "}
                  {formatCount(c.engine_rejections_24h)} rejections (24h)
                </p>
              </div>
            </Link>

            <div className="hidden items-center justify-center text-ds-dim md:flex" aria-hidden="true">
              <ArrowRight className="size-5" />
            </div>

            <Link
              href="/destinations"
              className="group flex flex-col justify-between gap-3 rounded-ds-md border border-ds-line bg-ds-subtle p-4 transition-colors hover:border-ds-accent"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-ds-foreground">
                  <Send className="size-4 text-ds-accent" aria-hidden="true" />
                  <span>Destinations</span>
                </div>
                <ArrowRight
                  className="size-3.5 text-ds-dim transition-transform group-hover:translate-x-0.5 group-hover:text-ds-accent"
                  aria-hidden="true"
                />
              </div>
              <div>
                <p className="aui-num text-2xl font-semibold tracking-tight text-ds-foreground">
                  {formatCount(c.destinations_enabled)}
                </p>
                <p className="aui-num mt-0.5 text-xs text-ds-muted">
                  {formatCount(c.deliveries_delivered_24h)} delivered ·{" "}
                  {formatCount(c.deliveries_failed_24h)} failed (24h)
                </p>
              </div>
            </Link>
          </div>
        </CardContent>
      </Card>

      {/* 14-Day Volume + Top Event Names + Consent Breakdown */}
      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <div>
              <CardTitle>14-day event volume</CardTitle>
              <CardDescription>Daily UTC event ingestion across active sources.</CardDescription>
            </div>
            <Activity className="size-4 text-ds-muted" aria-hidden="true" />
          </CardHeader>
          <CardContent>
            {volumeBars.items.length === 0 ? (
              <div className="flex h-44 items-center justify-center rounded-ds-sm border border-dashed border-ds-line text-xs text-ds-muted">
                No events recorded in the last 14 days.
              </div>
            ) : (
              <div className="space-y-3">
                <div
                  className="flex h-44 items-end gap-1.5 pt-4"
                  role="img"
                  aria-label="14-day daily event volume bar chart"
                >
                  {volumeBars.items.map((item) => {
                    const pct =
                      volumeBars.maxVal > 0
                        ? Math.max(6, Math.round((item.events / volumeBars.maxVal) * 100))
                        : 6;
                    return (
                      <div
                        key={item.day}
                        className="group flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1.5"
                        title={`${item.day}: ${formatCount(item.events)} events`}
                      >
                        <span className="aui-num hidden text-[0.6875rem] text-ds-muted group-hover:inline">
                          {formatCount(item.events)}
                        </span>
                        <div
                          className="w-full max-w-9 rounded-t-sm bg-ds-accent/85 transition-opacity group-hover:bg-ds-accent"
                          style={{ height: `${pct}%` }}
                        />
                      </div>
                    );
                  })}
                </div>
                <div className="flex items-center justify-between border-t border-ds-line pt-2 text-[0.6875rem] text-ds-muted">
                  <span className="aui-num">{volumeBars.items[0]?.day ?? "-"}</span>
                  <span className="aui-num">
                    Peak: {formatCount(volumeBars.maxVal)} / day
                  </span>
                  <span className="aui-num">
                    {volumeBars.items[volumeBars.items.length - 1]?.day ?? "-"}
                  </span>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <div className="flex min-w-0 flex-col gap-6">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-2">
              <div>
                <CardTitle>Consent scope (30d)</CardTitle>
                <CardDescription>Enforced on every event before routing.</CardDescription>
              </div>
              <ShieldCheck className="size-4 text-ds-muted" aria-hidden="true" />
            </CardHeader>
            <CardContent className="space-y-3">
              {overview.consent_breakdown.length === 0 ? (
                <p className="text-xs text-ds-muted">No recent consent telemetry.</p>
              ) : (
                overview.consent_breakdown.map((row) => {
                  const share = consentTotal > 0 ? row.count / consentTotal : 0;
                  return (
                    <div key={row.scope} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-ds-foreground">
                          {humanizeConsentScope(row.scope)}
                        </span>
                        <span className="aui-num text-ds-muted">
                          {formatCount(row.count)} ({formatRate(share)})
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-ds-subtle">
                        <div
                          className="h-full rounded-full bg-ds-accent"
                          style={{ width: `${Math.max(2, Math.round(share * 100))}%` }}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-2">
              <div>
                <CardTitle>Top event names (30d)</CardTitle>
                <CardDescription>Most frequent incoming event types.</CardDescription>
              </div>
              <Database className="size-4 text-ds-muted" aria-hidden="true" />
            </CardHeader>
            <CardContent className="space-y-2.5">
              {overview.top_event_names.length === 0 ? (
                <p className="text-xs text-ds-muted">No events recorded in the last 30 days.</p>
              ) : (
                overview.top_event_names.slice(0, 6).map((item) => {
                  const widthPct =
                    topEventsMax > 0
                      ? Math.max(4, Math.round((item.count / topEventsMax) * 100))
                      : 4;
                  return (
                    <div key={item.event_name} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <Link
                          href={`/debugger?event=${encodeURIComponent(item.event_name)}`}
                          className="truncate font-medium text-ds-foreground hover:text-ds-accent hover:underline"
                        >
                          {item.event_name}
                        </Link>
                        <span className="aui-num shrink-0 text-ds-muted">
                          {formatCount(item.count)}
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-ds-subtle">
                        <div
                          className="h-full rounded-full bg-ds-accent/70"
                          style={{ width: `${widthPct}%` }}
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Quick Summary Tables: Sources & Destinations */}
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <div>
              <CardTitle>Active sources</CardTitle>
              <CardDescription>Highest-volume ingest sources in this workspace.</CardDescription>
            </div>
            <Link
              href="/sources"
              className="text-xs font-medium text-ds-accent hover:underline"
            >
              All sources
            </Link>
          </CardHeader>
          <CardContent>
            {overview.sources_summary.length === 0 ? (
              <p className="text-xs text-ds-muted">No sources configured yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Source</th>
                      <th className="py-2 pr-3 font-medium">Consent</th>
                      <th className="py-2 pr-3 text-right font-medium">24h</th>
                      <th className="py-2 text-right font-medium">Last event</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {overview.sources_summary.slice(0, 6).map((src) => (
                      <tr key={src.id} className="hover:bg-ds-subtle/60">
                        <td className="py-2.5 pr-3">
                          <Link
                            href={`/debugger?source=${encodeURIComponent(src.id)}`}
                            className="font-medium text-ds-foreground hover:text-ds-accent hover:underline"
                          >
                            {humanizeSourceName(src.name, src.kind)}
                          </Link>
                          <div className="text-[0.6875rem] text-ds-muted">
                            {humanizeSourceKind(src.kind)}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <ConsentPill scope={src.default_consent_scope} />
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right font-medium text-ds-foreground">
                          {formatCount(src.events_24h)}
                        </td>
                        <td className="aui-num py-2.5 text-right text-ds-muted">
                          {formatRelativeTime(src.last_event_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2">
            <div>
              <CardTitle>Destinations</CardTitle>
              <CardDescription>24h delivery outcomes and circuit breaker state.</CardDescription>
            </div>
            <Link
              href="/destinations"
              className="text-xs font-medium text-ds-accent hover:underline"
            >
              All destinations
            </Link>
          </CardHeader>
          <CardContent>
            {overview.destinations_summary.length === 0 ? (
              <p className="text-xs text-ds-muted">No destinations configured yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-ds-line text-ds-muted">
                      <th className="py-2 pr-3 font-medium">Destination</th>
                      <th className="py-2 pr-3 font-medium">Status</th>
                      <th className="py-2 pr-3 text-right font-medium">Delivered</th>
                      <th className="py-2 text-right font-medium">Success</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ds-line-soft">
                    {overview.destinations_summary.slice(0, 6).map((dest) => (
                      <tr key={dest.id} className="hover:bg-ds-subtle/60">
                        <td className="py-2.5 pr-3">
                          <Link
                            href={`/destinations?selected=${encodeURIComponent(dest.id)}`}
                            className="font-medium text-ds-foreground hover:text-ds-accent hover:underline"
                          >
                            {dest.name}
                          </Link>
                          <div className="text-[0.6875rem] text-ds-muted">
                            {humanizeDestinationType(dest.type)}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3">
                          <StatusPill
                            status={
                              dest.needs_reauth
                                ? "reauth"
                                : dest.paused_reason
                                  ? "paused"
                                  : dest.enabled
                                    ? "active"
                                    : "disabled"
                            }
                            label={
                              dest.needs_reauth
                                ? "Needs reauth"
                                : dest.paused_reason
                                  ? "Paused"
                                  : dest.enabled
                                    ? "Enabled"
                                    : "Disabled"
                            }
                          />
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right font-medium text-ds-foreground">
                          {formatCount(dest.delivered_24h)}
                        </td>
                        <td className="aui-num py-2.5 text-right text-ds-muted">
                          {formatRate(dest.success_rate_24h)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
