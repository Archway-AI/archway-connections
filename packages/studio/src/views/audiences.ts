// View 4: no-code AudienceIR builder with live compile and explain, Data Graph privacy badges, static lists, cohort sync status.

import type { AudienceContext, AudienceDialect, DataGraph, DataGraphField, FieldPrivacy, SavedAudience, StaticList } from "../api-client.ts";
import { isCdpDisabled } from "../api-client.ts";
import { badge, button, el, empty, field, input, json, kv, metrics, replace, select, table, when } from "../dom.ts";
import {
  addChild, CONDITION_KINDS, CONSENT_CHANNELS, describeCondition, emptyAudience, EVENT_QUANTIFIER_OPS, FILTER_OPS, findNode, fromAudienceIr,
  newCondition, newGroup, RELATION_QUANTIFIER_OPS, removeNode, replaceNode, toAudienceIr,
} from "../model/audience-builder.ts";
import type { BuilderNode, BuilderIssue, ConditionKind, TimeWindow } from "../model/audience-builder.ts";
import type { ViewContext } from "./context.ts";
import { cdpDisabledState, section } from "./context.ts";

const PRIVACY_TONE: Readonly<Record<FieldPrivacy, "ok" | "accent" | "warn" | "danger">> = {
  approved: "ok", sync_only: "accent", sync_blocked: "warn", redacted: "warn", blocked: "danger",
};
const KIND_LABEL: Readonly<Record<ConditionKind, string>> = {
  property: "Profile property", trait: "Computed trait", event: "Did event", completed_sequence: "Event sequence",
  relation: "Related records", audience_ref: "Other audience", consent: "Consent",
};

export function privacyBadge(f: DataGraphField): HTMLElement {
  const p = f.privacy ?? "blocked";
  return badge(p.replace("_", " "), PRIVACY_TONE[p]);
}

export function audiencesView(ctx: ViewContext): HTMLElement {
  const root = el("div", { class: "stack" }, el("p", { class: "muted" }, "Loading the Data Graph…"));
  void ctx.api.dataGraph().then((g) => replace(root, studio(ctx, g.graph))).catch((err) => {
    if (isCdpDisabled(err)) return replace(root, cdpDisabledState());
    replace(root);
    ctx.fail(err, "load the Data Graph");
  });
  return root;
}

