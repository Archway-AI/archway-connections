import type { AudienceRecord, StaticListRecord } from "./types.ts";
import { listLabelKey } from "../../../../packages/cdp/src/list-label.ts";
import { requestFailure } from "../../../../packages/studio/src/model/request-failure.ts";
import { groupSummary, type AudienceIR } from "../../../../packages/studio/src/model/audience-builder.ts";

// Verified against POSTGRES_CAPABILITIES in the Studio tests. Keep the compiler out of the browser.
export const MAX_GROUP_DAYS = 90;

function validDays(days: unknown): boolean {
  return typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= MAX_GROUP_DAYS;
}

type Rule =
  | { kind: "property"; property: string; op: "eq"; value: string }
  | { kind: "list_ref"; listId: string; member: true }
  | { kind: "event"; eventName: string; quantifier: { op: ">="; value: number }; window: { kind: "last_days"; days: number } };

export type GroupEdit = {
  id: string;
  workspaceId: string;
  revision: string;
  readonly savedName: string;
  rule: Rule;
  lists: readonly StaticListRecord[];
  savedListId?: string;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

// Only present controls for definitions the editor can reproduce in full.
function supported(rule: unknown, lists: readonly StaticListRecord[]): rule is Rule {
  if (!record(rule)) return false;
  if (rule.kind === "property") {
    return Object.keys(rule).length === 4 && rule.op === "eq" &&
      typeof rule.property === "string" && typeof rule.value === "string";
  }
  if (rule.kind === "list_ref") {
    return Object.keys(rule).length === 3 && rule.member === true && lists.some(list => list.list_id === rule.listId);
  }
  return Object.keys(rule).length === 4 && rule.kind === "event" && typeof rule.eventName === "string" &&
    record(rule.quantifier) && Object.keys(rule.quantifier).length === 2 &&
    rule.quantifier.op === ">=" && Number.isInteger(rule.quantifier.value) &&
    record(rule.window) && Object.keys(rule.window).length === 2 &&
    rule.window.kind === "last_days" && validDays(rule.window.days);
}

// Keep the rule readable when an operator cannot distinguish the target.
export function groupActionId(group: AudienceRecord): string | null {
  return group.name_conflict_off_page ? null : group.audience_id;
}

export function editableGroup(group: AudienceRecord, workspaceId: string | null, lists: readonly StaticListRecord[]): GroupEdit | null {
  const ir = group.ir_json;
  if (!workspaceId || !groupActionId(group) || !group.name || group.name.trim() !== group.name || !digest(group.revision) || !group.graph_usable || group.priority_list_id != null ||
      group.priority_rank != null || group.holdout_pct !== 0 || group.holdout_salt != null ||
      !record(ir) || Object.keys(ir).length !== 4 || ir.version !== "audience-ir/1" ||
      ir.workspaceId !== workspaceId || ir.parentModel !== "customers") return null;
  const root = ir.root;
  if (!record(root) || Object.keys(root).length !== 3 || root.kind !== "group" || root.op !== "and" ||
      !Array.isArray(root.children) || root.children.length !== 1 || !supported(root.children[0], lists)) return null;
  const rule = root.children[0];
  if (rule.kind === "property" &&
      (rule.property !== group.text_equality_field || /[\r\n]/.test(rule.value))) return null;
  return {
    id: group.audience_id, savedName: group.name, workspaceId, revision: group.revision, rule, lists,
    ...(rule.kind === "list_ref" ? { savedListId: rule.listId } : {}),
  };
}

export function sameGroupRule(a: Rule, b: Rule): boolean {
  if (a.kind === "list_ref") return b.kind === "list_ref" && a.listId === b.listId;
  if (a.kind === "property") return b.kind === "property" && a.property === b.property && a.value === b.value;
  return b.kind === "event" && a.eventName === b.eventName &&
    a.quantifier.value === b.quantifier.value && a.window.days === b.window.days;
}

// Make exact matches legible even where HTML collapses whitespace. Escape the marker itself.
export function reviewLiteral(value: string): string {
  const escape = (char: string) =>
    char.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join("");
  let quoted = JSON.stringify(value).replace(/[␣\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]|[^\S ]/gu, escape);
  // Different spellings can address different groups. Only mark the affected graphemes.
  if (quoted.normalize("NFKC") !== quoted) {
    const segments = new Intl.Segmenter("und", { granularity: "grapheme" }).segment(quoted);
    quoted = Array.from(segments, ({ segment }) =>
      segment.normalize("NFKC") === segment ? segment : segment.replace(/[^\x20-\x7e]/g, escape)).join("");
  }
  return quoted.replace(/ +/g, (spaces: string, offset: number) =>
    spaces.length > 1 || offset === 1 || offset + spaces.length === quoted.length - 1
      ? "␣".repeat(spaces.length) : spaces);
}

// Names are for reading. Show exact spelling only for lookalikes, hidden controls
// and literal escape markers that could otherwise impersonate a disambiguated label.
export function catalogLabels<T extends { name: string }>(rows: readonly T[], id: (row: T) => string,
  collisions = ambiguousNames(rows)): Map<string, string> {
  return new Map(rows.map(row => {
    const name = row.name;
    const exact = collisions.has(name) || /[␣\p{Bidi_Control}\p{Cc}]|\\[unrtbf"\\]|^\s|\s$| {2}/u.test(name) || !listLabelKey(name);
    return [id(row), exact ? reviewLiteral(name).slice(1, -1) : name];
  }));
}

export function syncGroupChoices(groups: readonly AudienceRecord[]) {
  const collisions = ambiguousNames(groups);
  const names = catalogLabels(groups, group => group.audience_id, collisions);
  const searchNames = new Map<string, string>();
  const revisions = new Map<string, string>();
  const blocked = new Map<string, "similar name" | "needs rebuild">();
  for (const group of groups) {
    searchNames.set(group.audience_id, group.name.toLowerCase());
    revisions.set(group.audience_id, group.revision ?? group.updated_at);
    if (!group.graph_usable) blocked.set(group.audience_id, "needs rebuild");
    else if (!groupActionId(group) || collisions.has(group.name)) blocked.set(group.audience_id, "similar name");
  }
  return { names, searchNames, blocked, revisions };
}

export function eventRuleLabel(rule: Extract<Rule, { kind: "event" }>): string {
  const count = rule.quantifier.value;
  const days = rule.window.days;
  const event = reviewLiteral(rule.eventName);
  if (count === 0) return `Event ${event} at least 0 times in ${days} ${days === 1 ? "day" : "days"}. This includes people with no such event.`;
  return `Event ${event} at least ${count} ${count === 1 ? "time" : "times"} in ${days} ${days === 1 ? "day" : "days"}`;
}

function singleRule(ir: unknown): unknown {
  if (record(ir) && record(ir.root) && ir.root.kind === "group" && !ir.root.negated &&
      Array.isArray(ir.root.children) && ir.root.children.length === 1) {
    return ir.root.children[0];
  }
}

export function canLoadListName(group: AudienceRecord, labels: ReadonlyMap<string, string>, hasMore: boolean): boolean {
  const rule = singleRule(group.ir_json);
  return hasMore && record(rule) && rule.kind === "list_ref" && typeof rule.listId === "string" &&
    rule.listId.length > 0 && !labels.has(rule.listId);
}

export function groupDescription(group: AudienceRecord, lists: readonly StaticListRecord[],
  labels = catalogLabels(lists, list => list.list_id)): string {
  const rule = singleRule(group.ir_json);
  if (supported(rule, lists) && rule.kind === "event") return eventRuleLabel(rule);
  if (record(rule) && rule.kind === "property" && rule.op === "eq" &&
      typeof rule.value === "string" && typeof rule.property === "string" && group.text_equality_field === rule.property &&
      (rule.value === "" || reviewLiteral(rule.value) !== '"' + rule.value + '"')) {
    return `${rule.property} is ${reviewLiteral(rule.value)}`;
  }
  if (record(rule) && rule.kind === "list_ref") {
    const list = typeof rule.listId === "string" && labels.get(rule.listId);
    if (!list) return "List unavailable on this page";
    return rule.member ? `On list ${list}` : `Outside list ${list}`;
  }
  return groupSummary(group.ir_json);
}

// The native picker and the review text both collapse whitespace.
export function ambiguousNames(lists: readonly { name: string }[]): Set<string> {
  const seen = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const { name } of lists) {
    const label = listLabelKey(name);
    const prior = seen.get(label);
    if (prior !== undefined) {
      ambiguous.add(prior);
      ambiguous.add(name);
    }
    seen.set(label, name);
  }
  return ambiguous;
}

function reviewRequest(edit: GroupEdit) {
  const ir: AudienceIR = {
    version: "audience-ir/1", parentModel: "customers", workspaceId: edit.workspaceId,
    root: { kind: "group", op: "and", children: [structuredClone(edit.rule)] },
  };
  const ids = new Set<string>();
  if (edit.savedListId) ids.add(edit.savedListId);
  if (edit.rule.kind === "list_ref") ids.add(edit.rule.listId);
  const ambiguous = ambiguousNames(edit.lists);
  const expected = Array.from(ids, list_id => {
    const matches = edit.lists.filter(list => list.list_id === list_id);
    const name = matches[0]?.name;
    if (matches.length !== 1 || !name) {
      throw { code: "list_changed" };
    }
    if (ambiguous.has(name)) throw { code: "ambiguous_list_name" };
    return { list_id, name };
  });
  return {
    action: "preview", name: edit.savedName, expected_revision: edit.revision, ir,
    ...(expected.length ? { expected_lists: expected } : {}),
  } as const;
}

const counts = ["before_count", "after_count", "added", "removed", "entry_journeys", "exit_journeys", "active_syncs", "rebuild_syncs"] as const;
type GroupImpact = Record<(typeof counts)[number], number> & {
  audience_id: string;
  revision: string;
  preview_id: string;
};

function matchesReview(value: unknown, edit: GroupEdit): value is GroupImpact {
  return record(value) && value.audience_id === edit.id && value.revision === edit.revision && digest(value.preview_id) &&
    counts.every(key => typeof value[key] === "number" && Number.isSafeInteger(value[key]) && value[key] >= 0) &&
    Number(value.before_count) - Number(value.removed) === Number(value.after_count) - Number(value.added) &&
    Number(value.before_count) >= Number(value.removed);
}

function matchesSave(value: unknown, reviewed: GroupImpact): boolean {
  return record(value) && value.audience_id === reviewed.audience_id && value.preview_id === reviewed.preview_id &&
    digest(value.revision) && value.revision !== reviewed.revision && counts.every(key => value[key] === reviewed[key]);
}

export type GroupStep =
  | { stage: "edit"; message?: string }
  | { stage: "review"; request: ReturnType<typeof reviewRequest>; impact: GroupImpact }
  | { stage: "reload"; message: string };

export async function advanceGroupEdit(
  step: Exclude<GroupStep, { stage: "reload" }>,
  edit: GroupEdit,
  send: (payload: unknown) => Promise<unknown>,
): Promise<GroupStep | { stage: "saved" }> {
  try {
    if (step.stage === "edit") {
      if (edit.rule.kind === "event" && !validDays(edit.rule.window.days)) {
        return { stage: "edit", message: `Choose a whole number of days from 1 to ${MAX_GROUP_DAYS}.` };
      }
      const request = reviewRequest(edit);
      const impact = await send(request);
      return matchesReview(impact, edit)
        ? { stage: "review", request, impact }
        : { stage: "edit", message: "Could not verify the impact. Review the changes again." };
    }
    const result = await send({ ...step.request, action: "apply", preview_id: step.impact.preview_id });
    if (matchesSave(result, step.impact)) return { stage: "saved" };
  } catch (error) {
    const code = record(error) ? error.code : null;
    if (code === "ambiguous_list_name") return { stage: "reload", message: "Two lists look the same. Give them distinct names, then reload groups." };
    if (code === "list_changed" || code === "sync_incompatible") return { stage: "reload", message: requestFailure(code) };
    if (code === "review_changed") return { stage: "edit", message: "Group members or linked journeys and syncs changed. Review again, even if the totals look the same." };
    if (code === "revision_conflict") return { stage: "reload", message: "The group changed or the workspace is busy. Reload groups and review the rule again." };
    if (code === "protected_audience") return { stage: "reload", message: "This group is protected. Reload groups to see its current rules." };
    if (code === "audience_name_exists") return { stage: "reload", message: "The group name is in use. Reload groups to check the latest names." };
    if (step.stage === "edit") return { stage: "edit", message: error instanceof Error ? error.message : "Could not review the group. Try again." };
  }
  return { stage: "reload", message: "Could not confirm the save. Reload groups and check what changed before trying again." };
}
