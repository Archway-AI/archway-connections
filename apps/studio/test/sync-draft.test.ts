import assert from "node:assert/strict";
import { it } from "node:test";
import { draftActions, matchesDecision } from "../src/lib/sync-draft.ts";
import { canExport, matchesReceipt } from "../src/lib/sync-promotion.ts";
import type { RetlSyncDraft } from "../src/lib/types.ts";

const pending = {
  id: "draft", sync_id: "sync", status: "pending", draft_version: "a".repeat(64), resource_version: "b".repeat(64),
  created_at: "2026-12-27T09:00:00Z", decided_at: null, stale: false, review_policy: "owners",
  is_author: true, can_approve: false, can_reject: false,
} as const;
const schedule = {
  ...pending, before_schedule_minutes: 15, proposed_schedule_minutes: null, current_schedule_minutes: 15,
} satisfies RetlSyncDraft;
const withdrawn = { ...schedule, status: "withdrawn", decided_at: "2026-12-27T09:01:00Z" } as const;
const query_change = { before_sha256: "c".repeat(64), after_sha256: "d".repeat(64), rows: 5, changed: 4, held: 1 };

it("never treats an approved SQL change as an exportable schedule or a receipt for another query", () => {
  const query = { ...pending, query_change, is_author: false, can_approve: true, can_reject: true };
  const approved = { ...query, status: "approved", decided_at: withdrawn.decided_at, can_approve: false, can_reject: false } as const;
  assert.equal(canExport(approved), false);
  assert.equal(matchesDecision(approved, query, "approve"), true);
  for (const mismatch of [
    { after_sha256: "1".repeat(64) }, { before_sha256: "2".repeat(64) }, { rows: 6 }, { changed: 2 }, { held: 4 },
  ]) assert.equal(matchesDecision({ ...approved, query_change: { ...query_change, ...mismatch } }, query, "approve"), false);
  assert.equal(matchesDecision({ ...withdrawn, query_change }, schedule, "withdraw"), false);
  assert.equal(matchesDecision({ ...approved, ...schedule, status: "approved" }, query, "approve"), false);
  const sync_id = "00000000-0000-4000-8000-000000000001";
  assert.equal(matchesReceipt({ ...schedule, id: sync_id, sync_id, query_change }, {
    sync_id, preview_version: pending.draft_version, before_schedule_minutes: 15, proposed_schedule_minutes: null,
  }), false);
});

it("requires an explicit author grant to withdraw and keeps review separate, even for stale drafts", () => {
  const none = { approve: false, reject: false, withdraw: false };
  const author = { ...schedule, can_withdraw: true } as const;
  const admin = { ...schedule, is_author: false };
  const reviewer = { ...admin, can_approve: true, can_reject: true };
  assert.deepEqual(draftActions(schedule, true), none);
  assert.deepEqual(draftActions(admin, true), none);
  assert.deepEqual(draftActions(author, false), none);
  assert.deepEqual(draftActions({ ...admin, can_withdraw: true }, true), none);
  assert.deepEqual(draftActions({ ...withdrawn, can_withdraw: true }, true), none);
  assert.deepEqual(draftActions({ ...author, stale: true }, true), { ...none, withdraw: true });
  assert.deepEqual(draftActions({ ...author, can_approve: true, can_reject: true }, true), { ...none, withdraw: true });
  assert.deepEqual(draftActions(reviewer, true), { ...none, approve: true, reject: true });
  assert.deepEqual(draftActions({ ...reviewer, stale: true }, true), { ...none, reject: true });
});

it("confirms withdrawal only for an author receipt closing the reviewed schedule or mapping", () => {
  assert.ok(matchesDecision(withdrawn, schedule, "withdraw"));
  for (const mismatch of [
    { id: "other" }, { sync_id: "other" }, { draft_version: "c".repeat(64) }, { stale: true },
    { is_author: false }, { can_withdraw: true }, { can_reject: true }, { can_approve: true },
    { status: "rejected" }, { decided_at: null }, { before_schedule_minutes: 60 }, { proposed_schedule_minutes: 30 },
  ] as const) {
    assert.ok(!matchesDecision({ ...withdrawn, ...mismatch }, schedule, "withdraw"));
  }
  const change = { field: "first_name", before: "name", after: null, current: "name" } as const;
  const mapping = { ...pending, mapping_change: change };
  const receipt = { ...mapping, status: "withdrawn", decided_at: withdrawn.decided_at } as const;
  assert.ok(matchesDecision(receipt, mapping, "withdraw"));
  assert.ok(!matchesDecision({ ...withdrawn, mapping_change: change }, mapping, "withdraw"));
  assert.ok(!matchesDecision({ ...receipt, current_schedule_minutes: 60 }, mapping, "withdraw"));
  assert.ok(!matchesDecision({ ...receipt, mapping_change: { ...change, after: "other" } }, mapping, "withdraw"));
  assert.ok(!matchesDecision(withdrawn, mapping, "withdraw"));
  const rejected = { ...withdrawn, status: "rejected", is_author: false } as const;
  assert.ok(matchesDecision(rejected, { ...schedule, is_author: false }, "reject"));
  assert.ok(!matchesDecision(withdrawn, schedule, "reject"));
});
