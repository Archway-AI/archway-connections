import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LIST_LABEL_HIDDEN, LIST_LABEL_SPACES } from "../../../packages/cdp/src/list-label.ts";
import { POSTGRES_CAPABILITIES } from "../../../packages/cdp/src/audience-ir.ts";
import { advanceGroupEdit, ambiguousNames, editableGroup, groupActionId, groupDescription, catalogLabels, MAX_GROUP_DAYS, reviewLiteral, sameGroupRule, type GroupEdit } from "../src/lib/group-review.ts";
import type { AudienceRecord } from "../src/lib/types.ts";

const workspaceId = "workspace-a";
const list = { list_id: "list-a", name: "Participants", description: null, created_at: "", updated_at: "" };
const property = { kind: "property", property: "tier", op: "eq", value: "gold" };
const root = { kind: "group", op: "and", children: [property] };
const ir = { version: "audience-ir/1", parentModel: "customers", workspaceId, root };
const group: AudienceRecord = {
  audience_id: "group-a", name: "Customers", text_equality_field: "tier", revision: "a".repeat(64), ir_json: ir,
  portability_tier: "shopify_core", graph_usable: true, holdout_pct: 0, holdout_salt: null,
  created_at: "", updated_at: "",
};
const draft: GroupEdit = {
  ...editableGroup(group, workspaceId, [list])!,
  rule: { kind: "list_ref", listId: list.list_id, member: true },
};
const impact = {
  audience_id: group.audience_id, revision: group.revision, preview_id: "b".repeat(64),
  before_count: 1, after_count: 1, added: 1, removed: 1,
  entry_journeys: 2, exit_journeys: 0, active_syncs: 1, rebuild_syncs: 0,
};

