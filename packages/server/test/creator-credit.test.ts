// Creator credit from discount codes, on a real PostgreSQL, through the HTTP routes, with signed orders.
//   1. The creators and codes routes: validation, one case rule, history without silent back-credit, one owner under concurrency, and tenant isolation.
//   2. The report: which order credits whom, when an order is left out, and what money it adds.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { createApp } from "../src/app.ts";
import { runShopifyErasures } from "../src/sources/shopify-shell-erasure.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { ADMIN_KEY, createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const SHELL_SECRET = "shopify-shell-test-secret-0123456789abcdef";
const NOW = "2026-12-20T12:00:00.000Z";
/** Before every order of these tests. */
const EARLY = "2026-12-01T00:00:00.000Z";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Workspace = Awaited<ReturnType<typeof seedWorkspace>>;

describe("creator credit from discount codes", () => {
  let t: TestApp;
  let app: ReturnType<typeof createApp>;
  let clock = new Date(NOW);

  before(async () => {
    t = await createTestApp({ now: () => clock });
    app = createApp({ ...t.deps, shopifyShellSecret: SHELL_SECRET });
  });
  after(async () => {
    await app.flushLinks().catch(() => {});
    await t.drop();
  });

  const call = async (method: string, path: string, init: { body?: unknown; raw?: string; headers?: Record<string, string> } = {}) => {
    const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
    const res = await app.request(path, {
      method, body,
      headers: { authorization: `Bearer ${ADMIN_KEY}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
    });
    const text = await res.text();
    return { status: res.status, text, headers: res.headers, json: (text.startsWith("{") ? JSON.parse(text) : {}) as Json };
  };

  let shops = 0;
  const workspace = () => seedWorkspace(t, { slug: `maker-${++shops}` });
  const admin = (w: Workspace) => `/admin/v1/workspaces/${w.slug}`;

  const creator = async (w: Workspace, key: string): Promise<string> => {
    const r = await call("POST", `${admin(w)}/creators`, { body: { key, name: `Creator ${key}` } });
    assert.equal(r.status, 201, r.text);
    return r.json.id;
  };
  const assign = (w: Workspace, id: string, body: Json) => call("POST", `${admin(w)}/creators/${id}/codes`, { body });
  const end = (w: Workspace, id: string, codeId: string, body: Json = {}) => call("POST", `${admin(w)}/creators/${id}/codes/${codeId}/end`, { body });
  /** A new creator that has held `code` since before the orders. */
  const owner = async (w: Workspace, key: string, code: string, startsAt = EARLY): Promise<{ id: string; codeId: string }> => {
    const id = await creator(w, key);
    const r = await assign(w, id, { code, starts_at: startsAt });
    assert.equal(r.status, 201, r.text);
    return { id, codeId: r.json.id };
  };
  const listed = async (w: Workspace): Promise<Json[]> => {
    const r = await call("GET", `${admin(w)}/creators`);
    assert.equal(r.status, 200, r.text);
    return r.json.creators;
  };

  describe("creators and codes routes", () => {
    it("creates, lists by key, renames and deletes a creator that never had a code", async () => {
      clock = new Date(NOW);
      const w = await workspace();
      const zoe = await creator(w, "zoe");
      const ana = await creator(w, "ana_1-x");
      assert.deepEqual((await listed(w)).map((c) => [c.key, c.name, c.codes]), [["ana_1-x", "Creator ana_1-x", []], ["zoe", "Creator zoe", []]]);
      const conflict = await call("POST", `${admin(w)}/creators`, { body: { key: "zoe", name: "Another" } });
      assert.deepEqual([conflict.status, conflict.json], [409, { error: "key_conflict" }]);

      clock = new Date("2026-12-20T12:01:00.000Z");
      const renamed = await call("PATCH", `${admin(w)}/creators/${zoe}`, { body: { name: "  Zoe Example  " } });
      assert.deepEqual(renamed.json, { id: zoe, key: "zoe", name: "Zoe Example", created_at: NOW, updated_at: "2026-12-20T12:01:00.000Z", codes: [] });

      const gone = await call("DELETE", `${admin(w)}/creators/${zoe}`);
      assert.deepEqual([gone.status, gone.json], [200, { deleted: true, id: zoe }]);
      assert.deepEqual((await listed(w)).map((c) => c.id), [ana]);

      const code = await assign(w, ana, { code: "ANA10" });
      assert.equal(code.status, 201, code.text);
      assert.deepEqual([code.json.code, code.json.starts_at, code.json.ends_at], ["ANA10", "2026-12-20T12:01:00.000Z", null], "a start defaults to now");
      assert.equal((await end(w, ana, code.json.id)).status, 200);
      const held = await call("DELETE", `${admin(w)}/creators/${ana}`);
      assert.deepEqual([held.status, held.json], [409, { error: "creator_has_codes" }], "an ended code is still history");
    });

    it("refuses unknown keys, a bad key, contact details, a code that ingest cannot store and bad times", async () => {
      clock = new Date(NOW);
      const w = await workspace();
      const id = await creator(w, "ana");
      const create = async (body: unknown) => {
        const r = await call("POST", `${admin(w)}/creators`, { body });
        return [r.status, r.json.error];
      };
      for (const body of [{ key: "Bo", name: "Bo" }, { key: "-bo", name: "Bo" }, { key: "b".repeat(65), name: "Bo" }, { key: "bo", name: "  " }, { key: "bo", name: "n".repeat(121) },
        { key: "bo", name: "bad\u0000name" }, { key: "bo", name: "Bo", email: "x" }, { name: "Bo" }, undefined]) {
        assert.deepEqual(await create(body), [400, "invalid_body"], JSON.stringify(body));
      }
      for (const name of ["bo@example.com", "Bo <bo@example.com>", "+1 415 555 0100"]) {
        assert.deepEqual(await create({ key: "bo", name }), [400, "contact_detail"], name);
        const renamed = await call("PATCH", `${admin(w)}/creators/${id}`, { body: { name } });
        assert.deepEqual([renamed.status, renamed.json.error], [400, "contact_detail"], name);
      }
      assert.equal((await call("PATCH", `${admin(w)}/creators/${id}`, { body: { name: "Ana", key: "other" } })).status, 400);

      for (const code of ["", "   ", "x".repeat(256), "ana@example.com", "ana%40example.com", "+1 415 555 0100", "bad\u0000code"]) {
        const r = await assign(w, id, { code });
        assert.deepEqual([r.status, r.json.error], [400, "invalid_code"], JSON.stringify(code));
      }
      for (const body of [{ code: "A", starts_at: "yesterday" }, { code: "A", starts_at: "2026-12-01T00:00:00" }, { code: "A", starts_at: "0000-01-01T00:00:00Z" }, { code: "A", ends_at: NOW }, { starts_at: NOW }, { code: 10 }]) {
        const r = await assign(w, id, body);
        assert.deepEqual([r.status, r.json.error], [400, "invalid_body"], JSON.stringify(body));
      }
      const longest = await assign(w, id, { code: "y".repeat(255) });
      assert.equal(longest.status, 201, longest.text);
      for (const body of [{ ends_at: "soon" }, { ends_at: NOW, code: "A" }]) {
        const r = await end(w, id, longest.json.id, body);
        assert.deepEqual([r.status, r.json.error], [400, "invalid_body"], JSON.stringify(body));
      }
      assert.equal((await call("POST", `${admin(w)}/creators/not-a-uuid/codes`, { body: { code: "A" } })).status, 404);
      assert.equal((await end(w, id, "not-a-uuid")).status, 404);
      assert.equal((await call("GET", "/admin/v1/workspaces/nope/creators")).status, 404);
      assert.equal((await listed(w))[0]!.codes.length, 1, "no refused request wrote a row");
    });

    it("takes ANA10, ana10 and ' Ana10 ' as one code", async () => {
      clock = new Date(NOW);
      const w = await workspace();
      const ana = await owner(w, "ana", "  ANA10 ");
      const bo = await creator(w, "bo");
      assert.equal((await listed(w))[0]!.codes[0].code, "ANA10", "stored as entered, trimmed");
      for (const code of ["ana10", " Ana10 ", "ANA10"]) {
        for (const id of [bo, ana.id]) {
          const r = await assign(w, id, { code });
          assert.deepEqual([r.status, r.json], [409, { error: "code_in_use", creator: { id: ana.id, key: "ana" } }], code);
        }
      }
    });

    it("keeps history: no future or overlapping start, and an end that is between the start and now", async () => {
      clock = new Date(NOW);
      const w = await workspace();
      const ana = await owner(w, "ana", "MOVE", "2026-12-10T00:00:00Z");
      const bo = await creator(w, "bo");
      const error = async (p: Promise<{ status: number; json: Json }>) => {
        const r = await p;
        return [r.status, r.json.error];
      };
      assert.deepEqual(await error(assign(w, bo, { code: "OTHER", starts_at: "2026-12-20T12:00:01Z" })), [400, "starts_in_future"]);
      assert.deepEqual(await error(end(w, ana.id, ana.codeId, { ends_at: "2026-12-20T12:00:01Z" })), [400, "ends_in_future"]);
      assert.deepEqual(await error(end(w, ana.id, ana.codeId, { ends_at: "2026-12-09T23:59:59Z" })), [400, "ends_before_start"]);
      assert.deepEqual(await error(end(w, bo, ana.codeId)), [404, "not_found"], "another creator's assignment");
      const ended = await end(w, ana.id, ana.codeId, { ends_at: "2026-12-15T00:00:00+00:00" });
      assert.deepEqual([ended.status, ended.json.ends_at], [200, "2026-12-15T00:00:00.000Z"]);
      assert.deepEqual(await error(end(w, ana.id, ana.codeId)), [409, "already_ended"]);
      assert.deepEqual(await error(assign(w, bo, { code: "move", starts_at: "2026-12-14T23:59:59.999Z" })), [409, "overlaps_earlier_assignment"]);
      assert.deepEqual(await error(assign(w, ana.id, { code: "MOVE", starts_at: "2026-12-01T00:00:00Z" })), [409, "overlaps_earlier_assignment"], "also the same creator");
      const moved = await assign(w, bo, { code: "Move", starts_at: "2026-12-15T00:00:00Z" });
      assert.equal(moved.status, 201, moved.text);
      const voided = await end(w, bo, moved.json.id, { ends_at: moved.json.starts_at });
      assert.deepEqual([voided.status, voided.json.ends_at], [200, "2026-12-15T00:00:00.000Z"]);
      const again = await assign(w, bo, { code: "MOVE" });
      assert.deepEqual([again.status, again.json.starts_at], [201, NOW]);
      assert.deepEqual((await listed(w)).map((c) => [c.key, c.codes.map((x: Json) => [x.code, x.starts_at, x.ends_at])]), [
        ["ana", [["MOVE", "2026-12-10T00:00:00.000Z", "2026-12-15T00:00:00.000Z"]]],
        ["bo", [["Move", "2026-12-15T00:00:00.000Z", "2026-12-15T00:00:00.000Z"], ["MOVE", NOW, null]]],
      ]);
    });

    it("gives a code one owner when two requests arrive at once", async () => {
      clock = new Date(NOW);
      const w = await workspace();
      const [ana, bo] = [await creator(w, "ana"), await creator(w, "bo")];
      for (let round = 0; round < 8; round++) {
        const results = await Promise.all([assign(w, ana, { code: `RACE${round}` }), assign(w, bo, { code: `race${round}` })]);
        assert.deepEqual(results.map((r) => r.status).sort(), [201, 409], results.map((r) => r.text).join(" "));
        const [won, lost] = [results.find((r) => r.status === 201)!, results.find((r) => r.status === 409)!];
        assert.equal(lost.json.error, "code_in_use");
        assert.equal(lost.json.creator.key, won === results[0] ? "ana" : "bo", "the loser is told who holds the code");
      }
    });

    it("keeps two workspaces apart, and the database refuses a code for another workspace's creator", async () => {
      clock = new Date(NOW);
      const [a, b] = [await workspace(), await workspace()];
      const inA = await owner(a, "ana", "SAME");
      const inB = await owner(b, "ana", "SAME");
      assert.deepEqual((await listed(a)).map((c) => [c.id, c.codes.map((x: Json) => x.id)]), [[inA.id, [inA.codeId]]]);
      assert.deepEqual((await listed(b)).map((c) => c.id), [inB.id]);
      assert.equal((await call("PATCH", `${admin(a)}/creators/${inB.id}`, { body: { name: "Taken" } })).status, 404);
      assert.equal((await call("DELETE", `${admin(a)}/creators/${inB.id}`)).status, 404);
      assert.equal((await assign(a, inB.id, { code: "NEW" })).status, 404);
      assert.equal((await end(a, inB.id, inB.codeId)).status, 404);
      assert.equal((await end(a, inA.id, inB.codeId)).status, 404);
      assert.equal((await listed(b))[0]!.codes[0].ends_at, null);
      await assert.rejects(
        t.db.execute(sql`INSERT INTO creator_codes (workspace_id, creator_id, code, starts_at) VALUES (${a.workspaceId}::uuid, ${inB.id}::uuid, 'FOREIGN', now())`),
        (e: unknown) => (e as { cause?: { constraint?: string } }).cause?.constraint === "creator_codes_creator_fk",
      );
    });

    it("deletes both tables' rows when the store is erased", async () => {
      clock = new Date(NOW);
      const shop = { shopId: "3001", shopDomain: "erased-store.myshopify.com" };
      const provisioned = await bridge("provision", shop);
      assert.equal(provisioned.status, 200, provisioned.text);
      const w = { slug: provisioned.json.workspaceId } as Workspace;
      await owner(w, "ana", "ANA10");
      const rows = async () => (await t.db.execute<{ n: number }>(sql`
        SELECT ((SELECT count(*) FROM creators WHERE workspace_id = ${provisioned.json.workspaceId}::uuid)
              + (SELECT count(*) FROM creator_codes WHERE workspace_id = ${provisioned.json.workspaceId}::uuid))::int AS n`)).rows[0]!.n;
      assert.equal(await rows(), 2);
      assert.equal((await bridge("redact-shop", shop)).status, 200);
      assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
      assert.equal(await rows(), 0);
    });
  });

  /** A signed post of the public Shopify app's server to the bridge. */
  async function bridge(action: string, body: Json) {
    const path = `/v1/host/shopify/shell/${action}`;
    const raw = JSON.stringify({ installationGeneration: 1, ...body });
    const timestamp = String(Math.floor(clock.getTime() / 1000));
    const nonce = randomBytes(16).toString("hex");
    return call("POST", path, {
      raw,
      headers: { "x-archway-timestamp": timestamp, "x-archway-nonce": nonce, "x-archway-signature": signShopifyShellRequest(SHELL_SECRET, { path, timestamp, nonce, body: raw }) },
    });
  }
});
