import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { readCohortMatchReport, type CohortMatchReader } from "../src/cdp/cohort-sync.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";

it("binds a match reader to a live workspace, sync, account and cutoff before disclosing any outcomes", async t => {
  const app = await createTestApp({ cdpEnabled: true });
  t.after(() => app.drop());
  const { workspaceId, slug } = await seedWorkspace(app, { slug: "north" });
  const other = await seedWorkspace(app, { slug: "other" });
  const create = async (path: string, body: object, space = slug) => {
    const res = await app.call("POST", "/admin/v1/workspaces/" + space + "/cdp/" + path, { admin: true, body });
    assert.equal(res.status, 201);
    return res.json;
  };
  const one = await create("profiles", { email: "one@example.test", attributes: { country: "US" } });
  const two = await create("profiles", { email: "two@example.test", attributes: { country: "CA" } });
  const foreign = await create("profiles", { email: "other@example.test" }, other.slug);
  const audience = await create("audiences", {
    name: "US", ir: { version: "audience-ir/1", workspaceId, parentModel: "customers",
      root: { kind: "property", property: "country", op: "eq", value: "US" } },
  });
  const sync = await create("audience-syncs", {
    audience_id: audience.audience_id, name: "US sync", destination_type: "klaviyo_list",
    config: { external_id_field: "tier", list_id: "Fake" }, credentials: { token: "fixture-only" },
  });
  const target = { workspaceId, audienceId: audience.audience_id, syncId: sync.sync_id,
    provider: "measurement", region: "us-test", revision: "v1", accountId: "north" };
  const asOf = "2026-12-10T15:30:00.000Z";
  const entry = { arm: "treatment", suppressed: false, consent: { scope: "marketing" }, subject: one.profile_id } as const;
  const roster = { asOf, assignments: [entry, { ...entry, arm: "holdout" as const, subject: two.profile_id }] };
  const outcomes = [
    { subject: one.profile_id, match: "matched", exposed: true },
    { subject: two.profile_id, match: "unmatched", exposed: false },
  ];
  const receipt = { target, asOf, outcomes };
  let hits = 0;
  let response: unknown = receipt;
  const reader: CohortMatchReader = {
    target,
    async read(...args) {
      hits++;
      assert.deepEqual(args, [asOf]);
      return response;
    },
  };
  const readers = [reader];
  const run = () => readCohortMatchReport(app.deps, readers, target, roster);
  await assert.rejects(readCohortMatchReport(app.deps, [reader, reader], target, roster), /not uniquely approved/);
  await assert.rejects(readCohortMatchReport(app.deps, readers, target, {
    asOf, assignments: [{ ...entry, subject: foreign.profile_id }],
  }), /scope mismatch/);
  for (const changed of [{ syncId: randomUUID() }, { audienceId: randomUUID() }, { workspaceId: other.workspaceId }]) {
    const org = { ...target, ...changed };
    await assert.rejects(readCohortMatchReport(app.deps, [{ ...reader, target: org }], org, roster), /scope mismatch/);
  }
  const started = run();
  readers.pop();
  await assert.rejects(started, /not uniquely approved/);
  assert.equal(hits, 0);
  readers.push({ target, read: async () => { readers.pop(); return receipt; } });
  await assert.rejects(run(), /not uniquely approved/);
  readers.push(reader);
  for (const invalid of [
    { ...receipt, asOf: "2026-12-11T15:30:00.000Z" },
    { ...receipt, target: { ...target, accountId: "south" } },
    { ...receipt, outcomes: [outcomes[0], outcomes[0]] },
    { ...receipt, outcomes: [{ ...outcomes[0], subject: foreign.profile_id }, outcomes[1]] },
    { ...receipt, outcomes: [{ ...outcomes[0], consent: { scope: "marketing" } }, outcomes[1]] },
    { ...receipt, outcomes: [outcomes[0], { ...outcomes[1], exposed: true }] },
  ]) {
    response = invalid;
    await assert.rejects(run(), /receipt mismatch|one outcome|Missing cohort|Ineligible/);
  }
  response = { ...receipt, outcomes: [...outcomes].reverse() };
  const result = await run();
  assert.equal(result.observedDifference, 1);
  assert.equal(result.holdout.exposed, 0);
  assert.equal(result.activationAllowed, false);

  const failed = { target, read: async () => { throw new Error("private provider diagnostic"); } };
  await assert.rejects(readCohortMatchReport(app.deps, [failed], target, roster), { message: "Cohort measurement lookup failed" });

  const lost = { target, read: async () => {
    const removed = await app.call("DELETE", "/admin/v1/workspaces/" + slug + "/cdp/audience-syncs/" + target.syncId, { admin: true });
    assert.equal(removed.status, 200);
    return response;
  } };
  await assert.rejects(readCohortMatchReport(app.deps, [lost], target, roster), /scope mismatch/);
});
