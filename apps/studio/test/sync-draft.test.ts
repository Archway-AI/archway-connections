import assert from "node:assert/strict";
import { it } from "node:test";
import { draftActions, matchesDecision } from "../src/lib/sync-draft.ts";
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
