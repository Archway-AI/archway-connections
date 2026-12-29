// Journey canvas model: lays out a JourneyGraph (packages/cdp/src/journey.ts) as columns of tiles joined by labelled edges.
// Pure. The view only turns the returned boxes and paths into SVG.

export const TILE_TYPES = {
  entry: { label: "Entry", effect: false },
  time_delay: { label: "Time delay", effect: false },
  hold_until: { label: "Hold until", effect: false },
  conditional_split: { label: "Conditional split", effect: false },
  random_split: { label: "Random split", effect: false },
  send_message: { label: "Send message", effect: true },
  send_to_destination: { label: "Send to destination", effect: true },
  set_variable: { label: "Set variable", effect: false },
  assign_coupon: { label: "Assign coupon", effect: true },
  invoke_governed_action: { label: "Governed action", effect: true },
  path_join: { label: "Path join", effect: false },
  webhook: { label: "Webhook", effect: true },
} as const;
export type TileType = keyof typeof TILE_TYPES;
export const NODE_STATUSES = ["draft", "manual", "live", "disabled"] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

/** The subset of a JourneyGraph node the canvas reads. Unknown fields pass through untouched. */
export interface GraphNode {
  readonly id: string;
  readonly type: string;
  readonly next?: string | null;
  readonly branches?: readonly { readonly next: string | null; readonly label?: string; readonly eventName?: string; readonly alias?: string }[];
  readonly arms?: readonly { readonly next: string | null; readonly key: string; readonly weightPct: number; readonly isHoldout?: boolean }[];
  readonly timeoutNext?: string | null;
  readonly elseNext?: string | null;
  readonly [field: string]: unknown;
}
export interface GraphShape {
  readonly entryNodeId: string;
  readonly nodes: readonly GraphNode[];
  readonly exitRules?: readonly { readonly eventName: string; readonly reason?: string }[];
}

export interface Edge { readonly from: string; readonly to: string; readonly label: string; readonly back: boolean }
export interface Box { readonly id: string; readonly type: string; readonly title: string; readonly detail: string; readonly effect: boolean; readonly x: number; readonly y: number; readonly column: number; readonly reachable: boolean }
export interface Layout {
  readonly boxes: readonly Box[];
  readonly edges: readonly Edge[];
  readonly width: number;
  readonly height: number;
  /** Problems the server would also reject (dangling targets, duplicate ids) plus cycles, which it accepts but operators should see. */
  readonly issues: readonly string[];
}

export const TILE_W = 196;
export const TILE_H = 64;
const GAP_X = 72;
const GAP_Y = 28;
const PAD = 24;

/** Every outgoing edge of a node, labelled the way the operator reads it. Null targets end the path and draw nothing. */
export function outgoing(node: GraphNode): { readonly to: string; readonly label: string }[] {
  const out: { to: string; label: string }[] = [];
  const add = (to: string | null | undefined, label: string) => {
    if (typeof to === "string") out.push({ to, label });
  };
  switch (node.type) {
    case "hold_until":
      for (const b of node.branches ?? []) add(b.next, b.alias ?? b.eventName ?? "event");
      add(node.timeoutNext, "timeout");
      break;
    case "conditional_split":
      for (const b of node.branches ?? []) add(b.next, b.label || "match");
      add(node.elseNext, "else");
      break;
    case "random_split":
      for (const a of node.arms ?? []) add(a.next, `${a.key} ${a.weightPct}%${a.isHoldout ? " holdout" : ""}`);
      break;
    default:
      add(node.next, "");
  }
  return out;
}

