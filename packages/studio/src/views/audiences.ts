// View 4: no-code AudienceIR builder with live compile and explain, Data Graph privacy badges, static lists, CSV import and export, cohort syncs.

import type {
  AudienceContext, AudienceDialect, AudienceSync, CsvConsent, CsvImportResult, DataGraph, DataGraphField, FieldPrivacy, ObjectType, SavedAudience, StaticList,
} from "../api-client.ts";
import { journeysView } from "./journeys.ts";
import { eventLabel } from "../model/operator-labels.ts";
import { isCdpDisabled, StudioApiError } from "../api-client.ts";
import { actionButton, badge, button, confirmDialog, el, empty, field, input, json, kv, metrics, replace, safeFileName, select, svg, table, tableLoading, when } from "../dom.ts";
import {
  groupSummary, addChild, CONDITION_KINDS, CONSENT_CHANNELS, describeCondition, emptyAudience, EVENT_AGGREGATES, EVENT_QUANTIFIER_OPS, findNode, fromAudienceIr,
  newCondition, newGroup, PORTABLE_FILTER_OPS, POSTGRES_ONLY_FILTER_OPS, postgresOnlyReasons, RELATION_QUANTIFIER_OPS, removeNode, replaceNode, toAudienceIr,
} from "../model/audience-builder.ts";
import type { BuilderNode, BuilderIssue, ConditionKind, FilterOp, FilterRow, TimeWindow } from "../model/audience-builder.ts";
import {
  serviceName, COHORT_ADAPTERS, COHORT_ADAPTER_TYPES, cohortAdapter, cohortConfigBody, cohortCredentialsBody, IDENTIFIER_NOTES, isCohortAdapterType, validateCohortSyncDraft,
} from "../model/cohort-adapters.ts";
import { previewProfileCsv, MAX_IMPORT_BYTES } from "../model/csv-preview.ts";
import type { CsvPreview } from "../model/csv-preview.ts";
import type { ViewContext } from "./context.ts";
import { cdpDisabledState, runCsvExport, section } from "./context.ts";

const PRIVACY_TONE: Readonly<Record<FieldPrivacy, "ok" | "accent" | "warn" | "danger">> = {
  approved: "ok", sync_only: "accent", sync_blocked: "warn", redacted: "warn", blocked: "danger",
};
const KIND_LABEL: Readonly<Record<ConditionKind, string>> = {
  property: "Profile property", trait: "Computed trait", event: "Event", completed_sequence: "Event sequence",
  relation: "Related records", audience_ref: "Other audience", list_ref: "Static list", object: "Custom object", consent: "Consent",
};

export function privacyBadge(f: DataGraphField): HTMLElement {
  const p = f.privacy ?? "blocked";
  return badge(p.replace("_", " "), PRIVACY_TONE[p]);
}

let pendingSeed: { readonly ir: unknown; readonly name: string } | null = null;

/** Hands an AudienceIR to the Audiences tab. The builder opens pre-filled with it once, on its next render. */
export function setAudienceSeed(ir: unknown, name: string): void {
  pendingSeed = { ir, name };
}

export function audiencesView(ctx: ViewContext, openJourneys = false): HTMLElement {
  const counts = ["Groups", "Lists", "Journeys", "Syncs"].map(() => el("span", { class: "muted", "aria-hidden": true }));
  const count = (index: number) => (total: number) => replace(counts[index]!, " " + total);
  const more = el("details", { class: "inventory-actions group-actions", hidden: true }, el("summary", undefined, "More"));
  const groups = groupPanel(ctx, count(0), more);
  const journeys = journeysView(ctx, count(2));
  const csvEditor = el("dialog", { class: "editor-dialog", "aria-label": "Import CSV" });
  csvEditor.append(importSection(ctx, csvEditor),
    el("div", { class: "row dialog-actions" }, button("Close", () => csvEditor.close(), { class: "ghost" })));
  const listActions = el("div", { class: "row" });
  const listsPanel = el("div", { class: "stack" }, listsSection(ctx, count(1), listActions), csvEditor);
  listActions.append(button("Import CSV", () => { csvEditor.showModal(); }, { class: "ghost" }));
  const syncs = cohortSection(ctx, count(3));
  const panels = [["Groups", groups], ["Lists", listsPanel], ["Journeys", journeys], ["Syncs", syncs]] as const;
  const tabBar = el("nav", { class: "tabs", "aria-label": "People groups", role: "tablist" });
  const selectPanel = (index: number) => {

    more.hidden = index !== 0;
    panels.forEach(([, panel], i) => {
      panel.hidden = i !== index;
      tabBar.children[i]?.setAttribute("aria-selected", String(i === index));
      tabBar.children[i]?.setAttribute("tabindex", i === index ? "0" : "-1");
    });
  };
  panels.forEach(([label, panel], index) => {
    const panelId = `group-panel-${index}`;
    const tabId = `group-tab-${index}`;
    panel.setAttribute("id", panelId);
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", tabId);
    const tab = button(label, () => selectPanel(index), { id: tabId, role: "tab", "aria-label": label, "aria-controls": panelId });
    tab.addEventListener("keydown", (event) => {
      const next = event.key === "ArrowRight" ? (index + 1) % panels.length :
        event.key === "ArrowLeft" ? (index + panels.length - 1) % panels.length :
        event.key === "Home" ? 0 : event.key === "End" ? panels.length - 1 : null;
      if (next === null) return;
      event.preventDefault();
      selectPanel(next);
      (tabBar.children[next] as HTMLElement | undefined)?.focus();
    });
    tab.append(counts[index]!);
    tabBar.append(tab);
  });
  selectPanel(openJourneys ? 2 : 0);
  return el("div", { class: "stack" }, el("div", { class: "row" }, el("h2", undefined, "Groups"), more), tabBar, groups, listsPanel, journeys, syncs);
}

function groupPanel(ctx: ViewContext, onCount: (total: number) => void, more: HTMLDetailsElement): HTMLElement {
  const seed = pendingSeed;
  pendingSeed = null;
  const root = el("div", { class: "stack" });
  const load = () => {
    replace(root, tableLoading(["Group", "Data level", "State", "Held back", "Updated", ""]));
    void ctx.api.dataGraph().then((g) => replace(root, studio(ctx, g.graph, seed, onCount, more))).catch((err) => {
      if (isCdpDisabled(err)) return replace(root, cdpDisabledState());
      replace(root, el("p", { role: "alert" }, "Could not load group fields."), button("Try again", load, { class: "ghost" }));
      ctx.fail(err, "load the Data Graph");
    });
  };
  load();
  return root;
}

function valueHint(op: FilterOp): string {
  switch (op) {
    case "in_last_hours": return "hours, e.g. 24";
    case "more_than_days_ago": return "days, e.g. 90";
    case "birthday_in_next_days": return "days, e.g. 7";
    case "in":
    case "not_in": return "US, CA";
    case "exists":
    case "not_exists": return "no value needed";
    default: return "";
  }
}

