import assert from "node:assert/strict";
import { it } from "node:test";
import {
  isPromotion, isPromotionRequest, matchesExport, matchesPreview, matchesReceipt, readPromotion,
} from "../src/lib/sync-promotion.ts";
import type { RetlSyncDraft } from "../src/lib/types.ts";

const schema = "archway.connections.sync-change/v1";
const schedule = { schema, schedule_minutes: 15 } as const;
const change = { schema, mapping_change: { field: "first_name", operation: "set" } } as const;
const removal = { schema, mapping_change: { field: "first_name", operation: "remove" } } as const;
const request = { promotion: change, column: "target_name" };
const sync_id = "00000000-0000-4000-8000-000000000001";
const preview = {
  sync_id, preview_version: "a".repeat(64),
  mapping_change: { field: "first_name", before: "name", after: "target_name" },
} as const;
const saved: RetlSyncDraft = {
  sync_id, id: "00000000-0000-4000-8000-000000000002", status: "pending",
  is_author: true, stale: false, can_approve: false, can_reject: false,
  draft_version: "b".repeat(64), resource_version: "c".repeat(64),
  created_at: "2026-12-02T03:04:05.000Z", decided_at: null,
  mapping_change: { ...preview.mapping_change, current: "name" },
};

it("accepts only portable schedule and profile intents and rejects duplicate keys", () => {
  for (const item of [schedule, { schema, schedule_minutes: null }, change, removal]) {
    assert.deepEqual(readPromotion(JSON.stringify(item)), item);
  }
  for (const item of [
    {}, null, [], { ...change, schema: "v2" }, { ...change, approved: true }, { ...change, ...schedule },
    { ...schedule, sync_id }, { schema, mapping_change: { ...change.mapping_change, column: "local" } },
    { schema, mapping_change: { field: "email", operation: "set" } },
    { schema, mapping_change: { field: "city", operation: "replace" } },
    ...[0, -1, 1.1, 10081, "15", false].map(schedule_minutes => ({ schema, schedule_minutes })),
  ]) assert.equal(isPromotion(item), false);
  assert.throws(() => readPromotion('{"schema":"archway.connections.sync-change/v1","schedule_minutes":null,"schedule_minutes":15}'));
});

it("requires a fresh target binding only for set", () => {
  for (const target of [request, { promotion: removal }, { promotion: schedule }]) assert.ok(isPromotionRequest(target));
  for (const target of [
    { promotion: change }, { promotion: removal, column: null }, { promotion: schedule, column: "name" },
    { ...request, revision: "a".repeat(64) }, { ...request, column: "__proto__" }, { ...request, column: "a.b" },
  ]) assert.ok(!isPromotionRequest(target));
});

it("limits downloads to the effective approved change", () => {
  const approved = { ...saved, status: "approved", decided_at: saved.created_at,
    mapping_change: { ...preview.mapping_change, current: "target_name" } } as const;
  assert.ok(matchesExport(approved, change));
  assert.ok(!matchesExport(approved, removal));
  assert.ok(!matchesExport(approved, schedule));
  assert.ok(!matchesExport(saved, change));
  assert.ok(!matchesExport({ ...approved, mapping_change: { ...approved.mapping_change, current: null } }, change));
});

it("rejects unrelated, ambiguous and incomplete target previews", () => {
  assert.ok(matchesPreview(preview, sync_id, request));
  for (const response of [
    { ...preview, sync_id: saved.id }, { ...preview, preview_version: "" },
    { ...preview, proposed_schedule_minutes: null }, { ...preview, mapping_change: { ...preview.mapping_change, field: "city" } },
    { ...preview, mapping_change: { ...preview.mapping_change, after: null } },
    { ...preview, mapping_change: { ...preview.mapping_change, before: "target_name" } },
  ]) assert.ok(!matchesPreview(response, sync_id, request));
  const timing = { sync_id, preview_version: preview.preview_version, before_schedule_minutes: null, proposed_schedule_minutes: 15 };
  assert.ok(matchesPreview(timing, sync_id, { promotion: schedule }));
  assert.ok(!matchesPreview(timing, sync_id, request));
  assert.ok(!matchesPreview({ ...timing, proposed_schedule_minutes: 30 }, sync_id, { promotion: schedule }));
});

it("confirms a pending local draft only for the exact reviewed diff", () => {
  assert.ok(matchesReceipt(saved, preview));
  for (const receipt of [
    { ...saved, sync_id: saved.id }, { ...saved, is_author: false }, { ...saved, stale: true },
    { ...saved, status: "approved" }, { ...saved, draft_version: "bad" },
    { ...saved, id: "incorrect" }, { ...saved, created_at: null }, { ...saved, current_schedule_minutes: null },
    { ...saved, mapping_change: { ...saved.mapping_change, before: null } },
    { ...saved, mapping_change: { ...saved.mapping_change, after: "unreviewed" } },
  ]) assert.ok(!matchesReceipt(receipt, preview));
});

it("distinguishes manual scheduling from a mapping removal throughout preview and receipt", () => {
  const manual = { schema, schedule_minutes: null } as const;
  const timing = { sync_id, preview_version: preview.preview_version, before_schedule_minutes: 15, proposed_schedule_minutes: null };
  const unset = { ...preview, mapping_change: { ...preview.mapping_change, after: null } };
  assert.ok(matchesPreview(timing, sync_id, { promotion: manual }));
  assert.ok(matchesPreview(unset, sync_id, { promotion: removal }));
  assert.ok(!matchesPreview(unset, sync_id, { promotion: manual }));
  assert.ok(!matchesPreview(timing, sync_id, { promotion: removal }));
  const { mapping_change, ...base } = saved;
  const pendingManual = { ...base, before_schedule_minutes: 15, proposed_schedule_minutes: null, current_schedule_minutes: 15 };
  const pendingRemoval = { ...base, mapping_change: { ...mapping_change, after: null } };
  assert.ok(matchesReceipt(pendingManual, timing));
  assert.ok(matchesReceipt(pendingRemoval, unset));
  assert.ok(!matchesReceipt(pendingManual, unset));
  assert.ok(!matchesReceipt(pendingRemoval, timing));
  const approved = { ...pendingRemoval, status: "approved", decided_at: saved.created_at,
    mapping_change: { ...pendingRemoval.mapping_change, current: null } } as const;
  assert.ok(matchesExport(approved, removal));
  assert.ok(!matchesExport({ ...approved, mapping_change: { ...approved.mapping_change, current_hidden: true } }, removal));
});
