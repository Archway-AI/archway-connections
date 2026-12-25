// View 4: no-code AudienceIR builder with live compile and explain, Data Graph privacy badges, static lists, CSV import and export, cohort syncs.

import type {
  AudienceContext, AudienceDialect, AudienceSync, CsvConsent, CsvImportResult, DataGraph, DataGraphField, FieldPrivacy, ObjectType, SavedAudience, StaticList,
} from "../api-client.ts";
import { isCdpDisabled, StudioApiError } from "../api-client.ts";
import { actionButton, badge, button, confirmDialog, el, empty, field, input, json, kv, metrics, replace, safeFileName, select, table, when } from "../dom.ts";
import {
  addChild, CONDITION_KINDS, CONSENT_CHANNELS, describeCondition, emptyAudience, EVENT_AGGREGATES, EVENT_QUANTIFIER_OPS, findNode, fromAudienceIr,
  newCondition, newGroup, PORTABLE_FILTER_OPS, POSTGRES_ONLY_FILTER_OPS, postgresOnlyReasons, RELATION_QUANTIFIER_OPS, removeNode, replaceNode, toAudienceIr,
} from "../model/audience-builder.ts";
import type { BuilderNode, BuilderIssue, ConditionKind, FilterOp, FilterRow, TimeWindow } from "../model/audience-builder.ts";
import {
  COHORT_ADAPTERS, COHORT_ADAPTER_TYPES, cohortAdapter, cohortConfigBody, cohortCredentialsBody, IDENTIFIER_NOTES, isCohortAdapterType, validateCohortSyncDraft,
} from "../model/cohort-adapters.ts";
import { previewProfileCsv, MAX_IMPORT_BYTES } from "../model/csv-preview.ts";
import type { CsvPreview } from "../model/csv-preview.ts";
import type { ViewContext } from "./context.ts";
import { cdpDisabledState, runCsvExport, section } from "./context.ts";

