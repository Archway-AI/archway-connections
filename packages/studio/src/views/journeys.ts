// View 5: journey canvas (SVG), per-node status with a typed confirmation before `live`, runs, and the 30-day virtual-clock simulator.

import type { JourneyNodeStatus, JourneySummary, SimulationProfileInput } from "../api-client.ts";
import { isCdpDisabled } from "../api-client.ts";
import { badge, button, confirmDialog, el, empty, field, input, json, replace, select, svg, table, when } from "../dom.ts";
import { clockTimeline, edgePath, formatDuration, layoutJourney, NODE_STATUSES, SAMPLE_JOURNEY, SAMPLE_PROFILES, statusChangeWarning, TILE_H, TILE_W } from "../model/journey-layout.ts";
import type { GraphShape, Layout } from "../model/journey-layout.ts";
import type { ViewContext } from "./context.ts";
import { cdpDisabledState, section } from "./context.ts";

const STATUS_TONE: Readonly<Record<JourneyNodeStatus, "ok" | "warn" | "accent" | "neutral">> = { live: "ok", manual: "warn", draft: "accent", disabled: "neutral" };

function parseGraph(text: string): { readonly ok: true; readonly graph: GraphShape } | { readonly ok: false; readonly message: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ok: false, message: `Not valid JSON: ${err instanceof Error ? err.message : "syntax error"}` };
  }
  const g = raw as Partial<GraphShape> | null;
  if (!g || typeof g !== "object" || typeof g.entryNodeId !== "string" || !Array.isArray(g.nodes) || !g.nodes.every((n) => n && typeof n.id === "string" && typeof n.type === "string")) {
    return { ok: false, message: "A journey graph has entryNodeId and a nodes array of { id, type }." };
  }
  return { ok: true, graph: g as GraphShape };
}

