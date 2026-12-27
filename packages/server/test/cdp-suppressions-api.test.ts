import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { MAX_BULK_SUPPRESSIONS, SUPPRESSION_TX_ENTRIES } from "../src/cdp/suppressions-api.ts";
import { erasureHashOf } from "../src/lifecycle.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const sha = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

describe("Global suppression API", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let other: typeof w;
  const q = (text: string, params: unknown[] = []) => t.db.$client.query(text, params);
  const base = (slug = w.slug) => `/admin/v1/workspaces/${slug}/cdp/suppressions`;
  const bulk = (body: unknown, slug = w.slug) => t.call("POST", `${base(slug)}/bulk`, { admin: true, body });
  const bulkCsv = (csv: string, query = "") => t.call("POST", `${base()}/bulk${query}`, { admin: true, raw: csv, headers: { "content-type": "text/csv" } });
  const unsuppress = (body: unknown, slug = w.slug) => t.call("DELETE", base(slug), { admin: true, body });
  const list = (query = "", slug = w.slug) => t.call("GET", `${base(slug)}${query}`, { admin: true });
  let counter = 0;
  const unique = (label: string) => `${label}${++counter}@example.com`;
  async function profile(fields: Record<string, unknown>, slug = w.slug): Promise<string> {
    const r = await t.call("POST", `/admin/v1/workspaces/${slug}/cdp/profiles`, { admin: true, body: { attributes: {}, ...fields } });
    assert.equal(r.status, 201, r.text);
    return r.json.profile_id;
  }
  const profileOfEmail = async (email: string, workspaceId = w.workspaceId): Promise<string | undefined> => (await q(
    "SELECT profile_id FROM cdp_identities WHERE workspace_id=$1 AND id_type='email_hash' AND id_value_norm=$2", [workspaceId, sha(email)])).rows[0]?.profile_id;
  const ledger = async (profileId: string) => (await q(
    "SELECT channel, status, source, evidence, effective_at FROM cdp_consent_ledger WHERE profile_id=$1 ORDER BY effective_at, channel", [profileId])).rows;
  const endpoints = async (profileId: string) => Object.fromEntries((await q(
    "SELECT channel, status FROM cdp_channel_endpoints WHERE profile_id=$1", [profileId])).rows.map(r => [r.channel, r.status]));
  const suppressedAt = async (profileId: string) => (await q("SELECT suppressed_at FROM cdp_profiles WHERE profile_id=$1", [profileId])).rows[0].suppressed_at;

  before(async () => {
    t = await createTestApp({ cdpEnabled: true });
    w = await seedWorkspace(t);
    other = await seedWorkspace(t, { slug: "second" });
  });
  after(() => t.drop());

  it("requires admin auth and a known workspace", async () => {
    assert.equal((await t.call("GET", base())).status, 401);
    assert.equal((await t.call("POST", `${base()}/bulk`, { body: {} })).status, 401);
    assert.equal((await t.call("DELETE", base(), { body: {} })).status, 401);
    assert.equal((await t.call("GET", `${base()}/export.csv`)).status, 401);
    assert.equal((await list("", "missing")).status, 404);
    assert.equal((await bulk({ entries: [{ email: "a@x.io" }], channel: "all", reason: "r" }, "missing")).status, 404);
  });

  describe("bulk suppress", () => {
    it("validates the request", async () => {
      const ok = { entries: [{ email: "a@x.io" }], channel: "email", reason: "complaint" };
      for (const bad of [{ ...ok, reason: undefined }, { ...ok, reason: "  " }, { ...ok, channel: undefined }, { ...ok, channel: "fax" }, { ...ok, entries: [] },
        { ...ok, source: "bad source" }, { ...ok, extra: 1 }, null, []]) {
        assert.equal((await bulk(bad)).status, 400, JSON.stringify(bad));
      }
      assert.equal((await t.call("POST", `${base()}/bulk`, { admin: true, raw: "x", headers: { "content-type": "text/plain" } })).status, 415);
      const tooMany = await bulk({ entries: Array.from({ length: MAX_BULK_SUPPRESSIONS + 1 }, () => ({ email: "a@x.io" })), channel: "email", reason: "r" });
      assert.equal(tooMany.status, 413);
      assert.equal(tooMany.json.max_entries, MAX_BULK_SUPPRESSIONS);
    });

    it("reports invalid entries by 1-based position and keeps the rest", async () => {
      const email = unique("valid");
      const res = await bulk({ entries: [{}, { email: "nope" }, { phone: "12" }, "text", { email, extra: 1 }, { email }], channel: "email", reason: "r" });
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(res.json.errors.map((e: { row: number }) => e.row), [1, 2, 3, 4, 5]);
      assert.equal(res.json.suppressed, 1);
      assert.doesNotMatch(res.text, /nope/);
    });

    it("suppresses a known email on one channel: ledger row, endpoint status, evidence, idempotent repeat", async () => {
      const email = unique("known");
      const pid = await profile({ email, phone: "+14155550201", consent: [{ channel: "email", status: "subscribed" }] });
      const res = await bulk({ entries: [{ email: email.toUpperCase() }], channel: "email", reason: "spam complaint", source: "esp_export" });
      assert.deepEqual(res.json, { suppressed: 1, skipped: 0, errors: [], erased: 0, created_profiles: 0 });
      const rows = await ledger(pid);
      assert.deepEqual(rows.map(r => [r.channel, r.status, r.source]), [["email", "subscribed", "admin_api"], ["email", "suppressed", "esp_export"]]);
      assert.deepEqual(rows[1].evidence, { action: "suppress", reason: "spam complaint", source: "esp_export", actor: "admin_api", channel_scope: "email", via: "bulk" });
      assert.ok(rows[1].effective_at > rows[0].effective_at);
      assert.deepEqual(await endpoints(pid), { email: "suppressed", sms: "active" });
      assert.equal(await suppressedAt(pid), null);
      const again = await bulk({ entries: [{ email }], channel: "email", reason: "again" });
      assert.deepEqual([again.json.suppressed, again.json.skipped], [0, 1]);
      assert.equal((await ledger(pid)).length, 2);
      // Another channel on the same person is new work.
      const sms = await bulk({ entries: [{ email }], channel: "sms", reason: "stop texts" });
      assert.equal(sms.json.suppressed, 1);
      assert.deepEqual(await endpoints(pid), { email: "suppressed", sms: "suppressed" });
    });

    it("channel all sets suppressed_at, writes a row per channel and blocks every endpoint", async () => {
      const email = unique("all");
      const pid = await profile({ email, phone: "+14155550202" });
      await q(`INSERT INTO cdp_channel_endpoints(workspace_id,endpoint_id,profile_id,channel,address_or_token,address_hash,status)
        VALUES ($1,gen_random_uuid(),$2,'push_fcm','tok-1',$3,'active'), ($1,gen_random_uuid(),$2,'push_apns','tok-2',$4,'bounced')`,
        [w.workspaceId, pid, sha("tok-1"), sha("tok-2")]);
      const res = await bulk({ entries: [{ phone: "+1 (415) 555-0202" }], channel: "all", reason: "legal hold" });
      assert.equal(res.json.suppressed, 1);
      assert.notEqual(await suppressedAt(pid), null);
      assert.deepEqual((await ledger(pid)).map(r => [r.channel, r.status]), [["email", "suppressed"], ["push", "suppressed"], ["sms", "suppressed"]]);
      assert.deepEqual(await endpoints(pid), { email: "suppressed", sms: "suppressed", push_fcm: "suppressed", push_apns: "bounced" });
      const again = await bulk({ entries: [{ email }, { phone: "+14155550202" }], channel: "all", reason: "legal hold" });
      assert.deepEqual([again.json.suppressed, again.json.skipped], [0, 2]);
      assert.equal((await ledger(pid)).length, 3);
    });

    it("creates a minimal profile for an unknown identifier so the suppression holds when the person appears", async () => {
      const email = unique("future");
      const res = await bulk({ entries: [{ email }, { email }], channel: "all", reason: "do not contact" });
      assert.deepEqual([res.json.suppressed, res.json.skipped, res.json.created_profiles], [1, 1, 1]);
      const pid = (await profileOfEmail(email))!;
      assert.ok(pid);
      assert.deepEqual(await endpoints(pid), { email: "suppressed" });
      assert.notEqual(await suppressedAt(pid), null);
      // The person later signs up through a CSV import. They resolve to the same profile and cannot be resubscribed.
      const signup = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles/import-csv`, {
        admin: true, raw: `email,email_consent\n${email},subscribed\n`, headers: { "content-type": "text/csv" },
      });
      assert.equal(signup.json.imported, 0);
      assert.match(signup.json.warnings[0].message, /suppressed/);
      assert.equal((await q("SELECT count(*)::int AS n FROM cdp_consent_ledger WHERE profile_id=$1 AND status='subscribed'", [pid])).rows[0].n, 0);
    });

    it("attaches a new identifier to the person an entry already names, and keeps two people apart", async () => {
      const email = unique("pair");
      const pid = await profile({ email });
      const res = await bulk({ entries: [{ email, phone: "+14155550203" }], channel: "all", reason: "r" });
      assert.deepEqual([res.json.suppressed, res.json.created_profiles], [1, 0]);
      assert.deepEqual(await endpoints(pid), { email: "suppressed", sms: "suppressed" });
      assert.equal((await q("SELECT profile_id FROM cdp_identities WHERE workspace_id=$1 AND id_type='phone_hash' AND id_value_norm=$2", [w.workspaceId, sha("14155550203")])).rows[0].profile_id, pid);
      const a = unique("a");
      const b = unique("b");
      const pa = await profile({ email: a });
      const pb = await profile({ email: b, phone: "+14155550204" });
      const split = await bulk({ entries: [{ email: a, phone: "+14155550204" }], channel: "email", reason: "r" });
      assert.equal(split.json.suppressed, 1);
      assert.equal((await endpoints(pa)).email, "suppressed");
      assert.equal((await endpoints(pb)).email, "suppressed");
    });

    it("skips an erased person and creates nothing for them", async () => {
      const gone = unique("erased");
      await q("INSERT INTO privacy_erasure_tombstones(workspace_id,person_key_hash,request_id) VALUES ($1,$2,'by-email')", [w.workspaceId, erasureHashOf(`em:${sha(gone)}`)]);
      const kept = await profile({ email: unique("kept") });
      const erasedProfile = await profile({ email: unique("erasedprofile") });
      await q("INSERT INTO privacy_erasure_tombstones(workspace_id,person_key_hash,request_id) VALUES ($1,$2,'by-profile')", [w.workspaceId, erasureHashOf(`profile:${erasedProfile}`)]);
      const known = (await q("SELECT address_or_token AS a FROM cdp_channel_endpoints WHERE profile_id=$1", [erasedProfile])).rows[0].a;
      const res = await bulk({ entries: [{ email: gone }, { email: known }, { phone: "+14155550205" }], channel: "all", reason: "r" });
      assert.deepEqual([res.json.suppressed, res.json.skipped, res.json.erased], [1, 2, 2]);
      assert.equal(await profileOfEmail(gone), undefined);
      assert.equal(await suppressedAt(erasedProfile), null);
      assert.equal((await ledger(erasedProfile)).length, 0);
      assert.equal(kept.length > 0, true);
    });

    it("reads a CSV body with per-row channel and reason, and query defaults", async () => {
      const [a, b, c, d] = [unique("c"), unique("c"), unique("c"), unique("c")];
      const csv = ["email,phone,channel,reason", `${a},,sms,"bounced, hard"`, `${b},,,`, `${c},+14155550206,all,legal`, `,,email,x`, `${d},,fax,x`].join("\r\n");
      const res = await bulkCsv(csv, "?channel=email&reason=default%20reason&source=csv_upload");
      assert.equal(res.status, 200, res.text);
      assert.deepEqual([res.json.suppressed, res.json.errors.map((e: { row: number }) => e.row)], [3, [4, 5]]);
      const rowOf = async (email: string) => (await ledger((await profileOfEmail(email))!)).map(r => [r.channel, r.status, r.source, r.evidence.reason]);
      assert.deepEqual(await rowOf(a), [["sms", "suppressed", "csv_upload", "bounced, hard"]]);
      assert.deepEqual(await rowOf(b), [["email", "suppressed", "csv_upload", "default reason"]]);
      assert.equal((await rowOf(c)).length, 3);
      const missing = await bulkCsv("email\nm@example.com\n");
      assert.equal(missing.json.errors[0].row, 1);
      assert.match(missing.json.errors[0].message, /channel/);
      assert.equal((await bulkCsv("name\nx\n")).json.error, "invalid_header");
      assert.equal((await bulkCsv("")).status, 400);
      const open = await bulkCsv('email\n"oops\n');
      assert.equal(open.json.code, "unterminated_quote");
      const over = await bulkCsv(["email", ...Array.from({ length: MAX_BULK_SUPPRESSIONS + 1 }, (_v, i) => `x${i}@e.io`)].join("\n"), "?channel=all&reason=r");
      assert.equal(over.status, 413);
    });

    it("splits a large request into several transactions and still counts every entry", async () => {
      const total = SUPPRESSION_TX_ENTRIES + 5;
      const emails = Array.from({ length: total }, (_v, i) => `bulk${i}@example.com`);
      const res = await bulk({ entries: emails.map(email => ({ email })), channel: "email", reason: "migration" });
      assert.equal(res.status, 200, res.text.slice(0, 300));
      assert.deepEqual([res.json.suppressed, res.json.created_profiles, res.json.errors.length], [total, total, 0]);
      const again = await bulk({ entries: emails.map(email => ({ email })), channel: "email", reason: "migration" });
      assert.deepEqual([again.json.suppressed, again.json.skipped], [0, total]);
      assert.equal((await q("SELECT count(*)::int AS n FROM cdp_consent_ledger WHERE workspace_id=$1 AND evidence->>'reason'='migration'", [w.workspaceId])).rows[0].n, total);
    });

    it("suppresses the maximum of 10,000 known people in one request", async () => {
      const ws = (await seedWorkspace(t, { slug: "maximum" })).workspaceId;
      await q(`INSERT INTO cdp_profiles(workspace_id,profile_id) SELECT $1, ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid FROM generate_series(1,10000) g`, [ws]);
      await q(`INSERT INTO cdp_identities(workspace_id,id_type,id_value_norm,profile_id,priority)
        SELECT $1,'email_hash',encode(sha256(convert_to('max' || g || '@example.com','UTF8')),'hex'),('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid,60 FROM generate_series(1,10000) g`, [ws]);
      await q(`INSERT INTO cdp_channel_endpoints(workspace_id,endpoint_id,profile_id,channel,address_or_token,address_hash)
        SELECT $1,gen_random_uuid(),('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid,'email','max' || g || '@example.com',
          encode(sha256(convert_to('max' || g || '@example.com','UTF8')),'hex') FROM generate_series(1,10000) g`, [ws]);
      const res = await bulk({ entries: Array.from({ length: MAX_BULK_SUPPRESSIONS }, (_v, i) => ({ email: `max${i + 1}@example.com` })), channel: "all", reason: "maximum" }, "maximum");
      assert.equal(res.status, 200, res.text.slice(0, 300));
      assert.deepEqual([res.json.suppressed, res.json.skipped, res.json.errors.length], [MAX_BULK_SUPPRESSIONS, 0, 0]);
      assert.equal((await q("SELECT count(*)::int AS n FROM cdp_profiles WHERE workspace_id=$1 AND suppressed_at IS NOT NULL", [ws])).rows[0].n, MAX_BULK_SUPPRESSIONS);
      assert.equal((await q("SELECT count(*)::int AS n FROM cdp_channel_endpoints WHERE workspace_id=$1 AND status='suppressed'", [ws])).rows[0].n, MAX_BULK_SUPPRESSIONS);
      assert.equal((await q("SELECT count(*)::int AS n FROM cdp_consent_ledger WHERE workspace_id=$1", [ws])).rows[0].n, MAX_BULK_SUPPRESSIONS * 3);
    });

    it("keeps workspaces apart", async () => {
      const email = unique("tenant");
      const mine = await profile({ email });
      const theirs = await profile({ email }, other.slug);
      await bulk({ entries: [{ email }], channel: "all", reason: "r" });
      assert.notEqual(await suppressedAt(mine), null);
      assert.equal(await suppressedAt(theirs), null);
      assert.equal((await list("", other.slug)).json.suppressions.length, 0);
    });
  });

  describe("unsuppress", () => {
    it("requires a reason and exactly one identifier", async () => {
      for (const bad of [{ email: "a@x.io", channel: "all" }, { email: "a@x.io", channel: "all", reason: " " }, { channel: "all", reason: "r" },
        { email: "a@x.io", phone: "+14155550100", channel: "all", reason: "r" }, { profile_id: "nope", channel: "all", reason: "r" },
        { email: "a@x.io", reason: "r" }, { email: "bad", channel: "all", reason: "r" }, null]) {
        assert.equal((await unsuppress(bad)).status, 400, JSON.stringify(bad));
      }
      assert.equal((await unsuppress({ email: "nobody@example.com", channel: "all", reason: "r" })).status, 404);
      assert.equal((await unsuppress({ profile_id: "00000000-0000-4000-8000-000000000000", channel: "all", reason: "r" })).status, 404);
    });

    it("lifts a channel with an audit row that does not resubscribe", async () => {
      const email = unique("lift");
      const pid = await profile({ email, phone: "+14155550301", consent: [{ channel: "email", status: "subscribed" }] });
      await bulk({ entries: [{ email }], channel: "email", reason: "complaint" });
      const res = await unsuppress({ email: email.toUpperCase(), channel: "email", reason: "customer asked in support ticket 42" });
      assert.deepEqual(res.json, { profile_id: pid, channel: "email", unsuppressed: true, channels: ["email"], profile_suppressed: false });
      const rows = await ledger(pid);
      assert.deepEqual(rows.map(r => r.status), ["subscribed", "suppressed", "not_subscribed"]);
      assert.deepEqual(rows[2].evidence, { action: "unsuppress", reason: "customer asked in support ticket 42", actor: "admin_api", channel_scope: "email", prior_status: "suppressed" });
      assert.ok(rows[2].effective_at > rows[1].effective_at);
      assert.deepEqual(await endpoints(pid), { email: "active", sms: "active" });
      assert.equal((await list(`?channel=email`)).json.suppressions.some((s: { profile_id: string }) => s.profile_id === pid), false);
      // Nothing left to lift: no new row.
      const repeat = await unsuppress({ profile_id: pid, channel: "email", reason: "again" });
      assert.deepEqual([repeat.json.unsuppressed, repeat.json.channels], [false, []]);
      assert.equal((await ledger(pid)).length, 3);
    });

    it("lifting all clears suppressed_at and every suppressed channel, but a single channel leaves the global flag", async () => {
      const email = unique("liftall");
      const pid = await profile({ email, phone: "+14155550302" });
      await bulk({ entries: [{ email }], channel: "all", reason: "hold" });
      const one = await unsuppress({ phone: "+14155550302", channel: "sms", reason: "sms only" });
      assert.equal(one.json.profile_suppressed, true);
      assert.notEqual(await suppressedAt(pid), null);
      const all = await unsuppress({ profile_id: pid.toUpperCase(), channel: "all", reason: "hold released" });
      assert.deepEqual([all.json.unsuppressed, all.json.profile_suppressed], [true, false]);
      assert.equal(await suppressedAt(pid), null);
      assert.deepEqual(await endpoints(pid), { email: "active", sms: "active" });
      const latest = (await q(`SELECT DISTINCT ON (channel) channel, status FROM cdp_consent_ledger WHERE profile_id=$1 ORDER BY channel, effective_at DESC`, [pid])).rows;
      assert.deepEqual(latest.map(r => r.status), ["not_subscribed", "not_subscribed", "not_subscribed"]);
      assert.equal((await q("SELECT count(*)::int AS n FROM cdp_consent_ledger WHERE profile_id=$1 AND evidence->>'action'='unsuppress'", [pid])).rows[0].n, 4);
    });

    it("lifts a profile flag set outside this API and refuses an erased person", async () => {
      const pid = await profile({ email: unique("legacy") });
      await q("UPDATE cdp_profiles SET suppressed_at=now() WHERE profile_id=$1", [pid]);
      assert.deepEqual((await list("?channel=all&source=profile")).json.suppressions.map((s: { profile_id: string }) => s.profile_id), [pid]);
      assert.equal((await unsuppress({ profile_id: pid, channel: "all", reason: "r" })).json.unsuppressed, true);
      assert.equal(await suppressedAt(pid), null);
      await q("INSERT INTO privacy_erasure_tombstones(workspace_id,person_key_hash,request_id) VALUES ($1,$2,'x')", [w.workspaceId, erasureHashOf(`profile:${pid}`)]);
      const erased = await unsuppress({ profile_id: pid, channel: "all", reason: "r" });
      assert.deepEqual([erased.status, erased.json.error], [404, "profile_erased"]);
    });
  });

  describe("list and export", () => {
    let emails: string[];
    let pids: string[];
    before(async () => {
      // Isolate from the earlier tests with a workspace of its own.
      other = await seedWorkspace(t, { slug: "listing" });
      emails = ["l1@example.com", "l2@example.com", "l3@example.com", "l4@example.com", "l5@example.com"];
      pids = [];
      for (const email of emails) pids.push(await profile({ email, phone: `+1415555040${emails.indexOf(email)}` }, other.slug));
      await bulk({ entries: [{ email: emails[0] }, { email: emails[1] }], channel: "email", reason: "complaint", source: "esp" }, other.slug);
      await bulk({ entries: [{ email: emails[2] }], channel: "sms", reason: "=HYPERLINK(\"http://evil\")", source: "support" }, other.slug);
      await bulk({ entries: [{ email: emails[3] }], channel: "all", reason: "legal", source: "support" }, other.slug);
    });

    it("lists suppressed profile and channel pairs with reason, source, since and the addresses", async () => {
      const res = await list("", other.slug);
      assert.equal(res.status, 200, res.text);
      const rows = res.json.suppressions as Array<{ profile_id: string; channel: string; reason: string; source: string; since: string; email: string; phone: string }>;
      // l1, l2: email. l3: sms. l4: email, sms, push (ledger) + all (profile). l5 is not suppressed.
      assert.equal(rows.length, 7);
      assert.equal(res.json.next_cursor, null);
      assert.equal(rows.some(r => r.profile_id === pids[4]), false);
      const l1 = rows.find(r => r.profile_id === pids[0])!;
      assert.deepEqual({ ...l1, since: undefined }, { profile_id: pids[0], channel: "email", reason: "complaint", source: "esp", since: undefined, email: "l1@example.com", phone: "+14155550400" });
      assert.ok(!Number.isNaN(Date.parse(l1.since)));
      const keys = rows.map(r => `${r.profile_id}|${r.channel}`);
      assert.deepEqual(keys, [...keys].sort());
      assert.deepEqual(rows.filter(r => r.profile_id === pids[3]).map(r => r.channel), ["all", "email", "push", "sms"]);
      assert.equal(rows.find(r => r.profile_id === pids[3] && r.channel === "all")!.reason, "legal");
    });

    it("filters by channel, reason, source and time", async () => {
      const ids = (res: { json: { suppressions: Array<{ profile_id: string }> } }) => [...new Set(res.json.suppressions.map(s => s.profile_id))];
      assert.deepEqual(ids(await list("?channel=sms", other.slug)).sort(), [pids[2], pids[3]].sort());
      assert.deepEqual((await list("?channel=all", other.slug)).json.suppressions.map((s: { profile_id: string }) => s.profile_id), [pids[3]]);
      assert.deepEqual(ids(await list("?channel=email&source=esp", other.slug)).sort(), [pids[0], pids[1]].sort());
      assert.deepEqual(ids(await list("?reason=complaint", other.slug)).sort(), [pids[0], pids[1]].sort());
      assert.deepEqual(ids(await list("?source=support&channel=push", other.slug)), [pids[3]]);
      assert.equal((await list("?reason=nothing", other.slug)).json.suppressions.length, 0);
      const future = new Date(Date.now() + 3_600_000).toISOString();
      const past = new Date(Date.now() - 3_600_000).toISOString();
      assert.equal((await list(`?since=${encodeURIComponent(future)}`, other.slug)).json.suppressions.length, 0);
      assert.equal((await list(`?until=${encodeURIComponent(past)}`, other.slug)).json.suppressions.length, 0);
      assert.equal((await list(`?since=${encodeURIComponent(past)}&until=${encodeURIComponent(future)}`, other.slug)).json.suppressions.length, 7);
      for (const bad of ["?channel=fax", "?limit=0", "?limit=501", "?since=yesterday", `?since=${encodeURIComponent(future)}&until=${encodeURIComponent(past)}`, "?cursor=%25%25"]) {
        assert.equal((await list(bad, other.slug)).status, 400, bad);
      }
    });

    it("pages by keyset cursor without gaps or repeats", async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res = await list(`?limit=3${cursor ? `&cursor=${cursor}` : ""}`, other.slug);
        assert.equal(res.status, 200, res.text);
        seen.push(...res.json.suppressions.map((s: { profile_id: string; channel: string }) => `${s.profile_id}|${s.channel}`));
        cursor = res.json.next_cursor;
        pages++;
        assert.ok(pages < 10);
      } while (cursor);
      assert.equal(pages, 3);
      assert.equal(seen.length, 7);
      assert.equal(new Set(seen).size, 7);
      assert.deepEqual(seen, [...seen].sort());
    });

    it("exports the same rows as CSV with download headers and formula-safe cells", async () => {
      const res = await t.call("GET", `${base(other.slug)}/export.csv`, { admin: true });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
      assert.equal(res.headers.get("content-disposition"), 'attachment; filename="suppressions.csv"');
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      const lines = res.text.split("\r\n").filter(Boolean);
      assert.equal(lines[0], "profile_id,channel,reason,source,since,email,phone");
      assert.equal(lines.length, 8);
      const formula = lines.find(l => l.includes("HYPERLINK"))!;
      assert.ok(formula.includes(`"'=HYPERLINK(""http://evil"")"`), formula);
      const filtered = await t.call("GET", `${base(other.slug)}/export.csv?channel=all`, { admin: true });
      assert.equal(filtered.text.split("\r\n").filter(Boolean).length, 2);
      assert.equal((await t.call("GET", `${base(other.slug)}/export.csv?channel=fax`, { admin: true })).status, 400);
    });

    it("exports more than one page of suppressions", async () => {
      const total = 1_100;
      await q(`INSERT INTO cdp_profiles(workspace_id,profile_id,suppressed_at) SELECT $1, uuidv7(), now() FROM generate_series(1,$2)`, [other.workspaceId, total]);
      const res = await t.call("GET", `${base(other.slug)}/export.csv?channel=all`, { admin: true });
      const lines = res.text.split("\r\n").filter(Boolean);
      assert.equal(lines.length, total + 1 + 1);
      assert.equal(new Set(lines.slice(1).map(l => l.split(",")[0])).size, total + 1);
    });
  });
});
