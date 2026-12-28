"use client";

import { useEffect, useState } from "react";
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, SelectField } from "@archwayai/ui/ui";
import { useStudio } from "../../components/StudioProvider.tsx";
import type { LiftSummary } from "../../lib/cdp-types.ts";
import { formatCount, formatRate, formatCurrencyMinor, formatCurrencyEstimate } from "../../lib/format.ts";
import { ErrorAlert } from "../audiences/write-ui.tsx";

type Journey = { name: string; journey_id: string };
type Choice = { choose: "journey_version_ids" | "split_node_ids"; ids: string[] };
type Result = Choice | LiftSummary;
const path = "/api/studio/metrics/lift";
const labels: Record<string, string> = {
  no_assignments: "No assignments", unknown_allocation: "Missing allocation history",
  allocation_mismatch: "Unexpected group sizes", insufficient_sample: "Too few profiles",
  window_open: "Observation in progress", inconclusive: "Inconclusive",
  harm: "Potential harm", positive: "Positive estimate",
};

function LiftResult({ data }: { data: LiftSummary }) {
  const { experiment, arms, net_revenue_per_user: revenue } = data;
  const interval = revenue.ci95_minor;
  const { absolute_lift: difference, ci95 } = data.conversion;
  const estimate = (minor: number) => formatCurrencyEstimate(minor, data.currency);
  const decimal = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 2 });
  return (
    <div role="region" aria-label="Journey results" aria-live="polite" className="space-y-3 border-t border-ds-line pt-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Badge tone={experiment.status === "harm" ? "warn" : "neutral"}>{labels[experiment.status] ?? "Review required"}</Badge>
        <Button variant="secondary" size="sm" onClick={() => {
          const link = document.createElement("a");
          link.download = "journey-lift.json";
          link.href = "data:application/json;charset=utf-8," + encodeURIComponent(JSON.stringify(data, null, 2));
          link.click();
        }}>Export summary</Button>
      </div>
      {ci95 && ci95[1] < 0 && <p className="text-ds-danger">Conversion fell. The entire 95% interval is below zero.</p>}
      <p className="break-words text-xs text-ds-muted">
        {experiment.journey_version_id && <>Version {experiment.journey_version_id} · </>}
        {data.split_node_id && <>Split {data.split_node_id} · </>}{data.window_days} days per profile
      </p>
      <p>Conversion counts profiles with positive net revenue. Amounts are in {data.currency}.</p>
      <div className="grid gap-6 sm:grid-cols-2 sm:gap-8">
        {(["treatment", "holdout"] as const).map(key => {
          const arm = arms[key];
          const label = key === "treatment" ? "Treatment" : "Comparison group";
          const { profiles, converters, conversion_rate: rate, net_revenue_per_user_minor: average } = arm;
          return (
            <div key={key} role="group" aria-label={label} className="space-y-2 rounded-ds-md border border-ds-line p-4 tabular-nums">
              <h3 className="font-medium">{label}</h3>
              <p>{formatCount(profiles)} included of {formatCount(experiment.assigned_profiles[key])} assigned</p>
              {profiles === 0 ? <p className="text-ds-muted">No included profiles</p> : <>
                <p>{formatCount(converters)} of {formatCount(profiles)} converted ({formatRate(rate)})</p>
                {rate !== null && (
                  <div role="meter" aria-label={label + " conversions"} aria-valuemin={0}
                    aria-valuemax={profiles} aria-valuenow={converters} className="h-2 overflow-hidden rounded-full bg-ds-subtle">
                    <div className="h-full rounded-full bg-ds-accent" style={{ width: `${rate * 100}%` }} />
                  </div>
                )}
                <dl className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-1 text-right text-[13px] [&_dt]:text-ds-muted">
                  <dt className="text-left">Gross</dt><dd>{formatCurrencyMinor(arm.gross_revenue_minor, data.currency)}</dd>
                  <dt className="text-left">Refunds</dt><dd>{formatCurrencyMinor(arm.refunds_minor, data.currency)}</dd>
                  <dt className="text-left">Net</dt><dd>{formatCurrencyMinor(arm.net_revenue_minor, data.currency)}</dd>
                  <dt className="text-left">Net per profile</dt><dd>{average === null ? "Unavailable" : estimate(average)}</dd>
                </dl>
              </>}
            </div>
          );
        })}
      </div>
      <p className="text-xs text-ds-muted">
        Excluded {formatCount(data.excluded_profiles.suppressed)} suppressed and {formatCount(data.excluded_profiles.erased)} erased profiles.
        {" "}Open observation windows · {formatCount(experiment.incomplete_profiles)}. Late orders and refunds can change these results.
      </p>
      <p className="text-xs text-ds-muted">As of {data.as_of}</p>
      <div className="grid gap-2 rounded-ds-md border border-ds-line p-4 sm:grid-cols-[auto_1fr] sm:[&_p:nth-child(even)]:text-right">
      <p>Net revenue difference per profile</p>
      <p className="font-medium tabular-nums">
        {revenue.absolute_lift_minor === null ? "Unavailable" : estimate(revenue.absolute_lift_minor)}
        {interval ? ` · 95% interval ${estimate(interval[0])} to ${estimate(interval[1])}` : " · Interval unavailable"}
      </p>
      <p>Conversion difference in percentage points</p>
      <p className="font-medium tabular-nums">
        {difference === null ? "Unavailable" : decimal(difference * 100)}
        {ci95 ? ` · 95% interval ${decimal(ci95[0] * 100)} to ${decimal(ci95[1] * 100)}` : " · Interval unavailable"}
      </p>
      </div>
      <p className="text-xs text-ds-muted">
        {experiment.recommendation === "review_only" ? "Review only." : "Withhold activation."} This report cannot enable delivery or change a journey.
      </p>
    </div>
  );
}

