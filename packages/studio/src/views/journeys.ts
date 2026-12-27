// View 5: journey canvas (SVG), per-node status with a typed confirmation before `live`, runs, the 30-day virtual-clock simulator,
// holdout lift (CUPED, mSPRT, SRM) for a saved journey, and the workspace frequency caps and quiet hours.

import type { FrequencyCapChannel, FrequencyCapEvalInput, FrequencyCapPolicyDto, JourneyNodeStatus, JourneySummary, SimulationProfileInput } from "../api-client.ts";
import { isCdpDisabled, StudioApiError } from "../api-client.ts";
import { badge, button, confirmDialog, el, empty, field, input, json, kv, replace, select, svg, table, when } from "../dom.ts";
import { describeFrequencyCaps, liftQueryFromForm, STARTER_FREQUENCY_CAPS, summarizeHoldoutLift, validateFrequencyCapDraft } from "../model/experiments-and-caps.ts";
import type { HoldoutLiftSummary, LiftEstimate, Tone } from "../model/experiments-and-caps.ts";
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
        simBox)),
    liftSection(ctx, () => journeys.find((j) => j.journey_id === journeyId) ?? null),
    frequencyCapSection(ctx));
}

const STATUS_CLASS: Readonly<Record<Tone, string>> = { ok: "status ok", warn: "status warn", danger: "status error", neutral: "status" };

// ---- Holdout lift: verified net revenue, CUPED, mSPRT and the SRM guard

function liftSection(ctx: ViewContext, selected: () => JourneySummary | null): HTMLElement {
  const form = {
    currency: input({ value: "USD", maxlength: 3, autocomplete: "off", class: "mono" }),
    windowDays: input({ type: "number", value: 30, min: 1, max: 365 }),
    cupedLookbackDays: input({ type: "number", value: 30, min: 1, max: 365 }),
    expectedHoldoutShare: input({ type: "number", step: "0.01", min: 0, max: 1, placeholder: "from the split" }),
    sequentialAlpha: input({ type: "number", value: 0.05, step: "0.01", min: 0.001, max: 0.25 }),
    splitNodeId: input({ class: "mono", placeholder: "only when the journey has several splits", autocomplete: "off" }),
  };
  const resultBox = el("div", { class: "stack" });

  const render = (s: HoldoutLiftSummary) => {
    const srmVoided = s.srm.tone === "danger";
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
      el("p", { class: "muted" }, "The mSPRT result stays valid however often you look, so you may stop as soon as it is significant."),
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

  return section("Holdout lift (CUPED · mSPRT · SRM)",
    el("p", { class: "muted" }, "Treatment against holdout for the saved journey selected above, on verified purchases less refunds. Aggregates only: no profile leaves the server."),
    el("div", { class: "row" },
      field("Currency", form.currency), field("Window (days)", form.windowDays), field("CUPED lookback (days)", form.cupedLookbackDays, "empty: no CUPED"),
      field("Expected holdout share", form.expectedHoldoutShare), field("Sequential α", form.sequentialAlpha), field("Split node", form.splitNodeId)),
    el("div", { class: "row" }, button("Measure lift", () => void run())),
    resultBox);
}

// ---- Workspace frequency caps and quiet hours

const SAMPLE_PRIOR_SENDS = [{ channel: "email", sent_at: "2026-01-15T09:00:00Z" }, { channel: "sms", sent_at: "2026-01-15T09:05:00Z" }];

function frequencyCapSection(ctx: ViewContext): HTMLElement {
  const editor = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Frequency cap policy JSON" });
  const checkBox = el("div", { class: "stack" });
  const sourceNote = el("p", { class: "muted" }, "Loading the workspace policy…");
  const verdictBox = el("div", { class: "stack" });
  const priorText = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Prior sends JSON" });
  priorText.value = JSON.stringify(SAMPLE_PRIOR_SENDS, null, 2);
  let channel: FrequencyCapChannel = "email";
  const atInput = input({ class: "mono", value: "2026-01-15T12:00:00Z", autocomplete: "off", "aria-label": "Candidate send time" });
  const transactional = el("input", { type: "checkbox" });

  const setDraft = (policy: FrequencyCapPolicyDto) => {
    editor.value = JSON.stringify(policy, null, 2);
    check();
  };
  const check = () => {
    const r = validateFrequencyCapDraft(editor.value);
    replace(checkBox, r.ok
      ? [badge("valid", "ok"), el("ul", undefined, describeFrequencyCaps(r.policy).map((line) => el("li", undefined, line)))]
      : el("ul", { class: "status error" }, r.errors.map((e) => el("li", undefined, e))));
    return r;
  };
  editor.addEventListener("input", check);

  const serverButtons = [
    button("Save policy", async () => {
      const r = check();
      if (!r.ok) return ctx.status("Fix the policy before saving.", "warn");
      try {
        setDraft((await ctx.api.putFrequencyCaps(r.policy)).policy);
        replace(sourceNote, "Saved. Journey email, SMS, push and in-app sends in this workspace now check this policy.");
        ctx.status("Frequency caps saved.", "ok");
      } catch (err) {
        ctx.fail(err, "save frequency caps");
      }
    }),
    button("Delete policy", async () => {
      const ok = await confirmDialog("Delete the frequency cap policy?", el("p", { class: "status warn" }, "Sends in this workspace stop being capped, cooled down or held for quiet hours."), "Delete", { tone: "danger" });
      if (!ok) return;
      try {
        const r = await ctx.api.deleteFrequencyCaps();
        replace(sourceNote, r.deleted ? "Deleted. No caps apply. The editor keeps the old policy as a draft." : "There was no saved policy to delete.");
        ctx.status(r.deleted ? "Frequency caps deleted." : "No policy was saved.", "ok");
      } catch (err) {
        ctx.fail(err, "delete frequency caps");
      }
    }, { class: "danger" }),
    button("Dry-run this draft", async () => {
      const r = check();
      if (!r.ok) return ctx.status("Fix the policy before testing it.", "warn");
      let priorSends: NonNullable<FrequencyCapEvalInput["prior_sends"]>;
      try {
        priorSends = JSON.parse(priorText.value) as NonNullable<FrequencyCapEvalInput["prior_sends"]>;
        if (!Array.isArray(priorSends)) throw new Error();
      } catch {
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
          : el("div", { class: "row" }, badge(`blocked: ${v.reason}`, "danger"), badge(`retry in ${formatDuration(v.retryAfterSec)}`, "warn"), v.matchedRuleId ? badge(`rule ${v.matchedRuleId}`, "accent") : null));
      } catch (err) {
        replace(verdictBox);
        ctx.fail(err, "test frequency caps");
      }
    }, { class: "ghost" }),
  ];

  void ctx.api.getFrequencyCaps().then(({ policy }) => {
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

  return section("Frequency caps & quiet hours",
    el("p", { class: "muted" }, "Cross-channel send caps, cooldowns and an IANA quiet-hours window for the whole workspace. Transactional sends skip quiet hours and cooldowns."),
    sourceNote,
    el("div", { class: "split" },
      el("div", { class: "stack" }, field("Policy", editor), checkBox, el("div", { class: "row" }, serverButtons[0], serverButtons[1])),
      el("div", { class: "stack" },
        el("h3", undefined, "Dry-run a send"),
        el("div", { class: "row" },
          field("Channel", select<FrequencyCapChannel>(["email", "sms", "push", "in_app"], channel, (v) => { channel = v; })),
          field("At", atInput),
          el("label", { class: "row" }, transactional, "Transactional")),
        field("Prior sends", priorText),
        el("div", { class: "row" }, serverButtons[2]),
        verdictBox)));
}