function detailOf(node: GraphNode): string {
  const s = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "");
  switch (node.type) {
    case "entry": return [s(node.triggerKind), s(node.eventName)].filter(Boolean).join(" · ");
    case "time_delay": return formatDuration(Number(node.delaySec ?? 0));
    case "hold_until": return `${node.branches?.length ?? 0} events, ${formatDuration(Number(node.timeoutSec ?? 0))} timeout`;
    case "conditional_split": return `${node.branches?.length ?? 0} branches + else`;
    case "random_split": return `${node.arms?.length ?? 0} arms`;
    case "send_message": return `${s(node.channel)} · ${s(node.templateVersionId)}`;
    case "send_to_destination": return `${s(node.mode) || "message"} · ${s(node.destinationId)}`;
    case "set_variable": return s(node.key);
    case "assign_coupon": return s(node.poolId);
    case "invoke_governed_action": return s(node.actionType);
    case "webhook": return s(node.url).replace(/^https:\/\//, "");
    default: return "";
  }
}

export function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "0s";
  if (sec % 86_400 === 0) return `${sec / 86_400}d`;
  if (sec % 3_600 === 0) return `${sec / 3_600}h`;
  if (sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}

/**
 * Columns by longest forward path from the entry; edges that close a cycle are marked `back` and do not push columns.
 * Unreachable nodes go in a final column so nothing in the graph is hidden.
 */
export function layoutJourney(graph: GraphShape): Layout {
  const issues: string[] = [];
  const byId = new Map<string, GraphNode>();
  for (const node of graph.nodes) {
    if (byId.has(node.id)) issues.push(`Duplicate node id "${node.id}".`);
    else byId.set(node.id, node);
  }
  if (!byId.has(graph.entryNodeId)) issues.push(`Entry node "${graph.entryNodeId}" does not exist.`);

  const edges: Edge[] = [];
  const back = new Set<string>();
  const state = new Map<string, "active" | "done">();
  const order: string[] = [];
  // Iterative DFS: classify back edges, record post-order for the longest-path pass.
  const dfs = (start: string) => {
    const stack: { id: string; i: number }[] = [{ id: start, i: 0 }];
    state.set(start, "active");
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const outs = outgoing(byId.get(top.id)!);
      if (top.i < outs.length) {
        const { to } = outs[top.i++]!;
        if (!byId.has(to)) continue;
        const st = state.get(to);
        if (st === "active") back.add(`${top.id}->${to}`);
        else if (!st) {
          state.set(to, "active");
          stack.push({ id: to, i: 0 });
        }
      } else {
        state.set(top.id, "done");
        order.push(top.id);
        stack.pop();
      }
    }
  };
  if (byId.has(graph.entryNodeId)) dfs(graph.entryNodeId);
  const reachable = new Set(order);

  for (const node of byId.values()) {
    for (const { to, label } of outgoing(node)) {
      if (!byId.has(to)) {
        issues.push(`Node "${node.id}" points to missing node "${to}".`);
        continue;
      }
      edges.push({ from: node.id, to, label, back: back.has(`${node.id}->${to}`) });
    }
    if (node.type === "random_split") {
      const total = (node.arms ?? []).reduce((sum, a) => sum + a.weightPct, 0);
      if (Math.abs(total - 100) > 0.001) issues.push(`Random split "${node.id}" arms total ${total}%, not 100%.`);
    }
    if (node.type === "end") issues.push("End step is not supported.");
    else if (!(node.type in TILE_TYPES)) issues.push(`Node "${node.id}" has unknown type "${node.type}".`);
  }
  if (back.size) issues.push(`The graph has ${back.size} loop edge${back.size === 1 ? "" : "s"}; check that each loop has a delay or exit.`);

  const column = new Map<string, number>();
  for (const id of [...order].reverse()) {
    const c = column.get(id) ?? 0;
    column.set(id, c);
    for (const { to } of outgoing(byId.get(id)!)) {
      if (!byId.has(to) || back.has(`${id}->${to}`)) continue;
      column.set(to, Math.max(column.get(to) ?? 0, c + 1));
    }
  }
  const lastColumn = Math.max(-1, ...column.values()) + 1;
  for (const id of byId.keys()) if (!column.has(id)) column.set(id, lastColumn);

  const rows = new Map<number, number>();
  const boxes: Box[] = [];
  for (const node of byId.values()) {
    const col = column.get(node.id)!;
    const row = rows.get(col) ?? 0;
    rows.set(col, row + 1);
    const tile = (TILE_TYPES as Record<string, { label: string; effect: boolean } | undefined>)[node.type];
    boxes.push({
      id: node.id, type: node.type, title: tile?.label ?? node.type, detail: detailOf(node), effect: tile?.effect ?? false,
      x: PAD + col * (TILE_W + GAP_X), y: PAD + row * (TILE_H + GAP_Y), column: col, reachable: reachable.has(node.id),
    });
  }
  const columns = Math.max(1, ...[...rows.keys()].map((c) => c + 1));
  const maxRows = Math.max(1, ...rows.values());
  return { boxes, edges, issues, width: PAD * 2 + columns * TILE_W + (columns - 1) * GAP_X, height: PAD * 2 + maxRows * TILE_H + (maxRows - 1) * GAP_Y };
}

