// Metrics Explorer: event types with 24h, 7d and 30d volume, property shapes (keys and types only), and a segment builder per event.

import type { EventAggregate } from "../model/audience-builder.ts";
import { EVENT_AGGREGATES } from "../model/audience-builder.ts";
import { buildMetricsCatalog, formatMetricCount, metricSegmentIr } from "../model/metrics-catalog.ts";
import type { MetricEntry, MetricsCatalog } from "../model/metrics-catalog.ts";
import { actionButton, badge, button, el, empty, field, input, kv, replace, select, table, when } from "../dom.ts";
import type { ViewContext } from "./context.ts";
import { section } from "./context.ts";
import { setAudienceSeed } from "./audiences.ts";

const MAX_SHOWN_PROPERTIES = 12;

export function metricsView(ctx: ViewContext): HTMLElement {
  const summaryBox = el("div", { class: "stack" });
  const tableBox = el("div", { class: "stack" });
  const segmentBox = el("div", { class: "stack" });
  let catalog: MetricsCatalog | null = null;

  const load = async () => {
    replace(summaryBox, el("p", { class: "muted" }, "Reading events…"));
    try {
      const [events, top] = await Promise.all([ctx.api.listEvents({ limit: 200 }), ctx.api.studioOverviewTopEvents().catch(() => [])]);
      catalog = buildMetricsCatalog({
        events: events.map((e) => ({ event_name: e.event_name, received_at: e.received_at, payload: e.payload })),
        topEventNames: top, now: new Date(),
      });
      render(catalog);
    } catch (err) {
      replace(summaryBox);
      ctx.fail(err, "load metrics");
    }
  };

  const render = (c: MetricsCatalog) => {
    replace(summaryBox,
      el("p", { class: "muted" },
        `Volumes come from the newest ${c.sample.size} events${c.sample.oldest_received_at ? `, back to ${when(c.sample.oldest_received_at)}` : ""}. `
        + "A count marked ≥ is a lower bound: the sample does not reach back that far, so the real number is higher. "
        + "30-day counts for the ten busiest events are exact. Property values are never shown, only keys and types."),
      button("Refresh", () => void load(), { class: "ghost" }));
    replace(tableBox, c.metrics.length ? table(["Event", "24h", "7d", "30d", "Last seen", "Sampled properties", "Segment"], c.metrics.map((m) => ({
      cells: [
        el("span", { class: "mono" }, m.event_name),
        formatMetricCount(m.volume["24h"]), formatMetricCount(m.volume["7d"]), formatMetricCount(m.volume["30d"]),
        when(m.last_seen_at),
        propertyBadges(m),
        actionButton("Build segment", () => openSegment(m), `Build a segment from ${m.event_name}`),
      ],
    }))) : empty("No events yet."));
  };

  const propertyBadges = (m: MetricEntry) => m.properties.length
    ? el("div", { class: "row" }, m.properties.slice(0, MAX_SHOWN_PROPERTIES).map((p) => badge(`${p.key}: ${p.types.join(" | ")}`)),
      m.properties.length > MAX_SHOWN_PROPERTIES ? el("span", { class: "muted" }, `+${m.properties.length - MAX_SHOWN_PROPERTIES} more`) : null)
    : "—";

  const openSegment = (m: MetricEntry) => {
    let minCount = 1;
    let days = 30;
    let aggregate: EventAggregate = "count";
    let aggregateField = "";
    const numeric = m.properties.filter((p) => p.types.includes("number")).map((p) => p.key);
    const name = input({ autocomplete: "off", placeholder: "Audience name", value: `${m.event_name} in the last 30 days` });
    const problems = el("div", { class: "stack" });
    const listId = "metric-numeric-props";
    const build = () => {
      const result = metricSegmentIr({
        workspaceId: ctx.api.workspace, eventName: m.event_name, minCount, days,
        ...(aggregate === "count" ? {} : { aggregate, aggregateField }),
      });
      if (result.ok) replace(problems);
      else replace(problems, el("ul", { class: "status warn" }, result.issues.map((i) => el("li", undefined, i.message))));
      return result.ok ? (result.ir as never) : null;
    };
    const fieldBox = el("div", { class: "stack" });
    const renderField = () => replace(fieldBox, aggregate === "count" ? null : field("Numeric property",
      input({ class: "mono", autocomplete: "off", list: listId, placeholder: numeric[0] ?? "value_minor", value: aggregateField }, (v) => { aggregateField = v; })));
    renderField();
    replace(segmentBox, section(`Build a segment from ${m.event_name}`,
      el("datalist", { id: listId }, numeric.map((n) => el("option", { value: n }))),
      kv([["Last 30 days", formatMetricCount(m.volume["30d"])]]),
      el("div", { class: "row" },
        field("Measure", select<EventAggregate>(EVENT_AGGREGATES, aggregate, (v) => { aggregate = v; renderField(); })),
        field(aggregate === "count" ? "At least (times)" : "At least (value)", input({ type: "number", value: minCount, min: 0, step: "any" }, (v) => { minCount = Number(v); })),
        field("In the last (days)", input({ type: "number", value: days, min: 1, max: 3650 }, (v) => { days = Number(v); }))),
      fieldBox,
      field("Audience name", name),
      problems,
      el("div", { class: "row" },
        button("Save audience", async () => {
          const ir = build();
          const title = name.value.trim();
          if (!ir) return;
          if (!title) return ctx.status("Name the audience first.", "warn");
          try {
            const r = await ctx.api.saveAudience({ name: title, ir });
            ctx.status(`Saved “${r.name}” (${r.portability_tier}).`, "ok");
          } catch (err) {
            ctx.fail(err, "save the audience");
          }
        }),
        button("Open in the builder", () => {
          const ir = build();
          if (!ir) return;
          setAudienceSeed(ir, name.value.trim());
          ctx.open("audiences");
        }, { class: "ghost" }),
        button("Close", () => replace(segmentBox), { class: "ghost" }))));
  };

  void load();
  return el("div", { class: "stack" }, section("Event metrics", summaryBox, tableBox), segmentBox);
}