/** Operators every warehouse compiles first, then the PostgreSQL-only ones under their own label. */
function opSelect(value: FilterOp, onChange: (op: FilterOp) => void): HTMLSelectElement {
  const option = (op: FilterOp, label: string) => el("option", { value: op, selected: op === value }, label);
  const node = el("select", { on: { change: () => onChange(node.value as FilterOp) } },
    el("optgroup", { label: "Every warehouse" }, PORTABLE_FILTER_OPS.map((op) => option(op, op))),
    el("optgroup", { label: "PostgreSQL only" }, POSTGRES_ONLY_FILTER_OPS.map((op) => option(op, `${op} (PostgreSQL only)`))));
  return node;
}

function shortDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function studio(ctx: ViewContext, graph: DataGraph, seed: { readonly ir: unknown; readonly name: string } | null, onCount: (total: number) => void, more: HTMLDetailsElement): HTMLElement {
  let tree: BuilderNode = emptyAudience();
  let parentModel = graph.parentModel;
  let issues: readonly BuilderIssue[] = [];
  let dialect: AudienceDialect = "postgres";
  let context: AudienceContext = "analytics";
  let saved: readonly SavedAudience[] = [];
  let lists: readonly StaticList[] = [];
  let objectTypes: readonly ObjectType[] = [];
  const builderBox = el("div", { class: "stack" });
  const irBox = el("div", { class: "stack" });
  const sqlBox = el("div", { class: "stack" });
  const compileStatus = el("div", { class: "stack", role: "status" });
  const compatBox = el("div", { class: "stack" });
  const savedBox = el("div", { class: "stack saved-groups" });
  const explainBox = el("div", { class: "stack" });
  const checkBox = el("div", { class: "stack" });
  const nameInput = input({ placeholder: "Group name", autocomplete: "off" });

  if (seed) {
    try {
      const loaded = fromAudienceIr(seed.ir);
      tree = loaded.root;
      parentModel = loaded.parentModel;
      nameInput.value = seed.name;
    } catch {
      ctx.status("The segment could not be opened in the builder.", "error");
    }
  }

  const parent = graph.models[graph.parentModel];
  const columns = Object.values(parent?.columns ?? {});
  const traits = Object.values(graph.traits ?? {});
  const eventProps = Object.values(graph.eventProperties ?? {});
  const relations = parent?.relations ?? [];
  const datalist = (id: string, names: readonly string[]) => el("datalist", { id }, names.map((n) => el("option", { value: n })));

  const set = (next: BuilderNode) => {
    tree = next;
    render();
  };
  /**
   * Edits read the current node by id, so a closure made at render time never writes back stale fields.
   * Typing (`rebuild: false`) updates the tree and the IR preview without rebuilding the form, so focus stays put.
   */
  const edit = <N extends BuilderNode>(node: N, fn: (current: N) => N, rebuild = true) => {
    const current = findNode(tree, node.id) as N | undefined;
    if (!current) return;
    tree = replaceNode(tree, node.id, fn(current));
    if (rebuild) render();
    else refresh();
  };
  const patch = <N extends BuilderNode>(node: N, changes: Partial<N>, rebuild = true) => edit(node, (c) => ({ ...c, ...changes }), rebuild);
  const num = (value: number, onChange: (n: number) => void, attrs: Record<string, string | number> = {}) =>
    input({ type: "number", value, ...attrs }, (v) => onChange(Number(v)));
  const text = (value: string, onChange: (v: string) => void, attrs: Record<string, string> = {}) =>
    input({ value, autocomplete: "off", spellcheck: "false", ...attrs }, onChange);

  type Windowed = Extract<BuilderNode, { window: TimeWindow }>;
  const windowEditor = (node: Windowed) => {
    const w = node.window;
    const setWindow = (next: (w: TimeWindow) => TimeWindow, rebuild: boolean) => edit(node, (c) => ({ ...c, window: next(c.window) }), rebuild);
    return el("div", { class: "row" },
      field("Window", select<TimeWindow["kind"]>([["last_days", "Last days"], ["between", "Between"], ["all_time", "All time"]], w.kind, (k) =>
        setWindow(() => (k === "last_days" ? { kind: k, days: 30 } : k === "between" ? { kind: k, startIso: new Date(Date.now() - 30 * 86_400_000).toISOString(), endIso: new Date().toISOString() } : { kind: k }), true))),
      w.kind === "last_days" ? field("Days", num(w.days, (days) => setWindow(() => ({ kind: "last_days", days }), false), { min: 1, max: 3650 }), "1 to 3,650 days") : null,
      w.kind === "between" ? [
        field("Start (ISO)", text(w.startIso, (v) => setWindow((c) => (c.kind === "between" ? { ...c, startIso: v } : c), false), { class: "mono" })),
        field("End (ISO)", text(w.endIso, (v) => setWindow((c) => (c.kind === "between" ? { ...c, endIso: v } : c), false), { class: "mono" })),
      ] : null);
  };
  const at = <T>(list: readonly T[], i: number, fn: (item: T) => T) => list.map((x, j) => (j === i ? fn(x) : x));

  type Filtered = Extract<BuilderNode, { filters: readonly FilterRow[] }>;
  /** Filter rows for events and custom objects. The key may be a path such as items[].sku. */
  const filterEditor = (node: Filtered, keyList: string, keyLabel: string, fresh: FilterRow) => {
    const setRows = (fn: (rows: readonly FilterRow[]) => readonly FilterRow[], rebuild: boolean) => edit(node, (c) => ({ ...c, filters: fn(c.filters) }), rebuild);
    const setRow = (i: number, change: (row: FilterRow) => FilterRow, rebuild = false) => setRows((rows) => at(rows, i, change), rebuild);
    return el("div", { class: "stack" },
      node.filters.map((f, i) => el("div", { class: "row" },
        field(keyLabel, text(f.key, (v) => setRow(i, (x) => ({ ...x, key: v })), { list: keyList, class: "mono", placeholder: "or a path: items[].sku" }), undefined),
        field("Operator", opSelect(f.op, (op) => setRow(i, (x) => ({ ...x, op }), true))),
        field("Value", text(f.valueText, (v) => setRow(i, (x) => ({ ...x, valueText: v }), false), { placeholder: valueHint(f.op) })),
        button("Remove filter", () => setRows((rows) => rows.filter((_, j) => j !== i), true), { class: "ghost" }))),
      button(node.kind === "object" ? "Add field filter" : "Add property filter", () => setRows((rows) => [...rows, fresh], true), { class: "ghost" }));
  };

  const conditionEditor = (node: Exclude<BuilderNode, { kind: "group" }>): (Node | null)[] => {
    switch (node.kind) {
      case "property":
        return [field("Property", text(node.property, (v) => patch(node, { property: v }, false), { list: "dg-columns", class: "mono" })),
          field("Operator", opSelect(node.op, (v) => patch(node, { op: v }))),
          field("Value", text(node.valueText, (v) => patch(node, { valueText: v }, false), { placeholder: valueHint(node.op) || "US or US, CA" }))];
      case "trait":
        return [field("Trait", text(node.trait, (v) => patch(node, { trait: v }, false), { list: "dg-traits", class: "mono" })),
          field("Operator", opSelect(node.op, (v) => patch(node, { op: v }))),
          field("Value", text(node.valueText, (v) => patch(node, { valueText: v }, false), { placeholder: valueHint(node.op) }))];
      case "event": {
        const counting = node.aggregate === "count";
        const eventNames = ["purchase", "add_to_cart", "page_view", "sign_up", "refund"];
        const custom = !eventNames.includes(node.eventName);
        const comparison = select<typeof node.quantifierOp>(EVENT_QUANTIFIER_OPS.map(key => [key, {
          ">=": "At least this many", ">": "More than", "=": "Exactly", "<": "Less than", "<=": "At most", "!=": "Not equal to",
        }[key]] as const), node.quantifierOp, v => patch(node, { quantifierOp: v }));
        comparison.setAttribute("aria-label", "Comparison");
        const threshold = num(node.quantifierValue, n => patch(node, { quantifierValue: n }, false), counting ? { min: 0 } : { step: "any" });
        threshold.setAttribute("aria-label", counting && node.quantifierOp === ">=" ? "At least this many" : "Threshold");
        return [field("Event", select<string>([...eventNames.map(name => [name, eventLabel(name)] as const), ["", "Other event…"]],
          custom ? "" : node.eventName, eventName => patch(node, { eventName }))),
          custom ? field("Event name", text(node.eventName, eventName => patch(node, { eventName }, false))) : null,
          field("Count or total", select<typeof node.aggregate>(EVENT_AGGREGATES.map((key) => [key, { count: "Count events", sum: "Total", min: "Minimum", max: "Maximum", avg: "Average" }[key]] as const), node.aggregate, (v) => patch(node, { aggregate: v }))),
          counting ? null : field("Numeric property", text(node.aggregateField, (v) => patch(node, { aggregateField: v }, false), { list: "dg-event-props", class: "mono", placeholder: "value_minor" })),
          el("div", { class: "threshold" }, comparison, threshold),
          windowEditor(node),
          filterEditor(node, "dg-event-props", "Property", { key: "value_minor", op: "gte", valueText: "1000" })];
      }
      case "completed_sequence":
        return [el("div", { class: "stack" },
          node.steps.map((s, i) => el("div", { class: "row" },
            field(`Step ${i + 1}`, text(s.eventName, (v) => edit(node, (c) => ({ ...c, steps: at(c.steps, i, (x) => ({ ...x, eventName: v })) }), false), { class: "mono" })),
            field("Must", select<"did" | "did_not">([["did", "happen"], ["did_not", "not happen"]], s.negated ? "did_not" : "did", (v) => edit(node, (c) => ({ ...c, steps: at(c.steps, i, (x) => ({ ...x, negated: v === "did_not" })) })))),
            node.steps.length > 2 ? button("Remove step", () => edit(node, (c) => ({ ...c, steps: c.steps.filter((_, j) => j !== i) })), { class: "ghost" }) : null)),
          button("Add step", () => edit(node, (c) => ({ ...c, steps: [...c.steps, { eventName: "page_view", negated: false }] })), { class: "ghost" })),
          field("Within (seconds)", num(node.conversionWindowSec, (n) => patch(node, { conversionWindowSec: n }, false), { min: 1 })),
          windowEditor(node)];
      case "relation":
        return [field("Relation", text(node.relation, (v) => patch(node, { relation: v }, false), { list: "dg-relations", class: "mono" })),
          field("Quantity", select(RELATION_QUANTIFIER_OPS, node.quantifierOp, (v) => patch(node, { quantifierOp: v }))),
          field("Count", num(node.count, (n) => patch(node, { count: n }, false), { min: 0 })),
          node.where ? el("div", { class: "stack" }, el("strong", undefined, "Where"), nodeEditor(node.where), button("Remove where", () => patch(node, { where: null }), { class: "ghost" }))
            : button("Add where", () => patch(node, { where: newGroup("and", [newCondition("property")]) }), { class: "ghost" })];
      case "audience_ref":
        return [field("Group", select<string>([["", "Choose"], ...saved.map((a) => [a.audience_id, a.name] as const)], node.audienceId, (v) => patch(node, { audienceId: v }))),
          field("Membership", select<"in" | "out">([["in", "is a member"], ["out", "is not a member"]], node.member ? "in" : "out", (v) => patch(node, { member: v === "in" })))];
      case "list_ref": {
        const known = lists.some((l) => l.list_id === node.listId);
        return [field("Static list", select<string>([["", "Choose"], ...lists.map((l) => [l.list_id, l.name] as const), ...(node.listId && !known ? [[node.listId, `Unknown list ${node.listId}`] as const] : [])], node.listId, (v) => patch(node, { listId: v }))),
          field("Membership", select<"in" | "out">([["in", "is a member"], ["out", "is not a member"]], node.member ? "in" : "out", (v) => patch(node, { member: v === "in" })))];
      }
      case "object": {
        const type = objectTypes.find((t) => t.slug === node.slug);
        const listId = `dg-object-fields-${node.id}`;
        const known = Boolean(type);
        const first = Object.keys(type?.fields ?? {})[0] ?? "";
        return [field("Object type", select<string>([["", "Choose"], ...objectTypes.map((t) => [t.slug, `${t.name} (${t.slug})`] as const), ...(node.slug && !known ? [[node.slug, `Unknown type ${node.slug}`] as const] : [])], node.slug, (v) => patch(node, { slug: v }))),
          field("Record", select<"has" | "none">([["has", "has a matching record"], ["none", "has no matching record"]], node.exists ? "has" : "none", (v) => patch(node, { exists: v === "has" }))),
          datalist(listId, Object.keys(type?.fields ?? {})),
          filterEditor(node, listId, "Field", { key: first, op: "eq", valueText: "" })];
      }
      case "consent":
        return [field("Channel", select(CONSENT_CHANNELS, node.channel, (v) => patch(node, { channel: v }))),
          field("Purpose", text(node.purpose, (v) => patch(node, { purpose: v }, false), { placeholder: "optional" })),
          field("Status", text(node.status, (v) => patch(node, { status: v }, false)))];
    }
  };

  const nodeEditor = (node: BuilderNode): HTMLElement => {
    const invalid = issues.some((i) => i.nodeId === node.id);
    const remove = node.id === tree.id ? null : button("Remove condition", () => set(removeNode(tree, node.id)), { class: "ghost", "aria-label": "Remove condition" });
    const problems = issues.filter((i) => i.nodeId === node.id).map((i) => el("p", { class: "status error" }, i.message));
    if (node.kind === "group") {
      const root = node.id === tree.id;
      const addCondition = select<ConditionKind | "">(
        [["", "Add condition"], ...CONDITION_KINDS.map(k => [k, KIND_LABEL[k]] as const)], "",
        kind => { if (kind) set(addChild(tree, node.id, newCondition(kind))); },
      );
      addCondition.setAttribute("aria-label", "Add condition");
      addCondition.className = "add-condition";
      return el("div", { class: invalid ? "builder-group invalid" : "builder-group" },
        el("div", { class: "row" },
          field("Match", select<"and" | "or">([["and", "All rules"], ["or", "Any rule"]], node.op, (v) => patch(node, { op: v }))),
          field("Include or exclude", select<"no" | "yes">([["no", "Include"], ["yes", "Exclude"]], node.negated ? "yes" : "no", (v) => patch(node, { negated: v === "yes" }))),
          remove),
        problems,
        node.children.map(nodeEditor),
        el("div", { class: "row condition-actions" },
          addCondition,
          button("Add group", () => set(addChild(tree, node.id, newGroup(node.op === "and" ? "or" : "and", [newCondition("property")]))), { class: "ghost" }),
          root ? button("Save group", () => void save(), { class: "primary" }) : null),
        root ? el("div", { class: "row condition-hint muted" }, el("span", undefined, "More conditions"),
          "Traits, events, sequences, records, group or list membership, consent") : null);
    }
    return el("div", { class: invalid ? "builder-cond invalid" : "builder-cond" },
      field("Condition", select<ConditionKind>(CONDITION_KINDS.map(k => [k, KIND_LABEL[k]] as const), node.kind,
        kind => set(replaceNode(tree, node.id, newCondition(kind))))), conditionEditor(node), remove, problems);
  };

  const build = () => toAudienceIr(tree, { workspaceId: ctx.api.workspace, parentModel });
  const renderCompat = () => {
    const reasons = dialect === "clickhouse" ? postgresOnlyReasons(tree) : [];
    replace(compatBox, reasons.length ? [
      el("p", { class: "status warn" }, "ClickHouse cannot compile these conditions. Compile on PostgreSQL, or remove them."),
      el("div", { class: "row" }, reasons.map((r) => {
        const node = findNode(tree, r.nodeId);
        return badge(node ? `${r.reason} · ${describeCondition(node)}` : r.reason, "warn");
      })),
    ] : null);
  };
  /** Updates the IR preview and problem list only. */
  const refresh = () => {
    const result = build();
    issues = result.ok ? [] : result.issues;
    replace(irBox, result.ok ? json(result.ir) : null);
    replace(checkBox, result.ok ? null : el("ul", { class: "status warn" }, result.issues.map((i) => {
      const node = findNode(tree, i.nodeId);
      return el("li", undefined, node ? `${describeCondition(node)}: ` : "", i.message);
    })));
    renderCompat();
  };
  let hasDraft = Boolean(seed);
  const render = () => {
    if (!groupEditor.hidden) hasDraft = true;
    draftTools.hidden = !hasDraft;
    membership.hidden = !groupEditor.hidden;
    switchView.hidden = !hasDraft;
    replace(switchView, groupEditor.hidden ? "Back to editor" : "Check membership");
    refresh();
    replace(builderBox, nodeEditor(tree), tree.kind !== "group"
      ? button("Save group", () => void save(), { class: "primary" }) : null);
  };

  const compileRules = async (ir: unknown, database: AudienceDialect, use: AudienceContext, status: HTMLElement, output: HTMLElement) => {
    replace(status, el("p", { class: "muted" }, "Compiling…"));
    replace(output);
    try {
      const c = await ctx.api.compileAudience({ ir: ir as never, dialect: database, context: use });
      replace(status, c.guardrails.map(g => badge(g, "warn")));
      replace(output,
        el("pre", { class: "mono" }, c.sql),
        el("p", { class: "muted" }, "Only allowed fields can be shared."),
        c.params.length ? kv(c.params.map((p, i) => [`$${i + 1}`, el("span", { class: "mono" }, JSON.stringify(p))] as const)) : null);
    } catch (err) {
      replace(status);
      replace(output);
      ctx.fail(err, "compile this audience");
    }
  };
  const compile = async () => {
    const result = build();
    if (!result.ok) return ctx.status("Fix the highlighted conditions first.", "warn");
    await compileRules(result.ir, dialect, context, compileStatus, sqlBox);
  };
  const save = async () => {
    const result = build();
    const name = nameInput.value.trim();
    if (!result.ok || !name) return ctx.status(name ? "Fix the highlighted conditions first." : "Name the audience first.", "warn");
    try {
      const r = await ctx.api.saveAudience({ name, ir: result.ir as never });
      ctx.status(`Saved “${r.name}” (${r.portability_tier}).`, "ok");
      await loadSaved();
    } catch (err) {
      ctx.fail(err, "save the audience");
    }
  };
  const loadSaved = async () => {
    const columns = ["Group", "Data level", "State", "Held back", "Updated", ""];
    replace(savedBox, tableLoading(columns));
    try {
      saved = (await ctx.api.listAudiences()).audiences;
      onCount(saved.length);
      replace(savedBox, saved.length ? table(columns, saved.map((a) => ({
        onSelect: () => {
          try {
            const loaded = fromAudienceIr(a.ir_json);
            tree = loaded.root;
            parentModel = loaded.parentModel;
            nameInput.value = `${a.name} copy`.slice(0, 200);
            replace(editorTitle, a.name);
            groupEditor.hidden = false;
            nameInput.focus();
            render();
          } catch {
            ctx.status(`Connections could not open the conditions for ${a.name}.`, "error");
          }
        },
        cells: [el("div", undefined, a.name, el("div", { class: "muted" }, groupSummary(a.ir_json))), eventLabel(a.portability_tier), a.graph_usable ? badge("Ready", "ok") : badge("Blocked by field access", "danger"), a.holdout_pct == null ? "—" : a.holdout_pct ? `${a.holdout_pct}%` : "None", shortDate(a.updated_at),
          actionButton("Export CSV", () => void runCsvExport(ctx, "export the audience", `${safeFileName(a.name, "audience")}.csv`, () => ctx.api.exportAudienceCsv(a.audience_id)), `Export ${a.name} as CSV`)],
      }))) : empty("No saved groups."));
      if (saved.length === 1) explainAudience = saved[0]!.audience_id;
      renderExplain();
      render();
    } catch (err) {
      replace(savedBox, el("p", { role: "alert" }, "Could not load saved groups."), button("Try again", loadSaved, { class: "ghost" }));
      ctx.fail(err, "load audiences");
    }
  };
  /** Lists and custom object types feed the list and object conditions. A server without them leaves the selects empty. */
  const loadRefs = async () => {
    const [l, o] = await Promise.allSettled([ctx.api.listLists(), ctx.api.listObjectTypes()]);
    if (l.status === "fulfilled") lists = l.value.lists;
    if (o.status === "fulfilled") objectTypes = o.value.types;
    render();
  };

  let explainAudience = "";
  const profileInput = input({ placeholder: "Profile ID", autocomplete: "off" });
  const explainOut = el("div", { class: "stack" });
  const renderExplain = () => {
    const selected = saved.find(a => a.audience_id === explainAudience);
    const clauses = el("div");
    const status = el("div", { role: "status" });
    const sql = el("div", { class: "stack" });
    let database: AudienceDialect = "postgres";
    let use: AudienceContext = "analytics";
    replace(explainOut);
    profileInput.oninput = () => { replace(explainOut); replace(clauses); };
    replace(explainBox,
      el("h3", { class: "card-heading" }, `Check ${selected?.name ?? "membership"}`),
      el("div", { class: "stack" },
        saved.length === 1 ? null : field("Group", select<string>([["", "Choose"], ...saved.map((a) => [a.audience_id, a.name] as const)], explainAudience, (v) => { explainAudience = v; renderExplain(); })),
        field("Person (profile ID required)", profileInput),
        el("div", { class: "row dialog-actions" }, explainOut, button("Check membership", async () => {
          if (!explainAudience || !profileInput.value.trim()) return ctx.status("Choose an audience and a profile.", "warn");
          try {
            const person = profileInput.value.trim();
            const r = await ctx.api.explainAudience(explainAudience, person);
            if (selected?.audience_id !== explainAudience || person !== profileInput.value.trim()) return;
            replace(explainOut,
              el("div", { class: "row" }, r.matched ? badge("Matches", "ok") : badge("Does not match", "warn"), r.reason ? badge(r.reason, "danger") : null, r.suppressed ? badge("suppressed", "danger") : null, r.clauses.length === 1 ? el("small", { class: "muted" }, r.clauses[0]?.description ?? "") : null));
            replace(clauses, r.clauses.length > 1 ? table(["Clause", "Kind", "Matched"], r.clauses.map((c) => ({ cells: [c.description, c.kind, c.matched ? badge("yes", "ok") : badge("no", "warn")] }))) : null);
          } catch (err) {
            ctx.fail(err, "explain membership");
          }
        }))),
      status,
      el("details", undefined, el("summary", undefined, "For developers"),
        selected ? el("div", { class: "row rule-check" },
          field("Database", select<AudienceDialect>([["postgres", "Postgres"], ["clickhouse", "ClickHouse"]], database, v => { database = v; })),
          field("Use", select<AudienceContext>([["analytics", "Analytics"], ["internal_personalization", "Personalization"], ["external_sync", "External sync"]], use, v => { use = v; })),
          button("Check rules", () => compileRules(selected.ir_json, database, use, status, sql), { class: "ghost" })) : null,
        sql, clauses, draftTools));
  };

  const graphTable = (title: string, fields: readonly DataGraphField[]) => fields.length ? [el("h3", undefined, title), table(["Field", "Type", "Privacy", "Sensitivity", "Allowed uses"], fields.map((f) => ({
    cells: [el("span", { class: "mono" }, f.name), f.valueType, privacyBadge(f), f.sensitivity, (f.allowed_uses ?? []).join(", ") || "—"],
  })))] : null;

  const editorTitle = el("h2", { class: "card-heading" }, "Edit group");
  const groupEditor = el("section", { class: "card stack group-card" }, editorTitle,
    field("Name", nameInput), builderBox, checkBox, compatBox, compileStatus);
  const draftTools = el("div", { class: "stack" },
    el("h3", undefined, "Draft rules"),
    el("div", { class: "row" },
      field("Dialect", select<AudienceDialect>([["postgres", "PostgreSQL"], ["clickhouse", "ClickHouse"]], dialect, (v) => { dialect = v; renderCompat(); })),
      field("Context", select<AudienceContext>([["analytics", "Analytics"], ["internal_personalization", "Personalization"], ["external_sync", "External sync"]], context, (v) => { context = v; })),
      button("Compile", () => void compile(), { class: "ghost" })),
    irBox, sqlBox);
  const privacy = el("dialog", { class: "editor-dialog", "aria-label": "Field privacy" },
    el("h2", undefined, "Field privacy"),
    el("p", undefined, "Approved fields work everywhere. Sync blocked fields stay inside the workspace. Redacted and blocked fields cannot be used to segment or sync."),
    graphTable("Profile fields", columns), graphTable("Computed traits", traits), graphTable("Event properties", eventProps),
    button("Close", () => privacy.close(), { class: "ghost" }));
  groupEditor.hidden = !seed;
  const membership = el("section", { class: "card stack membership-check" }, explainBox);
  const switchView = button("Check membership", () => {
    more.open = false;
    groupEditor.hidden = !groupEditor.hidden;
    render();
    (groupEditor.hidden ? profileInput : nameInput).focus();
  }, { class: "ghost" });
  const groups = el("div", { class: "stack" },
    datalist("dg-columns", columns.map((c) => c.name)),
    datalist("dg-traits", traits.map((t) => t.name)),
    datalist("dg-event-props", eventProps.map((p) => p.name)),
    datalist("dg-relations", relations.map((r) => r.name)),
    savedBox, groupEditor, membership, privacy);
  more.append(el("div", { class: "stack" },
    switchView,
    button("Field privacy", () => { more.open = false; privacy.showModal(); }, { class: "ghost" }),
    button("New group", () => {
      more.open = false;
      replace(editorTitle, "New group");
      tree = emptyAudience();
      parentModel = graph.parentModel;
      nameInput.value = "";
      groupEditor.hidden = false;
      render();
      nameInput.focus();
    }, { class: "ghost" })));

  void loadSaved();
  void loadRefs();
  render();
  return groups;
}