const PRIVACY_TONE: Readonly<Record<FieldPrivacy, "ok" | "accent" | "warn" | "danger">> = {
  approved: "ok", sync_only: "accent", sync_blocked: "warn", redacted: "warn", blocked: "danger",
};
const KIND_LABEL: Readonly<Record<ConditionKind, string>> = {
  property: "Profile property", trait: "Computed trait", event: "Did event", completed_sequence: "Event sequence",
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

export function audiencesView(ctx: ViewContext): HTMLElement {
  const seed = pendingSeed;
  pendingSeed = null;
  const root = el("div", { class: "stack" }, el("p", { class: "muted" }, "Loading the Data Graph…"));
  void ctx.api.dataGraph().then((g) => replace(root, studio(ctx, g.graph, seed))).catch((err) => {
    if (isCdpDisabled(err)) return replace(root, cdpDisabledState());
    replace(root);
    ctx.fail(err, "load the Data Graph");
  });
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

function studio(ctx: ViewContext, graph: DataGraph, seed: { readonly ir: unknown; readonly name: string } | null): HTMLElement {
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
  const compatBox = el("div", { class: "stack" });
  const savedBox = el("div", { class: "stack" });
  const explainBox = el("div", { class: "stack" });
  const nameInput = input({ placeholder: "Audience name", autocomplete: "off" });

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
      field("Window", select<TimeWindow["kind"]>([["last_days", "Last N days"], ["between", "Between"], ["all_time", "All time"]], w.kind, (k) =>
        setWindow(() => (k === "last_days" ? { kind: k, days: 30 } : k === "between" ? { kind: k, startIso: new Date(Date.now() - 30 * 86_400_000).toISOString(), endIso: new Date().toISOString() } : { kind: k }), true))),
      w.kind === "last_days" ? field("Days", num(w.days, (days) => setWindow(() => ({ kind: "last_days", days }), false), { min: 1, max: 3650 })) : null,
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
        return [field("Event", text(node.eventName, (v) => patch(node, { eventName: v }, false), { class: "mono" })),
          field("Measure", select(EVENT_AGGREGATES, node.aggregate, (v) => patch(node, { aggregate: v }))),
          counting ? null : field("Numeric property", text(node.aggregateField, (v) => patch(node, { aggregateField: v }, false), { list: "dg-event-props", class: "mono", placeholder: "value_minor" })),
          field(counting ? "Count" : `${node.aggregate} is`, select(EVENT_QUANTIFIER_OPS, node.quantifierOp, (v) => patch(node, { quantifierOp: v }))),
          field(counting ? "Times" : "Threshold", num(node.quantifierValue, (n) => patch(node, { quantifierValue: n }, false), counting ? { min: 0 } : { step: "any" })),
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
        return [field("Audience", select<string>([["", "Choose"], ...saved.map((a) => [a.audience_id, a.name] as const)], node.audienceId, (v) => patch(node, { audienceId: v }))),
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
    const remove = node.id === tree.id ? null : button("Remove", () => set(removeNode(tree, node.id)), { class: "ghost", "aria-label": "Remove condition" });
    const problems = issues.filter((i) => i.nodeId === node.id).map((i) => el("p", { class: "status error" }, i.message));
    if (node.kind === "group") {
      let addKind: ConditionKind = "property";
      return el("div", { class: invalid ? "builder-group invalid" : "builder-group" },
        el("div", { class: "row" },
          field("Match", select<"and" | "or">([["and", "ALL of (AND)"], ["or", "ANY of (OR)"]], node.op, (v) => patch(node, { op: v }))),
          field("Negate", select<"no" | "yes">([["no", "include"], ["yes", "exclude (NOT)"]], node.negated ? "yes" : "no", (v) => patch(node, { negated: v === "yes" }))),
          remove),
        problems,
        node.children.map(nodeEditor),
        el("div", { class: "row" },
          field("Add", select<ConditionKind>(CONDITION_KINDS.map((k) => [k, KIND_LABEL[k]] as const), addKind, (v) => { addKind = v; })),
          button("Add condition", () => set(addChild(tree, node.id, newCondition(addKind))), { class: "ghost" }),
          button("Add group", () => set(addChild(tree, node.id, newGroup(node.op === "and" ? "or" : "and", [newCondition("property")]))), { class: "ghost" })));
    }
    return el("div", { class: invalid ? "builder-cond invalid" : "builder-cond" },
      el("strong", undefined, KIND_LABEL[node.kind]), conditionEditor(node), remove, problems);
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
    replace(irBox, result.ok ? json(result.ir) : el("ul", { class: "status warn" }, result.issues.map((i) => {
      const node = findNode(tree, i.nodeId);
      return el("li", undefined, node ? `${describeCondition(node)}: ` : "", i.message);
    })));
    renderCompat();
  };
  const render = () => {
    refresh();
    replace(builderBox, nodeEditor(tree));
  };

  const compile = async () => {
    const result = build();
    if (!result.ok) return ctx.status("Fix the highlighted conditions first.", "warn");
    replace(sqlBox, el("p", { class: "muted" }, "Compiling…"));
    try {
      const c = await ctx.api.compileAudience({ ir: result.ir as never, dialect, context });
      replace(sqlBox,
        el("div", { class: "row" }, badge(c.dialect), badge(c.portabilityTier, "accent"), c.guardrails.map((g) => badge(g, "warn"))),
        el("pre", { class: "mono" }, c.sql),
        c.params.length ? kv(c.params.map((p, i) => [`$${i + 1}`, el("span", { class: "mono" }, JSON.stringify(p))] as const)) : null);
    } catch (err) {
      replace(sqlBox);
      ctx.fail(err, "compile this audience");
    }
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
    try {
      saved = (await ctx.api.listAudiences()).audiences;
      replace(savedBox, saved.length ? table(["Audience", "Tier", "Usable", "Updated", "Export"], saved.map((a) => ({
        onSelect: () => {
          try {
            const loaded = fromAudienceIr(a.ir_json);
            tree = loaded.root;
            parentModel = loaded.parentModel;
            nameInput.value = a.name;
            render();
          } catch {
            ctx.status(`“${a.name}” is not an audience-ir/1 document.`, "error");
          }
        },
        cells: [a.name, badge(a.portability_tier), a.graph_usable ? badge("usable", "ok") : badge("blocked by graph", "danger"), when(a.updated_at),
          actionButton("Export CSV", () => void runCsvExport(ctx, "export the audience", `${safeFileName(a.name, "audience")}.csv`, () => ctx.api.exportAudienceCsv(a.audience_id)), `Export ${a.name} as CSV`)],
      }))) : empty("No saved audiences."));
      renderExplain();
      render();
    } catch (err) {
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
  const profileInput = input({ class: "mono", placeholder: "Profile UUID", autocomplete: "off" });
  const explainOut = el("div", { class: "stack" });
  const renderExplain = () => replace(explainBox,
    el("div", { class: "row" },
      field("Audience", select<string>([["", "Choose"], ...saved.map((a) => [a.audience_id, a.name] as const)], explainAudience, (v) => { explainAudience = v; })),
      field("Profile", profileInput),
      button("Explain", async () => {
        if (!explainAudience || !profileInput.value.trim()) return ctx.status("Choose an audience and a profile.", "warn");
        try {
          const r = await ctx.api.explainAudience(explainAudience, profileInput.value.trim());
          replace(explainOut,
            el("div", { class: "row" }, r.matched ? badge("member", "ok") : badge("not a member", "warn"), r.reason ? badge(r.reason, "danger") : null, r.suppressed ? badge("suppressed", "danger") : null, r.logic ? badge(`logic ${r.logic}`) : null),
            r.clauses.length ? table(["Clause", "Kind", "Matched"], r.clauses.map((c) => ({ cells: [c.description, c.kind, c.matched ? badge("yes", "ok") : badge("no", "warn")] }))) : null);
        } catch (err) {
          ctx.fail(err, "explain membership");
        }
      })),
    explainOut);

  const graphTable = (title: string, fields: readonly DataGraphField[]) => fields.length ? [el("h3", undefined, title), table(["Field", "Type", "Privacy", "Sensitivity", "Allowed uses"], fields.map((f) => ({
    cells: [el("span", { class: "mono" }, f.name), f.valueType, privacyBadge(f), f.sensitivity, (f.allowed_uses ?? []).join(", ") || "—"],
  })))] : null;

  void loadSaved();
  void loadRefs();
  render();
  return el("div", { class: "stack" },
    datalist("dg-columns", columns.map((c) => c.name)),
    datalist("dg-traits", traits.map((t) => t.name)),
    datalist("dg-event-props", eventProps.map((p) => p.name)),
    datalist("dg-relations", relations.map((r) => r.name)),
    el("div", { class: "split" },
      section("Audience builder",
        el("div", { class: "row" }, field("Name", nameInput), button("New", () => { tree = emptyAudience(); nameInput.value = ""; render(); }, { class: "ghost" }), button("Save audience", () => void save())),
        builderBox),
      el("div", { class: "stack" },
        section("audience-ir/1", irBox),
        section("Compiled SQL",
          el("div", { class: "row" },
            field("Dialect", select<AudienceDialect>(["postgres", "clickhouse"], dialect, (v) => { dialect = v; renderCompat(); })),
            field("Context", select<AudienceContext>(["analytics", "internal_personalization", "external_sync"], context, (v) => { context = v; })),
            button("Compile", () => void compile())),
          compatBox,
          sqlBox))),
    section("Saved audiences", savedBox),
    section("Explain membership", explainBox),
    section("Data Graph privacy",
      el("p", { class: "muted" }, "Approved fields work everywhere. Sync blocked fields stay inside the workspace. Redacted and blocked fields cannot be used to segment or sync."),
      graphTable(`${graph.parentModel} columns`, columns), graphTable("Computed traits", traits), graphTable("Event properties", eventProps)),
    listsSection(ctx),
    importSection(ctx),
    cohortSection(ctx));
}

function listsSection(ctx: ViewContext): HTMLElement {
  const box = el("div", { class: "stack" });
  const membersBox = el("div", { class: "stack" });
  let lists: readonly StaticList[] = [];
  let selected: StaticList | null = null;
  const name = input({ placeholder: "List name", autocomplete: "off" });
  const ids = el("textarea", { class: "mono", placeholder: "Profile UUIDs, one per line", spellcheck: "false" });
  const load = async () => {
    try {
      lists = (await ctx.api.listLists()).lists;
      render();
    } catch (err) {
      if (isCdpDisabled(err)) return replace(box, cdpDisabledState());
      ctx.fail(err, "load lists");
    }
  };
  const showMembers = async (l: StaticList) => {
    selected = l;
    render();
    try {
      replace(membersBox, el("h3", undefined, `Members of ${l.name}`), json(await ctx.api.listMembers(l.list_id)));
    } catch (err) {
      ctx.fail(err, "load members");
    }
  };
  const change = async (op: "add" | "remove") => {
    const list = selected;
    const profileIds = ids.value.split(/\s+/).map((s) => s.trim()).filter(Boolean);
    if (!list || profileIds.length === 0) return ctx.status("Choose a list and enter profile ids.", "warn");
    try {
      const r = op === "add" ? await ctx.api.addListMembers(list.list_id, profileIds) : await ctx.api.removeListMembers(list.list_id, profileIds);
      ctx.status(op === "add" ? `Added ${"added" in r ? r.added : 0}.` : `Removed ${"removed" in r ? r.removed : 0}.`, "ok");
      ids.value = "";
      await showMembers(list);
    } catch (err) {
      ctx.fail(err, `${op} members`);
    }
  };
  const render = () => replace(box,
    lists.length ? table(["List", "Description", "Updated", "Export"], lists.map((l) => ({
      selected: selected?.list_id === l.list_id, onSelect: () => void showMembers(l),
      cells: [l.name, l.description ?? "—", when(l.updated_at),
        actionButton("Export CSV", () => void runCsvExport(ctx, "export the list", `${safeFileName(l.name, "list")}.csv`, () => ctx.api.exportListCsv(l.list_id)), `Export ${l.name} as CSV`)],
    }))) : empty("No static lists."),
    el("div", { class: "row" }, field("New list", name), button("Create list", async () => {
      if (!name.value.trim()) return;
      try {
        await ctx.api.createList({ name: name.value.trim() });
        name.value = "";
        await load();
      } catch (err) {
        ctx.fail(err, "create the list");
      }
    }, { class: "ghost" })),
    selected ? el("div", { class: "stack" }, field("Profile ids", ids), el("div", { class: "row" }, button("Add members", () => void change("add")), button("Remove members", () => void change("remove"), { class: "ghost" }))) : null,
    membersBox);
  void load();
  return section("Static lists", box);
}

const CONSENT_DEFAULTS: readonly (readonly [CsvConsent | "", string])[] = [
  ["", "Server default"], ["not_subscribed", "Not subscribed"], ["subscribed", "Subscribed"], ["unsubscribed", "Unsubscribed"],
];

function importSection(ctx: ViewContext): HTMLElement {
  let csv = "";
  let preview: CsvPreview | null = null;
  let emailConsent: CsvConsent | "" = "";
  let smsConsent: CsvConsent | "" = "";
  const source = input({ placeholder: "csv_import", autocomplete: "off", spellcheck: "false", class: "mono" });
  const tcpaSender = input({ placeholder: "+18005550100", maxlength: 64, autocomplete: "off", spellcheck: "false", class: "mono" });
  const tcpaHash = input({ placeholder: "64-hex SHA-256", maxlength: 64, autocomplete: "off", spellcheck: "false", class: "mono" });
  const fileInput = el("input", { type: "file", accept: ".csv,text/csv", "aria-label": "Profile CSV file" });
  const paste = el("textarea", { class: "mono", placeholder: "email,first_name,email_consent\nada@example.com,Ada,subscribed", spellcheck: "false", "aria-label": "Profile CSV text" });
  const previewBox = el("div", { class: "stack" });
  const resultBox = el("div", { class: "stack" });
  const upload = button("Import profiles", () => void run(), { disabled: true });

  const setCsv = (text: string) => {
    csv = text;
    preview = text.trim() ? previewProfileCsv(text) : null;
    upload.disabled = !preview || preview.fatal !== null;
    if (!preview) return replace(previewBox);
    const p = preview;
    replace(previewBox,
      p.fatal ? el("p", { class: "status error", role: "alert" }, p.fatal) : null,
      el("div", { class: "row" }, badge(`${p.rowCount} row${p.rowCount === 1 ? "" : "s"}`, "accent"), badge(`${(p.bytes / 1024).toFixed(1)} KiB`)),
      p.columns.length ? table(["Column", "Used as"], p.columns.map((c) => ({ cells: [el("span", { class: "mono" }, c.name), badge(c.role, c.role === "identifier" ? "ok" : c.role === "consent" ? "warn" : "neutral")] }))) : null,
      p.widthMismatches.length ? el("p", { class: "status warn" }, `Rows with a different number of columns than the header: ${p.widthMismatches.join(", ")}.`) : null,
      !p.fatal && p.sample.length ? [el("h3", undefined, `First ${p.sample.length} rows`), table(p.columns.map((c) => c.name), p.sample.map((r) => ({ cells: r })))] : null);
  };
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      fileInput.value = "";
      return ctx.status("The file is larger than 8 MiB.", "error");
    }
    paste.value = "";
    void file.text().then(setCsv, () => ctx.status("Could not read that file.", "error"));
  });
  paste.addEventListener("input", () => {
    fileInput.value = "";
    setCsv(paste.value);
  });

  const run = async () => {
    if (!preview || preview.fatal) return;
    const consenting = emailConsent === "subscribed" || smsConsent === "subscribed";
    if (consenting && !(await confirmDialog("Import as subscribed?", "Rows without their own consent column are marked subscribed. Only continue when these people agreed to receive marketing.", "Import as subscribed", { tone: "danger" }))) return;
    upload.disabled = true;
    try {
      const r = await ctx.api.importProfilesCsv(csv, {
        ...(source.value.trim() ? { source: source.value.trim() } : {}),
        ...(emailConsent ? { default_email_consent: emailConsent } : {}),
        ...(smsConsent ? { default_sms_consent: smsConsent } : {}),
        ...(tcpaSender.value.trim() ? { tcpa_sender_id: tcpaSender.value.trim() } : {}),
        ...(tcpaHash.value.trim() ? { tcpa_disclosure_hash: tcpaHash.value.trim() } : {}),
      });
      showResult(r);
      ctx.status(`Imported ${r.imported}, updated ${r.updated}, skipped ${r.skipped}.`, r.errors.length ? "warn" : "ok");
      paste.value = "";
      fileInput.value = "";
      setCsv("");
    } catch (err) {
      upload.disabled = !preview || preview.fatal !== null;
      ctx.fail(err, "import the CSV");
    }
  };
  const rows = (list: CsvImportResult["errors"]) => table(["Row", "Message"], list.slice(0, 200).map((m) => ({ cells: [m.row, m.message] })));
  const showResult = (r: CsvImportResult) => replace(resultBox,
    metrics([["Imported", r.imported], ["Updated", r.updated], ["Skipped", r.skipped], ["Errors", r.errors.length], ["Warnings", r.warnings.length]]),
    r.errors.length ? [el("h3", undefined, "Row errors"), rows(r.errors)] : null,
    r.warnings.length ? [el("h3", undefined, "Row warnings"), rows(r.warnings)] : null);

  return section("Import profiles from CSV",
    el("p", { class: "muted" }, "The header needs one of email, phone, external_id or customer_id. Columns email_consent and sms_consent set consent per row. Every other column becomes a profile trait. Up to 10000 rows and 8 MiB."),
    el("div", { class: "row" }, field("CSV file", fileInput), field("Source", source)),
    field("Or paste CSV", paste),
    el("div", { class: "row" },
      field("Default email consent", select<CsvConsent | "">(CONSENT_DEFAULTS, emailConsent, (v) => { emailConsent = v; })),
      field("Default SMS consent", select<CsvConsent | "">(CONSENT_DEFAULTS, smsConsent, (v) => { smsConsent = v; })),
      field("TCPA sender ID (for SMS opt-in)", tcpaSender),
      field("TCPA disclosure SHA-256", tcpaHash),
      upload),
    previewBox, resultBox);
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

function cohortSection(ctx: ViewContext): HTMLElement {
  const box = el("div", { class: "stack" }, el("p", { class: "muted" }, "Loading cohort syncs…"));
  const formBox = el("div", { class: "stack" });
  const runBox = el("div", { class: "stack" });
  let audiences: readonly SavedAudience[] = [];
  const audienceName = (id: string) => audiences.find((a) => a.audience_id === id)?.name ?? id;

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
    const ok = await confirmDialog(`Delete “${s.name}”?`,
      el("div", { class: "stack" },
        el("p", undefined, "This deletes the sync for good. A sync that still has members downstream cannot be deleted: pause it and let the outbox drain first."),
        el("p", { class: "muted" }, "The server refuses with drain_required while members are still synced.")),
      "Delete sync", { tone: "danger", typeToConfirm: s.name });
    if (!ok) return;
    try {
      await ctx.api.deleteAudienceSync(s.sync_id);
      ctx.status(`Deleted “${s.name}”.`, "ok");
      await load();
    } catch (err) {
      if (err instanceof StudioApiError && err.serverError === "drain_required") {
        return ctx.status(`“${s.name}” still has members downstream. Pause it, wait for the outbox to drain, then delete it.`, "warn");
      }
      ctx.fail(err, "delete the sync");
    }
  };

  const load = async () => {
    try {
      const [syncs, outbox, audienceList] = await Promise.all([ctx.api.listAudienceSyncs(), ctx.api.cohortOutbox(), ctx.api.listAudiences()]);
      audiences = audienceList.audiences;
      replace(box,
        metrics([["Pending", outbox.counts.pending], ["Leased", outbox.counts.leased], ["Delivered", outbox.counts.delivered], ["Dead letter", outbox.counts.dead_letter]]),
        syncs.length ? table(["Sync", "Audience", "Destination", "Enabled", "Every", "Last synced", "Generation", "Actions"], syncs.map((s) => ({
          cells: [s.name, audienceName(s.audience_id), cohortAdapter(s.destination_type)?.label ?? s.destination_type, s.enabled ? badge("on", "ok") : badge("paused", "warn"),
            `${s.schedule_minutes} min`, when(s.last_synced_at), s.last_generation,
            el("div", { class: "row" },
              actionButton("Edit", () => openForm(s), `Edit ${s.name}`),
              s.enabled ? actionButton("Pause", () => void pause(s), `Pause ${s.name}`) : actionButton("Resume", () => void resume(s), `Resume ${s.name}`),
              actionButton("Run now", () => void runNow(s), `Run ${s.name} now`),
              actionButton("Delete", () => void remove(s), `Delete ${s.name}`))],
        }))) : empty("No cohort syncs."),
        outbox.rows.length ? table(["Updated", "Action", "Status", "Attempts", "Last error"], outbox.rows.slice(0, 25).map((r) => ({
          cells: [when(typeof r.updated_at === "string" ? r.updated_at : null), String(r.action ?? ""), badge(String(r.status ?? ""), r.status === "dead_letter" ? "danger" : r.status === "delivered" ? "ok" : "neutral"), String(r.attempts ?? 0), String(r.last_error ?? "—")],
        }))) : null);
    } catch (err) {
      if (isCdpDisabled(err)) return replace(box, cdpDisabledState());
      replace(box);
      ctx.fail(err, "load cohort syncs");
    }
  };
  void load();
  return section("Cohort syncs", button("New cohort sync", () => openForm()), formBox, box, runBox);
}
