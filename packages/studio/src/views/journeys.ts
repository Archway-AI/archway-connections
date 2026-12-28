// View 5: journey canvas (SVG), per-node status with a typed confirmation before `live`, runs, the 30-day virtual-clock simulator,
// holdout lift (CUPED, mSPRT, SRM) for a saved journey, and the workspace frequency caps and quiet hours.

import type { FrequencyCapChannel, FrequencyCapEvalInput, FrequencyCapPolicyDto, JourneyNodeStatus, JourneySummary, SimulationProfileInput } from "../api-client.ts";
import { isCdpDisabled, StudioApiError } from "../api-client.ts";
import { badge, button, confirmDialog, dateField, el, empty, field, input, json, kv, metrics, replace, select, svg, table, tableLoading, when } from "../dom.ts";
import { FREQUENCY_CAP_SCOPES, describeFrequencyCaps, liftQueryFromForm, STARTER_FREQUENCY_CAPS, summarizeHoldoutLift, validateFrequencyCapDraft } from "../model/experiments-and-caps.ts";
import type { HoldoutLiftSummary, LiftEstimate, Tone } from "../model/experiments-and-caps.ts";
import { clockTimeline, edgePath, formatDuration, layoutJourney, NODE_STATUSES, SAMPLE_JOURNEY, SAMPLE_PROFILES, statusChangeWarning, TILE_H, TILE_W } from "../model/journey-layout.ts";
import type { GraphNode, GraphShape, Layout } from "../model/journey-layout.ts";
import { eventLabel } from "../model/operator-labels.ts";
import type { ViewContext } from "./context.ts";
import { cdpDisabledState } from "./context.ts";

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

export function renderCanvas(layout: Layout, opts: {
  readonly selected: string | null;
  readonly statuses: Readonly<Record<string, JourneyNodeStatus>>;
  readonly arrivals: Readonly<Record<string, number>>;
  readonly names: ReadonlyMap<string, string>;
  readonly onSelect: (id: string) => void;
}): SVGElement {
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
    const name = opts.names.get(b.id) ?? eventLabel(b.title);
    const g = svg("g", { class: `tile${b.effect ? " risk" : ""}${opts.selected === b.id ? " selected" : ""}`, transform: `translate(${b.x} ${b.y})`, tabindex: 0, role: "button", "aria-label": name },
      svg("rect", { width: TILE_W, height: TILE_H, rx: 8 }),
      svg("title", undefined, name),
      svg("text", { x: 10, y: 20 }, name.length > 25 ? `${name.slice(0, 24)}…` : name),
      svg("text", { x: 10, y: 38, class: "sub" }, b.effect ? "Can send or change data" : "Journey step"),
      svg("text", { x: 10, y: 54, class: "sub" }, [status && eventLabel(status), !b.reachable && "Unreachable",
        arrivals !== undefined && `${arrivals} in simulation`].filter(Boolean).join(" · ")));
    g.addEventListener("click", () => opts.onSelect(b.id));
    g.addEventListener("keydown", (ev) => {
      if ((ev as KeyboardEvent).key === "Enter") opts.onSelect(b.id);
    });
    root.appendChild(g);
  }
  return root;
}

function stepLabel(node: GraphNode): string {
  const name = node["name"] ?? node["label"] ?? node["title"];
  return typeof name === "string" && name.trim() ? name.trim() : eventLabel(node.type);
}

export function journeysView(ctx: ViewContext, onCount: (total: number) => void): HTMLElement {
  const root = el("div", { class: "stack" });
  function load() {
    replace(root, tableLoading(["Journey", "Status", "Version", "People in it"]));
    void ctx.api.listJourneys().then((result) => {
      onCount(result.journeys.length);
      replace(root, canvasStudio(ctx, result.journeys));
    }).catch((error) => {
      if (isCdpDisabled(error)) return replace(root, cdpDisabledState());
      replace(root, el("p", { role: "alert" }, "Could not load journeys."), button("Try again", load, { class: "ghost" }));
      ctx.fail(error, "load journeys");
    });
  }
  load();
  return root;
}

function membershipChanges(ctx: ViewContext) {
  const box = el("div", { class: "stack" });
  const columns = ["Recent group membership changes", "Group", "Status", "Tries", "Last error", "Updated"];
  async function load() {
    replace(box, tableLoading(columns));
    try {
      const [outbox, groups] = await Promise.all([ctx.api.cohortOutbox(), ctx.api.listAudiences()]);
      const names = new Map(groups.audiences.map((group) => [group.audience_id, group.name]));
      const counts = outbox.counts;
      replace(box, metrics([["Sends waiting", counts.pending], ["Being sent", counts.leased],
        ["Accepted", counts.delivered], ["Gave up", counts.dead_letter]]),
        outbox.rows.length ? el("div", { class: "inventory-frame" }, table(columns, outbox.rows.slice(0, 25).map((row) => ({
          cells: [row.action === "add" ? "Added 1 person" : row.action === "remove" ? "Removed 1 person" : "—",
            names.get(String(row.audience_id)) ?? "Unknown group", badge(row.status === "pending" ? "Waiting" : row.status === "leased" ? "Being sent" : row.status === "delivered" ? "Accepted" : eventLabel(String(row.status ?? "—")), row.status === "delivered" ? "ok" : row.status === "dead_letter" ? "danger" : "warn"),
            typeof row.attempts === "number" ? row.attempts : "—", String(row.last_error ?? "—"), when(String(row.updated_at ?? ""))],
        })))) : empty("No recent group membership changes."));
    } catch (error) {
      replace(box, el("p", { role: "alert" }, "Could not load membership changes."), button("Try again", () => void load()));
      ctx.fail(error, "load membership changes");
    }
  }
  void load();
  return box;
}