function studio(ctx: ViewContext, graph: DataGraph): HTMLElement {
  let tree: BuilderNode = emptyAudience();
  let parentModel = graph.parentModel;
  let issues: readonly BuilderIssue[] = [];
  let dialect: AudienceDialect = "postgres";
  let context: AudienceContext = "analytics";
  let saved: readonly SavedAudience[] = [];
  const builderBox = el("div", { class: "stack" });
  const irBox = el("div", { class: "stack" });
  const sqlBox = el("div", { class: "stack" });
  const savedBox = el("div", { class: "stack" });
  const explainBox = el("div", { class: "stack" });
  const nameInput = input({ placeholder: "Audience name", autocomplete: "off" });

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

  const conditionEditor = (node: Exclude<BuilderNode, { kind: "group" }>): (Node | null)[] => {
    switch (node.kind) {
      case "property":
        return [field("Property", text(node.property, (v) => patch(node, { property: v }, false), { list: "dg-columns", class: "mono" })),
          field("Operator", select(FILTER_OPS, node.op, (v) => patch(node, { op: v }))),
          field("Value", text(node.valueText, (v) => patch(node, { valueText: v }, false), { placeholder: "US or US, CA" }))];
      case "trait":
        return [field("Trait", text(node.trait, (v) => patch(node, { trait: v }, false), { list: "dg-traits", class: "mono" })),
          field("Operator", select(FILTER_OPS, node.op, (v) => patch(node, { op: v }))),
          field("Value", text(node.valueText, (v) => patch(node, { valueText: v }, false)))];
      case "event":
        return [field("Event", text(node.eventName, (v) => patch(node, { eventName: v }, false), { class: "mono" })),
          field("Count", select(EVENT_QUANTIFIER_OPS, node.quantifierOp, (v) => patch(node, { quantifierOp: v }))),
          field("Times", num(node.quantifierValue, (n) => patch(node, { quantifierValue: n }, false), { min: 0 })),
          windowEditor(node),
          el("div", { class: "stack" },
            node.filters.map((f, i) => el("div", { class: "row" },
              field("Property", text(f.key, (v) => edit(node, (c) => ({ ...c, filters: at(c.filters, i, (x) => ({ ...x, key: v })) }), false), { list: "dg-event-props", class: "mono" })),
              field("Operator", select(FILTER_OPS, f.op, (v) => edit(node, (c) => ({ ...c, filters: at(c.filters, i, (x) => ({ ...x, op: v })) })))),
              field("Value", text(f.valueText, (v) => edit(node, (c) => ({ ...c, filters: at(c.filters, i, (x) => ({ ...x, valueText: v })) }), false))),
              button("Remove filter", () => edit(node, (c) => ({ ...c, filters: c.filters.filter((_, j) => j !== i) })), { class: "ghost" }))),
            button("Add property filter", () => edit(node, (c) => ({ ...c, filters: [...c.filters, { key: "value_minor", op: "gte", valueText: "1000" }] })), { class: "ghost" }))];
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
  /** Updates the IR preview and problem list only. */
  const refresh = () => {
    const result = build();
    issues = result.ok ? [] : result.issues;
    replace(irBox, result.ok ? json(result.ir) : el("ul", { class: "status warn" }, result.issues.map((i) => {
      const node = findNode(tree, i.nodeId);
      return el("li", undefined, node ? `${describeCondition(node)}: ` : "", i.message);
    })));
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
      replace(savedBox, saved.length ? table(["Audience", "Tier", "Usable", "Updated"], saved.map((a) => ({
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
        cells: [a.name, badge(a.portability_tier), a.graph_usable ? badge("usable", "ok") : badge("blocked by graph", "danger"), when(a.updated_at)],
      }))) : empty("No saved audiences."));
      renderExplain();
      render();
    } catch (err) {
      ctx.fail(err, "load audiences");
    }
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
            field("Dialect", select<AudienceDialect>(["postgres", "clickhouse"], dialect, (v) => { dialect = v; })),
            field("Context", select<AudienceContext>(["analytics", "internal_personalization", "external_sync"], context, (v) => { context = v; })),
            button("Compile", () => void compile())),
          sqlBox))),
    section("Saved audiences", savedBox),
    section("Explain membership", explainBox),
    section("Data Graph privacy",
      el("p", { class: "muted" }, "Approved fields work everywhere. Sync blocked fields stay inside the workspace. Redacted and blocked fields cannot be used to segment or sync."),
      graphTable(`${graph.parentModel} columns`, columns), graphTable("Computed traits", traits), graphTable("Event properties", eventProps)),
    listsSection(ctx),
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
    lists.length ? table(["List", "Description", "Updated"], lists.map((l) => ({ selected: selected?.list_id === l.list_id, onSelect: () => void showMembers(l), cells: [l.name, l.description ?? "—", when(l.updated_at)] }))) : empty("No static lists."),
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

function cohortSection(ctx: ViewContext): HTMLElement {
  const box = el("div", { class: "stack" }, el("p", { class: "muted" }, "Loading cohort syncs…"));
  void Promise.all([ctx.api.listAudienceSyncs(), ctx.api.cohortOutbox()]).then(([syncs, outbox]) => replace(box,
    metrics([["Pending", outbox.counts.pending], ["Leased", outbox.counts.leased], ["Delivered", outbox.counts.delivered], ["Dead letter", outbox.counts.dead_letter]]),
    syncs.length ? table(["Sync", "Destination", "Enabled", "Every", "Last synced", "Generation"], syncs.map((s) => ({
      cells: [s.name, s.destination_type, s.enabled ? badge("on", "ok") : badge("off"), `${s.schedule_minutes} min`, when(s.last_synced_at), s.last_generation],
    }))) : empty("No cohort syncs."),
    outbox.rows.length ? table(["Updated", "Action", "Status", "Attempts", "Last error"], outbox.rows.slice(0, 25).map((r) => ({
      cells: [when(typeof r.updated_at === "string" ? r.updated_at : null), String(r.action ?? ""), badge(String(r.status ?? ""), r.status === "dead_letter" ? "danger" : r.status === "delivered" ? "ok" : "neutral"), String(r.attempts ?? 0), String(r.last_error ?? "—")],
    }))) : null)).catch((err) => {
    if (isCdpDisabled(err)) return replace(box, cdpDisabledState());
    replace(box);
    ctx.fail(err, "load cohort syncs");
  });
  return section("Cohort sync outbox", box);
}