export function renderCanvas(layout: Layout, opts: { readonly selected: string | null; readonly statuses: Readonly<Record<string, JourneyNodeStatus>>; readonly arrivals: Readonly<Record<string, number>>; readonly onSelect: (id: string) => void }): SVGElement {
  const byId = new Map(layout.boxes.map((b) => [b.id, b]));
  const root = svg("svg", { viewBox: `0 0 ${layout.width} ${layout.height}`, width: layout.width, height: layout.height, role: "img", "aria-label": "Journey graph" },
    svg("defs", undefined, svg("marker", { id: "arrow", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" }, svg("path", { d: "M 0 0 L 10 5 L 0 10 z", class: "arrow" }))));
  for (const e of layout.edges) {
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    if (!from || !to) continue;
    root.appendChild(svg("path", { d: edgePath(from, to, e.back), class: e.back ? "edge back" : "edge", "marker-end": "url(#arrow)" }));
    if (e.label) {
      const x = e.back ? (from.x + to.x) / 2 + TILE_W / 2 : (from.x + TILE_W + to.x) / 2;
      const y = e.back ? Math.max(from.y, to.y) + TILE_H + 18 : (from.y + to.y) / 2 + TILE_H / 2 - 4;
      root.appendChild(svg("text", { x, y, class: "edge-label", "text-anchor": "middle" }, e.label));
    }
  }
  for (const b of layout.boxes) {
    const status = opts.statuses[b.id];
    const arrivals = opts.arrivals[b.id];
    const g = svg("g", { class: `tile${b.effect ? " risk" : ""}${opts.selected === b.id ? " selected" : ""}`, transform: `translate(${b.x} ${b.y})`, tabindex: 0, role: "button", "aria-label": `${b.title} ${b.id}` },
      svg("rect", { width: TILE_W, height: TILE_H, rx: 8 }),
      svg("text", { x: 10, y: 20 }, `${b.title}${status ? ` · ${status}` : ""}${b.reachable ? "" : " · unreachable"}`),
      svg("text", { x: 10, y: 38, class: "sub" }, b.id),
      svg("text", { x: 10, y: 54, class: "sub" }, `${b.detail.slice(0, 30)}${arrivals !== undefined ? ` · ${arrivals} in sim` : ""}`));
    g.addEventListener("click", () => opts.onSelect(b.id));
    g.addEventListener("keydown", (ev) => {
      if ((ev as KeyboardEvent).key === "Enter") opts.onSelect(b.id);
    });
    root.appendChild(g);
  }
  return root;
}

export function journeysView(ctx: ViewContext): HTMLElement {
  const root = el("div", { class: "stack" }, el("p", { class: "muted" }, "Loading journeys…"));
  void ctx.api.listJourneys().then((r) => replace(root, canvasStudio(ctx, r.journeys))).catch((err) => {
    if (isCdpDisabled(err)) return replace(root, cdpDisabledState());
    replace(root);
    ctx.fail(err, "load journeys");
  });
  return root;
}

function canvasStudio(ctx: ViewContext, journeys: readonly JourneySummary[]): HTMLElement {
  let graph: GraphShape = SAMPLE_JOURNEY as unknown as GraphShape;
  let selectedNode: string | null = null;
  let journeyId = "";
  const statuses: Record<string, JourneyNodeStatus> = {};
  let arrivals: Readonly<Record<string, number>> = {};
  const graphText = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Journey graph JSON" });
  graphText.value = JSON.stringify(SAMPLE_JOURNEY, null, 2);
  const canvasBox = el("div", { class: "canvas" });
  const issuesBox = el("div", { class: "stack" });
  const nodeBox = el("div", { class: "stack" }, empty("Select a tile to see its settings and status."));
  const runsBox = el("div", { class: "stack" });
  const simBox = el("div", { class: "stack" });
  const profilesText = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Simulation profiles JSON" });
  profilesText.value = JSON.stringify(SAMPLE_PROFILES, null, 2);
  const horizonDays = input({ type: "number", value: 30, min: 1, max: 365 });

  const draw = () => {
    const layout = layoutJourney(graph);
    replace(canvasBox, renderCanvas(layout, { selected: selectedNode, statuses, arrivals, onSelect: (id) => { selectedNode = id; draw(); renderNode(); } }));
    replace(issuesBox, layout.issues.length ? el("ul", { class: "status warn" }, layout.issues.map((i) => el("li", undefined, i))) : null);
  };
  const reparse = () => {
    const parsed = parseGraph(graphText.value);
    if (!parsed.ok) return replace(issuesBox, el("p", { class: "status error" }, parsed.message));
    graph = parsed.graph;
    arrivals = {};
    if (selectedNode && !graph.nodes.some((n) => n.id === selectedNode)) selectedNode = null;
    draw();
    renderNode();
  };

  const renderNode = () => {
    const node = graph.nodes.find((n) => n.id === selectedNode);
    if (!node) return replace(nodeBox, empty("Select a tile to see its settings and status."));
    let next: JourneyNodeStatus = statuses[node.id] ?? "draft";
    replace(nodeBox,
      el("h3", undefined, node.id),
      json(node),
      el("div", { class: "row" },
        field("Status", select(NODE_STATUSES, next, (v) => { next = v; })),
        button("Apply status", async () => {
          if (!journeyId) return ctx.status("Choose a saved journey first. Statuses apply to a saved journey.", "warn");
          const warning = statusChangeWarning(node.type, statuses[node.id], next);
          if (warning) {
            const ok = await confirmDialog(`Set ${node.id} live?`, el("p", { class: "status warn" }, warning), "Go live", { tone: "danger", typeToConfirm: node.id });
            if (!ok) return;
          }
          try {
            const r = await ctx.api.setJourneyNodeStatus(journeyId, node.id, next);
            statuses[r.node_id] = r.status;
            ctx.status(`${r.node_id} is now ${r.status}.`, "ok");
            draw();
            renderNode();
          } catch (err) {
            ctx.fail(err, "change the node status");
          }
        })),
      statuses[node.id] ? badge(statuses[node.id]!, STATUS_TONE[statuses[node.id]!]) : badge("status not changed in this session"));
  };

  const loadRuns = async () => {
    if (!journeyId) return replace(runsBox);
    try {
      const { runs } = await ctx.api.journeyRuns(journeyId, { limit: 50 });
      replace(runsBox, runs.length ? table(["Updated", "Profile", "Node", "Status", "Next wake"], runs.map((r) => ({
        cells: [when(r.updated_at), el("span", { class: "mono" }, r.profile_id), el("span", { class: "mono" }, r.current_node_id ?? "—"), badge(r.status, r.status === "failed" ? "danger" : r.status === "completed" ? "ok" : "neutral"), when(r.next_wake_at)],
      }))) : empty("No runs for this journey."));
    } catch (err) {
      ctx.fail(err, "load runs");
    }
  };

  const simulate = async () => {
    let profiles: SimulationProfileInput[];
    try {
      profiles = JSON.parse(profilesText.value) as SimulationProfileInput[];
      if (!Array.isArray(profiles) || profiles.length === 0) throw new Error();
    } catch {
      return ctx.status("Profiles must be a JSON array with at least one profile.", "warn");
    }
    const days = Number(horizonDays.value);
    if (!Number.isInteger(days) || days < 1 || days > 365) return ctx.status("The horizon is 1 to 365 days.", "warn");
    replace(simBox, el("p", { class: "muted" }, "Running the virtual clock…"));
    try {
      const report = await ctx.api.simulateJourney({ graph: graph as never, profiles, horizon_sec: days * 86_400, node_statuses: statuses });
      arrivals = report.tileArrivals;
      draw();
      replace(simBox,
        el("p", { class: "muted" }, `Simulated ${report.profiles.length} profile${report.profiles.length === 1 ? "" : "s"} over ${formatDuration(report.horizonSec)}. Nothing was sent.`),
        clockTimeline(report).map((p) => el("div", { class: "card soft stack" },
          el("div", { class: "row" }, el("strong", { class: "mono" }, p.profileId), badge(p.finalStatus, p.finalStatus === "completed" ? "ok" : p.finalStatus === "exited" ? "danger" : "warn"), p.exitReason ? badge(p.exitReason, "danger") : null),
          p.retractedOnExit.length ? el("p", { class: "status warn" }, `On exit the live runner retracts open in-app cards from: ${p.retractedOnExit.join(", ")}.`) : null,
          el("ol", { class: "timeline" }, p.steps.map((s) => el("li", { class: s.kind === "exit" ? "exit" : s.kind === "send" ? "verified" : s.kind === "branch" ? "browser" : "" },
            el("strong", undefined, `Day ${s.day}`), " ", el("span", { class: "muted" }, `+${formatDuration(s.atOffsetSec)}`), " ",
            el("span", { class: "mono" }, s.nodeId), " ", badge(s.outcome, s.kind === "exit" ? "danger" : s.kind === "send" ? "ok" : s.kind === "skip" ? "warn" : "neutral")))))));
    } catch (err) {
      replace(simBox);
      ctx.fail(err, "simulate the journey");
    }
  };

  graphText.addEventListener("change", reparse);
  draw();
  return el("div", { class: "stack" },
    section("Saved journeys",
      journeys.length ? table(["Journey", "Status", "Version", "Active runs", "Updated"], journeys.map((j) => ({
        selected: j.journey_id === journeyId,
        onSelect: () => { journeyId = j.journey_id; ctx.status(`Node status changes now apply to “${j.name}”.`); void loadRuns(); },
        cells: [j.name, badge(j.status, j.status === "active" ? "ok" : "neutral"), j.latest_version_num ?? "—", j.active_runs, when(j.updated_at)],
      }))) : empty("No saved journeys. Design one below and simulate it."),
      runsBox),
    el("div", { class: "split" },
      section("Journey canvas", canvasBox, issuesBox),
      section("Tile", nodeBox)),
    el("div", { class: "split" },
      section("Graph JSON", el("p", { class: "muted" }, "Edit the JourneyGraph and leave the field to redraw."), graphText, button("Redraw", reparse, { class: "ghost" })),
      section("30-day virtual clock",
        el("p", { class: "muted" }, "Runs the graph against synthetic profiles on a virtual clock. Disabled and manual tiles behave as their status says."),
        el("div", { class: "row" }, field("Horizon (days)", horizonDays), button("Run simulation", () => void simulate())),
        field("Profiles", profilesText),
        simBox)));
}