export function JourneyLift() {
  const { fetchJson } = useStudio();
  const [journeys, setJourneys] = useState<Journey[]>([]);
  const [journey, setJourney] = useState("");
  const [currency, setCurrency] = useState("USD");
  const [selection, setSelection] = useState<Record<string, string>>({});
  const [report, setReport] = useState<{ key: string; result: Result }>();
  const [error, setError] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const key = new URLSearchParams({ journeyId: journey, currency, ...selection }).toString();
  const result = report?.key === key ? report.result : undefined;
  useEffect(() => {
    let current = true;
    setError(undefined);
    if (!journey) {
      fetchJson<{ journeys: Journey[] }>(path).then(({ journeys }) => {
        if (!current) return;
        setJourneys(journeys);
        setJourney(journeys[0]?.journey_id ?? "");
      }).catch(() => { if (current) setError("Could not load journeys."); });
    } else if (/^[A-Z]{3}$/.test(currency)) {
      fetchJson<Result>(path + "?" + key).then(result => {
        if (current) setReport({ key, result });
      }).catch(() => { if (current) setError("Could not load this comparison."); });
    }
    return () => { current = false; };
  }, [fetchJson, currency, key, journey, refresh]);
  if (!journeys.length && !error) return null;
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle>Journey lift</CardTitle>
          <Button variant="secondary" onClick={() => { setReport(undefined); setRefresh(v => v + 1); }}>Reload lift</Button>
        </div>
        <CardDescription>Compare net revenue for randomly assigned treatment and holdout groups. Suppressed and erased profiles are excluded.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-end gap-3">
          {journeys.length > 0 && <>
            <div className="min-w-0 flex-1 basis-56 space-y-1 text-sm">
              <span className="text-[13px] text-ds-dim">Journey</span>
              <SelectField aria-label="Journey" triggerClassName="text-[13px]! font-medium!" className="w-full" value={journey}
                options={journeys.map(j => ({ value: j.journey_id, label: j.name }))}
                onValueChange={value => { setJourney(value); setSelection({}); }} />
            </div>
            <label className="grid gap-1 text-sm">Currency
              <input className="w-24 rounded-ds-sm border border-ds-line bg-transparent px-3 py-2" value={currency}
                maxLength={3} onChange={e => setCurrency(e.target.value.toUpperCase())} />
            </label>
          </>}
        </div>
        <ErrorAlert message={error ?? null} />
        {!/^[A-Z]{3}$/.test(currency) ? <p>Enter a three-letter currency code.</p> :
          error ? null : !result ? <p role="status">Loading comparison…</p> :
          "choose" in result ? (
            <div className="space-y-2">
              <p>{result.choose === "journey_version_ids" ? "Choose one version to compare." : "Choose one split to compare."}</p>
              {result.ids.map(id => <Button key={id} variant="secondary" className="max-w-full whitespace-normal break-all"
                onClick={() => setSelection({ ...selection, [result.choose === "journey_version_ids" ? "journeyVersionId" : "splitNodeId"]: id })}>{id}</Button>)}
            </div>
          ) : <LiftResult data={result} />}
        {Object.keys(selection).length > 0 && <Button variant="secondary" onClick={() => setSelection({})}>Clear selection</Button>}
      </CardContent>
    </Card>
  );
}