describe("Group review", () => {
  it("edits a complete single rule without reducing a complex or protected group to one condition", () => {
    const edit = (ir_json: unknown) => editableGroup({ ...group, ir_json }, workspaceId, [list]);
    assert.deepEqual(edit(ir)?.rule, property);
    const event = { kind: "event", eventName: "purchase", quantifier: { op: ">=", value: 2 }, window: { kind: "last_days", days: 30 } };
    for (const rule of [draft.rule, event]) {
      assert.deepEqual(edit({ ...ir, root: { ...root, children: [rule] } })?.rule, rule);
    }
    for (const unsupported of [
      { ...ir, workspaceId: "workspace-b" }, { ...ir, futurePolicy: true },
      { ...ir, root: { ...root, children: [property, event] } },
      { ...ir, root: { ...root, negated: true } },
      { ...ir, root: { ...root, children: [{ ...event, propertyFilters: [{ key: "value", op: "gt", value: 20 }] }] } },
      { ...ir, root: { ...root, children: [{ kind: "list_ref", listId: "other", member: true }] } },
    ]) assert.equal(edit(unsupported), null);
    for (const flags of [{ holdout_pct: 20 }, { priority_rank: 0 }, { graph_usable: false }, { revision: undefined }]) {
      assert.equal(editableGroup({ ...group, ...flags }, workspaceId, [list]), null);
    }
  });

  it("offers exact text editing only for a verified field and a lossless input", () => {
    const edit = (key: string, value: string, field?: string) => editableGroup({
      ...group, text_equality_field: field,
      ir_json: { ...ir, root: { ...root, children: [{ ...property, property: key, value }] } },
    }, workspaceId, []);
    for (const key of ["orders_count", "ltv_minor", "created_at", "unknown"]) {
      assert.equal(edit(key, "1"), null);
      assert.equal(edit(key, " ", "tier"), null);
    }
    assert.equal(edit("tier", "one\ntwo", "tier"), null);
    assert.equal(edit("tier", "one\rtwo", "tier"), null);
    for (const value of [" ", "001"]) {
      assert.deepEqual(edit("tier", value, "tier")?.rule, { ...property, value });
    }
  });

  it("only reviews windows that PostgreSQL evaluates in full", async () => {
    assert.equal(MAX_GROUP_DAYS, POSTGRES_CAPABILITIES.maxScanDays);
    const event = (days: number): GroupEdit["rule"] => ({
      kind: "event", eventName: "purchase", window: { kind: "last_days", days }, quantifier: { op: ">=", value: 1 },
    });
    const saved = (days: number) => editableGroup({
      ...group, ir_json: { ...ir, root: { ...root, children: [event(days)] } },
    }, workspaceId, []);
    const noMinimum = { ...event(7), quantifier: { op: ">=", value: 0 }, eventName: "purchase_refunded" };
    const summary = groupDescription({ ...group, ir_json: { ...ir, root: { ...root, children: [noMinimum] } } }, []);
    assert.match(summary, /"purchase_refunded".*includes people with no such event/);
    const atLimit = saved(90)!;
    assert.ok(atLimit);
    assert.ok(sameGroupRule(atLimit.rule, {
      kind: "event", quantifier: { value: 1, op: ">=" }, window: { days: 90, kind: "last_days" }, eventName: "purchase",
    }));
    assert.equal(sameGroupRule(atLimit.rule, event(89)), false);
    for (const days of [0, 91, 1.5, NaN]) {
      assert.equal(saved(days), null);
      let calls = 0;
      const result = await advanceGroupEdit({ stage: "edit" }, { ...atLimit, rule: event(days) }, async () => { calls++; });
      assert.equal(calls, 0);
      assert.equal(result.stage, "edit");
      assert.match(result.message!, /1 to 90/);
    }
    const ready = await advanceGroupEdit({ stage: "edit" }, atLimit, async () => impact);
    assert.equal(ready.stage, "review");
    assert.equal("expected_lists" in ready.request, false);
  });

  it("binds just the saved and proposed list names, then reloads if either changes", async () => {
    const saved = { ...group, ir_json: { ...ir, root: { ...root, children: [draft.rule] } } };
    const next = { ...list, list_id: "list-b", name: "Waitlist" };
    const original = editableGroup(saved, workspaceId, [list, next, { ...list, list_id: "list-c", name: "Other" }])!;
    const sameList = await advanceGroupEdit({ stage: "edit" }, original, async () => impact);
    assert.equal(sameList.stage, "review");
    assert.deepEqual(sameList.request.expected_lists, [{ list_id: list.list_id, name: list.name }]);
    const edit: GroupEdit = { ...original, rule: { kind: "list_ref", listId: next.list_id, member: true } };
    const review = await advanceGroupEdit({ stage: "edit" }, edit, async () => impact);
    assert.equal(review.stage, "review");
    assert.deepEqual(review.request.expected_lists, [
      { list_id: list.list_id, name: list.name }, { list_id: next.list_id, name: next.name },
    ]);
    for (const step of [{ stage: "edit" } as const, review]) {
      const stale = await advanceGroupEdit(step, edit, async () => { throw { code: "list_changed" }; });
      assert.equal(stale.stage, "reload");
      assert.match(stale.message, /reload groups/i);
    }
    for (const lists of [[list], [list, next, { ...next, list_id: "duplicate" }]]) {
      let calls = 0;
      const missing = await advanceGroupEdit({ stage: "edit" }, { ...edit, lists }, async () => { calls++; });
      assert.equal(calls, 0);
      assert.equal(missing.stage, "reload");
    }
  });

  it("keeps the portable SQL label classes aligned with Unicode", () => {
    const hidden = new RegExp(LIST_LABEL_HIDDEN, "u");
    const space = new RegExp(LIST_LABEL_SPACES, "u");
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      const char = String.fromCodePoint(cp);
      if (hidden.test(char) !== /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(char) ||
          space.test(char) !== /\p{White_Space}/u.test(char)) {
        assert.fail("Review the portable label classes at U+" + cp.toString(16));
      }
    }
  });

  it("distinguishes hidden tags and combining sequences in group names and blocks them in lists", () => {
    for (const [left, right] of [
      ["Buyers 🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}", "Buyers 🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}"],
      ["Café", "Cafe\u034f\u0301"],
      ["VIP", "V\u3164IP"],
      ["VIP Group", "VIP\u0085Group"],
    ] as const) {
      const rows = [{ name: left }, { name: right }];
      assert.deepEqual(ambiguousNames(rows), new Set([left, right]));
      const labels = catalogLabels(rows, row => row.name);
      assert.notEqual(labels.get(left)?.normalize(), labels.get(right)?.normalize());
    }
  });

  it("blocks both sides of a visually ambiguous list choice before preview", async () => {
    for (const lookalike of ["Spring  buyers", "Spring\tbuyers", "Spring\nbuyers", "Spring\u00a0buyers", "Spring \u200bbuyers", "Spr\u00ading buyers", "Spring bu\u034fyers", "Spring\ufe0f buyers", "Spring\u{e0100} buyers", "Spring\u{e0067} buyers"]) {
      const a = { ...list, name: "Spring buyers" };
      const b = { ...list, list_id: "list-b", name: lookalike };
      const lists = [a, b, { ...list, list_id: "other" }];
      assert.deepEqual(ambiguousNames(lists), new Set([a.name, b.name]));
      for (const target of [a, b]) {
        let calls = 0;
        const result = await advanceGroupEdit({ stage: "edit" }, {
          ...draft, lists, rule: { kind: "list_ref", listId: target.list_id, member: true },
        }, async () => { calls++; });
        assert.equal(calls, 0);
        assert.equal(result.stage, "reload");
        assert.match(result.message, /distinct names/i);
      }
    }
  });

  it("makes significant whitespace visible and preserves the exact value through save", async () => {
    assert.equal(reviewLiteral("US"), '"US"');
    assert.equal(reviewLiteral(" US "), '"␣US␣"');
    assert.equal(reviewLiteral("New York"), '"New York"');
    assert.equal(reviewLiteral("New  York"), '"New␣␣York"');
    assert.equal(reviewLiteral("US␣"), '"US\\u2423"');
    assert.equal(reviewLiteral("US\u200b"), '"US\\u200b"');
    assert.notEqual(reviewLiteral("Cafe\u0301").normalize(), reviewLiteral("Café").normalize());
    assert.notEqual(reviewLiteral("Cafe\u0301"), reviewLiteral("Cafe\\u0301"));
    assert.notEqual(reviewLiteral("Ａ").normalize("NFKC"), reviewLiteral("A"));
    for (const value of ["", "US ", "New  York", "Cafe\u0301"]) {
      const ir_json = { ...ir, root: { ...root, children: [{ ...property, value }] } };
      const edit = editableGroup({ ...group, ir_json }, workspaceId, [])!;
      assert.equal(groupDescription({ ...group, ir_json }, []), "tier is " + reviewLiteral(value));
      const review = await advanceGroupEdit({ stage: "edit" }, edit, async () => impact);
      assert.equal(review.stage, "review");
      assert.deepEqual(review.request.ir, ir_json);
      const result = await advanceGroupEdit(review, edit, async body => {
        assert.deepEqual(body, { ...review.request, action: "apply", preview_id: impact.preview_id });
        return { ...impact, revision: "c".repeat(64) };
      });
      assert.equal(result.stage, "saved");
    }
  });

  it("preserves the saved group name through a rule edit even when another group reuses an old name", async () => {
    assert.equal(editableGroup({ ...group, name_conflict_off_page: true }, workspaceId, [list]), null);
    assert.equal(editableGroup({ ...group, name: "Spring " }, workspaceId, [list]), null);
    for (const [audience_id, name] of [["group-a", "Summer"], ["group-b", "Spring"]] as const) {
      const current = editableGroup({ ...group, audience_id, name }, workspaceId, [list])!;
      const edit = { ...current, rule: draft.rule };
      const preview = await advanceGroupEdit({ stage: "edit" }, edit, async () => ({ ...impact, audience_id }));
      assert.equal(preview.stage, "review");
      assert.equal(preview.request.name, name);
      const saved = await advanceGroupEdit(preview, edit, async body => {
        assert.deepEqual(body, { ...preview.request, name, action: "apply", preview_id: impact.preview_id });
        return { ...impact, audience_id, revision: "d".repeat(64) };
      });
      assert.equal(saved.stage, "saved");
    }
  });

  it("keeps ordinary catalog names readable in rows and rule descriptions", () => {
    for (const name of ["❤️ VIP", "👩‍💻", "Premium™", "Soon…", "½", "客户（北京）", "東京　顧客", "資料 Ａ 顧客", "می‌روم", 'A "quote"', "Sales\\North"]) {
      const audiences = [{ ...group, name }];
      const lists = [{ ...list, name }];
      assert.equal(catalogLabels(audiences, item => item.audience_id).get(group.audience_id), name);
      assert.equal(catalogLabels(lists, item => item.list_id).get(list.list_id), name);
      const saved = { ...group, ir_json: { ...ir, root: { ...root, children: [draft.rule] } } };
      assert.equal(groupDescription(saved, lists), "On list " + name);
    }
  });

  it("preserves the matching rule while withholding actions on split-page names", () => {
    const us = { ...group, name: "Café", text_equality_field: "country", name_conflict_off_page: true,
      ir_json: { ...ir, root: { ...root, children: [{ ...property, property: "country", value: "US" }] } } };
    const ca = { ...us, audience_id: "group-b", name: "Cafe\u0301",
      ir_json: { ...ir, root: { ...root, children: [{ ...property, property: "country", value: "CA" }] } } };
    for (const row of [us, ca]) {
      assert.equal(groupActionId(row), null);
      assert.equal(editableGroup(row, workspaceId, []), null);
      assert.equal(groupActionId({ ...row, name_conflict_off_page: false }), row.audience_id);
    }
    assert.equal(groupDescription(us, []), "country is US");
    assert.equal(groupDescription(ca, []), "country is CA");
  });

  it("distinguishes lookalike group names while binding each edit to its own sync", async () => {
    const consumers = [
      { audience_id: "group-a", name: "Spring buyers", label: "Spring buyers", sync: "North" },
      { audience_id: "group-b", name: "Spring  buyers", label: "Spring␣␣buyers", sync: "South" },
      { audience_id: "group-c", name: "Café", label: "Café", sync: "East" },
      { audience_id: "group-d", name: "Cafe\u0301", label: "Cafe\\u0301", sync: "West" },
    ];
    const labels = catalogLabels(consumers, row => row.audience_id);
    assert.deepEqual(catalogLabels([...consumers].reverse(), row => row.audience_id), labels);
    const names = ["Spring buyers", "Spring  buyers", "Spring␣␣buyers", "Spring\u200bbuyers", "Springbuyers",
      "東京 顧客", "東京　顧客", "Cafe\u0301", "Café", "Cafe\\u0301"];
    const distinct = catalogLabels(names.map(name => ({ name })), row => row.name);
    assert.equal(new Set(Array.from(distinct.values(), label => label.normalize())).size, names.length);
    for (const { audience_id, name, label, sync } of consumers) {
      const current = editableGroup({ ...group, audience_id, name }, workspaceId, [])!;
      assert.equal(labels.get(current.id), label);
      const edit = { ...current, rule: { ...property, kind: "property" as const, op: "eq" as const, value: "silver" } };
      const result = { ...impact, audience_id, active_syncs: 1 };
      const preview = await advanceGroupEdit({ stage: "edit" }, edit, async () => result);
      assert.equal(preview.stage, "review");
      assert.equal(labels.get(preview.impact.audience_id), label);
      assert.equal(preview.request.name, name);
      assert.equal(consumers.find(row => row.audience_id === preview.impact.audience_id)?.sync, sync);
    }
  });

  it("uses the list name after saving and never substitutes an ID when it is unavailable", () => {
    const saved = { ...group, ir_json: { ...ir, root: { ...root, children: [draft.rule] } } };
    assert.equal(groupDescription(saved, [list]), "On list Participants");
    assert.equal(groupDescription(saved, []), "List unavailable on this page");
    assert.equal(groupDescription(group, [list]), "tier is gold");
  });

  it("keeps the reviewed event window when a caller edits the draft in place", async () => {
    const rule = {
      kind: "event", eventName: "page_view", quantifier: { op: ">=", value: 1 },
      window: { kind: "last_days", days: 7 },
    } satisfies GroupEdit["rule"];
    const edit = { ...draft, rule };
    const expected = {
      name: edit.savedName, expected_revision: edit.revision,
      ir: { ...ir, root: { ...root, children: [structuredClone(rule)] } },
    };
    const review = await advanceGroupEdit({ stage: "edit" }, edit, async body => {
      assert.deepEqual(body, { ...expected, action: "preview" });
      return impact;
    });
    assert.equal(review.stage, "review");
    rule.window.days = 30;
    const saved = await advanceGroupEdit(review, edit, async body => {
      assert.deepEqual(body, { ...expected, action: "apply", preview_id: impact.preview_id });
      return { ...impact, revision: "d".repeat(64) };
    });
    assert.equal(saved.stage, "saved");
  });

  it("requires a fresh preview after a same-size substitution, then saves exactly the reviewed change", async () => {
    const request = {
      action: "preview", name: draft.savedName, expected_revision: group.revision,
      expected_lists: [{ list_id: list.list_id, name: list.name }],
      ir: { ...ir, root: { ...root, children: [draft.rule] } },
    };
    const first = await advanceGroupEdit({ stage: "edit" }, draft, async body => {
      assert.deepEqual(body, request);
      return impact;
    });
    assert.equal(first.stage, "review");
    const changed = await advanceGroupEdit(first, draft, async body => {
      assert.deepEqual(body, { ...request, action: "apply", preview_id: impact.preview_id });
      throw { code: "review_changed" };
    });
    assert.equal(changed.stage, "edit");
    assert.match(changed.message!, /review again/i);
    const fresh = { ...impact, preview_id: "c".repeat(64) };
    const reviewed = await advanceGroupEdit(changed, draft, async body => {
      assert.deepEqual(body, request);
      return fresh;
    });
    assert.equal(reviewed.stage, "review");
    const saved = await advanceGroupEdit(reviewed, { ...draft, savedName: "Changed after preview" }, async body => {
      assert.deepEqual(body, { ...request, action: "apply", preview_id: fresh.preview_id });
      return { ...fresh, revision: "d".repeat(64) };
    });
    assert.equal(saved.stage, "saved");
  });

  for (const [code, message] of [
    ["sync_incompatible", /active or paused sync.*unchanged.*reload groups/i],
    ["revision_conflict", /group changed or the workspace is busy.*reload groups.*review/i],
  ] as const) {
    it(`explains ${code} during preview and save without retrying`, async () => {
      const review = await advanceGroupEdit({ stage: "edit" }, draft, async () => impact);
      assert.equal(review.stage, "review");
      for (const step of [{ stage: "edit" } as const, review]) {
        let calls = 0;
        const result = await advanceGroupEdit(step, draft, async () => {
          calls++;
          throw { code };
        });
        assert.equal(calls, 1);
        assert.equal(result.stage, "reload");
        assert.match(result.message, message);
      }
    });
  }

  it("never shows a guessed count or offers to save an unrelated preview", async () => {
    for (const response of [null, {}, { ...impact, rebuild_syncs: undefined }, { ...impact, added: undefined }, { ...impact, removed: -1 },
      { ...impact, added: 3 }, { ...impact, audience_id: "other" }, { ...impact, revision: "e".repeat(64) }]) {
      const result = await advanceGroupEdit({ stage: "edit" }, draft, async () => response);
      assert.equal(result.stage, "edit");
      assert.ok(result.message);
    }
  });

  it("requires a reload following a lost reply or mismatched confirmation", async () => {
    const review = await advanceGroupEdit({ stage: "edit" }, draft, async () => impact);
    assert.equal(review.stage, "review");
    for (const send of [
      async () => { throw new Error("network"); },
      async () => impact,
      async () => ({ ...impact, revision: "c".repeat(64), preview_id: "d".repeat(64) }),
    ]) {
      let calls = 0;
      const result = await advanceGroupEdit(review, draft, () => { calls++; return send(); });
      assert.equal(calls, 1);
      assert.equal(result.stage, "reload");
      assert.match(result.message, /reload groups/i);
    }
  });
});