/** SVG path for an edge: a smooth curve between tile sides; loop edges route under the tiles. */
export function edgePath(from: Box, to: Box, back: boolean): string {
  if (back) {
    const x1 = from.x + TILE_W / 2;
    const x2 = to.x + TILE_W / 2;
    const y = Math.max(from.y, to.y) + TILE_H + GAP_Y / 2 + 6;
    return `M ${x1} ${from.y + TILE_H} C ${x1} ${y}, ${x2} ${y}, ${x2} ${to.y + TILE_H}`;
  }
  const x1 = from.x + TILE_W;
  const y1 = from.y + TILE_H / 2;
  const x2 = to.x;
  const y2 = to.y + TILE_H / 2;
  const mid = (x1 + x2) / 2;
  return `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`;
}

/** Moving a node to `live` lets it act on real people. Effect tiles (sends, coupons, webhooks, governed actions) say so explicitly. */
export function statusChangeWarning(type: string, from: NodeStatus | undefined, to: NodeStatus, channel?: unknown): string | null {
  if (to !== "live" || from === "live") return null;
  const tile = (TILE_TYPES as Record<string, { label: string; effect: boolean } | undefined>)[type];
  if (type === "send_message" && channel === "email") {
    return "Future runs can send email to customers. This step also acts on real profiles in running journeys. Sent emails cannot be recalled.";
  }
  return tile?.effect
    ? `${tile.label} goes live and will act on real profiles in running journeys. Messages, coupons and calls cannot be recalled once sent.`
    : `${tile?.label ?? type} goes live for every running journey that reaches it.`;
}

/** A starter graph that uses all 12 tile types, a hold-until branch, a conditional split, a random split and an exit rule. */
export const SAMPLE_JOURNEY = {
  journeyId: "cart-recovery",
  versionId: "draft-1",
  versionNum: 1,
  entryNodeId: "entry",
  nodes: [
    { id: "entry", type: "entry", triggerKind: "event", eventName: "checkout_started", correlationField: "checkout_id", next: "wait_1h" },
    { id: "wait_1h", type: "time_delay", delaySec: 3_600, next: "hold_purchase" },
    { id: "hold_purchase", type: "hold_until", branches: [{ eventName: "purchase", alias: "purchased", next: "join" }], timeoutSec: 86_400, timeoutNext: "split_value" },
    { id: "split_value", type: "conditional_split", branches: [{ label: "high value", field: "profile.ltv_minor", op: "gte", value: 50_000, next: "ab" }], elseNext: "email_reminder" },
    { id: "ab", type: "random_split", salt: "cart-ab", arms: [{ key: "coupon", weightPct: 50, isHoldout: false, next: "coupon" }, { key: "holdout", weightPct: 50, isHoldout: true, next: "join" }] },
    { id: "coupon", type: "assign_coupon", poolId: "winback-10", contextKey: "coupon_code", next: "set_flag" },
    { id: "set_flag", type: "set_variable", key: "offered_coupon", value: true, next: "email_reminder" },
    { id: "email_reminder", type: "send_message", channel: "email", templateVersionId: "tpl_cart_reminder_v3", next: "card" },
    { id: "card", type: "send_message", channel: "in_app_feed", templateVersionId: "tpl_cart_card_v1", next: "ads_cohort" },
    { id: "ads_cohort", type: "send_to_destination", destinationId: "ads-retargeting", mode: "cohort", next: "loyalty" },
    { id: "loyalty", type: "invoke_governed_action", actionType: "loyalty.grant_points", next: "notify" },
    { id: "notify", type: "webhook", url: "https://hooks.example.com/journeys/cart", next: "join" },
    { id: "join", type: "path_join", next: null },
  ],
  exitRules: [{ eventName: "purchase", matchCorrelationKey: true, reason: "purchased" }],
} as const;

