import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { serve } from "@hono/node-server";
import { MissingCredentials } from "@archwayai/connections-sdk";
import type { CredentialSource } from "@archwayai/connections-sdk";
import { verifyWebhookSignature } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { verifyConsentAuditExport } from "../src/compliance/consent-audit.ts";
import type { ConsentAuditExport } from "../src/compliance/consent-audit.ts";
import { GENESIS_HASH, canonicalJson, sha256Hex, verifyCertificateChain, verifyErasureCertificate } from "../src/compliance/erasure-certificate.ts";
import type { ComplianceErasureCertificate } from "../src/compliance/erasure-certificate.ts";
import { mountComplianceRoutes } from "../src/compliance/routes.ts";
import type { ComplianceDeps } from "../src/compliance/routes.ts";
import { makeScrubber } from "../src/compliance/vendor-erasure.ts";
import type { FanoutTargetConfig } from "../src/compliance/vendor-erasure.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { SECRET_KEY, createTestDb } from "./helpers.ts";

const PEOPLE = [
  { email: "Ada.Lovelace@example.com", phone: "+1 415 555 0101", user_id: "cust_ada_0001" },
  { email: "grace.hopper@example.org", phone: "+44 20 7946 0958", user_id: "cust_grace_0002" },
  { email: "alan.turing@example.net", phone: "+1 212 555 0199", user_id: "cust_alan_0003" },
];
const SECRETS = { klaviyo: "pk_SECRET_klaviyo_7f3a91", hubspot: "pat-na1-SECRET-hub-55aa", webhook: "whsec_SECRET_wedge_0b1c" };
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** Every raw identifier of every person, in the forms a leak could take, and every credential. */
const NEEDLES = [
  ...PEOPLE.flatMap((p) => [p.email, p.email.toLowerCase(), p.phone, p.phone.replace(/\D/g, ""), p.user_id, sha(p.email.toLowerCase())]),
  "Ada", "Lovelace", "hopper", "turing",
  ...Object.values(SECRETS),
];
const assertNoLeak = (label: string, doc: unknown) => {
  const text = JSON.stringify(doc);
  for (const n of NEEDLES) assert.ok(!text.includes(n), `${label} leaks ${n.slice(0, 6)}…`);
};

type Captured = { path: string; headers: Record<string, string | string[] | undefined>; body: string };

