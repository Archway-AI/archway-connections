import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { recordCdpConsentWithdrawal } from "../src/cdp/bridge.ts";
import { upsertProfile } from "../src/cdp/profile-upsert.ts";
import { issueErasureCertificate, retryCertificateFanout } from "../src/compliance/erasure-certificate.ts";
import { runWithWorkspaceScope } from "../src/db/client.ts";
import { destinations } from "../src/db/schema.ts";
import { inTransaction } from "../src/deps.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { replayRange } from "../src/replay.ts";
import { countPoolSql, createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
const clock = new Date("2026-12-20T12:00:00Z");

before(async () => {
  t = await createTestApp({
    cdpEnabled: true,
    adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") },
    now: () => clock,
  });
});

after(async () => {
  await t.drop();
});

describe("Wave 6.4 non-journey N+1 batching under PG18 + FORCE RLS", () => {
  it("replayRange runs constant O(1) data SQL for Q(2) vs Q(20), supports disabled destinations, and handles cross-source duplicate event_ids", async () => {
    const counts: number[] = [];
    for (const n of [2, 20] as const) {
      const w = await seedWorkspace(t, {
        slug: `w64-replay-${n}`,
        scope: "marketing",
        destinations: [{ type: "fake_marketing", name: "ads", enabled: false }],
      });
      for (let i = 0; i < n; i++) {
        const r = await t.call("POST", "/v1/track", {
          key: w.writeKey,
          body: evt({
            event_id: `w64_rep_${String(n).padStart(2, "0")}_${String(i).padStart(3, "0")}`,
            occurred_at: "2026-12-20T11:00:00Z",
            identity: { user_id: `u_${i}` },
          }),
        });
        assert.equal(r.status, 202, r.text);
      }
      await t.db.$client.query("DELETE FROM deliveries WHERE workspace_id = $1::uuid", [w.workspaceId]);
      const [dest] = await t.db.select().from(destinations).where(eq(destinations.id, w.dests.ads!));
      assert.ok(dest);
      assert.equal(dest.enabled, false);

      const counter = countPoolSql(t.deps.db.$client);
      try {
        counter.reset();
        const res = await replayRange(t.deps, dest, {
          from: new Date("2026-01-01T00:00:00Z"),
          to: new Date("2027-01-01T00:00:00Z"),
          mode: "failed",
        });
        assert.equal(res.examined, n);
        assert.equal(res.requeued, n);
        counts.push(counter.dataCount);
      } finally {
        counter.restore();
      }
    }
    assert.equal(counts[0], counts[1], `expected Q(2) === Q(20), got ${counts.join(" vs ")}`);

    // Cross-source duplicate event_id partitions into conflict-free waves and preserves sequential semantics.
    const wDup = await seedWorkspace(t, {
      slug: "w64-replay-dup",
      scope: "marketing",
      destinations: [{ type: "fake_marketing", name: "ads" }],
    });
    const src2 = await t.call("POST", `/admin/v1/workspaces/${wDup.slug}/sources`, {
      admin: true,
      body: { kind: "http", name: "web-2", default_consent_scope: "marketing" },
    });
    assert.equal(src2.status, 201, src2.text);
    const sharedEventId = "w64_shared_evt_0001";
    assert.equal(
      (await t.call("POST", "/v1/track", { key: wDup.writeKey, body: evt({ event_id: sharedEventId, occurred_at: "2026-12-20T11:00:00Z" }) })).status,
      202,
    );
    assert.equal(
      (await t.call("POST", "/v1/track", { key: src2.json.write_key as string, body: evt({ event_id: sharedEventId, occurred_at: "2026-12-20T11:00:00Z" }) })).status,
      202,
    );
    await t.db.$client.query("DELETE FROM deliveries WHERE workspace_id = $1::uuid", [wDup.workspaceId]);
    const [dupDest] = await t.db.select().from(destinations).where(eq(destinations.id, wDup.dests.ads!));
    const dupRes = await replayRange(t.deps, dupDest!, {
      from: new Date("2026-01-01T00:00:00Z"),
      to: new Date("2027-01-01T00:00:00Z"),
      mode: "failed",
    });
    assert.equal(dupRes.examined, 2);
    assert.equal(dupRes.requeued, 1);
    assert.equal(dupRes.left_alone, 1);
  });

  it("issueErasureCertificate and retryCertificateFanout run constant O(1) data SQL for Q(2) vs Q(20) and protect completed targets", async () => {
    const issueCounts: number[] = [];
    const retryCounts: number[] = [];

    for (const n of [2, 20] as const) {
      const w = await seedWorkspace(t, { slug: `w64-cert-${n}`, scope: "marketing" });
      const erasure = await erasePerson(t.deps, w.workspaceId, { email: `cert${n}@example.test` }, `ref-${n}`);
      const targets = Array.from({ length: n }, (_, i) => ({ kind: "webhook" as const, ref: `wh-${i}` }));

      const c1 = countPoolSql(t.deps.db.$client);
      let certId: string;
      try {
        c1.reset();
        const issued = await issueErasureCertificate(t.deps, w.workspaceId, erasure.receipt_id, {
          fanout: async (req) =>
            targets.map((tg, idx) => ({
              kind: tg.kind,
              ref: tg.ref,
              status: idx === 0 ? ("completed" as const) : ("failed" as const),
              idempotencyKey: `${req.certificateId}:${tg.kind}:${tg.ref}`,
              httpStatus: idx === 0 ? 200 : null,
              error: idx === 0 ? null : "timeout",
            })),
        });
        assert.equal(issued.kind, "issued");
        certId = issued.certificate.payload.certificate_id;
        issueCounts.push(c1.dataCount);
      } finally {
        c1.restore();
      }

      const c2 = countPoolSql(t.deps.db.$client);
      try {
        c2.reset();
        const retried = await retryCertificateFanout(t.deps, w.workspaceId, certId, {
          hasSubject: true,
          targets: [...targets, { kind: "webhook", ref: "wh-new" }, { kind: "webhook", ref: "wh-new" }],
          fanout: async (req, skip) => {
            assert.equal(skip.has("webhook:wh-0"), true, "already completed target must be skipped");
            return [...targets, { kind: "webhook" as const, ref: "wh-new" }]
              .filter((tg) => !skip.has(`${tg.kind}:${tg.ref}`))
              .map((tg) => ({
                kind: tg.kind,
                ref: tg.ref,
                status: "completed" as const,
                idempotencyKey: `${req.certificateId}:${tg.kind}:${tg.ref}`,
                httpStatus: 200,
                error: null,
              }));
          },
        });
        assert.equal(retried.kind, "retried");
        assert.equal(retried.retried_count, n); // (n - 1) failed + 1 new target
        assert.equal(retried.fanout.filter((f) => f.status === "completed").length, n + 1);
        retryCounts.push(c2.dataCount);
      } finally {
        c2.restore();
      }
    }

    assert.equal(issueCounts[0], issueCounts[1], `issue Q(2) === Q(20), got ${issueCounts.join(" vs ")}`);
    assert.equal(retryCounts[0], retryCounts[1], `retry Q(2) === Q(20), got ${retryCounts.join(" vs ")}`);

    // P1-1: retryCertificateFanout preserves terminal 'completed'/'accepted' against later duplicate 'failed' outcomes,
    // while upgrading 'failed' -> 'completed' identically to sequential SQL conflict semantics.
    const wTerm = await seedWorkspace(t, { slug: "w64-cert-terminal-dup", scope: "marketing" });
    const termErasure = await erasePerson(t.deps, wTerm.workspaceId, { email: "term@example.test" }, "ref-term");
    const termIssued = await issueErasureCertificate(t.deps, wTerm.workspaceId, termErasure.receipt_id, {
      fanout: async (req) => [
        { kind: "webhook", ref: "wh-completed-first", status: "failed", idempotencyKey: `${req.certificateId}:webhook:wh-completed-first`, httpStatus: 503, error: "err" },
        { kind: "webhook", ref: "wh-accepted-first", status: "failed", idempotencyKey: `${req.certificateId}:webhook:wh-accepted-first`, httpStatus: 503, error: "err" },
        { kind: "webhook", ref: "wh-failed-first", status: "failed", idempotencyKey: `${req.certificateId}:webhook:wh-failed-first`, httpStatus: 503, error: "err" },
      ],
    });
    assert.equal(termIssued.kind, "issued");
    const termCertId = termIssued.certificate.payload.certificate_id;
    const termRetried = await retryCertificateFanout(t.deps, wTerm.workspaceId, termCertId, {
      hasSubject: true,
      fanout: async (req) => [
        { kind: "webhook", ref: "wh-completed-first", status: "completed", idempotencyKey: `${req.certificateId}:webhook:wh-completed-first`, httpStatus: 200, error: null },
        { kind: "webhook", ref: "wh-completed-first", status: "failed", idempotencyKey: `${req.certificateId}:webhook:wh-completed-first`, httpStatus: 500, error: "late_failure" },
        { kind: "webhook", ref: "wh-accepted-first", status: "accepted", idempotencyKey: `${req.certificateId}:webhook:wh-accepted-first`, httpStatus: 202, error: null },
        { kind: "webhook", ref: "wh-accepted-first", status: "failed", idempotencyKey: `${req.certificateId}:webhook:wh-accepted-first`, httpStatus: 500, error: "late_failure" },
        { kind: "webhook", ref: "wh-failed-first", status: "failed", idempotencyKey: `${req.certificateId}:webhook:wh-failed-first`, httpStatus: 502, error: "retry_fail" },
        { kind: "webhook", ref: "wh-failed-first", status: "completed", idempotencyKey: `${req.certificateId}:webhook:wh-failed-first`, httpStatus: 200, error: null },
      ],
    });
    assert.equal(termRetried.kind, "retried");
    const byRef = new Map(termRetried.fanout.map((f) => [f.target_ref, f.status]));
    assert.equal(byRef.get("wh-completed-first"), "completed", "completed must not be overwritten by later failed duplicate");
    assert.equal(byRef.get("wh-accepted-first"), "accepted", "accepted must not be overwritten by later failed duplicate");
    assert.equal(byRef.get("wh-failed-first"), "completed", "failed must still upgrade to later completed duplicate");

    // P1-1: issueErasureCertificate rejects duplicate fanout outcomes and rolls back the entire transaction.
    const wDupCert = await seedWorkspace(t, { slug: "w64-cert-issue-dup", scope: "marketing" });
    const dupErasure = await erasePerson(t.deps, wDupCert.workspaceId, { email: "dupcert@example.test" }, "ref-dup");
    await assert.rejects(
      () =>
        issueErasureCertificate(t.deps, wDupCert.workspaceId, dupErasure.receipt_id, {
          fanout: async (req) => [
            { kind: "webhook", ref: "wh-dup", status: "completed", idempotencyKey: `${req.certificateId}:webhook:wh-dup`, httpStatus: 200, error: null },
            { kind: "webhook", ref: "wh-dup", status: "failed", idempotencyKey: `${req.certificateId}:webhook:wh-dup`, httpStatus: 500, error: "dup" },
          ],
        }),
      /Duplicate erasure fan-out outcome/,
    );
    const certRows = await t.db.$client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM compliance_erasure_certificates WHERE workspace_id = $1::uuid",
      [wDupCert.workspaceId],
    );
    const fanoutRows = await t.db.$client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM compliance_erasure_fanout WHERE workspace_id = $1::uuid",
      [wDupCert.workspaceId],
    );
    assert.equal(certRows.rows[0]!.n, 0, "duplicate issuance must roll back certificate insert");
    assert.equal(fanoutRows.rows[0]!.n, 0, "duplicate issuance must roll back fanout insert");
  });

  it("recordCdpConsentWithdrawal runs constant O(1) data SQL for Q(2) vs Q(20) and skips tombstoned profiles", async () => {
    const counts: number[] = [];
    for (const n of [2, 20] as const) {
      const w = await seedWorkspace(t, { slug: `w64-cw-${n}`, scope: "marketing" });
      const keys: string[] = [];
      for (let i = 0; i < n; i++) {
        const pid = randomUUID();
        const uid = `cw_u_${n}_${i}`;
        keys.push(`uid:${uid}`);
        await t.db.$client.query("INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1::uuid, $2::uuid)", [w.workspaceId, pid]);
        await t.db.$client.query(
          "INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority) VALUES ($1::uuid, 'customer_id', $2, $3::uuid, 10)",
          [w.workspaceId, uid, pid],
        );
      }

      const counter = countPoolSql(t.deps.db.$client);
      try {
        counter.reset();
        await runWithWorkspaceScope(w.workspaceId, () =>
          inTransaction(t.deps, (tx) =>
            recordCdpConsentWithdrawal(tx, {
              workspaceId: w.workspaceId,
              eventId: `w64_cw_evt_${n}`,
              scope: "denied",
              personKeys: keys,
              occurredAt: clock,
              receivedAt: clock,
            }),
          ),
        );
        counts.push(counter.dataCount);
      } finally {
        counter.restore();
      }

      const ledger = await t.db.$client.query<{ n: number }>(
        "SELECT count(DISTINCT profile_id)::int AS n FROM cdp_consent_ledger WHERE workspace_id = $1::uuid",
        [w.workspaceId],
      );
      assert.equal(ledger.rows[0]!.n, n);
    }
    assert.equal(counts[0], counts[1], `expected Q(2) === Q(20), got ${counts.join(" vs ")}`);

    // Tombstoned profile must not receive consent rows while live profiles in the same batch do.
    const wT = await seedWorkspace(t, { slug: "w64-cw-tomb", scope: "marketing" });
    const livePid = randomUUID();
    const deadPid = randomUUID();
    await t.db.$client.query("INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1::uuid, $2::uuid), ($1::uuid, $3::uuid)", [wT.workspaceId, livePid, deadPid]);
    await t.db.$client.query(
      "INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority) VALUES ($1::uuid, 'customer_id', 'live_u', $2::uuid, 10), ($1::uuid, 'customer_id', 'dead_u', $3::uuid, 10)",
      [wT.workspaceId, livePid, deadPid],
    );
    await erasePerson(t.deps, wT.workspaceId, { user_id: deadPid });
    // Re-seed identity row pointing to the tombstoned profile UUID to verify profile-level tombstone filtering.
    await t.db.$client.query("INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING", [wT.workspaceId, deadPid]);
    await t.db.$client.query(
      "INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority) VALUES ($1::uuid, 'customer_id', 'dead_alias', $2::uuid, 10)",
      [wT.workspaceId, deadPid],
    );
    await runWithWorkspaceScope(wT.workspaceId, () =>
      inTransaction(t.deps, (tx) =>
        recordCdpConsentWithdrawal(tx, {
          workspaceId: wT.workspaceId,
          eventId: "w64_cw_tomb_evt",
          scope: "denied",
          personKeys: ["uid:live_u", "uid:dead_alias"],
          occurredAt: clock,
          receivedAt: clock,
        }),
      ),
    );
    const written = await t.db.$client.query<{ profile_id: string }>(
      "SELECT DISTINCT profile_id FROM cdp_consent_ledger WHERE workspace_id = $1::uuid",
      [wT.workspaceId],
    );
    assert.deepEqual(written.rows.map((r) => r.profile_id), [livePid]);
  });

  it("upsertCatalog emitCatalogEvents runs constant O(1) data SQL for Q(2) vs Q(20)", async () => {
    const counts: number[] = [];
    for (const n of [2, 20] as const) {
      const w = await seedWorkspace(t, { slug: `w64-cat-${n}`, scope: "marketing" });
      const initial = Array.from({ length: n }, (_, i) => ({
        product_id: `p-${i}`,
        title: `Product ${i}`,
        variants: [{ variant_id: `v-${i}`, title: `Var ${i}`, price_minor: 2000, currency: "USD", inventory_qty: 0 }],
      }));
      const changed = Array.from({ length: n }, (_, i) => ({
        product_id: `p-${i}`,
        title: `Product ${i}`,
        variants: [{ variant_id: `v-${i}`, title: `Var ${i}`, price_minor: 1500, currency: "USD", inventory_qty: 10 }],
      }));
      assert.equal(
        (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/catalog/upsert`, { admin: true, body: { products: initial } })).status,
        200,
      );

      const counter = countPoolSql(t.deps.db.$client);
      try {
        counter.reset();
        const res = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/catalog/upsert`, {
          admin: true,
          body: { products: changed },
        });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.json.events.price_dropped, n);
        assert.equal(res.json.events.back_in_stock_ready, n);
        counts.push(counter.dataCount);
      } finally {
        counter.restore();
      }
    }
    assert.equal(counts[0], counts[1], `expected Q(2) === Q(20), got ${counts.join(" vs ")}`);
  });

  it("/v1/inbox/mark-all-read runs constant O(1) data SQL for Q(2) vs Q(20) and persists all events + cdp_events", async () => {
    const counts: number[] = [];
    for (const n of [2, 20] as const) {
      const w = await seedWorkspace(t, { slug: `w64-inbox-${n}`, scope: "marketing" });
      const pid = randomUUID();
      await t.db.$client.query("INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1::uuid, $2::uuid)", [w.workspaceId, pid]);
      await t.db.$client.query(
        "INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'analytics', 'analytics', 'subscribed', 'test', '{}'::jsonb, $4::timestamptz)",
        [randomUUID(), w.workspaceId, pid, clock.toISOString()],
      );
      for (let i = 0; i < n; i++) {
        await t.db.$client.query(
          "INSERT INTO in_app_messages (workspace_id, message_id, profile_id, feed_id, source_module, payload_json, delivery_status, created_at) VALUES ($1::uuid, $2::uuid, $3::uuid, 'default', 'campaigns', '{}'::jsonb, 'delivered', $4::timestamptz)",
          [w.workspaceId, randomUUID(), pid, clock.toISOString()],
        );
      }
      const tokenRes = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/customer-tokens`, {
        admin: true,
        body: { profile_id: pid },
      });
      assert.equal(tokenRes.status, 201, tokenRes.text);

      const counter = countPoolSql(t.deps.db.$client);
      try {
        counter.reset();
        const res = await t.call("POST", "/v1/inbox/mark-all-read", {
          headers: { authorization: `Bearer ${tokenRes.json.token as string}` },
          body: {},
        });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.json.updated, n);
        counts.push(counter.dataCount);
      } finally {
        counter.restore();
      }

      const evCount = await t.db.$client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM events WHERE workspace_id = $1::uuid AND event_name = 'message_opened'",
        [w.workspaceId],
      );
      const cdpEvCount = await t.db.$client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM cdp_events WHERE workspace_id = $1::uuid AND profile_id = $2::uuid AND event_name = 'message_opened'",
        [w.workspaceId, pid],
      );
      assert.equal(evCount.rows[0]!.n, n);
      assert.equal(cdpEvCount.rows[0]!.n, n);
    }
    assert.equal(counts[0], counts[1], `expected Q(2) === Q(20), got ${counts.join(" vs ")}`);
  });

  it("upsertProfile batches identities + endpoints in O(1) SQL and rolls back cleanly on OwnershipConflict", async () => {
    const counts: number[] = [];
    for (const variant of ["single", "full"] as const) {
      const w = await seedWorkspace(t, { slug: `w64-prof-${variant}`, scope: "marketing" });
      const pid = randomUUID();
      const input = variant === "single"
        ? { profile_id: pid, email: "one@example.test", attributes: {} }
        : {
          profile_id: pid,
          customer_id: "cust_1",
          external_id: "ext_1",
          email: "full@example.test",
          phone: "+14155550199",
          instance_id: "inst_1",
          attributes: {},
        };
      const counter = countPoolSql(t.deps.db.$client);
      try {
        counter.reset();
        const res = await runWithWorkspaceScope(w.workspaceId, () => upsertProfile(t.deps, w.workspaceId, input));
        assert.equal(res.status, 201);
        counts.push(counter.dataCount);
      } finally {
        counter.restore();
      }
    }
    assert.equal(counts[0], counts[1], `expected 1-identity+1-endpoint === 5-identities+2-endpoints SQL, got ${counts.join(" vs ")}`);

    // Ownership conflict on one identity inside a multi-identity batch rolls back the whole profile write.
    const wC = await seedWorkspace(t, { slug: "w64-prof-conflict", scope: "marketing" });
    const ownerPid = randomUUID();
    const attackerPid = randomUUID();
    const ok = await runWithWorkspaceScope(wC.workspaceId, () =>
      upsertProfile(t.deps, wC.workspaceId, { profile_id: ownerPid, customer_id: "taken_cust", attributes: {} }),
    );
    assert.equal(ok.status, 201);

    const conflict = await runWithWorkspaceScope(wC.workspaceId, () =>
      upsertProfile(t.deps, wC.workspaceId, {
        profile_id: attackerPid,
        customer_id: "taken_cust",
        external_id: "should_rollback_ext",
        email: "rollback@example.test",
        attributes: {},
      }),
    );
    assert.deepEqual(conflict, { status: 409, error: "identity_owned_by_another_profile" });

    const leaked = await t.db.$client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM cdp_profiles WHERE workspace_id = $1::uuid AND profile_id = $2::uuid",
      [wC.workspaceId, attackerPid],
    );
    assert.equal(leaked.rows[0]!.n, 0, "conflicting upsert must roll back cleanly");
  });
});
