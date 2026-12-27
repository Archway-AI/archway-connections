import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.ts";
import { MAX_IMPORT_ROWS } from "../src/cdp/csv-io.ts";
import { erasureHashOf } from "../src/lifecycle.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const sha = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

describe("CDP CSV import and export", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let other: typeof w;
  const q = (text: string, params: unknown[] = []) => t.db.$client.query(text, params);
  const base = (slug = w.slug) => `/admin/v1/workspaces/${slug}/cdp`;
  const importCsv = (csv: string, query = "", slug = w.slug) =>
    t.call("POST", `${base(slug)}/profiles/import-csv${query}`, { admin: true, raw: csv, headers: { "content-type": "text/csv; charset=utf-8" } });
  const profileByEmail = async (email: string, workspaceId = w.workspaceId) => (await q(
    `SELECT p.* FROM cdp_profiles p JOIN cdp_identities i USING (workspace_id, profile_id)
     WHERE i.workspace_id=$1 AND i.id_type='email_hash' AND i.id_value_norm=$2`, [workspaceId, sha(email)])).rows[0];
  const ledger = async (profileId: string) => (await q(
    "SELECT channel, status, source, evidence FROM cdp_consent_ledger WHERE profile_id=$1 ORDER BY effective_at, channel", [profileId])).rows;

  before(async () => {
    t = await createTestApp({ cdpEnabled: true });
    w = await seedWorkspace(t);
    other = await seedWorkspace(t, { slug: "second" });
  });
  after(() => t.drop());

  describe("import", () => {
    it("requires admin auth, a known workspace and a supported content type", async () => {
      assert.equal((await t.call("POST", `${base()}/profiles/import-csv`, { raw: "email\na@x.io", headers: { "content-type": "text/csv" } })).status, 401);
      assert.equal((await importCsv("email\na@x.io", "", "nope")).status, 404);
      const res = await t.call("POST", `${base()}/profiles/import-csv`, { admin: true, raw: "email", headers: { "content-type": "text/plain" } });
      assert.equal(res.status, 415);
      const charset = await t.call("POST", `${base()}/profiles/import-csv`, { admin: true, raw: "email", headers: { "content-type": "text/csv; charset=latin1" } });
      assert.equal(charset.status, 415);
    });

    it("imports quoted fields, traits and consent, and writes ledger rows with the source", async () => {
      const csv = [
        "﻿email,phone,external_id,email_consent,first name,note",
        'ada@example.com,,ext-ada,subscribed,Ada,"likes ""quotes"", commas\nand newlines"',
        "bo@example.com,+1 (415) 555-0100,,unsubscribed,Bo,",
        "",
      ].join("\r\n");
      const res = await importCsv(csv, "?source=spring_list");
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(res.json, { imported: 2, updated: 0, skipped: 0, errors: [], warnings: [] });
      const ada = await profileByEmail("ada@example.com");
      assert.deepEqual(ada.attributes, { "first name": "Ada", note: 'likes "quotes", commas\nand newlines' });
      assert.deepEqual((await q("SELECT id_type FROM cdp_identities WHERE profile_id=$1 ORDER BY 1", [ada.profile_id])).rows.map(r => r.id_type), ["email_hash", "external_id"]);
      assert.deepEqual((await q("SELECT channel, address_or_token, status FROM cdp_channel_endpoints WHERE profile_id=$1", [ada.profile_id])).rows,
        [{ channel: "email", address_or_token: "ada@example.com", status: "active" }]);
      assert.deepEqual(await ledger(ada.profile_id), [{ channel: "email", status: "subscribed", source: "spring_list", evidence: {} }]);
      const bo = await profileByEmail("bo@example.com");
      assert.deepEqual((await ledger(bo.profile_id)).map(r => [r.channel, r.status]), [["email", "unsubscribed"]]);
      assert.equal((await q("SELECT 1 FROM cdp_channel_endpoints WHERE profile_id=$1 AND channel='sms'", [bo.profile_id])).rowCount, 1);
    });

    it("reports invalid rows by data row number and keeps importing the rest", async () => {
      const csv = [
        "email,phone,email_consent,age",
        "ok1@example.com,,,30",
        "not-an-email,,,31",
        ",,,32",
        "ok2@example.com,,maybe,33",
        "ok3@example.com,12,,34",
        "ok4@example.com,,,35,extra",
        "ok5@example.com,,subscribed,36",
      ].join("\n");
      const res = await importCsv(csv);
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.imported, 2);
      assert.deepEqual(res.json.errors.map((e: { row: number }) => e.row), [2, 3, 4, 5, 6]);
      assert.match(res.json.errors[0].message, /not a valid address/);
      assert.match(res.json.errors[1].message, /no email, phone/);
      assert.match(res.json.errors[2].message, /must be subscribed/);
      assert.match(res.json.errors[3].message, /not a valid number/);
      assert.match(res.json.errors[4].message, /Expected 4 fields/);
      assert.doesNotMatch(res.text, /not-an-email/);
      assert.ok(await profileByEmail("ok1@example.com"));
      assert.ok(await profileByEmail("ok5@example.com"));
      assert.equal(await profileByEmail("ok2@example.com"), undefined);
    });

    it("is idempotent, and counts changed traits and newly attached identifiers as updates", async () => {
      const csv = "email,tier\ncy@example.com,gold\n";
      assert.equal((await importCsv(csv)).json.imported, 1);
      const again = await importCsv(csv);
      assert.deepEqual(again.json, { imported: 0, updated: 0, skipped: 1, errors: [], warnings: [] });
      assert.equal((await importCsv("email,tier\ncy@example.com,platinum\n")).json.updated, 1);
      assert.equal((await profileByEmail("cy@example.com")).attributes.tier, "platinum");
      const blankKeeps = await importCsv("email,tier\ncy@example.com,\n");
      assert.equal(blankKeeps.json.skipped, 1);
      assert.equal((await profileByEmail("cy@example.com")).attributes.tier, "platinum");
      // A new identifier on a known email joins the same profile.
      const before = (await profileByEmail("cy@example.com")).profile_id;
      assert.equal((await importCsv("email,external_id\ncy@example.com,ext-cy\n")).json.updated, 1);
      assert.equal((await q("SELECT profile_id FROM cdp_identities WHERE workspace_id=$1 AND id_type='external_id' AND id_value_norm='ext-cy'", [w.workspaceId])).rows[0].profile_id, before);
      assert.equal((await q("SELECT count(*)::int AS n FROM cdp_profiles WHERE workspace_id=$1", [w.workspaceId])).rows[0].n > 0, true);
    });

    it("explains duplicate, unchanged, invalid and refused rows on both imports without changing opt-outs", async () => {
      await importCsv("email,email_consent\nheld@example.com,unsubscribed\n");
      const csv = [
        "email,email_consent,country",
        "new@example.com,subscribed,US",
        "new@example.com,subscribed,US",
        "invalid,subscribed,UK",
        "held@example.com,subscribed,",
      ].join("\n");
      for (const first of [true, false]) {
        const res = await importCsv(csv, "?report=skips");
        assert.equal(res.status, 200);
        assert.deepEqual([res.json.imported, res.json.updated, res.json.skipped], first ? [1, 0, 2] : [0, 0, 3]);
        assert.deepEqual(res.json.skip_counts, { duplicate: 1, unchanged: first ? 0 : 1, refused: 1 });
        assert.deepEqual(res.json.errors.map((e: { row: number }) => e.row), [3]);
        assert.deepEqual(res.json.warnings.map((e: { row: number }) => e.row), [4]);
        assert.doesNotMatch(res.text, /example.com/);
        const states = async (email: string) => (await ledger((await profileByEmail(email)).profile_id)).map(x => x.status);
        assert.deepEqual(await states("new@example.com"), ["subscribed"]);
        assert.deepEqual(await states("held@example.com"), ["unsubscribed"]);
      }
    });

    it("applies intervening trait changes and keeps a later withdrawal over a repeated grant", async () => {
      const csv = [
        "email,email_consent,tier",
        "mixed@example.com,subscribed,a",
        "mixed@example.com,unsubscribed,b",
        "mixed@example.com,subscribed,a",
      ].join("\n");
      const res = await importCsv(csv, "?report=skips");
      assert.deepEqual(res.json.skip_counts, { duplicate: 0, unchanged: 0, refused: 0 });
      assert.equal(res.json.updated, 2);
      assert.equal(res.json.warnings[0].row, 3);
      const mixed = await profileByEmail("mixed@example.com");
      assert.equal(mixed.attributes.tier, "a");
      const statuses = (await ledger(mixed.profile_id)).map(x => x.status).sort();
      assert.deepEqual(statuses, ["subscribed", "unsubscribed"]);
    });

    it("matches rows to one person across email, phone and external id, and refuses a row that spans two people", async () => {
      await importCsv("email,external_id\nd1@example.com,ext-d1\nd2@example.com,ext-d2\n");
      const res = await importCsv("email,external_id\nd1@example.com,ext-d2\n");
      assert.equal(res.json.skipped, 1);
      assert.match(res.json.warnings[0].message, /different profiles/);
      assert.equal(res.json.warnings[0].row, 1);
      const dup = await importCsv("email,tier\ne1@example.com,a\ne1@example.com,b\n");
      assert.deepEqual([dup.json.imported, dup.json.updated], [1, 1]);
    });

    it("never reverses an unsubscribe or suppression through an import", async () => {
      await importCsv("email,email_consent\nf1@example.com,unsubscribed\nf2@example.com,subscribed\n");
      const f1 = (await profileByEmail("f1@example.com")).profile_id;
      const f2 = (await profileByEmail("f2@example.com")).profile_id;
      await q(`INSERT INTO cdp_consent_ledger(consent_id,workspace_id,profile_id,channel,purpose,status,source,effective_at)
        VALUES (gen_random_uuid(),$1,$2,'email','marketing','suppressed','test', now())`, [w.workspaceId, f2]);
      const res = await importCsv("email,email_consent,tier\nf1@example.com,subscribed,x\nf2@example.com,subscribed,y\nf1@example.com,unsubscribed,\n");
      assert.deepEqual([res.json.updated, res.json.skipped], [2, 1]);
      assert.deepEqual(res.json.warnings.map((x: { row: number }) => x.row), [1, 2]);
      assert.match(res.json.warnings[0].message, /unsubscribed/);
      assert.match(res.json.warnings[1].message, /suppressed/);
      assert.deepEqual((await ledger(f1)).map(r => r.status), ["unsubscribed"]);
      assert.equal((await q("SELECT count(*)::int AS n FROM cdp_consent_ledger WHERE profile_id=$1 AND status='subscribed'", [f2])).rows[0].n, 1);
      assert.equal((await profileByEmail("f1@example.com")).attributes.tier, "x");
    });

    it("needs TCPA proof for subscribed SMS and stores it on the ledger row", async () => {
      const csv = "phone,sms_consent\n+14155550111,subscribed\n";
      const refused = await importCsv(csv);
      assert.equal(refused.json.imported, 0);
      assert.match(refused.json.errors[0].message, /tcpa_sender_id/);
      const hash = "ab".repeat(32);
      const ok = await importCsv(csv, `?tcpa_sender_id=brand&tcpa_disclosure_hash=${hash}`);
      assert.equal(ok.json.imported, 1, ok.text);
      const row = (await q("SELECT evidence, channel FROM cdp_consent_ledger WHERE workspace_id=$1 AND channel='sms'", [w.workspaceId])).rows[0];
      assert.equal(row.evidence.tcpa.opt_in_method, "import");
      assert.equal(row.evidence.tcpa.sender_id, "brand");
    });

    it("accepts a JSON body with default consent, a source and TCPA proof", async () => {
      const res = await t.call("POST", `${base()}/profiles/import-csv`, {
        admin: true,
        body: {
          csv: "email,phone\ng1@example.com,+14155550122\n",
          default_consent: { email: "subscribed", sms: "subscribed" },
          source: "json_import",
          tcpa: { sender_id: "brand", disclosure_copy_hash: "cd".repeat(32) },
        },
      });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.imported, 1);
      const g1 = await profileByEmail("g1@example.com");
      assert.deepEqual((await ledger(g1.profile_id)).map(r => [r.channel, r.status, r.source]), [["email", "subscribed", "json_import"], ["sms", "subscribed", "json_import"]]);
      for (const body of [{}, { csv: 5 }, { csv: "email", extra: 1 }, { csv: "email", source: "bad source!" }, { csv: "email", default_consent: { email: "yes" } }]) {
        assert.equal((await t.call("POST", `${base()}/profiles/import-csv`, { admin: true, body })).status, 400, JSON.stringify(body));
      }
    });

    it("rejects malformed files before writing anything", async () => {
      const count = async () => (await q("SELECT count(*)::int AS n FROM cdp_profiles WHERE workspace_id=$1", [w.workspaceId])).rows[0].n;
      const before = await count();
      const open = await importCsv('email,note\nh1@example.com,"never closed\nh2@example.com,x\n');
      assert.equal(open.status, 400);
      assert.equal(open.json.code, "unterminated_quote");
      assert.equal(open.json.row, 2);
      assert.equal((await importCsv("")).status, 400);
      assert.equal((await importCsv("name\nx\n")).json.error, "invalid_header");
      assert.equal((await importCsv("email,Email\nx,y\n")).json.error, "invalid_header");
      assert.equal((await importCsv("email,__proto__\nx,y\n")).json.error, "invalid_header");
      assert.equal(await count(), before);
    });

    it("caps a request at 10,000 data rows", async () => {
      const rows = (n: number) => ["email", ...Array.from({ length: n }, (_v, i) => `r${i}@e.io`)].join("\n");
      const over = await importCsv(rows(MAX_IMPORT_ROWS + 1));
      assert.equal(over.status, 413);
      assert.equal(over.json.error, "too_many_rows");
      assert.equal(over.json.max_rows, MAX_IMPORT_ROWS);
      assert.equal((await q("SELECT 1 FROM cdp_identities WHERE workspace_id=$1 AND id_value_norm=$2", [w.workspaceId, sha("r0@e.io")])).rowCount, 0);
    });

    it("lets a file past the general 1 MiB admin limit reach the row cap, and refuses one past 8 MiB", async () => {
      const note = "n".repeat(120);
      const wide = ["email,note", ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_v, i) => `w${i}@e.io,${note}`)].join("\n");
      assert.ok(Buffer.byteLength(wide) > 1024 * 1024);
      const capped = await importCsv(wide);
      assert.deepEqual([capped.status, capped.json.error], [413, "too_many_rows"]);
      const huge = await importCsv(`email,note\n${"x".repeat(9 * 1024 * 1024)}`);
      assert.deepEqual([huge.status, huge.json.error, huge.json.max_bytes], [413, "payload_too_large", 8 * 1024 * 1024]);
    });

    it("skips an erased person and honours the IDR denylist", async () => {
      await q(`INSERT INTO privacy_erasure_tombstones(workspace_id,person_key_hash,request_id) VALUES ($1,$2,'by-email')`,
        [w.workspaceId, erasureHashOf(`em:${sha("gone@example.com")}`)]);
      const res = await importCsv("email,tier\ngone@example.com,x\nkept@example.com,y\n");
      assert.deepEqual([res.json.imported, res.json.skipped], [1, 1]);
      assert.deepEqual(res.json.warnings, [{ row: 1, message: "The person was erased, so the row was not imported." }]);
      assert.equal(await profileByEmail("gone@example.com"), undefined);
      await t.call("PUT", `${base()}/idr-policy`, { admin: true, body: { denylist_values: ["shared-id"] } });
      const denied = await importCsv("email,external_id\ni1@example.com,shared-id\n");
      assert.deepEqual([denied.json.imported, denied.json.skipped], [0, 1]);
      assert.match(denied.json.warnings[0].message, /identity policy/);
      await t.call("PUT", `${base()}/idr-policy`, { admin: true, body: { denylist_values: [] } });
    });

    it("does not let another workspace's profile be matched or changed", async () => {
      await importCsv("email,tier\nshared@example.com,mine\n");
      const theirs = await importCsv("email,tier\nshared@example.com,theirs\n", "", other.slug);
      assert.equal(theirs.json.imported, 1);
      assert.equal((await profileByEmail("shared@example.com")).attributes.tier, "mine");
      assert.equal((await profileByEmail("shared@example.com", other.workspaceId)).attributes.tier, "theirs");
    });
  });

  describe("export", () => {
    let audienceId: string;
    let listId: string;
    const ids: string[] = [];

    before(async () => {
      audienceId = randomUUID();
      await q(`INSERT INTO cdp_audiences(workspace_id,audience_id,name,portability_tier,ir_json) VALUES ($1,$2,'vips','archway_cdp','{}')`, [w.workspaceId, audienceId]);
      const list = await t.call("POST", `${base()}/lists`, { admin: true, body: { name: "export list" } });
      listId = list.json.list_id;
      // 1,203 profiles cross two page boundaries of 500. The first has hostile values that must come out neutralized.
      await q(`INSERT INTO cdp_profiles(workspace_id,profile_id,attributes,audiences_cache,suppressed_at)
        SELECT $1, uuidv7(), jsonb_build_object('n', g, 'country', 'US', 'ssn_last4', '1234', 'note', CASE WHEN g = 1 THEN '=cmd|x' ELSE 'plain' END),
          CASE WHEN g % 2 = 0 THEN jsonb_build_object($2::text, true) ELSE jsonb_build_object($2::text, false) END,
          CASE WHEN g = 2 THEN now() END
        FROM generate_series(1, 1203) g`, [w.workspaceId, audienceId]);
      const first = (await q("SELECT profile_id FROM cdp_profiles WHERE workspace_id=$1 AND attributes->>'n'='2'", [w.workspaceId])).rows[0].profile_id;
      ids.push(first);
      await q(`INSERT INTO cdp_channel_endpoints(workspace_id,endpoint_id,profile_id,channel,address_or_token,address_hash,status)
        VALUES ($1,gen_random_uuid(),$2,'email','=evil@example.com',$3,'active'), ($1,gen_random_uuid(),$2,'sms','+14155550133',$4,'active')`,
        [w.workspaceId, first, sha("=evil@example.com"), sha("14155550133")]);
      await q("INSERT INTO cdp_identities(workspace_id,id_type,id_value_norm,profile_id,priority) VALUES ($1,'external_id','-ext 9',$2,50)", [w.workspaceId, first]);
      await q(`INSERT INTO cdp_list_memberships(workspace_id,list_id,profile_id)
        SELECT $1,$2,profile_id FROM cdp_profiles WHERE workspace_id=$1 AND (attributes->>'n')::int <= 700`, [w.workspaceId, listId]);
    });

    const csvRows = async (path: string) => {
      const res = await t.call("GET", `${base()}${path}`, { admin: true });
      assert.equal(res.status, 200, res.text.slice(0, 200));
      return { res, lines: res.text.split("\r\n").filter(Boolean) };
    };

    it("streams the audience members with stable columns, download headers and formula-safe cells", async () => {
      const { res, lines } = await csvRows(`/audiences/${audienceId}/export.csv`);
      assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
      assert.equal(res.headers.get("content-disposition"), `attachment; filename="audience-${audienceId}.csv"`);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(lines[0], "profile_id,email,phone,external_id,suppressed,created_at,attributes");
      assert.equal(lines.length - 1, 601);
      const sorted = lines.slice(1).map(l => l.split(",")[0]!);
      assert.deepEqual(sorted, [...sorted].sort());
      const row = lines.find(l => l.startsWith(ids[0]!))!;
      assert.ok(row.includes(",'=evil@example.com,"), row);
      assert.ok(row.includes(",+14155550133,") === false && row.includes(",'+14155550133,"), row);
      assert.ok(row.includes(",'-ext 9,true,"), row);
      assert.ok(row.includes('"{""country"":""US""}"'), row);
      assert.ok(!row.includes("ssn_last4") && !row.includes("1234") && !row.includes("plain"), "privacy firewall strips blocked and unregistered columns");
    });

    it("streams list members, neutralizes attribute-free columns and pages through the whole list", async () => {
      const { res, lines } = await csvRows(`/lists/${listId}/export.csv`);
      assert.equal(res.headers.get("content-disposition"), `attachment; filename="list-${listId}.csv"`);
      assert.equal(lines.length - 1, 700);
      assert.equal(new Set(lines.slice(1).map(l => l.split(",")[0])).size, 700);
    });

    it("requires an operator for list, audience and suppression downloads even with read access", async () => {
      const { adminKey: _static, ...common } = t.deps;
      const app = createApp({
        ...common,
        consoleOidcVerifier: {
          async verify(token) {
            if (!["owner", "viewer", "viewer-operator", "owner-readonly"].includes(token)) {
              return { ok: false, status: 401, error: "unauthorized" };
            }
            return { ok: true, principal: {
              authSource: "console_oidc", actorKind: "person", actor: "csv-test", subject: "csv-test",
              orgId: "csv-test", orgRole: token.startsWith("owner") ? "owner" : "viewer",
              localRole: token === "owner" || token === "viewer-operator" ? "operator" : "read_only",
              scope: "org", tenantId: w.workspaceId, allowedTenantIds: [w.workspaceId],
              storeId: null, storeRole: null, commerceOrgId: null, jti: null, issuedAt: 1, expiresAt: 2,
            } };
          },
        },
      });
      const read = (path: string, role: string, method = "GET") => app.request(path, {
        method, headers: { authorization: "Bearer " + role },
      });
      assert.equal((await read(base() + "/lists", "viewer")).status, 200);
      for (const resource of ["lists/" + listId, "audiences/" + audienceId, "suppressions"]) {
        const path = "/" + resource + "/export.csv";
        const allowed = await read(base() + path, "owner");
        assert.equal(allowed.status, 200);
        assert.match(allowed.headers.get("content-type") ?? "", /^text\/csv/);
        await allowed.text();
        for (const method of ["GET", "HEAD"]) {
          const denied = await read(base() + path, "viewer", method);
          assert.equal(denied.status, 403);
          assert.equal(denied.headers.has("content-disposition"), false);
        }
        assert.equal((await read(base() + path, "viewer-operator")).status, 403);
        assert.equal((await read(base() + path, "owner-readonly")).status, 403);
        assert.equal((await read(base(other.slug) + path, "owner")).status, 403);
      }
    });

    it("answers 404 for unknown, malformed and foreign ids", async () => {
      for (const path of [`/audiences/${randomUUID()}/export.csv`, "/audiences/nope/export.csv", `/lists/${randomUUID()}/export.csv`, "/lists/nope/export.csv"]) {
        assert.equal((await t.call("GET", `${base()}${path}`, { admin: true })).status, 404, path);
      }
      assert.equal((await t.call("GET", `${base(other.slug)}/lists/${listId}/export.csv`, { admin: true })).status, 404);
      assert.equal((await t.call("GET", `${base(other.slug)}/audiences/${audienceId}/export.csv`, { admin: true })).status, 404);
      assert.equal((await t.call("GET", `${base()}/lists/${listId}/export.csv`)).status, 401);
    });

    it("exports an empty list as a header only", async () => {
      const empty = await t.call("POST", `${base()}/lists`, { admin: true, body: { name: "empty" } });
      const { lines } = await csvRows(`/lists/${empty.json.list_id}/export.csv`);
      assert.deepEqual(lines, ["profile_id,email,phone,external_id,suppressed,created_at,attributes"]);
    });
  });
});