describe("compliance certificates (PG18 + loopback HTTP)", () => {
  let testDb: Awaited<ReturnType<typeof createTestDb>>;
  let deps: ComplianceDeps;
  let wsId: string;
  let destId: string;
  const receipts: string[] = [];
  const captured: Captured[] = [];
  let vendorOrigin: string;
  let vendorServer: ReturnType<typeof createServer>;
  let apiServer: ReturnType<typeof serve>;
  let apiOrigin: string;
  let targets: FanoutTargetConfig[] = [];

  const credentials: CredentialSource = {
    async get(r): Promise<Record<string, string>> {
      if (r.ref === "missing") throw new MissingCredentials([...r.keys]);
      if (r.type === "klaviyo") return { private_api_key: SECRETS.klaviyo };
      if (r.type === "hubspot") return { access_token: SECRETS.hubspot };
      return { signing_secret: SECRETS.webhook };
    },
  };

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${apiOrigin}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined, text };
  };

  before(async () => {
    vendorServer = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => { body += c.toString("utf8"); });
      req.on("end", () => {
        captured.push({ path: req.url ?? "", headers: req.headers, body });
        if (req.url === "/api/data-privacy-deletion-jobs") { res.writeHead(202).end(); return; }
        if (req.url === "/crm/v3/objects/contacts/gdpr-delete") { res.writeHead(204).end(); return; }
        if (req.url === "/wedge/redirect") { res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" }).end(); return; }
        if (req.url?.startsWith("/wedge/")) { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ echoed: body })); return; }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => vendorServer.listen(0, "127.0.0.1", r));
    vendorOrigin = `http://127.0.0.1:${(vendorServer.address() as AddressInfo).port}`;

    testDb = await createTestDb({ cdpEnabled: true });
    deps = {
      db: testDb.runtimeDb, pool: testDb.runtimePool, adapters: {}, credentials, fetch, secretKey: SECRET_KEY,
      erasureSinks: [{ name: "clickhouse", erase: async () => {} }],
      complianceFanout: {
        targets: () => targets,
        transport: {
          loopbackOrigin: vendorOrigin,
          endpoints: { klaviyo: `${vendorOrigin}/api/data-privacy-deletion-jobs`, hubspot: `${vendorOrigin}/crm/v3/objects/contacts/gdpr-delete` },
          lookup: async (host) => (host === "rebind.example" ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "10.1.2.3", family: 4 }]),
        },
      },
    };
    const exec = async <T extends Record<string, unknown>>(q: ReturnType<typeof sql>) => (await testDb.db.execute<T>(q)).rows;
    wsId = (await exec<{ id: string }>(sql`INSERT INTO workspaces (slug, name) VALUES ('shop', 'Shop') RETURNING id`))[0]!.id;
    const srcId = (await exec<{ id: string }>(sql`INSERT INTO sources (workspace_id, kind, name) VALUES (${wsId}, 'http', 'web') RETURNING id`))[0]!.id;
    destId = (await exec<{ id: string }>(sql`INSERT INTO destinations (workspace_id, type, name, enabled) VALUES (${wsId}, 'meta', 'Meta CAPI', true) RETURNING id`))[0]!.id;

    // Anonymous events by consent scope; two of them were refused for a marketing destination.
    const scopes = ["marketing", "marketing", "marketing", "analytics", "analytics", "denied"];
    const eventRows: { id: string; event_id: string; consent_scope: string }[] = [];
    for (const [i, scope] of scopes.entries()) {
      eventRows.push((await exec<{ id: string; event_id: string; consent_scope: string }>(sql`INSERT INTO events
        (workspace_id, source_id, event_id, event_name, type, occurred_at, trust, consent_scope, payload)
        VALUES (${wsId}, ${srcId}, ${`anon_${i}`}, 'page_viewed', 'page', now(), 1, ${scope}, '{}'::jsonb) RETURNING id, event_id, consent_scope`))[0]!);
    }
    for (const e of eventRows.filter((r) => r.consent_scope !== "marketing")) {
      await exec(sql`INSERT INTO deliveries (workspace_id, destination_id, event_row_id, event_id, status, trust)
        VALUES (${wsId}, ${destId}, ${e.id}, ${e.event_id}, 'blocked_consent', 1)`);
    }
    // Events that name the people to erase, holding their raw identifiers as an engine order would.
    for (const [i, p] of PEOPLE.entries()) {
      const keys = [`em:${sha(p.email.toLowerCase())}`, `uid:${p.user_id}`, `ph:${sha(p.phone.replace(/\D/g, ""))}`];
      await exec(sql`INSERT INTO events (workspace_id, source_id, event_id, event_name, type, occurred_at, trust, consent_scope, payload, person_keys)
        VALUES (${wsId}, ${srcId}, ${`order_${i}`}, 'order_completed', 'track', now(), 2, 'marketing',
          ${JSON.stringify({ traits: { email: p.email, phone: p.phone } })}::jsonb, ${sql.param(keys)}::text[])`);
    }
    await exec(sql`INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at) VALUES
      (${wsId}, 'iid:browser-a', 'denied', now() - interval '1 day'), (${wsId}, 'iid:browser-b', 'analytics', now() - interval '2 days')`);
    await exec(sql`INSERT INTO attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until) VALUES
      (${wsId}, 'order', ${sha("o1")}, 'analytics', 'test', 'infinity'), (${wsId}, 'order', ${sha("o2")}, 'marketing', 'test', 'infinity'),
      (${wsId}, 'checkout', ${sha("c1")}, 'marketing', 'test', 'infinity')`);

    for (const [i, p] of PEOPLE.entries()) receipts.push((await erasePerson(deps, wsId, p, `TICKET-${i}`)).receipt_id);

    const admin = new Hono();
    mountComplianceRoutes(admin, deps, async (ref) => (ref === "shop" || ref === wsId ? { id: wsId } : undefined));
    await new Promise<void>((resolve) => {
      apiServer = serve({ fetch: admin.fetch, hostname: "127.0.0.1", port: 0 }, (info) => { apiOrigin = `http://127.0.0.1:${info.port}`; resolve(); });
    });
  });

  after(async () => {
    await new Promise((r) => apiServer.close(r));
    await new Promise((r) => vendorServer.close(r));
    await testDb.drop();
  });

  it("applies 0026_compliance_certificates through runMigrations, with an append-only certificate table", async () => {
    const { rows } = await testDb.db.execute<{ certs: string | null; fanout: string | null; applied: number }>(sql`SELECT
      to_regclass('public.compliance_erasure_certificates')::text AS certs, to_regclass('public.compliance_erasure_fanout')::text AS fanout,
      (SELECT count(*)::int FROM drizzle.__drizzle_migrations) AS applied`);
    assert.equal(rows[0]!.certs, "compliance_erasure_certificates");
    assert.equal(rows[0]!.fanout, "compliance_erasure_fanout");
    const journal = JSON.parse(readFileSync(new URL("../migrations/meta/_journal.json", import.meta.url), "utf8")) as { entries: unknown[] };
    assert.equal(rows[0]!.applied, journal.entries.length);
  });

  it("issues a signed certificate with vendor and cross-wedge fan-out, and refuses private and redirected targets", async () => {
    targets = [
      { kind: "klaviyo", ref: "klaviyo-main" },
      { kind: "hubspot", ref: "hubspot-main" },
      { kind: "hubspot", ref: "hubspot-unlinked", credential_ref: "missing" },
      { kind: "cross_wedge_webhook", ref: "campaigns", wedge: "campaigns", url: `${vendorOrigin}/wedge/campaigns` },
      { kind: "cross_wedge_webhook", ref: "subscriptions", wedge: "subscriptions", url: `${vendorOrigin}/wedge/subscriptions` },
      { kind: "cross_wedge_webhook", ref: "reviews", wedge: "reviews", url: `${vendorOrigin}/wedge/reviews` },
      { kind: "cross_wedge_webhook", ref: "helpdesk", wedge: "helpdesk", url: `${vendorOrigin}/wedge/helpdesk` },
      { kind: "cross_wedge_webhook", ref: "ssrf-literal", wedge: "helpdesk", url: "https://10.0.0.8/erase" },
      { kind: "cross_wedge_webhook", ref: "ssrf-rebind", wedge: "helpdesk", url: "https://rebind.example/erase" },
      { kind: "cross_wedge_webhook", ref: "ssrf-metadata", wedge: "helpdesk", url: "https://169.254.169.254/latest" },
      { kind: "cross_wedge_webhook", ref: "plain-http", wedge: "helpdesk", url: "http://wedge.example/erase" },
      { kind: "cross_wedge_webhook", ref: "redirect", wedge: "helpdesk", url: `${vendorOrigin}/wedge/redirect` },
    ];
    const person = PEOPLE[0]!;
    const res = await api("POST", `/workspaces/shop/compliance/erasures/${receipts[0]}/certificate`, { fanout: true, subject: person });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.json.created, true);
    const cert = res.json.certificate as ComplianceErasureCertificate;
    assert.equal(cert.payload.schema, "archway.compliance.erasure-certificate.v1");
    assert.equal(cert.payload.seq, 1);
    assert.equal(cert.payload.prev_chain_hash, GENESIS_HASH);
    assert.equal(cert.certificate_hash, sha256Hex(canonicalJson(cert.payload)));
    assert.deepEqual(verifyErasureCertificate(cert, { secretKey: SECRET_KEY, expectedPrevHash: GENESIS_HASH }), { valid: true });
    assert.ok(cert.payload.subject_tombstone_hashes.length >= 3);
    assert.equal(cert.payload.tombstones_enforced, cert.payload.subject_tombstone_hashes.length);
    assert.equal(cert.payload.erasure.events_deleted, 1);
    assert.equal(cert.payload.erasure.reference_sha256, sha("TICKET-0"));

    const status = Object.fromEntries((res.json.fanout as { target_ref: string; status: string; error: string | null }[]).map((f) => [f.target_ref, [f.status, f.error]]));
    assert.deepEqual(status, {
      "clickhouse": ["completed", null],
      "klaviyo-main": ["accepted", null],
      "hubspot-main": ["completed", null],
      "hubspot-unlinked": ["failed", "missing_credentials"],
      "campaigns": ["completed", null],
      "subscriptions": ["completed", null],
      "reviews": ["completed", null],
      "helpdesk": ["completed", null],
      "ssrf-literal": ["failed", "ssrf_blocked_private_address"],
      "ssrf-rebind": ["failed", "ssrf_blocked_private_address"],
      "ssrf-metadata": ["failed", "ssrf_blocked_private_address"],
      "plain-http": ["failed", "https_required"],
      "redirect": ["failed", "redirect_refused"],
    });
    assert.deepEqual(cert.payload.targets.map((t) => [t.ref, t.status]).sort(), Object.entries(status).map(([k, v]) => [k, v[0]]).sort());

    // Klaviyo: one Data Privacy Deletion Job per identifier, under the pinned revision and the private key.
    const klaviyo = captured.filter((c) => c.path === "/api/data-privacy-deletion-jobs");
    assert.equal(klaviyo.length, 2);
    for (const k of klaviyo) {
      assert.equal(k.headers.authorization, `Klaviyo-API-Key ${SECRETS.klaviyo}`);
      assert.equal(k.headers.revision, "2026-10-15");
      assert.equal(k.headers["content-type"], "application/vnd.api+json");
    }
    assert.deepEqual(klaviyo.map((k) => JSON.parse(k.body).data.attributes.profile.data.attributes), [{ email: person.email }, { phone_number: "+14155550101" }]);
    assert.equal(JSON.parse(klaviyo[0]!.body).data.type, "data-privacy-deletion-job");

    // HubSpot: GDPR permanent delete by email under the bearer token.
    const hub = captured.filter((c) => c.path === "/crm/v3/objects/contacts/gdpr-delete");
    assert.equal(hub.length, 1);
    assert.equal(hub[0]!.headers.authorization, `Bearer ${SECRETS.hubspot}`);
    assert.deepEqual(JSON.parse(hub[0]!.body), { objectId: person.email, idProperty: "email" });

    // Cross-wedge webhooks: signed, idempotent, carrying tombstone hashes only.
    const wedges = captured.filter((c) => /^\/wedge\/(campaigns|subscriptions|reviews|helpdesk)$/.test(c.path));
    assert.equal(wedges.length, 4);
    const keys = new Set<string>();
    for (const w of wedges) {
      const verdict = verifyWebhookSignature(w.body, String(w.headers["x-archway-signature"]), SECRETS.webhook);
      assert.equal(verdict.ok, true, `signature for ${w.path}`);
      assert.match(String(w.headers["idempotency-key"]), /^[0-9a-f]{64}$/);
      keys.add(String(w.headers["idempotency-key"]));
      const body = JSON.parse(w.body);
      assert.deepEqual(Object.keys(body).sort(), ["certificate_id", "occurred_at", "schema", "subject_tombstone_hashes", "workspace_id"]);
      assert.equal(body.schema, "archway.erasure.fanout.v1");
      assert.equal(body.certificate_id, cert.payload.certificate_id);
      assert.deepEqual(body.subject_tombstone_hashes, cert.payload.subject_tombstone_hashes);
      assertNoLeak(`webhook ${w.path}`, body);
    }
    assert.equal(keys.size, 4, "each wedge gets its own idempotency key");
    assert.equal(captured.filter((c) => c.path === "/wedge/redirect").length, 1, "the redirect is not followed");
    assert.ok(!captured.some((c) => c.path.startsWith("/latest")), "nothing reached the redirect target");
  });

  it("returns the issued certificate again without sending anything again", async () => {
    const before = captured.length;
    const first = await api("GET", `/workspaces/shop/compliance/certificates`);
    const again = await api("POST", `/workspaces/shop/compliance/erasures/${receipts[0]}/certificate`, { fanout: true, subject: PEOPLE[0] });
    assert.equal(again.status, 200);
    assert.equal(again.json.created, false);
    assert.equal(again.json.certificate.certificate_hash, first.json.certificates[0].certificate_hash);
    assert.equal(captured.length, before);

    // Retrying fan-out dispatches only previously failed/missing targets (never resending accepted/completed ones) and keeps the certificate immutable.
    targets = [
      { kind: "klaviyo", ref: "klaviyo-main" },
      { kind: "hubspot", ref: "hubspot-unlinked" },
    ];
    const retried = await api("POST", `/workspaces/shop/compliance/certificates/${first.json.certificates[0].id}/fanout/retry`, { subject: PEOPLE[0] });
    assert.equal(retried.status, 200, retried.text);
    assert.equal(retried.json.retried_count, 1);
    assert.equal(captured.length, before + 1);
    assert.equal(captured.at(-1)!.path, "/crm/v3/objects/contacts/gdpr-delete");
    const retriedStatus = Object.fromEntries((retried.json.fanout as { target_ref: string; status: string }[]).map((f) => [f.target_ref, f.status]));
    assert.equal(retriedStatus["hubspot-unlinked"], "completed");
    assert.equal(retriedStatus["klaviyo-main"], "accepted");
  });

  it("refuses a subject the erasure did not remove, and an unknown receipt", async () => {
    const mismatch = await api("POST", `/workspaces/shop/compliance/erasures/${receipts[1]}/certificate`, { fanout: true, subject: { email: "someone.else@example.com" } });
    assert.equal(mismatch.status, 422);
    assert.equal(mismatch.json.error, "subject_mismatch");
    const missing = await api("POST", `/workspaces/shop/compliance/erasures/${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}/certificate`);
    assert.equal(missing.status, 404);
    const bad = await api("POST", `/workspaces/shop/compliance/erasures/${receipts[1]}/certificate`, { fanout: true, url: "http://127.0.0.1/" });
    assert.equal(bad.status, 400, "a target cannot come from the request body");
  });

  it("chains concurrent issuances and detects tampering with any field or link", async () => {
    targets = [];
    const [a, b] = await Promise.all(receipts.slice(1).map((r) => api("POST", `/workspaces/shop/compliance/erasures/${r}/certificate`)));
    assert.equal(a!.status, 201);
    assert.equal(b!.status, 201);
    assert.deepEqual([a!.json.certificate.payload.seq, b!.json.certificate.payload.seq].sort(), [2, 3]);

    const stored = await api("POST", `/workspaces/shop/compliance/certificates/verify-chain`);
    assert.equal(stored.json.chain_valid, true, stored.text);
    assert.equal(stored.json.certificates_checked, 3);

    const list = await api("GET", `/workspaces/shop/compliance/certificates`);
    const chain: ComplianceErasureCertificate[] = [];
    for (const row of [...list.json.certificates].reverse()) chain.push((await api("GET", `/workspaces/shop/compliance/certificates/${row.id}`)).json.certificate);
    const keys = { secretKey: SECRET_KEY };
    assert.equal(verifyCertificateChain(chain, keys).chain_valid, true);
    assert.equal(chain[1]!.payload.prev_chain_hash, chain[0]!.certificate_hash);
    assert.equal(chain[2]!.payload.prev_chain_hash, chain[1]!.certificate_hash);

    const mutate = (i: number, f: (c: ComplianceErasureCertificate) => void) => {
      const copy = structuredClone(chain);
      f(copy[i]!);
      return copy;
    };
    const cases: [string, ComplianceErasureCertificate[], string][] = [
      ["count", mutate(1, (c) => { c.payload.erasure.events_deleted += 1; }), "certificate_hash_mismatch"],
      ["timestamp", mutate(1, (c) => { c.payload.issued_at = "2020-01-01T00:00:00.000Z"; }), "certificate_hash_mismatch"],
      ["target status", mutate(0, (c) => { c.payload.targets.find((t) => t.ref === "ssrf-literal")!.status = "completed"; }), "certificate_hash_mismatch"],
      ["tombstone hash", mutate(2, (c) => { c.payload.subject_tombstone_hashes.pop(); }), "certificate_hash_mismatch"],
      ["chain link", mutate(2, (c) => { c.payload.prev_chain_hash = GENESIS_HASH; c.certificate_hash = sha256Hex(canonicalJson(c.payload)); }), "prev_chain_hash_mismatch"],
      ["re-hashed forgery", mutate(1, (c) => { c.payload.erasure.events_deleted = 0; c.certificate_hash = sha256Hex(canonicalJson(c.payload)); }), "signature_invalid"],
      ["dropped certificate", [chain[0]!, chain[2]!], "prev_chain_hash_mismatch"],
      ["reordered", [chain[1]!, chain[0]!, chain[2]!], "prev_chain_hash_mismatch"],
    ];
    for (const [label, tampered, reason] of cases) {
      const report = verifyCertificateChain(tampered, keys);
      assert.equal(report.chain_valid, false, label);
      assert.equal(report.failure?.reason, reason, label);
    }
    assert.deepEqual(verifyErasureCertificate(cases[0]![1][1], keys), { valid: false, reason: "certificate_hash_mismatch" });
    assert.deepEqual(verifyErasureCertificate(chain[1], { ...keys, expectedPrevHash: GENESIS_HASH }), { valid: false, reason: "prev_chain_hash_mismatch" });

    // Key rotation: the retired key still verifies; an unrelated key does not.
    const rotated = randomBytes(32).toString("base64");
    assert.deepEqual(verifyErasureCertificate(chain[0], { secretKey: rotated, previousSecretKeys: [SECRET_KEY] }), { valid: true });
    assert.deepEqual(verifyErasureCertificate(chain[0], { secretKey: rotated }), { valid: false, reason: "signature_invalid" });

    // A supplied copy is verified the same way.
    const supplied = await api("POST", `/workspaces/shop/compliance/certificates/verify-chain`, { certificates: cases[0]![1] });
    assert.equal(supplied.json.chain_valid, false);
    assert.equal(supplied.json.failure.seq, 2);

    // The ledger refuses rewrites; a rewrite that bypasses the trigger is still caught.
    await assert.rejects(testDb.db.execute(sql`UPDATE compliance_erasure_certificates SET certificate_hash = certificate_hash WHERE seq = 2`),
      (e: Error & { cause?: Error }) => /append-only/.test(`${e.message} ${e.cause?.message ?? ""}`));
    await testDb.db.execute(sql`ALTER TABLE compliance_erasure_certificates DISABLE TRIGGER compliance_erasure_certificates_no_update`);
    try {
      await testDb.db.execute(sql`UPDATE compliance_erasure_certificates SET certificate_json = jsonb_set(certificate_json, '{payload,erasure,events_deleted}', '99')
        WHERE workspace_id = ${wsId}::uuid AND seq = 2`);
      const broken = await api("POST", `/workspaces/shop/compliance/certificates/verify-chain`);
      assert.equal(broken.json.chain_valid, false);
      assert.deepEqual(broken.json.failure, { index: 1, seq: 2, reason: "certificate_hash_mismatch" });
      await testDb.db.execute(sql`UPDATE compliance_erasure_certificates SET certificate_json = ${JSON.stringify(chain[1])}::jsonb WHERE workspace_id = ${wsId}::uuid AND seq = 2`);
      await testDb.db.execute(sql`UPDATE compliance_erasure_certificates SET prev_chain_hash = ${GENESIS_HASH} WHERE workspace_id = ${wsId}::uuid AND seq = 3`);
      const columns = await api("POST", `/workspaces/shop/compliance/certificates/verify-chain`);
      assert.equal(columns.json.failure.reason, "row_columns_disagree_with_certificate");
      await testDb.db.execute(sql`UPDATE compliance_erasure_certificates SET prev_chain_hash = ${chain[1]!.certificate_hash} WHERE workspace_id = ${wsId}::uuid AND seq = 3`);
    } finally {
      await testDb.db.execute(sql`ALTER TABLE compliance_erasure_certificates ENABLE TRIGGER compliance_erasure_certificates_no_update`);
    }
    assert.equal((await api("POST", `/workspaces/shop/compliance/certificates/verify-chain`)).json.chain_valid, true);
  });

  it("exports a signed consent audit with exact counts and a live tombstone check", async () => {
    const res = await api("GET", `/workspaces/shop/compliance/consent-audit?days=30`);
    assert.equal(res.status, 200, res.text);
    const doc = res.json as ConsentAuditExport;
    assert.deepEqual(verifyConsentAuditExport(doc, { secretKey: SECRET_KEY }), { valid: true });
    const p = doc.payload;
    assert.equal(p.schema, "archway.compliance.consent-audit.v1");
    assert.deepEqual(p.events, { total: 6, by_consent_scope: { analytics: 2, denied: 1, marketing: 3 } });
    assert.deepEqual(p.blocked_consent_deliveries, { total: 3, by_destination: [{ destination_id: destId, destination_type: "meta", count: 3 }] });
    assert.deepEqual(p.consent_withdrawals, { recorded: 2, by_scope: { analytics: 1, denied: 1 } });
    assert.equal(p.erasures.receipts, 3);
    assert.equal(p.erasures.completed, 3);
    assert.equal(p.erasures.certificates_issued, 3);
    assert.equal(p.erasures.chain_valid, true);
    assert.equal(p.erasures.resurrected_events, 0);
    assert.equal(p.erasures.tombstones_enforced, true);
    assert.ok(p.erasures.tombstones_total >= 9);
    assert.deepEqual(p.order_attribution, { refusals: 3, by_kind: { checkout: 1, order: 2 }, by_scope: { analytics: 1, marketing: 2 } });
    assert.equal(p.data_graph_firewall.source, "default");
    assert.deepEqual(p.data_graph_firewall.fields_by_privacy, { approved: 30, blocked: 1, redacted: 2, sync_blocked: 7, sync_only: 2 });
    assert.equal(p.data_graph_firewall.guarded_fields, 10);
    assert.equal(p.data_graph_firewall.guard_violations, 0);
    assert.equal(p.data_graph_firewall.invariant_holds, true);

    const tampered = structuredClone(doc);
    tampered.payload.blocked_consent_deliveries.total = 0;
    assert.deepEqual(verifyConsentAuditExport(tampered, { secretKey: SECRET_KEY }), { valid: false, reason: "export_hash_mismatch" });

    // An event that brings back an erased person's key, and an external sync of a sync_blocked field, both show.
    const audienceId = "018f0000-0000-7000-8000-000000000001";
    await testDb.db.execute(sql`INSERT INTO cdp_audiences (workspace_id, audience_id, name, portability_tier, ir_json) VALUES (${wsId}, ${audienceId}, 'vip', 'archway_cdp', '{}'::jsonb)`);
    await testDb.db.execute(sql`INSERT INTO cdp_audience_syncs (workspace_id, audience_id, destination_type, name, config_json, sealed_credentials)
      VALUES (${wsId}, ${audienceId}, 'hubspot_list', 'vip-hubspot', '{"external_id_field":"first_name"}'::jsonb, 'sealed')`);
    const srcId = (await testDb.db.execute<{ id: string }>(sql`SELECT id FROM sources WHERE workspace_id = ${wsId}::uuid`)).rows[0]!.id;
    await new Promise((r) => setTimeout(r, 2));
    const lateAt = new Date().toISOString();
    await testDb.db.execute(sql`INSERT INTO events (workspace_id, source_id, event_id, event_name, type, occurred_at, received_at, trust, consent_scope, payload, person_keys)
      VALUES (${wsId}, ${srcId}, 'late_copy', 'order_completed', 'track', ${lateAt}::timestamptz, ${lateAt}::timestamptz, 2, 'marketing', '{}'::jsonb, ARRAY[${`uid:${PEOPLE[1]!.user_id}`}]::text[])`);
    const flagged = (await api("GET", `/workspaces/shop/compliance/consent-audit?days=30`)).json as ConsentAuditExport;
    assert.equal(flagged.payload.erasures.resurrected_events, 1);
    assert.equal(flagged.payload.erasures.tombstones_enforced, false);
    assert.equal(flagged.payload.data_graph_firewall.external_syncs_checked, 1);
    assert.equal(flagged.payload.data_graph_firewall.external_sync_forbidden_references, 1);
    assert.equal(flagged.payload.data_graph_firewall.invariant_holds, false);
    assertNoLeak("flagged consent audit", flagged);
    await testDb.db.execute(sql`DELETE FROM events WHERE event_id = 'late_copy'`);
    await testDb.db.execute(sql`DELETE FROM cdp_audience_syncs WHERE workspace_id = ${wsId}::uuid`);

    assert.equal((await api("GET", `/workspaces/shop/compliance/consent-audit?days=0`)).status, 400);
  });

  it("stores and returns no raw personal data or credential anywhere", async () => {
    const certs = (await testDb.db.execute(sql`SELECT certificate_json FROM compliance_erasure_certificates`)).rows;
    const fanout = (await testDb.db.execute(sql`SELECT row_to_json(f) AS r FROM compliance_erasure_fanout f`)).rows;
    assert.ok(certs.length === 3 && fanout.length > 10);
    assertNoLeak("certificate_json", certs);
    assertNoLeak("compliance_erasure_fanout", fanout);
    assertNoLeak("consent audit export", (await api("GET", `/workspaces/shop/compliance/consent-audit?days=30`)).json);
    assertNoLeak("certificate list", (await api("GET", `/workspaces/shop/compliance/certificates`)).json);
    for (const c of certs) assert.ok(verifyErasureCertificate((c as { certificate_json: unknown }).certificate_json, { secretKey: SECRET_KEY }).valid);
  });

  it("refuses fan-out when the host configured none, and scrubs identifiers and secrets from reasons", async () => {
    const bare = new Hono();
    mountComplianceRoutes(bare, { ...deps, complianceFanout: undefined }, async () => ({ id: wsId }));
    const res = await bare.request(`/workspaces/shop/compliance/erasures/${receipts[0]}/certificate`, { method: "POST", body: JSON.stringify({ fanout: true }), headers: { "content-type": "application/json" } });
    assert.equal(res.status, 409);
    const scrub = makeScrubber([SECRETS.hubspot, PEOPLE[0]!.email]);
    const out = scrub(`failed for ${PEOPLE[0]!.email} using ${SECRETS.hubspot}; other@example.com called +1 (415) 555-0101 with Bearer abc.def`);
    assert.ok(!out.includes(PEOPLE[0]!.email) && !out.includes(SECRETS.hubspot) && !out.includes("other@example.com") && !out.includes("555-0101") && !out.includes("abc.def"), out);
  });
});