function listsSection(ctx: ViewContext, onCount: (total: number) => void, actions: HTMLDivElement): HTMLElement {
  const box = el("div", { class: "stack saved-lists" }, tableLoading(["List", "What it is for", "People", "Updated"]));
  const selectionBox = el("div", { class: "card stack group-card" });
  const membersBox = el("div", { class: "stack" });
  const changeResult = el("div", { role: "status", class: "muted" });
  let lists: readonly StaticList[] = [];
  let selected: StaticList | null = null;
  const name = input({ placeholder: "List name", autocomplete: "off" });
  const ids = el("textarea", { class: "compact-input", placeholder: "Enter profile IDs", spellcheck: "false" });
  const load = async () => {
    try {
      lists = (await ctx.api.listLists()).lists;
      onCount(lists.length);
      render();
    } catch (err) {
      if (isCdpDisabled(err)) return replace(box, cdpDisabledState());
      replace(box, el("p", { role: "alert" }, "Could not load lists."), button("Try again", () => void load()));
      ctx.fail(err, "load lists");
    }
  };
  const showMembers = async (l: StaticList) => {
    if (selected?.list_id !== l.list_id) replace(changeResult);
    selected = l;
    render();
    replace(membersBox, tableLoading(["People"], 2));
    try {
      const result = await ctx.api.listMembers(l.list_id);
      if (selected?.list_id !== l.list_id) return;
      const count = Array.isArray(result["profile_ids"]) ? result["profile_ids"].length : null;
      replace(membersBox, changeResult.textContent ? null : el("p", { class: "muted" }, count === null ? "Member count unavailable" : `${count} ${count === 1 ? "person" : "people"} eligible`),
        el("details", undefined, el("summary", undefined, "For developers"), json(result)));
    } catch (err) {
      if (selected?.list_id !== l.list_id) return;
      replace(membersBox, changeResult.textContent ? null : el("p", { role: "alert" }, "Could not load members."), button("Try again", () => void showMembers(l), { class: "ghost" }));
      ctx.fail(err, "load members");
    }
  };
  const change = async (op: "add" | "remove") => {
    const list = selected;
    const profileIds = ids.value.split(/\s+/).map((s) => s.trim()).filter(Boolean);
    if (!list || profileIds.length === 0) return ctx.status("Choose a list and enter profile ids.", "warn");
    try {
      const r = op === "add" ? await ctx.api.addListMembers(list.list_id, profileIds) : await ctx.api.removeListMembers(list.list_id, profileIds);
      const count = "added" in r ? r.added : r.removed;
      const message = `${count} ${count === 1 ? "member" : "members"} ${"added" in r ? "added" : "removed"}`;
      if (selected?.list_id !== list.list_id) return;
      replace(changeResult, badge(message, "ok"));
      ids.value = "";
      await showMembers(list);
    } catch (err) {
      ctx.fail(err, `${op} members`);
    }
  };
  const create = el("div", { class: "stack" },
    field("New list", name),
    el("div", { class: "row" },
      button("Create list", async () => {
        if (!name.value.trim()) return;
        try {
          await ctx.api.createList({ name: name.value.trim() });
          name.value = "";

          await load();
        } catch (err) {
          ctx.fail(err, "create the list");
        }
      }, { class: "primary" })));

  const exportList = button("Export CSV", () => {
    const list = selected;
    if (!list) return;
    void runCsvExport(ctx, "export the list", `${safeFileName(list.name, "list")}.csv`, () => ctx.api.exportListCsv(list.list_id));
  }, { class: "ghost", disabled: true, title: "Select a list to export" });
  actions.append(exportList);
  const render = () => {
    exportList.disabled = !selected;
    exportList.title = selected ? `Export ${selected.name} as CSV` : "Select a list to export";
    replace(box,
    lists.length ? table(["List", "What it is for", "People", "Updated"], lists.map((l) => ({
      selected: selected?.list_id === l.list_id, onSelect: () => void showMembers(l),
      cells: [l.name, l.description ?? "—", "—", shortDate(l.updated_at)],
    }))) : empty("No static lists."));
    replace(selectionBox, el("h3", { class: "card-heading" }, selected?.name ?? "Lists"), create, lists.length ? field("Selected list", select<string>([["", "Choose a list"], ...lists.map(l => [l.list_id, l.name] as const)], selected?.list_id ?? "", id => {
      const list = lists.find(l => l.list_id === id);
      if (list) void showMembers(list);
      else { selected = null; replace(membersBox); render(); }
    })) : null,
    selected ? el("div", { class: "stack" }, field("People", ids),
      el("div", { class: "row" }, button("Add members", () => void change("add"), { class: "ghost" }),
        button("Remove members", () => void change("remove"), { class: "ghost" }), actions), changeResult) : actions,
    membersBox);
  };
  selectionBox.append(create, actions);
  void load();
  return el("div", { class: "stack" }, box, selectionBox);
}