function canvasStudio(ctx: ViewContext, journeys: readonly JourneySummary[]): HTMLElement {
  let graph: GraphShape = SAMPLE_JOURNEY as unknown as GraphShape;
  let selectedNode: string | null = null;
  let journeyId = "";
  let statuses: Record<string, JourneyNodeStatus> = {};
  let savedVersion: number | null = null;
  let savedGraphText: string | null = null;
  let detailRevision = 0;
  let applying = false;
  let arrivals: Readonly<Record<string, number>> = {};
  const graphText = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Journey graph JSON" });
  graphText.value = JSON.stringify(SAMPLE_JOURNEY, null, 2);
  const journeyCard = el("div", { class:"stack" });
  const steps = el("div", { class: "row", "aria-label": "Steps" });
  const canvasBox = el("div", { class: "canvas" });
  const issuesBox = el("div", { class: "stack" });
  const nodeBox = el("div", { class: "inventory-frame selected-step" });
  const alternateActions = el("div", {class:"row"});
  const nodeData = el("div");
  const runData = el("div");
  const runsBox = el("div", { class: "inventory-frame" });
  const journeysBox = el("div", { class: "inventory-frame" });
  const journeyHeading = el("h2", { class: "row" }, "Journey preview");
  const journeyError = el("div", { class: "status error", role: "alert" });
  const simulationTitle = el("h2", undefined, "Simulate journey");
  const simBox = el("div", { class: "stack" });
  const timeline = el("div", {class:"stack"});
  const profilesText = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Simulation profiles JSON" });
  profilesText.value = JSON.stringify(SAMPLE_PROFILES, null, 2);
  const profileCount = input({ "aria-label": "Number of sample profiles", type: "number", value: SAMPLE_PROFILES.length, min: 1, max: 100 }, (value) => {
    const count = Number(value);
    if (!Number.isInteger(count) || count < 1 || count > 100) return;
    const profiles = Array.from({ length: count }, (_, index) => {
      const sample = SAMPLE_PROFILES[index % SAMPLE_PROFILES.length]!;
      return index < SAMPLE_PROFILES.length ? sample : { ...sample, profileId: sample.profileId + "-" + (index + 1) };
    });
    profilesText.value = JSON.stringify(profiles, null, 2);
  });
  profilesText.addEventListener("input", () => {
    profileCount.disabled = true;
    try {
      const custom: unknown = JSON.parse(profilesText.value);
      profileCount.value = Array.isArray(custom) ? String(custom.length) : "";
    } catch {
      profileCount.value = "";
    }
  });
  const horizonDays = input({ type: "number", value: 30, min: 1, max: 365 });

  const draw = () => {
    const layout = layoutJourney(graph);
    const names = new Map(graph.nodes.map((node) => [node.id, stepLabel(node)]));
    const reachable = new Set(layout.boxes.filter(box => box.reachable).map(box => box.id));
    const chain = graph.nodes.filter(node => reachable.has(node.id));
    replace(steps, chain.map((node, index) => [
      index && chain[index - 1]?.next === node.id ? el("span", { class: "muted" }, "→") : null,
      el("div", { class: "row" }, button(stepLabel(node), () => {
        selectedNode = node.id;
        renderNode();
        draw();
      }, { class: "ghost", "aria-pressed": String(selectedNode === node.id) }),
      statuses[node.id] ? badge(eventLabel(statuses[node.id]!), STATUS_TONE[statuses[node.id]!]) : null),
    ]));
    replace(canvasBox, renderCanvas(layout, { selected: selectedNode, statuses, arrivals, names,
      onSelect: (id) => { selectedNode = id; draw(); renderNode(); } }));
    replace(issuesBox,
      layout.boxes.filter(box => !box.reachable).map(box => badge((names.get(box.id) ?? "Step") + " is unreachable", "warn")),
      layout.issues.map(issue => el("p", { role:"alert", class:"status warn" }, issue)));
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
    replace(alternateActions);
    replace(nodeData, node ? json(node) : null);
    if (!node) return replace(nodeBox);
    const changeStatus = async (next: JourneyNodeStatus) => {
      const version = savedVersion;
      const id = journeyId;
      if (applying || !id || version === null || graphText.value !== savedGraphText) return;
      applying = true;
      try {
        const warning = statusChangeWarning(node.type, statuses[node.id], next, node.channel);
        if (warning) {
          const label = stepLabel(node);
          const sameName = graph.nodes.filter((step) => stepLabel(step) === label);
          const name = sameName.length > 1 ? `${label} (step ${sameName.indexOf(node) + 1} of ${sameName.length})` : label;
          const ok = await confirmDialog(`Make ${name} live?`,
            el("p", undefined, warning), "Go live", {
              typeToConfirm: label, confirmPrompt: sameName.length > 1 ? `Type ${label} to confirm` : "Type the step name",
              details: el("details", undefined, el("summary", undefined, "For developers"),
                kv([["Journey", id], ["Step", node.id], ["Saved version", version]])),
            });
          if (!ok) return;
        }
        if (id !== journeyId || version !== savedVersion || graphText.value !== savedGraphText) return;
        const saved = await ctx.api.setJourneyNodeStatus(id, node.id, next, version);
        if (id !== journeyId || version !== savedVersion) return;
        statuses[saved.node_id] = saved.status;
        ctx.status(`${stepLabel(node)} is now ${saved.status}.`, "ok");
        draw();
        renderNode();
      } catch (error) {
        ctx.fail(error, "change the step status");
      } finally {
        applying = false;
      }
    };
    const current = statuses[node.id];
    const action = { draft: "Return to draft", manual: "Require review", live: "Make live", disabled: "Disable" };
    const disabled = savedVersion === null || graphText.value !== savedGraphText;
    const primary = current === "live" ? "Disable" : "Make live";
    const next = current === "live" ? "disabled" : "live";
    replace(alternateActions, NODE_STATUSES.filter(status => status !== current && status !== next).map(status =>
      button(action[status], () => void changeStatus(status), { class: "ghost", disabled })));
    replace(nodeBox,
      table(["Selected step", "Status", "Arrivals", ""], [{ cells: [
        stepLabel(node), current ? badge(eventLabel(current), STATUS_TONE[current]) : badge("No saved status"),
        arrivals[node.id] === undefined ? "—" : `${arrivals[node.id]} in simulation`,
        button(primary, () => void changeStatus(next), { class: "ghost", disabled }),
      ] }]));
  };

  const runColumns = ["Recent run", "Started", "Status"];
  const loadRuns = async (id: string, revision: number) => {
    replace(runData);
    replace(runsBox, tableLoading(runColumns));
    try {
      const { runs } = await ctx.api.journeyRuns(id, { limit: 50 });
      if (revision !== detailRevision) return;
      replace(runsBox, runs.length ? table(runColumns, runs.map((run) => {
        const node = graph.nodes.find((step) => step.id === run.current_node_id);
        return { cells: [node ? stepLabel(node) : "—", when(run.created_at),
          badge(eventLabel(run.status), run.status === "failed" ? "danger" : run.status === "completed" ? "ok" : "neutral")] };
      })) : table(runColumns, [{cells:[el("span", { class: "muted" }, "No runs yet. Shows up to 50 recent runs."), "", ""]}]));
      replace(runData, runs.length ? table(["Run ID", "Profile ID", "Updated", "Next wake"], runs.map((run) => ({ cells: [run.run_id, run.profile_id, when(run.updated_at), when(run.next_wake_at)] }))) : null);
    } catch (error) {
      if (revision !== detailRevision) return;
      replace(runsBox, el("p", { role: "alert" }, "Could not load recent runs."),
        button("Try again", () => void loadRuns(id, revision), { class: "ghost" }));
      ctx.fail(error, "load runs");
    }
  };

  async function openJourney(journey: JourneySummary) {
    const revision = ++detailRevision;
    journeyCard.hidden = false;
    simulation.open = limits.open = false;
    journeyId = journey.journey_id;
    savedVersion = null;
    savedGraphText = null;
    selectedNode = null;
    statuses = {};
    graph = { entryNodeId: "", nodes: [] };
    graphText.value = "";
    arrivals = {};
    replace(simulationTitle, `Simulate ${journey.name}`);
    replace(journeyHeading, journey.name, button("Load", () => void openJourney(journey), { class: "ghost inventory-actions" }));
    replace(journeyError);
    replace(timeline);
    replace(simBox);
    replace(steps);
    replace(issuesBox);
    replace(canvasBox, el("p", { role: "status" }, "Loading saved steps…"));
    renderJourneys();
    renderNode();
    try {
      const saved = await ctx.api.getJourney(journey.journey_id);
      if (revision !== detailRevision) return;
      if (saved.journey_id !== journey.journey_id) throw new Error("Wrong journey");
      const graphTextValue = JSON.stringify(saved.graph, null, 2);
      const parsed = parseGraph(graphTextValue);
      if (!parsed.ok || saved.version_num === null) {
        replace(canvasBox, empty("This journey has no saved steps."));
      } else {
        graph = parsed.graph;
        savedVersion = saved.version_num;
        savedGraphText = graphTextValue;
        graphText.value = graphTextValue;
        statuses = { ...saved.node_statuses };
        draw();
      }
    } catch (error) {
      if (revision !== detailRevision) return;
      replace(canvasBox);
      replace(journeyError, "Could not load the saved steps.",
        button("Try again", () => void openJourney(journey), { class: "ghost" }));
      ctx.fail(error, "open the journey");
    }
    if (revision === detailRevision) void loadRuns(journey.journey_id, revision);
  }

  function renderJourneys() {
    replace(journeysBox, journeys.length ? table(["Journey", "Status", "Version", "People in it"], journeys.map((journey) => ({
      selected: journey.journey_id === journeyId,
      cells: [button(journey.name, () => void openJourney(journey), { class: "ghost open-journey", "aria-label": `Open ${journey.name}` }),
        badge(journey.status === "active" ? "On" : eventLabel(journey.status), journey.status === "active" ? "ok" : "neutral"),
        journey.latest_version_num ?? "—", el("span", { title: "A person can have several runs. The number of people is unavailable." }, "—")],
    }))) : empty("No saved journeys. Try the sample in the simulator."));
  }

  const simulate = async () => {
    const simulatedGraph = graph;
    const simulatedNames = new Map(simulatedGraph.nodes.map((node) => [node.id, stepLabel(node)]));
    let profiles: SimulationProfileInput[];
    try {
      profiles = JSON.parse(profilesText.value) as SimulationProfileInput[];
      if ((!profileCount.disabled && Number(profileCount.value) !== profiles.length) || !Array.isArray(profiles) || profiles.length === 0 || profiles.length > 100) throw new Error();
    } catch {
      return ctx.status("Enter a JSON array with 1 to 100 synthetic profiles.", "warn");
    }
    const days = Number(horizonDays.value);
    if (!Number.isInteger(days) || days < 1 || days > 365) return ctx.status("The horizon is 1 to 365 days.", "warn");
    replace(timeline);
    replace(simBox, el("p", { class: "muted" }, "Running the virtual clock…"));
    try {
      const report = await ctx.api.simulateJourney({ graph: simulatedGraph as never, profiles, horizon_sec: days * 86_400, node_statuses: statuses });
      if (graph !== simulatedGraph) return;
      arrivals = report.tileArrivals;
      draw();
      renderNode();
      replace(simBox, el("div", { class:"inventory-frame" }, table(["Step", "Arrivals"], simulatedGraph.nodes.map(node => ({ cells: [stepLabel(node), report.tileArrivals[node.id] ?? "—"] })))));
      const samples = clockTimeline(report);
      replace(timeline, el("details", {open:samples.some(sample => sample.finalStatus !== "completed" || sample.exitReason || sample.retractedOnExit.length)},
        el("summary", undefined, "Simulation timeline"),
        el("p", { class: "muted" }, `Simulated ${report.profiles.length} profile${report.profiles.length === 1 ? "" : "s"} over ${formatDuration(report.horizonSec)}. Nothing was sent.`),
        samples.map((p, index) => el("div", { class: "stack" },
          el("div", { class: "row" }, el("strong", undefined, `Sample profile ${index + 1}`),
            badge(eventLabel(p.finalStatus), p.finalStatus === "completed" ? "ok" : p.finalStatus === "exited" ? "danger" : "warn"),
            p.exitReason ? badge(eventLabel(p.exitReason), "danger") : null),
          p.retractedOnExit.length ? el("p", { class: "status warn" }, `On exit the live runner retracts open in-app cards from ${p.retractedOnExit.map((id) => simulatedNames.get(id) ?? "an unnamed step").join(", ")}.`) : null,
          el("ol", { class: "timeline" }, p.steps.map((s) => el("li", { class: s.kind === "exit" ? "exit" : s.kind === "send" ? "verified" : s.kind === "branch" ? "browser" : "" },
            el("strong", undefined, `Day ${s.day}`), " ", el("span", { class: "muted" }, `+${formatDuration(s.atOffsetSec)}`), " ",
            simulatedNames.get(s.nodeId) ?? "Unknown step", " ", badge(eventLabel(s.outcome), s.kind === "exit" ? "danger" : s.kind === "send" ? "ok" : s.kind === "skip" ? "warn" : "neutral")))),
          el("details", undefined, el("summary", undefined, "Run data"), json(p))))));
    } catch (err) {
      if (graph !== simulatedGraph) return;
      replace(timeline);
      replace(simBox);
      ctx.fail(err, "simulate the journey");
    }
  };

  graphText.addEventListener("change", reparse);
  draw();
  renderJourneys();
  replace(journeyCard,
    el("section", { class: "card stack journey-preview" }, journeyHeading, journeyError, steps,
      el("div", { class: "row" }, issuesBox, button("Redraw", reparse, { class: "ghost inventory-actions" }))),
    nodeBox, runsBox,
    el("details", undefined, el("summary", undefined, "For developers"),
      el("h3", undefined, "Steps"), canvasBox, alternateActions, field("Journey graph", graphText), nodeData, runData,
      table(["Journey", "Active runs", "Updated"], journeys.map((j) => ({ cells: [j.name, j.active_runs, when(j.updated_at)] })))));
  const simulation = el("details", { class:"journey-tool", name:"journey-tool" },
    el("summary", undefined, simulationTitle),
    el("div", {class:"stack"},
      el("div", { class:"paired-fields" }, field("Days to simulate", horizonDays, "1 to 365"), field("Number of sample profiles", profileCount, "1 to 100")),
      el("div", {class:"row"}, el("p", undefined, "Sends no messages."), button("Run simulation", () => void simulate(), {class:"primary inventory-actions"})),
      simBox,
      el("details", {class:"comparison"}, el("summary", undefined, "For developers"),
        field("Sample profiles", profilesText),
        liftSection(ctx, () => journeys.find((j) => j.journey_id === journeyId) ?? null)),
      timeline));
  const limits = frequencyCapSection(ctx);
  const showTool = () => { journeyCard.hidden = simulation.open || limits.open; };
  simulation.addEventListener("toggle", showTool);
  limits.addEventListener("toggle", showTool);
  return el("div", {class:"stack journey-workspace"}, journeysBox, membershipChanges(ctx), journeyCard, simulation, limits);
}