export const SAMPLE_PROFILES = [
  { profileId: "high-value", attributes: { ltv_minor: 90_000 }, correlationKey: "chk_1", consentEmailSubscribed: true, futureEvents: [] },
  { profileId: "buys-fast", attributes: { ltv_minor: 1_000 }, correlationKey: "chk_2", consentEmailSubscribed: true, futureEvents: [{ eventName: "purchase", atOffsetSec: 1_800, correlationKey: "chk_2" }] },
  { profileId: "buys-late", attributes: {}, correlationKey: "chk_3", consentEmailSubscribed: false, futureEvents: [{ eventName: "purchase", atOffsetSec: 3 * 86_400, correlationKey: "chk_3" }] },
] as const;

// ---- 30-day virtual clock -------------------------------------------------------------------------------------------

export interface ClockStep { readonly day: number; readonly atOffsetSec: number; readonly nodeId: string; readonly nodeType: string; readonly outcome: string; readonly kind: "enter" | "wait" | "branch" | "send" | "skip" | "exit" | "other" }
export interface ClockProfile {
  readonly profileId: string; readonly finalStatus: string; readonly exitReason: string | null;
  readonly steps: readonly ClockStep[];
  /** In-app sends made before an exit. The live runner retracts open in-app cards when an exit rule matches. */
  readonly retractedOnExit: readonly string[];
}

export function stepKind(outcome: string): ClockStep["kind"] {
  if (outcome === "entered") return "enter";
  if (outcome === "delay_elapsed" || outcome === "waiting_beyond_horizon" || outcome === "timeout" || outcome.startsWith("matched:")) return "wait";
  if (outcome.startsWith("branch:") || outcome.startsWith("arm:")) return "branch";
  if (outcome.startsWith("would_send:")) return "send";
  if (outcome.startsWith("skipped_") || outcome === "held_manual_review") return "skip";
  if (outcome.startsWith("exit_event:") || outcome === "exit_rule_matched") return "exit";
  return "other";
}

/** Folds a simulation report into per-profile day-by-day steps for the virtual clock view. */
export function clockTimeline(report: {
  readonly profiles: readonly { readonly profileId: string; readonly finalStatus: string; readonly exitReason?: string; readonly trace: readonly { readonly nodeId: string; readonly nodeType: string; readonly atOffsetSec: number; readonly outcome: string }[] }[];
}): ClockProfile[] {
  return report.profiles.map((p) => {
    const steps = [...p.trace]
      .map((t, i) => ({ t, i }))
      .sort((a, b) => a.t.atOffsetSec - b.t.atOffsetSec || a.i - b.i)
      .map(({ t }) => ({ day: Math.floor(t.atOffsetSec / 86_400), atOffsetSec: t.atOffsetSec, nodeId: t.nodeId, nodeType: t.nodeType, outcome: t.outcome, kind: stepKind(t.outcome) }));
    const exited = p.finalStatus === "exited";
    const retractedOnExit = exited
      ? steps.filter((s) => s.kind === "send" && s.outcome.startsWith("would_send:in_app")).map((s) => s.nodeId)
      : [];
    return { profileId: p.profileId, finalStatus: p.finalStatus, exitReason: p.exitReason ?? null, steps, retractedOnExit };
  });
}