const CONSENT_DEFAULTS: readonly (readonly [CsvConsent | "", string])[] = [
  ["", "Server default"], ["not_subscribed", "Not subscribed"], ["subscribed", "Subscribed"], ["unsubscribed", "Unsubscribed"],
];

function importSection(ctx: ViewContext, editor: HTMLDialogElement): HTMLElement {
  let csv = "";
  let preview: CsvPreview | null = null;
  let emailConsent: CsvConsent | "" = "";
  let smsConsent: CsvConsent | "" = "";
  let fileRead = 0;
  let importing = false;
  const source = input({ placeholder: "CSV import", autocomplete: "off", spellcheck: "false" });
  const tcpaSender = input({ placeholder: "+18005550100", maxlength: 64, autocomplete: "off", spellcheck: "false", class: "mono" });
  const tcpaHash = input({ placeholder: "64-hex SHA-256", maxlength: 64, autocomplete: "off", spellcheck: "false", class: "mono" });
  const proof = el("div", { class: "stack", hidden: true },
    el("p", { class: "muted" }, "Text subscriptions need proof of consent."),
    el("div", { class: "row" }, field("Text sender ID", tcpaSender),
      field("Opt-in proof", tcpaHash, "Use the 64-character proof from your sign-up form.")));
  const fileInput = el("input", { type: "file", accept: ".csv,text/csv", "aria-label": "Profile CSV file" });
  fileInput.hidden = true;
  const chooseFile = button("Choose CSV file", () => fileInput.click(), { class: "ghost" });
  const paste = el("textarea", { class: "mono", placeholder: "email,first_name,email_consent\nada@example.com,Ada,subscribed", spellcheck: "false", "aria-label": "Profile CSV text" });
  const previewBox = el("div", { class: "stack" });
  const resultBox = el("div", { class: "stack" });
  const upload = button("Import profiles", () => void run(), { class: "primary", disabled: true });
  const needsProof = () => Boolean(preview && (preview.hasTextSubscriptions || smsConsent === "subscribed"));
  const updateControls = () => {
    proof.hidden = !needsProof();
    upload.disabled = importing || !preview || preview.fatal !== null || preview.rowCount === 0 ||
      (needsProof() && (!tcpaSender.value.trim() || !/^[a-f\d]{64}$/i.test(tcpaHash.value.trim())));
  };
  tcpaSender.addEventListener("input", updateControls);
  tcpaHash.addEventListener("input", updateControls);

  const setCsv = (text: string) => {
    csv = text;
    preview = text.trim() ? previewProfileCsv(text) : null;
    updateControls();
    if (!preview) return replace(previewBox);
    const p = preview;
    replace(previewBox,
      p.fatal ? el("p", { class: "status error", role: "alert" }, p.fatal) : null,
      el("div", { class: "row" }, badge(`${p.rowCount} row${p.rowCount === 1 ? "" : "s"}`, "accent"), badge(`${(p.bytes / 1024).toFixed(1)} KiB`)),
      p.widthMismatches.length ? el("p", { class: "status warn" }, `Rows with a different number of columns than the header: ${p.widthMismatches.join(", ")}.`) : null,
      p.rowIssues.length ? table(["Row", "Problem"], p.rowIssues.slice(0, 8).map((item) => ({ cells: [item.row, item.message] }))) : null,
      p.columns.length ? el("details", undefined, el("summary", undefined, "For developers"),
        table(["Column", "Used as"], p.columns.map((c) => ({ cells: [c.name, c.role] }))),
        p.sample.length ? table(p.columns.map((c) => c.name), p.sample.map((row) => ({ cells: row }))) : null) : null);
  };
  fileInput.addEventListener("change", () => {
    const read = ++fileRead;
    const file = fileInput.files?.[0];
    if (!file) {
      replace(chooseFile, "Choose CSV file");
      setCsv(paste.value);
      return;
    }
    setCsv("");
    replace(chooseFile, "Choose CSV file");
    if (file.size > MAX_IMPORT_BYTES) {
      fileInput.value = "";
      return ctx.status("The file is larger than 8 MiB.", "error");
    }
    replace(chooseFile, file.name);
    paste.value = "";
    void file.text().then((text) => { if (read === fileRead) setCsv(text); }, () => {
      if (read === fileRead) ctx.status("Could not read that file.", "error");
    });
  });
  paste.addEventListener("input", () => {
    fileRead++;
    fileInput.value = "";
    replace(chooseFile, "Choose CSV file");
    setCsv(paste.value);
  });

  const run = async () => {
    if (upload.disabled) return;
    importing = true;
    updateControls();
    const consenting = emailConsent === "subscribed" || smsConsent === "subscribed";
    const text = csv;
    const query = {
      ...(source.value.trim() ? { source: source.value.trim() } : {}),
      ...(emailConsent ? { default_email_consent: emailConsent } : {}),
      ...(smsConsent ? { default_sms_consent: smsConsent } : {}),
      ...(tcpaSender.value.trim() ? { tcpa_sender_id: tcpaSender.value.trim() } : {}),
      ...(tcpaHash.value.trim() ? { tcpa_disclosure_hash: tcpaHash.value.trim() } : {}),
    };
    try {
      if (consenting) editor.close();
      if (consenting && !(await confirmDialog("Import as subscribed?", [
        el("p", undefined, "Only mark people as subscribed when they agreed to it. These defaults apply to rows without their own consent column."),
        kv([["CSV", paste.value ? "Pasted CSV" : fileInput.files?.[0]?.name ?? "Selected file"],
          ["Email consent", emailConsent ? eventLabel(emailConsent) : "Leave unchanged"],
          ["Text consent", smsConsent ? eventLabel(smsConsent) : "Leave unchanged"]]),
        el("p", { class: "muted small" }, "You can also paste CSV. Text subscriptions need proof of consent."),
      ], "Import"))) return;
      const r = await ctx.api.importProfilesCsv(text, query);
      showResult(r);
      ctx.status(`Imported ${r.imported}, updated ${r.updated}, skipped ${r.skipped}.`, r.errors.length ? "warn" : "ok");
      if (csv === text) {
        paste.value = "";
        fileInput.value = "";
        replace(chooseFile, "Choose CSV file");
        setCsv("");
      }
    } catch (err) {
      ctx.fail(err, "import the CSV");
    } finally {
      if (consenting && editor.isConnected && !editor.open) editor.showModal();
      importing = false;
      updateControls();
    }
  };
  const rows = (list: CsvImportResult["errors"]) => table(["Row", "Message"], list.slice(0, 200).map((m) => ({ cells: [m.row, m.message] })));
  const showResult = (r: CsvImportResult) => replace(resultBox,
    metrics([["Imported", r.imported], ["Updated", r.updated], ["Skipped", r.skipped], ["Errors", r.errors.length], ["Warnings", r.warnings.length]]),
    r.errors.length ? [el("h3", undefined, "Row errors"), rows(r.errors)] : null,
    r.warnings.length ? [el("h3", undefined, "Row warnings"), rows(r.warnings)] : null);

  return section("Import profiles from CSV",
    el("p", { class: "muted" }, "Include an email, phone, customer number or external reference. Up to 10,000 rows and 8 MiB."),
    el("div", { class: "row" }, fileInput, chooseFile, field("Source", source)),
    field("Or paste CSV", paste),
    el("div", { class: "row" },
      field("Default email consent", select<CsvConsent | "">(CONSENT_DEFAULTS, emailConsent, (v) => { emailConsent = v; })),
      field("Default SMS consent", select<CsvConsent | "">(CONSENT_DEFAULTS, smsConsent, (v) => { smsConsent = v; updateControls(); }))),
    proof, previewBox, resultBox,
    el("div", { class: "row inventory-actions" }, upload));
}