const STATUS_CLASS: Readonly<Record<Tone, string>> = { ok: "status ok", warn: "status warn", danger: "status error", neutral: "status" };

// ---- Holdout lift: verified net revenue, CUPED, mSPRT and the SRM guard

function liftSection(ctx: ViewContext, selected: () => JourneySummary | null): HTMLElement {
  const form = {
    currency: input({ value: "USD", maxlength: 3, autocomplete: "off", class: "mono" }),
    windowDays: input({ type: "number", value: 30, min: 1, max: 365 }),
    cupedLookbackDays: input({ type: "number", placeholder: "Optional", value: 30, min: 1, max: 365 }),
    expectedHoldoutShare: input({ type: "number", step: "0.01", min: 0, max: 1, placeholder: "from the split" }),
    sequentialAlpha: input({ type: "number", value: 0.05, step: "0.01", min: 0.001, max: 0.25 }),
    splitNodeId: input({ class: "mono", placeholder: "only when the journey has several splits", autocomplete: "off" }),
  };
  const resultBox = el("div", { class: "stack" });

  const comparisonWarning = el("span", { class: "comparison-warning" });
  const render = (s: HoldoutLiftSummary) => {
    const srmVoided = s.srm.tone === "danger";
    replace(comparisonWarning, srmVoided ? badge("Sample share differs from expected", "warn") : null);
    const estimate = (e: LiftEstimate) => [
      e.label, e.lift, e.relative, e.ci95, e.pValue,
      srmVoided ? badge("void (SRM)", "danger") : badge(e.significant ? "significant" : "not significant", e.significant ? "ok" : "neutral"),
      `${e.incremental} (${e.incrementalCi95})`,
    ];
    replace(resultBox,
      el("p", { class: STATUS_CLASS[s.srm.tone], role: s.srm.tone === "danger" ? "alert" : undefined }, s.srm.text),
      el("div", { class: "row" }, badge(s.verdict.text, s.verdict.tone), badge(s.sequential.badge, s.sequential.tone)),
      el("h3", undefined, "Verified net revenue by arm"),
      table(["Arm", "Profiles", "Converters", "Conversion", "Gross", "Refunds", "Net", "Net per user"],
        s.arms.map((a) => ({ cells: [a.arm, a.profiles, a.converters, a.conversion, a.gross, a.refunds, a.net, a.perUser] }))),
      el("h3", undefined, "Lift in net revenue per user"),
      table(["Estimate", "Lift", "Relative", "95% CI", "p", "Verdict", "Incremental net revenue (95% CI)"],
        [{ cells: estimate(s.raw) }, ...(s.cuped ? [{ cells: estimate(s.cuped) }] : [])]),
      s.cuped
        ? kv([["CUPED lookback", s.cuped.lookbackDays === null ? "—" : `${s.cuped.lookbackDays} days`], ["Variance reduction", s.cuped.varianceReduction], ["θ", s.cuped.theta]])
        : el("p", { class: "muted" }, "CUPED is off. Set a lookback to reduce variance with pre-period revenue."),
      el("h3", undefined, "Always-valid sequential test (mSPRT)"),
      kv([["Always-valid p", s.sequential.alwaysValidP], ["e-value (1/p)", s.sequential.eValue], ["Confidence sequence", s.sequential.confidenceSequence], ["Basis", s.sequential.basis]]),
      el("p", { class: "muted" }, srmVoided ? "The group sizes do not match the assignment. Do not use this result to stop the test." : "The mSPRT result stays valid however often you look, so you may stop as soon as it is significant."),
      s.notes.map((n) => el("p", { class: "muted" }, n)));
  };

  const run = async () => {
    const journey = selected();
    if (!journey) return ctx.status("Choose a saved journey above first.", "warn");
    const parsed = liftQueryFromForm({
      currency: form.currency.value, windowDays: form.windowDays.value, cupedLookbackDays: form.cupedLookbackDays.value,
      expectedHoldoutShare: form.expectedHoldoutShare.value, sequentialAlpha: form.sequentialAlpha.value, splitNodeId: form.splitNodeId.value,
    });
    if (!parsed.ok) return ctx.status(parsed.message, "warn");
    replace(comparisonWarning);
    replace(resultBox, el("p", { class: "muted" }, `Measuring “${journey.name}”…`));
    try {
      render(summarizeHoldoutLift(await ctx.api.journeyHoldoutLift(journey.journey_id, parsed.query)));
    } catch (err) {
      replace(resultBox);
      if (err instanceof StudioApiError && err.serverError === "ambiguous_split_node") {
        return ctx.status("This journey has several random splits. Enter the split node id to measure one of them.", "warn");
      }
      ctx.fail(err, "measure holdout lift");
    }
  };

  return el("div", {class:"stack"},
    el("p", { class: "muted" }, "Treatment against holdout for the saved journey selected above, on verified purchases less refunds. Aggregates only: no profile leaves the server."),
    el("div", { class: "paired-fields" },
      field("Currency", form.currency), field("Comparison window (days)", form.windowDays), field("Earlier comparison period (days)", form.cupedLookbackDays),
      field("Expected share without messages", form.expectedHoldoutShare), field("Significance threshold", form.sequentialAlpha), field("Split step ID", form.splitNodeId)),
    el("div", { class: "row" }, comparisonWarning, button("Compare outcomes", () => void run(), { class:"ghost inventory-actions" })),
    resultBox);
}

