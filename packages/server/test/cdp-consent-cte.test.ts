import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH, PostgresWarehouseDriver } from "@archwayai/connections-cdp";
import type { AudienceIR } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { materializeWorkspaceCdp } from "../src/cdp/materializer.ts";
import { createTestApp, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

interface PlanNode {
  "Relation Name"?: string;
  "Actual Loops"?: number;
  Plans?: PlanNode[];
}

function maxLoopsOnRelation(node: PlanNode, relation: string): number {
  let max = node["Relation Name"] === relation ? (node["Actual Loops"] ?? 0) : 0;
  for (const child of node.Plans ?? []) {
    max = Math.max(max, maxLoopsOnRelation(child, relation));
  }
  return max;
}

describe("CDP set-based consent reconciliation CTE (Live Postgres 18)", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  const asOf = "2026-12-15T12:00:00.000Z";
  const clock = new Date(asOf);

  before(async () => {
    t = await createTestApp({
      adapters: { fake_analytics: fakeAdapter("fake_analytics", "analytics") },
      now: () => clock,
      cdpEnabled: true,
    });
    w = await seedWorkspace(t, {
      slug: "consent-cte-ws",
      shop: "consent-cte.example.com",
      scope: "analytics",
      destinations: [{ type: "fake_analytics", name: "cohort_dest" }],
    });
  });

  after(async () => {
    await t.drop();
  });

  it("matches legacy correlated semantics across all identity types, re-grants, ties, multi-identity withdrawals, live_withdrawals, missing consent, suppression, split grants, and tombstones", async () => {
    const ws = w.workspaceId;
    const pool = (t.deps.db as unknown as {
      $client: { query: <T>(text: string, values?: readonly unknown[]) => Promise<{ rows: T[] }> };
    }).$client;

    const addProfile = async (opts: { suppressedAt?: string | null } = {}) => {
      const pid = randomUUID();
      await t.deps.db.execute(sql`
        INSERT INTO cdp_profiles (workspace_id, profile_id, suppressed_at)
        VALUES (${ws}::uuid, ${pid}::uuid, ${opts.suppressedAt ?? null}::timestamptz)
      `);
      return pid;
    };

    const addIdentity = async (pid: string, idType: string, norm: string, prio = 20) => {
      await t.deps.db.execute(sql`
        INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority)
        VALUES (${ws}::uuid, ${idType}, ${norm}, ${pid}::uuid, ${prio})
      `);
    };

    // These grants are the ones a web cookie withdrawal ends, so they carry the cookie source. An explicit unsubscribe is a plain row.
    // A grant with any other source stands through a withdrawal on a messaging channel; cdp-campaigns-parity covers that rule.
    const addConsent = async (pid: string, channel: string, purpose: string, status: string, effectiveAt: string) => {
      const cid = randomUUID();
      const source = status === "subscribed" ? "v1_consent" : "test";
      await t.deps.db.execute(sql`
        INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
        VALUES (${cid}::uuid, ${ws}::uuid, ${pid}::uuid, ${channel}, ${purpose}, ${status}, ${source}, ${effectiveAt}::timestamptz)
      `);
      return cid;
    };

    const addWithdrawal = async (personKey: string, scope: string, effectiveAt: string, liveWithdrawals: unknown[] = []) => {
      await t.deps.db.execute(sql`
        INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at, live_withdrawals)
        VALUES (${ws}::uuid, ${personKey}, ${scope}, ${effectiveAt}::timestamptz, ${JSON.stringify(liveWithdrawals)}::jsonb)
      `);
    };

    const cleanId = await addProfile();
    await addConsent(cleanId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(cleanId, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");

    const directUidWithdrawnId = await addProfile();
    await addConsent(directUidWithdrawnId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(directUidWithdrawnId, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");
    await addWithdrawal(`uid:${directUidWithdrawnId}`, "denied", "2026-12-11T10:00:00Z");

    const emailWithdrawnId = await addProfile();
    const emHash = sha256("em-withdrawn@example.com");
    await addIdentity(emailWithdrawnId, "email_hash", emHash, 20);
    await addConsent(emailWithdrawnId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(emailWithdrawnId, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");
    await addWithdrawal(`em:${emHash}`, "denied", "2026-12-11T10:00:00Z");

    const phoneWithdrawnId = await addProfile();
    const phHash = sha256("+15551230001");
    await addIdentity(phoneWithdrawnId, "phone_hash", phHash, 30);
    await addConsent(phoneWithdrawnId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(phoneWithdrawnId, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");
    await addWithdrawal(`ph:${phHash}`, "unknown", "2026-12-11T10:00:00Z");

    const iidWithdrawnId = await addProfile();
    await addIdentity(iidWithdrawnId, "instance_id", "cid_withdrawn_1", 40);
    await addConsent(iidWithdrawnId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(iidWithdrawnId, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");
    await addWithdrawal("iid:cid_withdrawn_1", "denied", "2026-12-11T10:00:00Z");

    const custWithdrawnId = await addProfile();
    await addIdentity(custWithdrawnId, "customer_id", "cust_withdrawn_1", 10);
    await addConsent(custWithdrawnId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(custWithdrawnId, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");
    await addWithdrawal("uid:cust_withdrawn_1", "denied", "2026-12-11T10:00:00Z");

    const extWithdrawnId = await addProfile();
    await addIdentity(extWithdrawnId, "external_id", "ext_withdrawn_1", 15);
    await addConsent(extWithdrawnId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(extWithdrawnId, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");
    await addWithdrawal("uid:ext_withdrawn_1", "denied", "2026-12-11T10:00:00Z");

    const regrantedId = await addProfile();
    const regrantHash = sha256("regrant@example.com");
    await addIdentity(regrantedId, "email_hash", regrantHash, 20);
    await addConsent(regrantedId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(regrantedId, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");
    await addWithdrawal(`em:${regrantHash}`, "denied", "2026-12-11T10:00:00Z");
    await addConsent(regrantedId, "email", "marketing", "subscribed", "2026-12-12T10:00:00Z");
    await addConsent(regrantedId, "analytics", "analytics", "subscribed", "2026-12-12T10:00:00Z");

    const tieId = await addProfile();
    await addConsent(tieId, "email", "marketing", "subscribed", "2026-12-11T10:00:00Z");
    await addConsent(tieId, "analytics", "analytics", "subscribed", "2026-12-11T10:00:00Z");
    await addWithdrawal(`uid:${tieId}`, "denied", "2026-12-11T10:00:00Z");

    const analyticsDowngradeId = await addProfile();
    await addIdentity(analyticsDowngradeId, "instance_id", "cid_an_only", 40);
    await addConsent(analyticsDowngradeId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(analyticsDowngradeId, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");
    await addWithdrawal("iid:cid_an_only", "analytics", "2026-12-11T10:00:00Z");

    const multiIdStillBlocked = await addProfile();
    const multiHash1 = sha256("multi1@example.com");
    await addIdentity(multiIdStillBlocked, "email_hash", multiHash1, 20);
    await addIdentity(multiIdStillBlocked, "instance_id", "cid_multi_1", 40);
    await addIdentity(multiIdStillBlocked, "customer_id", "cust_multi_1", 10);
    await addWithdrawal(`em:${multiHash1}`, "denied", "2026-12-09T10:00:00Z");
    await addConsent(multiIdStillBlocked, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(multiIdStillBlocked, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");
    await addWithdrawal("iid:cid_multi_1", "denied", "2026-12-11T10:00:00Z");

    const multiIdRegranted = await addProfile();
    const multiHash2 = sha256("multi2@example.com");
    await addIdentity(multiIdRegranted, "email_hash", multiHash2, 20);
    await addIdentity(multiIdRegranted, "instance_id", "cid_multi_2", 40);
    await addWithdrawal(`em:${multiHash2}`, "denied", "2026-12-09T10:00:00Z");
    await addWithdrawal("iid:cid_multi_2", "analytics", "2026-12-11T10:00:00Z");
    await addConsent(multiIdRegranted, "email", "marketing", "subscribed", "2026-12-12T10:00:00Z");
    await addConsent(multiIdRegranted, "analytics", "analytics", "subscribed", "2026-12-12T10:00:00Z");

    const liveHistId = await addProfile();
    await addConsent(liveHistId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(liveHistId, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");
    await addWithdrawal(`uid:${liveHistId}`, "denied", "2026-12-11T10:00:00Z", [
      { scope: "denied", effective_at: "2026-12-09T10:00:00Z" },
      { scope: "analytics", effective_at: "2026-12-11T10:00:00Z" },
    ]);

    const futureWithdrawalId = await addProfile();
    await addConsent(futureWithdrawalId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(futureWithdrawalId, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");
    await addWithdrawal(`uid:${futureWithdrawalId}`, "denied", "2026-12-16T10:00:00Z");

    const missingConsentId = await addProfile();
    const unsubLedgerId = await addProfile();
    await addConsent(unsubLedgerId, "email", "marketing", "subscribed", "2026-12-09T10:00:00Z");
    await addConsent(unsubLedgerId, "email", "marketing", "unsubscribed", "2026-12-10T10:00:00Z");

    const suppressedId = await addProfile({ suppressedAt: "2026-12-10T12:00:00Z" });
    await addConsent(suppressedId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await addConsent(suppressedId, "analytics", "analytics", "subscribed", "2026-12-10T10:00:00Z");

    const splitInvalidatedId = await addProfile();
    const splitConsentId = await addConsent(splitInvalidatedId, "email", "marketing", "subscribed", "2026-12-10T10:00:00Z");
    await t.deps.db.execute(sql`
      INSERT INTO cdp_split_grants (consent_id, audit_id) VALUES (${splitConsentId}::uuid, ${randomUUID()}::uuid)
    `);

    const erasedEmail = "erased-cte@example.com";
    const erasedCreate = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, {
      admin: true,
      body: {
        customer_id: "cust_erased_cte",
        email: erasedEmail,
        consent: [
          { channel: "email", purpose: "marketing", status: "subscribed", effective_at: "2026-12-10T10:00:00Z" },
          { channel: "analytics", purpose: "analytics", status: "subscribed", effective_at: "2026-12-10T10:00:00Z" },
        ],
      },
    });
    assert.equal(erasedCreate.status, 201, erasedCreate.text);
    const erasedProfileId = erasedCreate.json.profile_id as string;
    const eraseRes = await t.call("POST", `/admin/v1/workspaces/${w.slug}/erasures`, {
      admin: true,
      body: { email: erasedEmail, reason: "cte_tombstone_test" },
    });
    assert.equal(eraseRes.status, 200, eraseRes.text);

    const expectedEmailSubscribed = [cleanId, regrantedId, multiIdRegranted, futureWithdrawalId].sort();
    const expectedAnalyticsSubscribed = [
      cleanId,
      regrantedId,
      tieId,
      analyticsDowngradeId,
      multiIdRegranted,
      liveHistId,
      futureWithdrawalId,
    ].sort();

    const driver = new PostgresWarehouseDriver();
    const emailIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" },
    };
    const analyticsIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: { kind: "consent", channel: "analytics", purpose: "analytics", status: "subscribed" },
    };
    const channelOnlyIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: { kind: "consent", channel: "email", status: "subscribed" },
    };
    const dualConsentIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "group",
        op: "and",
        children: [
          { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" },
          { kind: "consent", channel: "analytics", purpose: "analytics", status: "subscribed" },
        ],
      },
    };
    const negatedEmailIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "group",
        op: "and",
        negated: true,
        children: [{ kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" }],
      },
    };

    const runCompiled = async (ir: AudienceIR) => {
      const compiled = driver.compileAudience(ir, DEFAULT_COMMERCE_SCHEMA_GRAPH, {
        context: "internal_personalization",
        nowIso: asOf,
        reconcileConsentWithdrawals: true,
      });
      const res = await pool.query<{ profile_id: string }>(compiled.sql, [...compiled.params]);
      return res.rows.map((r) => String(r.profile_id)).sort();
    };

    const emailMatched = await runCompiled(emailIr);
    const analyticsMatched = await runCompiled(analyticsIr);
    const channelOnlyMatched = await runCompiled(channelOnlyIr);
    const dualMatched = await runCompiled(dualConsentIr);
    const negatedMatched = await runCompiled(negatedEmailIr);

    assert.deepEqual(emailMatched, expectedEmailSubscribed);
    assert.deepEqual(analyticsMatched, expectedAnalyticsSubscribed);
    assert.deepEqual(channelOnlyMatched, expectedEmailSubscribed);
    assert.deepEqual(dualMatched, expectedEmailSubscribed);
    assert.equal(negatedMatched.includes(cleanId), false);
    assert.equal(negatedMatched.includes(directUidWithdrawnId), true);
    assert.equal(negatedMatched.includes(missingConsentId), true);
    assert.equal(negatedMatched.includes(suppressedId), false, "suppressed profiles remain excluded even under negated consent");
    assert.equal(negatedMatched.includes(erasedProfileId), false, "erased profiles remain excluded");

    const legacyEmailRows = await pool.query<{ profile_id: string }>(
      `SELECT p.profile_id FROM cdp_profiles p
       WHERE p.workspace_id = $1::uuid AND p.suppressed_at IS NULL
         AND EXISTS (
           SELECT 1 FROM (
             SELECT DISTINCT ON (channel, purpose) channel, purpose, status, effective_at
             FROM cdp_effective_consent c
             WHERE c.workspace_id = p.workspace_id AND c.profile_id = p.profile_id
               AND c.channel = 'email' AND c.purpose = 'marketing' AND c.effective_at <= $2::timestamptz
             ORDER BY channel, purpose, effective_at DESC
           ) latest
           WHERE latest.status = 'subscribed'
             AND NOT EXISTS (
               SELECT 1 FROM consent_withdrawal_times cw
               WHERE cw.workspace_id = p.workspace_id AND cw.effective_at <= $2::timestamptz
                 AND cw.effective_at >= latest.effective_at AND cw.scope IN ('denied', 'unknown', 'analytics')
                 AND (cw.person_key = 'uid:' || lower(p.profile_id::text) OR EXISTS (
                   SELECT 1 FROM cdp_identities ci
                   WHERE ci.workspace_id = p.workspace_id AND ci.profile_id = p.profile_id
                     AND cw.person_key = CASE ci.id_type
                       WHEN 'email_hash' THEN 'em:' || ci.id_value_norm
                       WHEN 'phone_hash' THEN 'ph:' || ci.id_value_norm
                       WHEN 'instance_id' THEN 'iid:' || ci.id_value_norm
                       ELSE 'uid:' || ci.id_value_norm
                     END
                 ))
             )
         )
       ORDER BY p.profile_id ASC`,
      [ws, asOf],
    );
    assert.deepEqual(emailMatched, legacyEmailRows.rows.map((r) => String(r.profile_id)));

    const resolveEmail = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/resolve`, {
      admin: true,
      body: { ir: emailIr },
    });
    assert.equal(resolveEmail.status, 200, resolveEmail.text);
    assert.deepEqual(resolveEmail.json.profile_ids, expectedEmailSubscribed);

    const resolveAnalytics = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/resolve`, {
      admin: true,
      body: { ir: analyticsIr },
    });
    assert.equal(resolveAnalytics.status, 200, resolveAnalytics.text);
    assert.deepEqual(resolveAnalytics.json.profile_ids, expectedAnalyticsSubscribed);

    const createEmailAud = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences`, {
      admin: true,
      body: { name: "email_mkt_cte", ir: emailIr },
    });
    assert.equal(createEmailAud.status, 201, createEmailAud.text);
    const emailAudId = createEmailAud.json.audience_id as string;

    const createAnalyticsAud = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences`, {
      admin: true,
      body: { name: "analytics_cte", ir: analyticsIr },
    });
    assert.equal(createAnalyticsAud.status, 201, createAnalyticsAud.text);
    const analyticsAudId = createAnalyticsAud.json.audience_id as string;

    const mat = await materializeWorkspaceCdp(t.deps, ws, { emitCohortEvents: true });
    assert.equal(mat.audiences_evaluated, 2);

    const cohortEvents = await pool.query<{ profile_id: string; consent_scope: string; audience_id: string }>(
      `SELECT payload -> 'identity' ->> 'user_id' AS profile_id,
              consent_scope,
              payload -> 'properties' ->> 'audience_id' AS audience_id
       FROM events
       WHERE workspace_id = $1::uuid AND event_name = 'audience_entered'`,
      [ws],
    );
    const analyticsScopeByProfile = new Map(
      cohortEvents.rows
        .filter((r) => r.audience_id === analyticsAudId)
        .map((r) => [String(r.profile_id), String(r.consent_scope)]),
    );
    assert.deepEqual([...analyticsScopeByProfile.keys()].sort(), expectedAnalyticsSubscribed);
    for (const pid of expectedEmailSubscribed) {
      assert.equal(analyticsScopeByProfile.get(pid), "marketing", `expected marketing scope for ${pid}`);
    }
    for (const pid of [tieId, analyticsDowngradeId, liveHistId]) {
      assert.equal(analyticsScopeByProfile.get(pid), "analytics", `expected analytics-only scope for ${pid}`);
    }

    const profStates = await pool.query<{
      profile_id: string;
      email_sub_trait: boolean;
      in_email_aud: boolean;
      in_analytics_aud: boolean;
    }>(
      `SELECT profile_id,
              coalesce((traits_cache ->> 'email_subscribed')::boolean, false) AS email_sub_trait,
              coalesce((audiences_cache ->> $2)::boolean, false) AS in_email_aud,
              coalesce((audiences_cache ->> $3)::boolean, false) AS in_analytics_aud
       FROM cdp_profiles WHERE workspace_id = $1::uuid`,
      [ws, emailAudId, analyticsAudId],
    );
    const matEmailTraitIds = profStates.rows.filter((r) => r.email_sub_trait).map((r) => String(r.profile_id)).sort();
    const matEmailAudIds = profStates.rows.filter((r) => r.in_email_aud).map((r) => String(r.profile_id)).sort();
    const matAnalyticsAudIds = profStates.rows.filter((r) => r.in_analytics_aud).map((r) => String(r.profile_id)).sort();

    assert.deepEqual(matEmailTraitIds, expectedEmailSubscribed, "materializer traits_cache.email_subscribed must equal compileAudience");
    assert.deepEqual(matEmailAudIds, expectedEmailSubscribed, "materializer email audience cache must equal compileAudience");
    assert.deepEqual(matAnalyticsAudIds, expectedAnalyticsSubscribed, "materializer analytics audience cache must equal compileAudience");

    const expRegranted = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/${emailAudId}/explain`, {
      admin: true,
      body: { profile_id: regrantedId },
    });
    assert.equal(expRegranted.status, 200, expRegranted.text);
    assert.equal(expRegranted.json.matched, true);

    const expMultiBlocked = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/${emailAudId}/explain`, {
      admin: true,
      body: { profile_id: multiIdStillBlocked },
    });
    assert.equal(expMultiBlocked.status, 200, expMultiBlocked.text);
    assert.equal(expMultiBlocked.json.matched, false);

    const expErased = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/audiences/${emailAudId}/explain`, {
      admin: true,
      body: { profile_id: erasedProfileId },
    });
    assert.equal(expErased.status, 200, expErased.text);
    assert.equal(expErased.json.matched, false);
    assert.equal(expErased.json.reason, "profile_erased");
  });

  it("executes consent audience queries with a single set-based scan of consent_withdrawals and zero LLVM JIT", async () => {
    const w2 = await seedWorkspace(t, { slug: "consent-plan-ws", shop: "consent-plan.example.com", scope: "analytics" });
    const ws = w2.workspaceId;
    const pool = (t.deps.db as unknown as {
      $client: { query: <T>(text: string, values?: readonly unknown[]) => Promise<{ rows: T[] }> };
    }).$client;

    const pids = Array.from({ length: 500 }, () => randomUUID());
    await pool.query(
      `INSERT INTO cdp_profiles (workspace_id, profile_id)
       SELECT $1::uuid, pid FROM unnest($2::uuid[]) AS pid`,
      [ws, pids],
    );
    await pool.query(
      `INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority)
       SELECT $1::uuid, 'email_hash', encode(sha256(convert_to(pid::text, 'UTF8')), 'hex'), pid, 20 FROM unnest($2::uuid[]) AS pid
       UNION ALL
       SELECT $1::uuid, 'instance_id', 'cid_' || pid::text, pid, 40 FROM unnest($2::uuid[]) AS pid`,
      [ws, pids],
    );
    await pool.query(
      `INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
       SELECT uuidv7(), $1::uuid, pid, 'email', 'marketing', 'subscribed', 'v1_consent', '2026-12-10T10:00:00Z'::timestamptz
       FROM unnest($2::uuid[]) AS pid`,
      [ws, pids],
    );
    await pool.query(
      `INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at)
       SELECT $1::uuid, 'iid:cid_' || pid::text, 'denied', '2026-12-11T10:00:00Z'::timestamptz
       FROM unnest($2::uuid[]) AS pid`,
      [ws, pids.slice(0, 50)],
    );
    await pool.query("ANALYZE cdp_profiles, cdp_identities, cdp_consent_ledger, consent_withdrawals");

    const compiled = new PostgresWarehouseDriver().compileAudience(
      {
        version: "audience-ir/1",
        workspaceId: ws,
        parentModel: "customers",
        root: { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" },
      },
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      { context: "internal_personalization", nowIso: asOf, reconcileConsentWithdrawals: true },
    );

    const exp = await pool.query<{ "QUERY PLAN": Array<{ Plan: PlanNode; JIT?: { Functions?: number } }> }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${compiled.sql}`,
      [...compiled.params],
    );
    const top = exp.rows[0]!["QUERY PLAN"][0]!;
    const maxWithdrawalLoops = maxLoopsOnRelation(top.Plan, "consent_withdrawals");
    assert.ok(maxWithdrawalLoops <= 1, `expected <= 1 scan loop on consent_withdrawals, got ${maxWithdrawalLoops}`);
    assert.equal(top.JIT?.Functions ?? 0, 0, "expected 0 LLVM JIT functions on set-based consent CTE");

    const matched = await pool.query<{ profile_id: string }>(compiled.sql, [...compiled.params]);
    assert.equal(matched.rows.length, 450);
  });
});
