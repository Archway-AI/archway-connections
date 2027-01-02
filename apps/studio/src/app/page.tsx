"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, TriangleAlert } from "lucide-react";
import { PageActions } from "@archwayai/ui/frame";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  Chart,
  Disclosure,
  Facts,
  MetricStrip,
} from "@archwayai/ui/ui";
import { AddSourceModal } from "../components/AddSourceModal.tsx";
import { MoreActions } from "../components/MoreActions.tsx";
import { OverviewLoading, OverviewRange } from "../components/OverviewLoading.tsx";
import { ProviderMark } from "../components/ProviderMark.tsx";
import { DestinationStatus } from "../components/StatusPill.tsx";
import { useStudio } from "../components/StudioProvider.tsx";
import {
  deriveDay0Lifecycle,
  eventLabel,
  formatCount,
  formatRate,
  humanizeSourceName,
  humanizeSourceKind,
  humanizeConsentScope,
} from "../lib/format.ts";
import type { DestinationRecord } from "../lib/types.ts";

export default function StudioOverviewPage() {
  const { overview, overviewLoading, refreshOverview, canWrite, fetchJson } = useStudio();
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [destinations, setDestinations] = useState<readonly DestinationRecord[] | null>(null);
  const [destinationsError, setDestinationsError] = useState<string | null>(null);
  const [retryingDestinations, setRetryingDestinations] = useState(false);

  const loadDestinations = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const data = await fetchJson<readonly DestinationRecord[]>("/api/studio/destinations", signal);
        setDestinations(Array.isArray(data) ? data : []);
        setDestinationsError(null);
      } catch (err) {
        if (signal?.aborted) return;
        setDestinationsError(err instanceof Error ? err.message : "Failed to load destinations.");
      } finally {
        if (!signal) setRetryingDestinations(false);
      }
    },
    [fetchJson],
  );

  // Routing filters live on destination records, so re-fetch whenever the overview snapshot changes.
  useEffect(() => {
    if (!overview) return;
    const controller = new AbortController();
    void loadDestinations(controller.signal);
    return () => controller.abort();
  }, [overview, loadDestinations]);

  const lifecycle = useMemo(() => deriveDay0Lifecycle(overview?.counts ?? null), [overview?.counts]);

  if (!overview) return overviewLoading ? <OverviewLoading message="Loading Connections…" /> : null;
  const c = overview.counts;
  const shownDestinations = destinations ?? overview.destinations_summary;
  const attention = shownDestinations.filter((destination) => destination.needs_reauth || destination.paused_reason);
  const failedForGood = c.deliveries_dead_total > 0 && (
    <Link className="text-ds-muted hover:underline" aria-label="View queue" href="/destinations?tab=dlq">
      Failed for good {formatCount(c.deliveries_dead_total)}
    </Link>
  );
  const byId = new Map(overview.destinations_summary.map((item) => [item.id, item]));
  const queueDestination = c.deliveries_pending > 0
    ? shownDestinations.find(d => byId.get(d.id)?.pending === c.deliveries_pending)
    : undefined;
  const deliveryNotices = (attention.length > 0 || (lifecycle.isDay0 && failedForGood)) && (
    <section aria-label="Delivery notices" className="divide-y divide-ds-line rounded-ds-md border border-ds-line bg-ds-subtle text-sm">
      {attention.map((destination) => {
        const pending = byId.get(destination.id)?.pending;
        return (
        <div key={destination.id} className="flex flex-wrap items-center gap-2 px-4 py-2.5">
          <TriangleAlert className="size-4 shrink-0 text-ds-danger" aria-hidden="true" />
          <span className="font-medium">{destination.name}{destination.needs_reauth && " signed out."}</span>
          {destination.needs_reauth ? pending != null && <span className="text-[13px] text-ds-muted">
            {formatCount(pending)} {pending === 1 ? "event is" : "events are"} waiting to send.
          </span> : <DestinationStatus destination={destination} />}
          {destination.paused_reason && <span className="break-words text-[13px] text-ds-muted">{destination.paused_reason}</span>}
          <Link className="ml-auto rounded-ds-sm border border-ds-line bg-ds-card px-3 py-1.5 text-[13px] font-medium"
            href={`/destinations/${encodeURIComponent(destination.id)}${destination.needs_reauth ? "?tab=settings" : ""}`}>
            {destination.needs_reauth ? "Review connection" : "View destination"}
          </Link>
        </div>
      ); })}
      {lifecycle.isDay0 && failedForGood && <p className="px-4 py-2.5">{failedForGood}</p>}
    </section>
  );
  const currentStep = lifecycle.steps.findIndex((step) => !step.completed);
  const setup = (
    <section className="grid max-w-[760px] gap-4">
      <h2 className="text-[15px] font-semibold">Set up Connections</h2>
      <Card>
        <ol className="divide-y divide-ds-line">
          {lifecycle.steps.map((step, i) => (
            <li className="flex flex-wrap items-center gap-3 p-4 text-sm" key={step.id}>
              <span aria-hidden="true" className={
                "grid size-6 shrink-0 place-items-center rounded-full border border-ds-edge text-xs " +
                (step.completed ? "bg-ds-foreground text-ds-ground" : "text-ds-dim")
              }>{step.completed ? <Check className="size-3" /> : i + 1}</span>
              <div className="min-w-36 flex-1">
                <p className="font-medium">
                  {["Connect a source", "Check that events arrive", "Add a destination"][i]}
                </p>
                <p className="text-[13px] text-ds-muted">
                  {
                    [
                      "Your Shopify store, your website or your own server",
                      "Place a test order or open a page on your store",
                      "Send events to ads, analytics or your customer tools",
                    ][i]
                  }
                </p>
              </div>
              {step.completed ? (
                <Link className="text-[13px] text-ds-muted" href={step.href}>Done</Link>
              ) : canWrite && step.id === "source" ? (
                <Button variant={i === currentStep ? "primary" : "secondary"} size="sm" onClick={() => setAddSourceOpen(true)}>
                  Add source
                </Button>
              ) : (
                <Link
                  className={
                    "rounded-ds-sm border border-ds-line px-3 py-1.5 text-[13px] font-medium " +
                    (i === currentStep
                      ? "bg-ds-foreground text-ds-ground"
                      : "")
                  }
                  href={canWrite && step.id === "destination" ? "/destinations?add=1" : step.href}
                >
                  {step.id === "events"
                    ? "Open activity"
                    : step.id === "destination" && canWrite
                      ? "Add destination"
                      : step.actionLabel}
                </Link>
              )}
            </li>
          ))}
        </ol>
      </Card>
      <p className="text-[13px] text-ds-muted">
        {lifecycle.completedCount} of {lifecycle.totalSteps} done
      </p>
    </section>
  );
  const total = overview.consent_breakdown.reduce((n, e) => n + e.count, 0);
  const modal = <AddSourceModal open={addSourceOpen} onOpenChange={setAddSourceOpen} />;
  const refresh = <MoreActions onRefresh={() => void refreshOverview()} refreshing={overviewLoading} />;
  if (lifecycle.isDay0)
    return (
      <>
        {deliveryNotices}
      {c.deliveries_uncertain_24h > 0 && <p role="status">{formatCount(c.deliveries_uncertain_24h)} uncertain deliveries in the last 24 hours.</p>}
        {setup}
        <PageActions>{refresh}</PageActions>
        {modal}
      </>
    );
  const list = "flex min-w-0 flex-wrap items-center gap-3 border-t border-ds-line first-of-type:border-t-0 px-4 text-sm hover:bg-ds-hover";
  return (
    <div className="grid min-w-0 gap-5">
      <PageActions>
        {refresh}
        <OverviewRange />
      </PageActions>
      {deliveryNotices}
      {c.deliveries_uncertain_24h > 0 && <p role="status">{formatCount(c.deliveries_uncertain_24h)} uncertain deliveries in the last 24 hours.</p>}
      <MetricStrip
        label="Store activity"
        items={[
          { label: "Events received", value: formatCount(c.events_24h), caption: <span className="text-[13px] text-ds-dim">{formatCount(c.sources_active)} {c.sources_active !== c.sources_total && "active "}{c.sources_active === 1 ? "source" : "sources"}</span> },
          { label: "Failed to send", value: formatCount(c.deliveries_failed_24h), caption: failedForGood },
          { label: "Waiting to send", value: formatCount(c.deliveries_pending), caption: <span className="text-[13px] text-ds-dim">{queueDestination ? "All for " + queueDestination.name : "Current queue"}</span> },
          {
            label: "People",
            value:
              overview.cdp_enabled && c.cdp_profiles_total != null ? formatCount(c.cdp_profiles_total) : null,
            caption:
              overview.cdp_enabled && c.cdp_identities_total != null
                ? <span className="text-[13px] text-ds-dim">{formatCount(c.cdp_identities_total)} identities</span>
                : undefined,
          },
        ]}
      />
      <div className="grid min-w-0 items-start gap-5 md:grid-cols-2">
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <h2 data-slot="card-title" className="m-0 text-sm leading-5 font-medium text-ds-foreground">From</h2>
            <Link className="text-[13px] font-medium text-ds-muted" href="/sources">
              All sources
            </Link>
          </CardHeader>
          {overview.sources_summary.map((r) => (
            <Link key={r.id} href={"/sources/" + encodeURIComponent(r.id)} className={list + " py-2"}>
              <ProviderMark kind={r.kind} />
              <span className="min-w-0 flex-1 break-words font-medium">{humanizeSourceName(r.name, r.kind)}
                <span className="block text-[13px] font-normal text-ds-muted">{humanizeSourceKind(r.kind)}</span>
              </span>
              {r.disabled && <Badge tone="idle">Off</Badge>}
              <span className="aui-num font-medium">{formatCount(r.events_24h)}</span>
            </Link>
          ))}
        </Card>
        <Card>
          <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
            <h2 data-slot="card-title" className="m-0 text-sm leading-5 font-medium text-ds-foreground">To</h2>
            <Link className="text-[13px] font-medium text-ds-muted" href="/destinations">
              All destinations
            </Link>
          </CardHeader>
          {!destinationsError && shownDestinations.length > 0 && (
            <p className="px-4 pb-2 text-right text-[13px] text-ds-muted">Acceptance rate, 24 h</p>
          )}
          {destinationsError ? (
            <div role="alert" className="m-4 flex flex-wrap items-center gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-sm">
              <TriangleAlert className="size-4 shrink-0 text-ds-warning" aria-hidden="true" />
              <span className="min-w-0 flex-1">Could not load destinations{destinationsError === "The request failed. Try again." ? null : <span className="block text-[13px]">{destinationsError}</span>}</span>
              <Button variant="secondary" size="sm" disabled={retryingDestinations} onClick={() => {
                setRetryingDestinations(true);
                void loadDestinations();
              }}>Try again</Button>
            </div>
          ) : shownDestinations.map((d) => (
            <Link key={d.id} href={"/destinations/" + encodeURIComponent(d.id)} className={list + " min-h-[34px]"}>
              <ProviderMark kind={d.type} />
              <span className="min-w-0 flex-1 break-words font-medium">{d.name}</span>
              <DestinationStatus destination={d} />
              <span className={d.needs_reauth ? "aui-num text-ds-danger" : "aui-num"} title="Acceptance rate, 24 h">
                <span className="sr-only">Acceptance rate, 24 h </span>{formatRate(byId.get(d.id)?.success_rate_24h)}
              </span>
            </Link>
          ))}
          {!destinationsError && !shownDestinations.length && (
            <Link href={canWrite ? "/destinations?add=1" : "/destinations"} className={list + " py-3"}>
              {canWrite ? "Add destination" : "No destinations yet"}
            </Link>
          )}
        </Card>
      </div>
      <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <h2 data-slot="card-title" className="m-0 text-sm leading-5 font-medium text-ds-foreground">Events a day</h2>
            <span className="text-[13px] text-ds-muted">Last 14 days</span>
          </CardHeader>
          <CardContent>
            <Chart
              kind="bars"
              label="Events per day"
              className="overview-volume"
              data={overview.event_volume_daily.map((d) => ({
                label: new Date(d.day).toLocaleDateString("en-GB", {
                  day: "numeric",
                  month: "short",
                  timeZone: "UTC",
                }),
                value: d.events,
              }))}
            />
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <h2 data-slot="card-title" className="m-0 text-sm leading-5 font-medium text-ds-foreground">Consent on events</h2>
            <span className="text-[13px] text-ds-muted">Last 30 days</span>
          </CardHeader>
          {total ? <ul aria-label="Consent" className="divide-y divide-ds-line text-sm">
            {overview.consent_breakdown.map(({scope, count}) => (
              <li key={scope} className="flex items-center gap-3 px-4 py-3">
                <span className="flex-1">{scope === "analytics" ? "Analytics only" :
                  scope === "unknown" ? "Not known" : scope === "denied" ? "Refused" : humanizeConsentScope(scope)}</span>
                <span aria-hidden className="h-1.5 w-1/4 rounded-full bg-ds-subtle">
                  <span className="block h-full rounded-full bg-[var(--ds-chart-teal)]" style={{width: 100 * count / total + "%"}} />
                </span>
                <span className="aui-num w-12 text-right font-medium">{formatRate(count / total)}</span>
              </li>
            ))}
          </ul> : <p className="p-4">No events yet</p>}
        </Card>
      </div>
      <div className="flex flex-wrap items-start gap-5">
      <Disclosure className="min-w-0 open:w-full open:rounded-ds-md open:border open:border-ds-line [&_summary]:flex-row-reverse open:[&>summary]:justify-between open:[&>summary]:px-4 [&>summary]:font-medium! open:[&>summary]:min-h-11 open:[&>summary]:text-sm! open:[&>summary]:text-ds-foreground!" summary="More numbers">
        <div className="grid min-w-0 gap-4 border-t border-ds-line md:grid-cols-2 [&_dd]:text-[13px]!">
        <Facts
          items={[
            { label: "Events received in total", value: formatCount(c.events_total) },
            { label: "Accepted, 24 h", value: formatCount(c.deliveries_delivered_24h) },
            { label: "No consent, 24 h", value: formatCount(c.deliveries_blocked_consent_24h) },
            { label: "Failed for good", value: formatCount(c.deliveries_dead_total) },

            {
              label: "Active sources",
              value: formatCount(c.sources_active) + " of " + formatCount(c.sources_total),
            },
            {
              label: "Active destinations",
              value: formatCount(c.destinations_enabled) + " of " + formatCount(c.destinations_total),
            },
          ]} />
        <Facts items={[
            { label: "Paused destinations", value: formatCount(c.destinations_paused) },
            { label: "Attributed orders", value: formatCount(c.order_attribution_total) },
            { label: "Store orders", value: formatCount(c.cdp_commerce_orders_total) },
            { label: "Consent entries", value: formatCount(c.cdp_consent_total) },
            { label: "Active warehouse syncs", value: formatCount(c.retl_syncs_enabled) },
            { label: "Active rule sets", value: formatCount(c.tracking_plans_active) },
          ]}
        />
        </div>
        {overview.top_event_names.length > 0 && <Disclosure className="px-4" summary="For developers">
          <Facts items={overview.top_event_names.map((e) => ({
            label: eventLabel(e.event_name) + " in 30 days", value: formatCount(e.count),
          }))} />
        </Disclosure>}
      </Disclosure>
      <Disclosure className="min-w-0 open:w-full [&_summary]:flex-row-reverse [&_summary]:font-medium!" summary="Setup">{setup}</Disclosure>
      </div>
      {modal}
    </div>
  );
}