// ---- Workspace frequency caps and quiet hours

const SAMPLE_PRIOR_SENDS = [{ channel: "email", sent_at: "2026-01-15T09:00:00Z" }, { channel: "sms", sent_at: "2026-01-15T09:05:00Z" }];

function frequencyCapSection(ctx: ViewContext): HTMLDetailsElement {
  const editor = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Frequency cap policy JSON" });
  const checkBox = el("div", { class: "stack" });
  const sourceNote = el("p", { class: "muted" }, "Loading the workspace policy…");
  const verdictBox = el("div", { class: "stack" });
  const priorText = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Prior sends JSON" });
  priorText.value = JSON.stringify(SAMPLE_PRIOR_SENDS, null, 2);
  let channel: FrequencyCapChannel = "email";
  const atInput = input({ class: "mono", value: "2026-01-15T12:00:00Z", autocomplete: "off", "aria-label": "Candidate send time" });
  const transactional = el("input", { type: "checkbox" });

  let currentPolicy: FrequencyCapPolicyDto | null = null;
  let savingPolicy = false;

  const zoneBox = el("div");
  const ruleOptions = el("div", {class:"stack"});
  const policyDetails = el("details", undefined, el("summary", undefined, "For developers"),
    ruleOptions, field("Policy", editor), field("Earlier sends", priorText));
  const ruleFields = el("div", { class: "paired-fields cap-rules" });
  const priorFields = el("div", { class: "stack" });
  const channelName = (key: string) => key === "sms" ? "SMS" : eventLabel(key);
  const channels: readonly FrequencyCapChannel[] = ["email", "sms", "push", "in_app"];
  const earlier = button("Earlier sends", () => { priorFields.hidden = !priorFields.hidden; earlier.setAttribute("aria-expanded", String(!priorFields.hidden)); }, {class:"ghost earlier"});
  priorFields.hidden = true;
  earlier.setAttribute("aria-expanded", "false");
  function renderPrior() {
    replace(priorFields);
    try {
      const rows: unknown = JSON.parse(priorText.value);
      if (!Array.isArray(rows)) throw new Error();
      replace(earlier, String(rows.length));
      const update = () => { priorText.value = JSON.stringify(rows, null, 2); };
      const draw = () => { update(); renderPrior(); };
      replace(priorFields, rows.map((item, index) => {
        if (!item || !channels.includes(item.channel) || typeof item.sent_at !== "string") throw new Error();
        return el("div", { class: "row" },
          field("Channel", select(channels.map(key => [key, channelName(key)] as const), item.channel, (v) => { item.channel = v; update(); })),
          dateField("Prior send time", input({ value: item.sent_at }, (v) => { item.sent_at = v; update(); })),
          el("label", { class: "row" }, el("input", { type: "checkbox", checked: item.transactional === true,
            on: { change: (e) => { item.transactional = (e.target as HTMLInputElement).checked; update(); } } }), "Transactional"),
          button("Remove", () => { rows.splice(index, 1); draw(); }, { class: "ghost" }));
      }), button("Add prior send", () => { rows.push({ channel, sent_at: "" }); draw(); }, { class: "ghost" }));
    } catch {
      priorFields.hidden = false;
      policyDetails.open = true;
      replace(earlier, "—");
      replace(priorFields, el("p", { role: "alert" }, "Check prior sends under For developers."));
    }
  }
  priorText.addEventListener("input", renderPrior);
  renderPrior();

  function renderRules() {
    const draft = validateFrequencyCapDraft(editor.value);
    replace(ruleOptions);
    replace(zoneBox);
    if (!draft.ok) return replace(ruleFields);
    const policy = draft.policy;
    const rules = policy.rules.map((rule) => ({ ...rule }));
    let quiet = policy.quietHours && { ...policy.quietHours };
    const update = () => {
      editor.value = JSON.stringify({ ...policy, rules, quietHours: quiet }, null, 2);
      check();
    };
    const numberField = (label: string, value: number, min: number, max: number, change: (n: number) => void) =>
      field(label, input({ type: "number", min, max, value }, (v) => { change(v === "" ? NaN : Number(v)); update(); }));
    let zone = quiet?.timezone ?? "UTC";
    const quietInput = input({ "aria-label":"Quiet hours", placeholder:"Off or 22:00 to 8:00", value:quiet ? `${quiet.startHour}:00 to ${quiet.endHour}:00` : "" }, value => {
      const match = /^(\d{1,2}):00 to (\d{1,2}):00$/.exec(value.trim());
      quiet = value.trim() ? { startHour: Number(match?.[1]), endHour: Number(match?.[2]), timezone: zone } : undefined;
      timezone.hidden = !quiet;
      update();
    });
    const timezone = field("Time zone", input({value:zone}, value => { zone = value; if (quiet) quiet.timezone = value; update(); }));
    timezone.hidden = !quiet;
    replace(ruleOptions, rules.map(rule => el("div", {class:"paired-fields"},
          field("Channel", select(FREQUENCY_CAP_SCOPES.map(key => [key, channelName(key)] as const), rule.scope, v => {const scope = FREQUENCY_CAP_SCOPES.find(key => key === v); if (scope) { rule.scope = scope; update(); renderRules(); }})),
          field("Window (seconds)", input({ type: "number", min: 1, value: rule.windowSec, on: { change: renderRules } }, v => {rule.windowSec = Number(v); update();})))));
    replace(ruleFields,
      rules.map(rule => numberField(rule.scope === "email" && rule.windowSec === 86400 ? "Most emails a day" :
        channelName(rule.scope) + " every " + formatDuration(rule.windowSec), rule.maxSends, 1, 10000, v => {rule.maxSends = v;})),
      field("Quiet hours", quietInput, "Use whole hours only. Leave blank for off."));
    replace(zoneBox, timezone);
  }

  const setDraft = (policy: FrequencyCapPolicyDto) => {
    editor.value = JSON.stringify(policy, null, 2);
    renderRules();
    check();
  };
  const check = () => {
    const r = validateFrequencyCapDraft(editor.value);
    if (!r.ok && !ruleFields.childNodes.length) policyDetails.open = true;
    const settings = (policy: FrequencyCapPolicyDto | null) => new Map((policy ? describeFrequencyCaps(policy) : []).map((line, index) => {
      const rule = policy?.rules[index];
      if (rule) return ["rule:" + rule.id, {
        label: rule.scope === "email" && rule.windowSec === 86400 ? "Most emails a day" : eventLabel(rule.scope),
        value: rule.scope === "email" && rule.windowSec === 86400 && !rule.allowTransactionalOverride ? `${rule.maxSends} a day` : line.slice(rule.id.length + 2).replace(" per 1d", " per day"),
      }] as const;
      if (line.startsWith("quiet hours:")) return ["quiet", { label: "Quiet hours", value: line.slice(13).replace(/\b0(\d):00/g, "$1:00") }] as const;
      const scope = Object.keys(policy?.cooldownSec ?? {})[index - (policy?.rules.length ?? 0)] ?? "";
      return ["cooldown:" + scope, { label: eventLabel(scope) + " cooldown", value: line.replace(/^cooldown: /, "") }] as const;
    }));
    const current = settings(currentPolicy);
    const proposed = settings(r.ok ? r.policy : null);
    replace(checkBox, r.ok
      ? table(["Rule", "Current", "Proposed"], [...new Set([...current.keys(), ...proposed.keys()])].filter(key => current.get(key)?.value !== proposed.get(key)?.value).map(key => ({
        cells: [proposed.get(key)?.label ?? current.get(key)?.label ?? "Rule", current.get(key)?.value ?? "None", proposed.get(key)?.value ?? "None"],
      })))
      : el("ul", { class: "status error" }, r.errors.map((e) => el("li", undefined, e))));
    return r;
  };
  editor.addEventListener("input", () => { renderRules(); check(); });

  const serverButtons = [
    button("Save policy", async () => {
      const r = check();
      if (!r.ok) return ctx.status("Fix the policy before saving.", "warn");
      if (savingPolicy) return;
      savingPolicy = true;
      try {
        const saved = await ctx.api.putFrequencyCaps(r.policy);
        currentPolicy = saved.policy;
        setDraft(saved.policy);
        replace(sourceNote, "Saved. Journey email, SMS, push and in-app sends in this workspace now check this policy.");
        ctx.status("Frequency caps saved.", "ok");
      } catch (err) {
        ctx.fail(err, "save frequency caps");
      } finally {
        savingPolicy = false;
      }
    }, { class: "primary" }),
    button("Delete policy", async () => {
      if (savingPolicy) return;
      savingPolicy = true;
      try {
        const ok = await confirmDialog(`Delete the ${ctx.api.workspace} policy?`,
          el("p", undefined, "This removes frequency limits, cooldowns and quiet hours from future sends."),
          "Delete policy", { tone: "danger" });
        if (!ok) return;
        const result = await ctx.api.deleteFrequencyCaps();
        currentPolicy = null;
        check();
        replace(sourceNote, result.deleted ? "Deleted. No caps apply. The editor keeps the old policy as a draft." : "There was no saved policy to delete.");
        ctx.status(result.deleted ? "Frequency caps deleted." : "No policy was saved.", "ok");
      } catch (err) {
        ctx.fail(err, "delete frequency caps");
      } finally {
        savingPolicy = false;
      }
    }, { class: "ghost" }),
    button("Check limits", async () => {
      const r = check();
      if (!r.ok) return ctx.status("Fix the policy before testing it.", "warn");
      let priorSends: NonNullable<FrequencyCapEvalInput["prior_sends"]>;
      try {
        priorSends = JSON.parse(priorText.value) as NonNullable<FrequencyCapEvalInput["prior_sends"]>;
        if (!Array.isArray(priorSends) || priorSends.some(send => !send || !channels.includes(send.channel) || !send.sent_at || Number.isNaN(Date.parse(send.sent_at)))) {
          priorFields.hidden = false;
          earlier.setAttribute("aria-expanded", "true");
          return ctx.status("Check the channel and time for each earlier send.", "warn");
        }
      } catch {
        policyDetails.open = true;
        return ctx.status("Prior sends must be a JSON array of { channel, sent_at }.", "warn");
      }
      const atRaw = atInput.value.trim();
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(atRaw) || Number.isNaN(Date.parse(atRaw))) return ctx.status("The send time must be an ISO timestamp with an explicit offset, such as 2026-01-15T12:00:00Z.", "warn");
      try {
        const res = await ctx.api.evaluateFrequencyCaps({
          policy: r.policy,
          channel,
          at: atInput.value.trim(),
          ...(transactional.checked ? { transactional: true } : {}),
          prior_sends: priorSends,
        });
        const v = res.verdict;
        replace(verdictBox, v.allowed
          ? el("div", { class: "row" }, badge("allowed", "ok"), el("span", { class: "muted" }, "This send would go out now."))
          : el("div", { class: "stack" },
            el("div", { class: "row" }, badge("Blocked", "danger"), eventLabel(v.reason),
              badge(`Try again in ${formatDuration(v.retryAfterSec)}`, "warn")),
            v.matchedRuleId ? el("details", undefined, el("summary", undefined, "For developers"),
              el("p", undefined, `Rule ${v.matchedRuleId}`)) : null));
      } catch (err) {
        replace(verdictBox);
        ctx.fail(err, "test frequency caps");
      }
    }, { class: "ghost" }),
  ];

  void ctx.api.getFrequencyCaps().then(({ policy }) => {
    currentPolicy = policy;
    replace(sourceNote, policy ? "The saved workspace policy." : "No policy is saved. This is a starter draft: nothing is capped until you save.");
    setDraft(policy ?? STARTER_FREQUENCY_CAPS);
  }).catch((err) => {
    setDraft(STARTER_FREQUENCY_CAPS);
    if (isCdpDisabled(err) || (err instanceof StudioApiError && err.code === "not_found")) {
      // Older servers do not mount these routes. The editor still validates drafts.
      for (const b of serverButtons) b.disabled = true;
      return replace(sourceNote, "This server does not serve frequency caps yet. You can still write and check a draft here.");
    }
    replace(sourceNote);
    ctx.fail(err, "load frequency caps");
  });

  return el("details", {class:"journey-tool", name:"journey-tool"},
    el("summary", undefined, el("h2", undefined, "Sending limits")),
    el("div", {class:"stack"},
      sourceNote, ruleFields, zoneBox,
      el("div", {class:"paired-fields"},
        field("Channel", select<FrequencyCapChannel>(channels.map(key => [key, channelName(key)] as const), channel, v => {channel = v;})),
        dateField("Check at", atInput),
        field("Earlier sends", earlier)),
      priorFields,
      el("label", {class:"row transactional"}, transactional, "Transactional message"),
      el("p", {class:"muted"}, "Limits apply to the whole workspace. Transactional messages skip quiet hours and cooldowns. Other limits apply unless a rule excludes them."),
      el("div", { class:"row limit-actions" }, serverButtons[2], serverButtons[1], serverButtons[0]),
      verdictBox, checkBox,
      policyDetails));
}