const ADAPTER_GROUPS = ["Ads", "CRM", "Email", "Webhook"] as const;

function adapterSelect(value: string, onChange: (type: string) => void): HTMLSelectElement {
  const node = el("select", { on: { change: () => onChange(node.value) } },
    el("option", { value: "", selected: value === "" }, "Choose"),
    ADAPTER_GROUPS.map((group) => el("optgroup", { label: group },
      COHORT_ADAPTER_TYPES.filter((t) => COHORT_ADAPTERS[t].group === group).map((t) => el("option", { value: t, selected: t === value }, COHORT_ADAPTERS[t].label)))));
  return node;
}

interface SyncDraft {
  audience_id: string; name: string; destination_type: string; config: Record<string, string>; credentials: Record<string, string>;
  schedule_minutes: number; enabled: boolean;
}

function cohortSection(ctx: ViewContext, onCount: (total: number) => void): HTMLElement {
  const box = el("div", { class: "stack" }, el("p", { class: "muted" }, "Loading cohort syncs…"));
  const formBox = el("div", { class: "stack" });
  const runBox = el("div", { class: "stack" });
  let audiences: readonly SavedAudience[] = [];
  const audienceName = (id: string) => audiences.find((a) => a.audience_id === id)?.name ?? "Unknown group";

  const openForm = (existing?: AudienceSync) => {
    const mode = existing ? "edit" : "create";
    const draft: SyncDraft = {
      audience_id: existing?.audience_id ?? "", name: existing?.name ?? "", destination_type: existing?.destination_type ?? "",
      config: {}, credentials: {}, schedule_minutes: existing?.schedule_minutes ?? 60, enabled: true,
    };
    const fieldsBox = el("div", { class: "stack" });
    const issuesBox = el("div", { class: "stack" });
    let credentialInputs: HTMLInputElement[] = [];

    const renderFields = () => {
      credentialInputs = [];
      const spec = cohortAdapter(draft.destination_type);
      if (!spec) return replace(fieldsBox, el("p", { class: "muted" }, "Choose a destination to see its fields."));
      replace(fieldsBox,
        el("p", { class: "muted" }, IDENTIFIER_NOTES[spec.identifiers]),
        mode === "create"
          ? spec.config.map((f) => field(f.required ? f.label : `${f.label} (optional)`,
            input({ value: draft.config[f.key] ?? "", autocomplete: "off", spellcheck: "false", class: "mono" }, (v) => { draft.config[f.key] = v; }), f.hint))
          : el("p", { class: "muted" }, "Destination settings are fixed once a sync exists. Create a new sync to point at a different destination."),
        spec.credentials.map((f) => {
          const control = input({ type: "password", autocomplete: "off", spellcheck: "false", placeholder: mode === "edit" ? "Leave blank to keep the stored value" : "" }, (v) => { draft.credentials[f.key] = v; });
          credentialInputs.push(control);
          return field(f.label, control, mode === "edit" ? "Stored credentials are never shown. Fill this only to replace it." : undefined);
        }));
    };
    renderFields();

    const submit = async () => {
      const issues = validateCohortSyncDraft(draft, mode);
      if (issues.length) return replace(issuesBox, el("ul", { class: "status error", role: "alert" }, issues.map((i) => el("li", undefined, i.message))));
      replace(issuesBox);
      const type = draft.destination_type;
      if (!isCohortAdapterType(type)) return;
      const credentials = cohortCredentialsBody(type, draft.credentials);
      const name = draft.name.trim();
      draft.credentials = {};
      for (const control of credentialInputs) control.value = "";
      try {
        if (existing) {
          await ctx.api.updateAudienceSync(existing.sync_id, { name, schedule_minutes: draft.schedule_minutes, ...(Object.keys(credentials).length ? { credentials } : {}) });
          ctx.status(`Saved “${name}”.`, "ok");
        } else {
          await ctx.api.createAudienceSync({
            audience_id: draft.audience_id, name, destination_type: type, config: cohortConfigBody(type, draft.config), credentials,
            enabled: draft.enabled, schedule_minutes: draft.schedule_minutes,
          });
          ctx.status(`Created “${name}”.`, "ok");
        }
        replace(formBox);
        await load();
      } catch (err) {
        ctx.fail(err, existing ? "save the cohort sync" : "create the cohort sync");
      }
    };

    const audienceControl = select<string>(
      mode === "create" ? [["", "Choose"], ...audiences.map((a) => [a.audience_id, a.name] as const)] : [[draft.audience_id, audienceName(draft.audience_id)]],
      draft.audience_id, (v) => { draft.audience_id = v; });
    const destinationControl = adapterSelect(draft.destination_type, (type) => {
      draft.destination_type = type;
      draft.config = {};
      draft.credentials = {};
      renderFields();
    });
    if (mode === "edit") {
      audienceControl.disabled = true;
      destinationControl.disabled = true;
    }
    replace(formBox, el("div", { class: "card soft stack" },
      el("h3", undefined, existing ? `Edit ${existing.name}` : "New cohort sync"),
      el("div", { class: "row" },
        field("Audience", audienceControl, mode === "edit" ? "Fixed once created." : undefined),
        field("Name", input({ value: draft.name, autocomplete: "off", maxlength: 128 }, (v) => { draft.name = v; })),
        field("Destination", destinationControl, mode === "edit" ? "Fixed once created." : undefined)),
      fieldsBox,
      el("div", { class: "row" },
        field("Sync every (minutes)", input({ type: "number", value: draft.schedule_minutes, min: 1, max: 10_080 }, (v) => { draft.schedule_minutes = Number(v); })),
        mode === "create" ? field("Start", select<"on" | "off">([["on", "Enabled"], ["off", "Paused"]], "on", (v) => { draft.enabled = v === "on"; })) : null),
      issuesBox,
      el("div", { class: "row" },
        button(existing ? "Save changes" : "Create sync", () => void submit()),
        button("Cancel", () => {
          draft.credentials = {};
          for (const control of credentialInputs) control.value = "";
          replace(formBox);
        }, { class: "ghost" }))));
  };

  const pause = async (s: AudienceSync) => {
    const ok = await confirmDialog(`Pause “${s.name}”?`,
      "Pausing removes this audience's members from the destination on the next sync. Resume later to add them back.", "Pause sync", { tone: "danger" });
    if (!ok) return;
    try {
      await ctx.api.updateAudienceSync(s.sync_id, { enabled: false });
      ctx.status(`Paused “${s.name}”.`, "ok");
      await load();
    } catch (err) {
      ctx.fail(err, "pause the sync");
    }
  };
  const resume = async (s: AudienceSync) => {
    try {
      await ctx.api.updateAudienceSync(s.sync_id, { enabled: true });
      ctx.status(`Resumed “${s.name}”.`, "ok");
      await load();
    } catch (err) {
      ctx.fail(err, "resume the sync");
    }
  };
  const runNow = async (s: AudienceSync) => {
    try {
      const summary = await ctx.api.runAudienceSync(s.sync_id);
      replace(runBox, el("h3", undefined, `Run summary for ${s.name}`), json(summary));
      ctx.status(`Ran “${s.name}”.`, "ok");
      await load();
    } catch (err) {
      ctx.fail(err, "run the sync");
    }
  };
  const remove = async (s: AudienceSync) => {
    const ok = await confirmDialog(`Delete ${s.name} to ${serviceName(s.destination_type)}?`,
      el("p", undefined, "Pause the sync and wait for removals to finish. This deletes the sync for good."),
      "Delete sync", { tone: "danger", ...(!ctx.hosted && { contextLabel: "Without Console" }), typeToConfirm: s.name, confirmPrompt: "Type the sync name" });
    if (!ok) return;
    try {
      await ctx.api.deleteAudienceSync(s.sync_id);
      ctx.status(`Deleted “${s.name}”.`, "ok");
      await load();
    } catch (err) {
      if (err instanceof StudioApiError && err.serverError === "drain_required") {
        const refusal = el("dialog", { class: "editor-dialog confirm-dialog", "aria-label": "Delete sync" },
          el("h2", undefined, `Delete ${s.name} to ${serviceName(s.destination_type)}?`),
          el("p", undefined, "Pause the sync and wait for removals to finish."),
          field("Type the sync name", input({ value: s.name, disabled: true })),
          el("p", { class: "warning members-warning", role: "alert" },
            svg("svg", { viewBox: "0 0 24 24", width: 16, height: 16, fill: "none", stroke: "currentColor", "stroke-width": 2, "aria-hidden": "true" },
              svg("path", { d: "M12 3 2 21h20L12 3ZM12 9v5m0 2v2" })),
            `${serviceName(s.destination_type)} still has members from this sync.`),
          el("div", { class: "row dialog-actions" },
            button("Cancel", () => refusal.close(), { class: "ghost" }),
            el("button", { type: "button", class: "danger", disabled: true },
              svg("svg", { viewBox: "0 0 24 24", width: 14, height: 14, fill: "none", stroke: "currentColor", "stroke-width": 2, "aria-hidden": "true" },
                svg("rect", { x: 4, y: 10, width: 16, height: 12, rx: 2 }), svg("path", { d: "M7 10V7a5 5 0 0 1 10 0v3" })), "Delete sync")));
        refusal.addEventListener("close", () => refusal.remove(), { once: true });
        document.body.appendChild(refusal);
        refusal.showModal();
        return;
      }
      ctx.fail(err, "delete the sync");
    }
  };

  const load = async () => {
    try {
      const [syncs, outbox, audienceList] = await Promise.all([ctx.api.listAudienceSyncs(), ctx.api.cohortOutbox(), ctx.api.listAudiences()]);
      audiences = audienceList.audiences;
      onCount(syncs.length);
      replace(box,
        syncs.length ? table(["Sync", "Group", "Sends to", "How often", "Last sync", "Status", ""], syncs.map((s) => ({
          cells: [s.name, audienceName(s.audience_id), cohortAdapter(s.destination_type)?.label ?? "Unknown service",
            s.schedule_minutes === 1440 ? "Every day" : `Every ${s.schedule_minutes} min`, when(s.last_synced_at),
            s.enabled ? badge("On", "ok") : badge("Paused", "warn"),
            el("div", { class: "row" },
              s.enabled ? actionButton("Run now", () => void runNow(s), `Run ${s.name} now`)
                : actionButton("Resume", () => void resume(s), `Resume ${s.name}`),
              el("details", undefined, el("summary", undefined, "More"),
                el("p", { class: "muted" }, `Generation ${s.last_generation ?? "—"}`),
                actionButton("Edit", () => openForm(s), `Edit ${s.name}`),
                s.enabled ? actionButton("Pause", () => void pause(s), `Pause ${s.name}`)
                  : actionButton("Run now", () => void runNow(s), `Run ${s.name} now`),
                actionButton("Delete", () => void remove(s), `Delete ${s.name}`)))],
        }))) : empty("No cohort syncs."),
        metrics([["Pending", outbox.counts.pending], ["Leased", outbox.counts.leased], ["Accepted", outbox.counts.delivered], ["Dead letter", outbox.counts.dead_letter]]),
        outbox.rows.length ? table(["Updated", "Action", "Status", "Attempts", "Last error"], outbox.rows.slice(0, 25).map((r) => ({
          cells: [when(typeof r.updated_at === "string" ? r.updated_at : null), String(r.action ?? ""), badge(r.status === "delivered" ? "Accepted" : String(r.status ?? ""), r.status === "dead_letter" ? "danger" : r.status === "delivered" ? "ok" : "neutral"), String(r.attempts ?? "—"), String(r.last_error ?? "—")],
        }))) : null);
    } catch (err) {
      if (isCdpDisabled(err)) return replace(box, cdpDisabledState());
      replace(box, el("p", { role: "alert" }, "Could not load syncs."), button("Try again", () => void load()));
      ctx.fail(err, "load cohort syncs");
    }
  };
  void load();
  return el("section", { class: "stack" },
    el("div", { class: "row" }, el("h2", undefined, "Cohort syncs"),
      button("New cohort sync", () => openForm(), { class: "primary inventory-actions" })),
    formBox, box, runBox);
}
