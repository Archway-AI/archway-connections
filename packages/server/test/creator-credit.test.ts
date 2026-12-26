// Creator credit from discount codes, on a real PostgreSQL, through the HTTP routes, with signed orders.
//   1. The creators and codes routes: validation, one case rule, history without silent back-credit, one owner under concurrency, and tenant isolation.
//   2. The report: which order credits whom, when an order is left out, and what money it adds.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { createApp } from "../src/app.ts";
import { creatorCreditReport, creditQuery } from "../src/creators/credit-report.ts";
import type { CreatorCreditReport } from "../src/creators/credit-report.ts";
import { runWithWorkspaceScope } from "../src/db/client.ts";
import { inTransaction } from "../src/deps.ts";
import { erasePerson, pruneOnce } from "../src/lifecycle.ts";
import { pruneAttribution } from "../src/order-attribution.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { runShopifyErasures } from "../src/sources/shopify-shell-erasure.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { ADMIN_KEY, createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const SHELL_SECRET = "shopify-shell-test-secret-0123456789abcdef";
const NOW = "2026-12-20T12:00:00.000Z";
/** Before every order of these tests. */
const EARLY = "2026-12-01T00:00:00.000Z";

/** A request body. Answers are read as `JSON.parse` returns them, as in helpers.ts. */
type Body = Record<string, unknown>;
type Listed = { id: string; key: string; name: string; codes: { id: string; code: string; starts_at: string; ends_at: string | null }[] };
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
    return { status: res.status, text, headers: res.headers, json: text.startsWith("{") ? JSON.parse(text) : {} };
  };

  let shops = 0;
  const workspace = () => seedWorkspace(t, { slug: `maker-${++shops}` });
  const admin = (w: Workspace) => `/admin/v1/workspaces/${w.slug}`;

  const creator = async (w: Workspace, key: string): Promise<string> => {
    const r = await call("POST", `${admin(w)}/creators`, { body: { key, name: `Creator ${key}` } });
    assert.equal(r.status, 201, r.text);
    return r.json.id;
  };
  const assign = (w: Workspace, id: string, body: Body) => call("POST", `${admin(w)}/creators/${id}/codes`, { body });
  const end = (w: Workspace, id: string, codeId: string, body: Body = {}) => call("POST", `${admin(w)}/creators/${id}/codes/${codeId}/end`, { body });
  /** A new creator that has held `code` since before the orders. */
  const owner = async (w: Workspace, key: string, code: string, startsAt = EARLY): Promise<{ id: string; codeId: string }> => {
    const id = await creator(w, key);
    const r = await assign(w, id, { code, starts_at: startsAt });
    assert.equal(r.status, 201, r.text);
    return { id, codeId: r.json.id };
  };
  const listed = async (w: Workspace): Promise<Listed[]> => {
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
      for (const body of [{ code: "A", starts_at: "yesterday" }, { code: "A", starts_at: "2026-12-01T00:00:00" }, { code: "A", starts_at: "1999-12-31T23:59:59Z" }, { code: "A", starts_at: "0000-01-01T00:00:00Z" }, { code: "A", ends_at: NOW }, { starts_at: NOW }, { code: 10 }]) {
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
      assert.equal((await listed(w))[0]!.codes[0]!.code, "ANA10", "stored as entered, trimmed");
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
      const error = async (p: ReturnType<typeof call>) => {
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
      assert.deepEqual((await listed(w)).map((c) => [c.key, c.codes.map((x) => [x.code, x.starts_at, x.ends_at])]), [
        ["ana", [["MOVE", "2026-12-10T00:00:00.000Z", "2026-12-15T00:00:00.000Z"]]],
        ["bo", [["Move", "2026-12-15T00:00:00.000Z", "2026-12-15T00:00:00.000Z"], ["MOVE", NOW, null]]],
      ]);
    });

    it("lets a mistaken assignment be voided and the code given to its real owner from an earlier time", async () => {
      clock = new Date(NOW);
      const w = await workspace();
      await paid(w, "4201", { codes: ["ANA10"], at: "2026-12-18T10:00:00.000Z" });
      const ben = await creator(w, "ben");
      const mistake = await assign(w, ben, { code: "ANA10" });
      assert.equal(mistake.status, 201, mistake.text);
      assert.equal((await end(w, ben, mistake.json.id, { ends_at: mistake.json.starts_at })).status, 200);
      await owner(w, "ana", "ANA10", "2026-12-01T00:00:00.000Z");
      const report = await creditOf(w);
      assert.deepEqual([money(report, "ana"), money(report, "ben")], [[1, 5000, 0, 5000], [0, 0, 0, 0]]);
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
      assert.deepEqual((await listed(a)).map((c) => [c.id, c.codes.map((x) => x.id)]), [[inA.id, [inA.codeId]]]);
      assert.deepEqual((await listed(b)).map((c) => c.id), [inB.id]);
      assert.equal((await call("PATCH", `${admin(a)}/creators/${inB.id}`, { body: { name: "Taken" } })).status, 404);
      assert.equal((await call("DELETE", `${admin(a)}/creators/${inB.id}`)).status, 404);
      assert.equal((await assign(a, inB.id, { code: "NEW" })).status, 404);
      assert.equal((await end(a, inB.id, inB.codeId)).status, 404);
      assert.equal((await end(a, inA.id, inB.codeId)).status, 404);
      assert.equal((await listed(b))[0]!.codes[0]!.ends_at, null);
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

  /** A signed Shopify delivery to the engine source, or to a `shopify` webhook source. */
  const deliver = async (w: Workspace, path: string, secret: string, topic: string, body: Body) => {
    const raw = JSON.stringify(body);
    const r = await call("POST", path, {
      raw,
      headers: { "x-shopify-topic": topic, "x-shopify-shop-domain": `${w.slug}.example.com`, "x-shopify-hmac-sha256": signShopifyBody(raw, secret), "x-shopify-webhook-id": `wh_${randomBytes(8).toString("hex")}` },
    });
    assert.deepEqual([r.status, r.json.status], [202, "accepted"], r.text);
  };
  const codesOf = (codes: readonly string[]) => ({ discount_applications: codes.map((code) => ({ type: "discount_code", code })) });
  type Order = { codes?: string[]; at?: string; minor?: number; currency?: string; consent?: "denied" | "unknown" | "analytics" | "marketing"; cid?: string; touches?: Body[]; email?: string; bodyConsent?: "marketing" };
  /** A paid order from the engine source. Without `consent` the order states none, and the consent gate removes its order id. */
  const paid = (w: Workspace, id: string, o: Order = {}) => {
    const attributes = o.consent
      ? [{ name: "__archway_consent", value: o.consent }, ...(o.cid ? [{ name: "__archway_cid", value: o.cid }] : []), ...(o.touches ? [{ name: "__archway_touches", value: JSON.stringify({ v: 1, items: o.touches }) }] : [])]
      : [];
    return deliver(w, "/v1/sources/engine", w.engineSecret, "orders/paid", {
      id, currency: o.currency ?? "USD", totalMinor: String(o.minor ?? 5000), processed_at: o.at ?? "2026-12-19T10:00:00.000Z",
      ...(o.email ? { email: o.email } : {}), ...(o.bodyConsent ? { consent_scope: o.bodyConsent } : {}), ...(attributes.length ? { note_attributes: attributes } : {}), ...codesOf(o.codes ?? ["ANA10"]),
    });
  };
  const refund = (w: Workspace, orderId: string, refundId: string, minor: number, currency = "USD") =>
    deliver(w, "/v1/sources/engine", w.engineSecret, "refunds/create", { order_id: orderId, refundId, amountMinor: String(minor), currency, processed_at: "2026-12-19T11:00:00.000Z" });

  const creditOf = async (w: Workspace, query = "days=30"): Promise<CreatorCreditReport> => {
    const r = await call("GET", `${admin(w)}/creator-credit?${query}`);
    assert.equal(r.status, 200, r.text);
    assert.match(r.headers.get("cache-control") ?? "", /no-store/);
    return r.json as unknown as CreatorCreditReport;
  };
  /** Orders, gross, refunds and net of one creator, or of the totals. */
  const money = (r: CreatorCreditReport, key?: string) => {
    const m = key === undefined ? r.totals : r.creators.find((c) => c.key === key)!;
    return [m.credited_orders, m.credited_gross_revenue_minor, m.credited_refunds_minor, m.credited_net_revenue_minor];
  };
  const eventsOf = async (w: Workspace, name = "purchase") =>
    (await t.db.execute<{ event_id: string; trust: number; consent_scope: string; payload: { properties: Body } }>(sql`
      SELECT event_id, trust, consent_scope, payload FROM events WHERE workspace_id = ${w.workspaceId}::uuid AND event_name = ${name} ORDER BY received_at, id`)).rows;
  /** A workspace in which `ana` has held `ANA10` since before the orders. */
  const shopWithAna = async (): Promise<Workspace> => {
    clock = new Date(NOW);
    const w = await workspace();
    await owner(w, "ana", "ANA10");
    return w;
  };
  const webhooks = async (w: Workspace, scope: "analytics" | "unknown") => {
    // Each source has its own secret: two sources cannot share one.
    const secret = `webhook-signing-secret-${randomBytes(16).toString("hex")}`;
    const source = await call("POST", `${admin(w)}/sources`, { body: { kind: "shopify", name: "shop-webhooks", hmac_secret: secret, default_consent_scope: scope } });
    assert.equal(source.status, 201, source.text);
    return (topic: string, body: Body) => deliver(w, `/v1/sources/webhooks/shopify/${source.json.id}`, secret, topic, body);
  };
  /** A provisioned store of the public Shopify app, in which `ana` holds `ANA10`. */
  const appStore = async (shop: { shopId: string; shopDomain: string }) => {
    clock = new Date(NOW);
    const provisioned = await bridge("provision", shop);
    assert.equal(provisioned.status, 200, provisioned.text);
    const id = provisioned.json.workspaceId as string;
    const w = { slug: id, workspaceId: id } as Workspace;
    await owner(w, "ana", "ANA10");
    const event = async (topic: "orders/paid" | "order_transactions/create", body: Body) => {
      const r = await bridge("order-event", { ...shop, topic, body: JSON.stringify(body) });
      assert.deepEqual([r.status, r.json.status], [200, "accepted"], r.text);
    };
    const order = (orderId: number) => event("orders/paid", { id: orderId, order_number: 1001, currency: "USD", total_price: "25.00", processed_at: "2026-12-20T11:00:00.000Z", ...codesOf(["ana10"]) });
    return { w, order, event, publishableKey: provisioned.json.pixel.publishableKey as string };
  };

  describe("the credit report", () => {
    it("credits an order with no stated consent from the engine route, net of a partial refund", async () => {
      const w = await shopWithAna();
      await paid(w, "1001");
      await refund(w, "1001", "re_1", 1200);
      const [stored] = await eventsOf(w);
      assert.deepEqual([stored!.consent_scope, stored!.payload.properties.order_id, stored!.event_id], ["unknown", undefined, "purchase_1001"], "the consent gate removed the order id");
      const report = await creditOf(w);
      assert.deepEqual(report, {
        workspace_id: w.workspaceId, window: { days: 30, from: "2026-11-20T12:00:00.000Z", to: NOW }, currency: "USD", model: "discount_code",
        privacy: { order_source: "verified_purchases", refused_orders: "left_out" },
        creators: [{
          creator_id: report.creators[0]!.creator_id, key: "ana", name: "Creator ana",
          credited_orders: 1, credited_gross_revenue_minor: 5000, credited_refunds_minor: 1200, credited_net_revenue_minor: 3800, other_currency_orders: 0,
          codes: [{ code: "ANA10", starts_at: EARLY, ends_at: null, credited_orders: 1, credited_net_revenue_minor: 3800 }],
        }],
        totals: { credited_orders: 1, credited_gross_revenue_minor: 5000, credited_refunds_minor: 1200, credited_net_revenue_minor: 3800, other_currency_orders: 0, refused_orders: 0, unidentified_orders: 0 },
      });
    });

    it("credits an order from the Shopify app bridge, net of a partial refund", async () => {
      const store = await appStore({ shopId: "3101", shopDomain: "bridge-store.myshopify.com" });
      await store.order(5001);
      await store.event("order_transactions/create", { id: 9001, order_id: 5001, kind: "refund", status: "success", amount: "5.00", currency: "USD", processed_at: "2026-12-20T11:30:00.000Z" });
      const report = await creditOf(store.w);
      assert.deepEqual(money(report, "ana"), [1, 2500, 500, 2000]);
      assert.equal(report.totals.refused_orders, 0);
    });

    it("leaves out an order whose cart says denied, or anything but a consent, and counts it", async () => {
      const w = await shopWithAna();
      await paid(w, "2001", { consent: "denied" });
      await paid(w, "2002", { consent: "analytics" });
      await paid(w, "2003", { consent: "unknown" });
      const report = await creditOf(w);
      assert.deepEqual(money(report), [1, 5000, 0, 5000], "a cart that allows analytics and refuses marketing is credited");
      assert.equal(report.totals.refused_orders, 2);
    });

    it("leaves an order out after the shopper withdraws analytics consent, and not after a marketing refusal", async () => {
      const w = await shopWithAna();
      await paid(w, "2101", { consent: "marketing", cid: "v_credit_w1" });
      const withdraw = async (scope: "analytics" | "denied", at: string) => {
        const r = await call("POST", "/v1/track", {
          headers: { authorization: `Bearer ${w.writeKey}` },
          body: { event_id: `withdraw_${scope}`, event_name: "consent_updated", occurred_at: at, identity: { instance_id: "v_credit_w1" }, consent: { scope } },
        });
        assert.equal(r.status, 202, r.text);
      };
      assert.deepEqual(money(await creditOf(w)), [1, 5000, 0, 5000]);
      await withdraw("analytics", "2026-12-20T11:00:00.000Z");
      assert.deepEqual(money(await creditOf(w)), [1, 5000, 0, 5000], "a refusal of marketing consent does not count");
      await withdraw("denied", "2026-12-20T11:30:00.000Z");
      const report = await creditOf(w);
      assert.deepEqual([money(report), report.totals.refused_orders], [[0, 0, 0, 0], 1]);
      // Prune empties the facts that the view hides and leaves only a closure of the order. The order stays out.
      await pruneOnce(t.deps);
      const fact = await t.db.execute<{ order_hash: string | null; visitor_hash: string | null }>(sql`SELECT order_hash, visitor_hash FROM order_attribution WHERE workspace_id = ${w.workspaceId}::uuid`);
      assert.deepEqual(fact.rows, [{ order_hash: null, visitor_hash: null }]);
      const pruned = await creditOf(w);
      assert.deepEqual([money(pruned), pruned.totals.refused_orders], [[0, 0, 0, 0], 1]);
    });

    it("leaves out an order whose copies disagree, before a prune as after it", async () => {
      const w = await shopWithAna();
      await paid(w, "2201", { consent: "analytics", cid: "v_credit_d1" });
      assert.deepEqual(money(await creditOf(w)), [1, 5000, 0, 5000]);
      const raw = JSON.stringify({
        id: "2201", currency: "USD", totalMinor: "5000", processed_at: "2026-12-19T10:00:00.000Z", ...codesOf(["ANA10"]),
        note_attributes: [{ name: "__archway_consent", value: "analytics" }, { name: "__archway_cid", value: "v_credit_d2" }],
      });
      const again = await call("POST", "/v1/sources/engine", {
        raw,
        headers: { "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": `${w.slug}.example.com`, "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret), "x-shopify-webhook-id": `wh_${randomBytes(8).toString("hex")}` },
      });
      assert.equal(again.json.status, "duplicate", again.text);
      const before = await creditOf(w);
      assert.deepEqual([money(before), before.totals.refused_orders], [[0, 0, 0, 0], 1]);
      await pruneOnce(t.deps);
      const after = await creditOf(w);
      assert.deepEqual([money(after), after.totals.refused_orders], [[0, 0, 0, 0], 1]);
    });

    it("leaves out an erased shopper's order that is still stored, and counts nothing for one that the erasure deleted", async () => {
      const w = await shopWithAna();
      await paid(w, "2201", { email: "kept.shopper@example.com" });
      // The body states its own consent, so the event keeps the email and an erasure can find it. A cart's consent never changes the event's.
      await paid(w, "2202", { email: "deleted.shopper@example.com", bodyConsent: "marketing" });
      assert.deepEqual(money(await creditOf(w)), [2, 10_000, 0, 10_000]);

      await erasePerson(t.deps, w.workspaceId, { email: "kept.shopper@example.com" });
      assert.equal((await eventsOf(w)).length, 2, "below analytics consent the event holds no email, so the erasure does not find it");
      const kept = await creditOf(w);
      assert.deepEqual([money(kept), kept.totals.refused_orders], [[1, 5000, 0, 5000], 1]);

      await erasePerson(t.deps, w.workspaceId, { email: "deleted.shopper@example.com" });
      assert.equal((await eventsOf(w)).length, 1);
      const deleted = await creditOf(w);
      assert.deepEqual([money(deleted), deleted.totals.refused_orders], [[0, 0, 0, 0], 1]);
    });

    it("leaves out an app bridge order that a denied pixel purchase names", async () => {
      const store = await appStore({ shopId: "3102", shopDomain: "denied-store.myshopify.com" });
      await store.order(5002);
      await store.order(5003);
      assert.deepEqual(money(await creditOf(store.w)), [2, 5000, 0, 5000]);
      // A browser post: its key is in the body, and it has no admin header.
      const denied = await app.request("/v1/batch", {
        method: "POST",
        body: JSON.stringify({
          writeKey: store.publishableKey,
          events: [{
            event_id: "purchase_5002", event_name: "checkout_completed", occurred_at: "2026-12-20T11:00:05.000Z", clientId: "browser-denied",
            consent: { scope: "denied", analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" },
            data: { checkout: { token: "tok-denied", currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, order: { id: "5002" } } },
          }],
        }),
      });
      assert.equal(denied.status, 202, await denied.text());
      const report = await creditOf(store.w);
      assert.deepEqual([money(report), report.totals.refused_orders], [[1, 2500, 0, 2500], 1]);
    });

    it("credits every case of a code to its one owner", async () => {
      const w = await shopWithAna();
      for (const [id, code] of [["3001", "ANA10"], ["3002", "ana10"], ["3003", " Ana10 "], ["3004", "ANA100"]] as const) await paid(w, id, { codes: [code] });
      assert.deepEqual(money(await creditOf(w), "ana"), [3, 15_000, 0, 15_000]);
    });

    it("credits by the time of the order: from the start, up to but not at the end, and a moved code keeps its old orders", async () => {
      clock = new Date(NOW);
      const w = await workspace();
      const ana = await owner(w, "ana", "MOVE", "2026-12-15T00:00:00.000Z");
      assert.equal((await end(w, ana.id, ana.codeId, { ends_at: "2026-12-17T00:00:00.000Z" })).status, 200);
      await owner(w, "bo", "move", "2026-12-17T00:00:00.000Z");
      const order = (id: string, at: string, minor: number, code = "MOVE") => paid(w, id, { codes: [code], at, minor });
      await order("4001", "2026-12-14T23:59:59.999Z", 100);
      await order("4002", "2026-12-15T00:00:00.000Z", 200);
      await order("4003", "2026-12-16T23:59:59.999Z", 400);
      await order("4004", "2026-12-17T00:00:00.000Z", 800);
      // A code with an end and no successor: the order at its end is nobody's.
      const cy = await owner(w, "cy", "CY", "2026-12-15T00:00:00.000Z");
      assert.equal((await end(w, cy.id, cy.codeId, { ends_at: "2026-12-16T00:00:00.000Z" })).status, 200);
      await order("4005", "2026-12-16T00:00:00.000Z", 1600, "CY");
      // A voided assignment, ended at its start, never credits.
      const dee = await owner(w, "dee", "VOID", "2026-12-15T00:00:00.000Z");
      assert.equal((await end(w, dee.id, dee.codeId, { ends_at: "2026-12-15T00:00:00.000Z" })).status, 200);
      await order("4006", "2026-12-15T00:00:00.000Z", 3200, "VOID");

      const report = await creditOf(w);
      assert.deepEqual(report.creators.map((c) => [c.key, c.credited_orders, c.credited_net_revenue_minor]), [["bo", 1, 800], ["ana", 2, 600], ["cy", 0, 0], ["dee", 0, 0]]);
      assert.deepEqual(money(report), [3, 1400, 0, 1400]);
    });

    it("credits a stored order only to a start that reaches back to it", async () => {
      clock = new Date(NOW);
      const w = await workspace();
      await paid(w, "4101", { codes: ["LATE"], at: "2026-12-18T10:00:00.000Z" });
      await paid(w, "4102", { codes: ["STATED"], at: "2026-12-18T10:00:00.000Z" });
      const late = await creator(w, "late");
      assert.equal((await assign(w, late, { code: "LATE" })).status, 201);
      await owner(w, "stated", "STATED", "2026-12-18T00:00:00.000Z");
      const report = await creditOf(w);
      assert.deepEqual([money(report, "late"), money(report, "stated")], [[0, 0, 0, 0], [1, 5000, 0, 5000]]);
    });

    it("gives one order to one creator: the first listed code that a creator owns", async () => {
      clock = new Date(NOW);
      const w = await workspace();
      const ana = await owner(w, "ana", "ANA");
      assert.equal((await assign(w, ana.id, { code: "ANA2", starts_at: EARLY })).status, 201);
      await owner(w, "bo", "BO");
      await paid(w, "5001", { codes: ["BO", "ANA"], minor: 100 });
      await paid(w, "5002", { codes: ["ANA", "BO"], minor: 200 });
      await paid(w, "5003", { codes: ["WELCOME", "BO"], minor: 400 });
      await paid(w, "5004", { codes: ["ANA2", "ANA"], minor: 800 });
      const report = await creditOf(w);
      assert.deepEqual([money(report, "ana"), money(report, "bo"), money(report)], [[2, 1000, 0, 1000], [2, 500, 0, 500], [4, 1500, 0, 1500]]);
      assert.deepEqual(report.creators.find((c) => c.key === "ana")!.codes.map((c) => [c.code, c.credited_orders, c.credited_net_revenue_minor]), [["ANA", 1, 200], ["ANA2", 1, 800]]);
    });

    it("reads `coupon` when an event has no list of codes", async () => {
      const w = await shopWithAna();
      const r = await call("POST", "/v1/track", {
        headers: { authorization: `Bearer ${w.writeKey}` },
        body: {
          event_id: "server_6001", event_name: "purchase", source: "server", occurred_at: "2026-12-20T11:00:00.000Z", identity: { instance_id: "srv_6001" }, consent: { scope: "analytics" },
          properties: { order_id: "6001", value_minor: 700, currency: "USD", coupon: "ana10" },
        },
      });
      assert.equal(r.status, 202, r.text);
      assert.deepEqual(money(await creditOf(w), "ana"), [1, 700, 0, 700]);
    });

    it("counts one order that two sources sent once, with the first copy's money, and its refund once", async () => {
      const w = await shopWithAna();
      const send = await webhooks(w, "analytics");
      await paid(w, "7001", { minor: 5000 });
      clock = new Date("2026-12-20T12:00:05.000Z");
      await send("orders/paid", { id: 7001, order_number: 1001, financial_status: "paid", currency: "USD", subtotal_price: "45.00", updated_at: "2026-12-20T11:59:00.000Z", ...codesOf(["ANA10"]) });
      const shopRefund = { id: "re_7001", order_id: "7001", processed_at: "2026-12-20T11:59:30.000Z", transactions: [{ kind: "refund", status: "success", amount: "12.00", currency: "USD" }] };
      await deliver(w, "/v1/sources/engine", w.engineSecret, "refunds/create", shopRefund);
      await send("refunds/create", { ...shopRefund, updated_at: "2026-12-20T11:59:30.000Z" });
      assert.deepEqual([(await eventsOf(w)).length, (await eventsOf(w, "refund")).length], [2, 2], "each source stored its own copy");
      assert.deepEqual(money(await creditOf(w), "ana"), [1, 5000, 1200, 3800]);
      // The order's time is that of the copy that is used, so the window takes the order once. The engine copy is from before this window, the webhook copy from inside it.
      clock = new Date("2026-12-20T12:00:05.000Z");
      assert.deepEqual(money(await creditOf(w, "days=1")), [0, 0, 0, 0]);
    });

    it("gives no credit to a webhook order below analytics consent, and counts it as unidentified", async () => {
      const w = await shopWithAna();
      const send = await webhooks(w, "unknown");
      const order = (id: number, code: string) => send("orders/paid", { id, order_number: id, financial_status: "paid", currency: "USD", subtotal_price: "45.00", updated_at: "2026-12-20T11:59:00.000Z", ...codesOf([code]) });
      await order(7101, "ANA10");
      await order(7102, "SOMEONE-ELSE");
      const stored = await eventsOf(w);
      assert.deepEqual(stored.map((e) => [e.payload.properties.order_id, e.event_id.startsWith("purchase_")]), [[undefined, false], [undefined, false]]);
      const report = await creditOf(w);
      assert.deepEqual([money(report), report.totals.unidentified_orders, report.currency], [[0, 0, 0, 0], 1, null]);
    });

    it("gives no credit for a browser purchase", async () => {
      const w = await shopWithAna();
      const r = await call("POST", "/v1/track", {
        headers: { authorization: `Bearer ${w.writeKey}` },
        body: {
          event_id: "purchase_8001", event_name: "purchase", occurred_at: "2026-12-20T11:00:00.000Z", identity: { instance_id: "v_browser" }, consent: { scope: "marketing" },
          properties: { order_id: "8001", value_minor: 900, currency: "USD", coupon: "ANA10", discount_codes: ["ANA10"] },
        },
      });
      assert.equal(r.status, 202, r.text);
      assert.deepEqual((await eventsOf(w)).map((e) => [e.trust, e.payload.properties.coupon]), [[1, "ANA10"]]);
      const report = await creditOf(w);
      assert.deepEqual([money(report), report.totals.refused_orders, report.totals.unidentified_orders], [[0, 0, 0, 0], 0, 0]);
    });

    it("reports one currency, counts the others, and never subtracts more than the purchase", async () => {
      const w = await shopWithAna();
      await paid(w, "9001", { minor: 1000 });
      await refund(w, "9001", "re_a", 800);
      await refund(w, "9001", "re_b", 900);
      await refund(w, "9001", "re_eur", 100, "EUR");
      await paid(w, "9002", { minor: 2000 });
      await paid(w, "9003", { minor: 3100, currency: "EUR" });
      const dollars = await creditOf(w);
      assert.deepEqual([dollars.currency, money(dollars), dollars.totals.other_currency_orders], ["USD", [2, 3000, 1000, 2000], 1]);
      const euros = await creditOf(w, "days=30&currency=eur");
      assert.deepEqual([euros.currency, money(euros), money(euros, "ana"), euros.totals.other_currency_orders], ["EUR", [1, 3100, 0, 3100], [1, 3100, 0, 3100], 2]);
      for (const q of ["days=0", "days=366", "days=abc", "currency=US", "currency=EURO"]) assert.equal((await call("GET", `${admin(w)}/creator-credit?${q}`)).status, 400, q);
      assert.equal((await call("GET", "/admin/v1/workspaces/nope/creator-credit")).status, 404);
    });

    it("credits the code's creator for an order that a link also has, and leaves the link report as it was", async () => {
      // The link exists before the touch that names it.
      clock = new Date("2026-12-19T08:00:00.000Z");
      const w = await workspace();
      const link = await call("POST", `${admin(w)}/links`, { body: { code: `credit-${shops}`, target_url: "https://shop.example.com/", utm_params: { utm_source: "creator", utm_content: "bo-link" } } });
      assert.equal(link.status, 201, link.text);
      clock = new Date(NOW);
      await paid(w, "9101", { consent: "marketing", cid: "v_credit_link", touches: [{ ts: "2026-12-19T09:00:00.000Z", dir: 0, lp: "/", us: "creator", ux: "bo-link" }] });
      const linkReport = async () => (await call("GET", `${admin(w)}/links/attribution?days=30`)).json;
      const before = await linkReport();
      assert.equal(before.totals.attributed_orders, 1, JSON.stringify(before));
      await owner(w, "ana", "ANA10");
      assert.deepEqual(money(await creditOf(w), "ana"), [1, 5000, 0, 5000]);
      assert.deepEqual(await linkReport(), before);
    });

    it("reports only its own workspace", async () => {
      const [a, b] = [await shopWithAna(), await shopWithAna()];
      await paid(a, "9201", { minor: 100 });
      await paid(b, "9201", { minor: 200 });
      const [ra, rb] = [await creditOf(a), await creditOf(b)];
      assert.deepEqual([money(ra), money(rb)], [[1, 100, 0, 100], [1, 200, 0, 200]]);
      assert.equal(ra.creators.length, 1);
      assert.notEqual(ra.creators[0]!.creator_id, rb.creators[0]!.creator_id);
    });

    it("holds no order id, event id, visitor or email", async () => {
      const w = await shopWithAna();
      await paid(w, "zzorder-1", { email: "private.buyer@example.com", consent: "marketing", cid: "zzvisitor-1" });
      await paid(w, "zzorder-2", { consent: "denied", cid: "zzvisitor-2" });
      await refund(w, "zzorder-1", "zzrefund-1", 100);
      const r = await call("GET", `${admin(w)}/creator-credit`);
      assert.equal(r.status, 200, r.text);
      assert.doesNotMatch(r.text, /zzorder|zzvisitor|zzrefund|purchase_|private\.buyer|@/);
    });

    it("takes an attribution record that holds no consent for silence, not for a refusal", async () => {
      const w = await shopWithAna();
      await paid(w, "2251");
      await paid(w, "2252", { consent: "denied" });
      await t.db.execute(sql`UPDATE order_attribution SET scope = 'none' WHERE workspace_id = ${w.workspaceId}::uuid`);
      const readable = await t.db.execute(sql`SELECT 1 FROM order_attribution_readable WHERE workspace_id = ${w.workspaceId}::uuid`);
      assert.equal(readable.rows.length, 0, "the view shows neither");
      const report = await creditOf(w);
      assert.deepEqual([money(report), report.totals.refused_orders], [[1, 5000, 0, 5000], 1]);
    });

    it("keeps an order out after the retention job emptied its attribution record", async () => {
      const w = await shopWithAna();
      await paid(w, "2261", { consent: "analytics", cid: "v_credit_e1" });
      await paid(w, "2262", { consent: "analytics", cid: "v_credit_e2" });
      const r = await call("POST", "/v1/track", {
        headers: { authorization: `Bearer ${w.writeKey}` },
        body: { event_id: "withdraw_e1", event_name: "consent_updated", occurred_at: "2026-12-20T11:30:00.000Z", identity: { instance_id: "v_credit_e1" }, consent: { scope: "denied" } },
      });
      assert.equal(r.status, 202, r.text);
      const before = new Date("2026-01-01T00:00:00.000Z");
      await pruneAttribution(t.deps, { factsBefore: before, refusalsBefore: before, batch: 5000 });
      const facts = await t.db.execute<{ order_id: string; scope: string }>(sql`SELECT order_id, scope FROM order_attribution WHERE workspace_id = ${w.workspaceId}::uuid ORDER BY order_id`);
      assert.deepEqual(facts.rows.map((f) => [f.order_id, f.scope]), [["2261", "none"], ["2262", "analytics"]]);
      const report = await creditOf(w);
      assert.deepEqual([money(report), report.totals.refused_orders], [[1, 5000, 0, 5000], 1]);
    });

    it("ends the credit with the retention of the attribution fact, also while a delivery still holds the event", async () => {
      const w = await shopWithAna();
      await paid(w, "2301", { consent: "analytics", cid: "v_credit_r1" });
      await paid(w, "2302");
      const r = await call("POST", "/v1/track", {
        headers: { authorization: `Bearer ${w.writeKey}` },
        body: { event_id: "withdraw_r1", event_name: "consent_updated", occurred_at: "2026-12-20T11:30:00.000Z", identity: { instance_id: "v_credit_r1" }, consent: { scope: "denied" } },
      });
      assert.equal(r.status, 202, r.text);
      const past = new Date("2027-12-20T12:00:00.000Z");
      for (let i = 0; i < 2; i++) await pruneAttribution(t.deps, { factsBefore: past, refusalsBefore: past, batch: 5000 });
      const facts = await t.db.execute(sql`SELECT 1 FROM order_attribution WHERE workspace_id = ${w.workspaceId}::uuid`);
      assert.deepEqual([facts.rows.length, (await eventsOf(w)).length], [0, 2]);
      // Nothing tells the shopper who withdrew (2301) from the one who said nothing (2302) any more, so neither counts.
      const report = await creditOf(w);
      assert.deepEqual([money(report), report.totals.refused_orders], [[0, 0, 0, 0], 2]);
    });

    it("judges an app bridge order by what its own hash reaches: visitor, date and erasure", async () => {
      const { w, order } = await appStore({ shopId: "7741", shopDomain: "credit-reach.myshopify.com" });
      const hash = (key: string) => createHash("sha256").update(`erasure:${key}`, "utf8").digest("hex");
      for (const id of [8201, 8202, 8203, 8204]) await order(id);
      // 8201 to 8203 reach a checkout, and through it a visitor. 8204 reaches nothing.
      for (const id of [8201, 8202, 8203]) {
        await t.db.execute(sql`INSERT INTO attribution_links (workspace_id, anchor_hash, key_hash, day) VALUES
          (${w.workspaceId}::uuid, ${hash(`order:${id}`)}, ${hash(`checkout:${id}`)}, '2026-12-20'), (${w.workspaceId}::uuid, ${hash(`checkout:${id}`)}, ${hash(`iid:${id}`)}, '2026-12-20')`);
      }
      const refuse = (id: number, until: string) => t.db.execute(sql`INSERT INTO attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until)
        VALUES (${w.workspaceId}::uuid, 'visitor', ${hash(`iid:${id}`)}, 'analytics', 'test', ${until}::timestamptz)`);
      await refuse(8201, "2026-12-20T11:00:00.000Z"); // the order's own time
      await refuse(8202, "2026-12-20T10:59:59.999Z"); // before the order: the shopper consented again
      await t.db.execute(sql`INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id) VALUES (${w.workspaceId}::uuid, ${hash("iid:8203")}, gen_random_uuid())`);
      const report = await creditOf(w);
      assert.deepEqual([money(report), report.totals.refused_orders], [[2, 5000, 0, 5000], 2]);
    });

    it("adds up refunds: ids with underscores, cumulative figures, another currency, and no browser refund", async () => {
      const w = await shopWithAna();
      const engineRefund = (body: Body) => deliver(w, "/v1/sources/engine", w.engineSecret, "refunds/create", { processed_at: "2026-12-19T11:00:00.000Z", ...body });
      for (const id of ["a_b_1", "cumul", "mixed", "plain"]) await paid(w, id);
      await refund(w, "a_b_1", "r_1", 700);
      await engineRefund({ order_id: "cumul", refundId: "c1", refundedMinor: "800", currency: "USD" });
      await engineRefund({ order_id: "cumul", refundId: "c2", refundedMinor: "1500", currency: "USD" });
      await refund(w, "mixed", "m1", 40);
      await refund(w, "mixed", "m2", 3, "EUR");
      await refund(w, "plain", "p1", 6);
      const browser = await call("POST", "/v1/track", {
        headers: { authorization: `Bearer ${w.writeKey}` },
        body: { event_id: "refund_plain_p2", event_name: "refund", occurred_at: "2026-12-20T11:00:00.000Z", identity: { instance_id: "v_browser" }, consent: { scope: "marketing" }, properties: { order_id: "plain", refund_id: "p2", refund_minor: 90, value_minor: 90, currency: "USD" } },
      });
      assert.equal(browser.status, 202, browser.text);
      // 700 + the largest cumulative figure 1500 + 40 + 6
      assert.deepEqual(money(await creditOf(w)), [4, 20_000, 2246, 17_754]);
    });

    it("reads the stored events a fixed number of times, however many orders it credits", async () => {
      const w = await shopWithAna();
      for (let i = 0; i < 30; i++) await paid(w, `bulk-${i}`);
      for (let i = 0; i < 10; i++) await refund(w, `bulk-${i}`, `r-${i}`, 100);
      await runWithWorkspaceScope(w.workspaceId, () => inTransaction(t.deps, async (tx) => {
        const rowsRead = async () => Number((await tx.db.execute<{ n: string }>(sql`SELECT seq_tup_read + idx_tup_fetch AS n FROM pg_stat_xact_user_tables WHERE relname = 'events'`)).rows[0]!.n);
        const before = await rowsRead();
        assert.deepEqual(money(await creatorCreditReport(tx, w.workspaceId)), [30, 150_000, 1000, 149_000]);
        const read = (await rowsRead()) - before;
        const stored = Number((await t.db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM events`)).rows[0]!.n);
        // Once for the purchases and once for the refunds. A lookup for each order would read them 30 times or more.
        assert.ok(read > 0 && read <= 3 * stored, `${read} rows read, ${stored} stored`);
      }));
    });

    it("does not compare every order with every code", async () => {
      const w = await shopWithAna();
      for (let i = 0; i < 20; i++) await paid(w, `many-${i}`);
      type Plan = { "Actual Rows": number; "Actual Loops": number; "Rows Removed by Filter"?: number; "Rows Removed by Join Filter"?: number; Plans?: Plan[] };
      const handled = (p: Plan): number =>
        (p["Actual Rows"] + (p["Rows Removed by Filter"] ?? 0) + (p["Rows Removed by Join Filter"] ?? 0)) * p["Actual Loops"] + (p.Plans ?? []).reduce((n, child) => n + handled(child), 0);
      const work = () => runWithWorkspaceScope(w.workspaceId, () => inTransaction(t.deps, async (tx) => {
        const plan = await tx.db.execute<{ "QUERY PLAN": { Plan: Plan }[] }>(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${creditQuery(w.workspaceId, EARLY, NOW)}`);
        return handled(plan.rows[0]!["QUERY PLAN"][0]!.Plan);
      }));
      const few = await work();
      const ben = await creator(w, "ben");
      await t.db.execute(sql`INSERT INTO creator_codes (workspace_id, creator_id, code, starts_at) SELECT ${w.workspaceId}::uuid, ${ben}::uuid, 'BEN' || g, ${EARLY}::timestamptz FROM generate_series(1, 500) g`);
      const many = await work();
      // Each code is read a few times to build the map. A join would add 20 orders x 500 codes = 10,000 rows.
      assert.ok(many - few <= 5 * 500, `${few} rows handled with 1 code, ${many} with 501`);
      assert.deepEqual(money(await creditOf(w), "ana"), [20, 100_000, 0, 100_000]);
    });

    it("never exposes creator credit on the Shopify app bridge during interleaving, Transaction 2 failure, or crash while preserving unstated-consent credit (N4)", async () => {
      const shop = { shopId: "7791", shopDomain: "credit-atomic.myshopify.com" };
      const { w, publishableKey } = await appStore(shop);
      let failTx2Hook: (() => Promise<void>) | undefined;
      const n4App = createApp({
        ...t.deps,
        shopifyShellSecret: SHELL_SECRET,
        attributionAfterRefusals: async () => {
          if (failTx2Hook) await failTx2Hook();
        },
      });
      const sendBridgeOrder = async (orderId: number, over: Body = {}) => {
        const path = "/v1/host/shopify/shell/order-event";
        const raw = JSON.stringify({
          installationGeneration: 1,
          ...shop,
          topic: "orders/paid",
          body: JSON.stringify({
            id: orderId,
            order_number: orderId,
            currency: "USD",
            total_price: "25.00",
            processed_at: "2026-12-20T11:00:00.000Z",
            checkout_token: `co_atomic_${orderId}`,
            email: `buyer-${orderId}@example.com`,
            customer: { id: 90_000 + orderId, email: `buyer-${orderId}@example.com` },
            ...codesOf(["ANA10"]),
            ...over,
          }),
        });
        const timestamp = String(Math.floor(clock.getTime() / 1000));
        const nonce = randomBytes(16).toString("hex");
        const res = await n4App.request(path, {
          method: "POST",
          body: raw,
          headers: {
            "content-type": "application/json",
            "x-archway-timestamp": timestamp,
            "x-archway-nonce": nonce,
            "x-archway-signature": signShopifyShellRequest(SHELL_SECRET, { path, timestamp, nonce, body: raw }),
          },
        });
        const text = await res.text();
        return { status: res.status, text, json: text.startsWith("{") ? JSON.parse(text) : {} };
      };

      // Pre-existing visitor withdrawal for v_prior_denied before the order arrives.
      const priorWithdraw = await app.request("/v1/batch", {
        method: "POST",
        body: JSON.stringify({
          writeKey: publishableKey,
          events: [{
            event_id: "withdraw_prior_denied",
            event_name: "consent_updated",
            occurred_at: "2026-12-20T11:30:00.000Z",
            clientId: "v_prior_denied",
            consent: { scope: "denied", analytics_storage: "denied", ad_storage: "denied" },
          }],
        }),
      });
      assert.equal(priorWithdraw.status, 202, await priorWithdraw.text());

      // 1. Mid-flight interleaving & crash inside the atomic purchase+attribution transaction:
      //    a concurrent `creatorCreditReport` sees ZERO credit (uncommitted transaction isolation), and aborting
      //    rolls back the entire purchase so no refused order is ever exposed in `events`.
      let midFlightReport: CreatorCreditReport | undefined;
      failTx2Hook = async () => {
        midFlightReport = await creatorCreditReport(t.deps, w.workspaceId);
        throw new Error("simulated crash before commit");
      };
      try {
        const rCrashed = await sendBridgeOrder(8800, { note_attributes: [{ name: "__archway_consent", value: "denied" }, { name: "__archway_cid", value: "v_denied_0" }] });
        assert.deepEqual([rCrashed.status, rCrashed.json], [503, { error: "retry" }]);
        assert.ok(midFlightReport, "mid-flight report ran concurrently inside the transaction");
        assert.deepEqual([money(midFlightReport), midFlightReport.totals.refused_orders], [[0, 0, 0, 0], 0], "uncommitted purchase never exposes credit mid-flight");
        const rolledBackCrash = await t.db.execute(sql`SELECT 1 FROM events WHERE workspace_id = ${w.workspaceId}::uuid AND event_id = 'purchase_8800'`);
        assert.equal(rolledBackCrash.rows.length, 0, "aborted transaction rolls back purchase_8800 completely");
      } finally {
        failTx2Hook = undefined;
      }

      // 2. Statement-level `order_attribution` failure (savepoint keeps the purchase event + refusals + links and replies 503):
      //    denied, unknown, unreadable, AND pre-existing withdrawn visitor orders ALL stay excluded from creator credit!
      await t.db.execute(sql`CREATE OR REPLACE FUNCTION fail_order_attr_stmt_n4() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'order_attribution unavailable'; END $$`);
      await t.db.execute(sql`CREATE TRIGGER fail_order_attr_stmt_n4 BEFORE INSERT ON order_attribution FOR EACH STATEMENT EXECUTE FUNCTION fail_order_attr_stmt_n4()`);
      try {
        // (a) Cart explicitly denied, unknown, and unreadable -> refused atomically without even touching order_attribution!
        const rDenied = await sendBridgeOrder(8801, { note_attributes: [{ name: "__archway_consent", value: "denied" }, { name: "__archway_cid", value: "v_denied_1" }] });
        assert.deepEqual([rDenied.status, rDenied.json.status], [200, "accepted"]);
        const rUnknown = await sendBridgeOrder(8802, { note_attributes: [{ name: "__archway_consent", value: "unknown" }] });
        assert.deepEqual([rUnknown.status, rUnknown.json.status], [200, "accepted"]);
        const rInvalid = await sendBridgeOrder(8803, { note_attributes: [{ name: "__archway_consent", value: "bogus_scope" }] });
        assert.deepEqual([rInvalid.status, rInvalid.json.status], [200, "accepted"]);

        // (b) Pre-existing withdrawn visitor on a consented cart -> statement trigger fails order_attribution insert,
        //     savepoint keeps order + fallback cart-visitor link and replies 503, AND credit report STILL refuses it!
        const rPrior = await sendBridgeOrder(8804, { note_attributes: [{ name: "__archway_consent", value: "marketing" }, { name: "__archway_cid", value: "v_prior_denied" }] });
        assert.deepEqual([rPrior.status, rPrior.json], [503, { error: "retry" }]);

        // (c) Consented coded order whose fact insert fails with 503 -> savepoint keeps order + fallback cart-visitor link.
        const rConsented = await sendBridgeOrder(8805, { note_attributes: [{ name: "__archway_consent", value: "marketing" }, { name: "__archway_cid", value: "v_late_withdraw" }] });
        assert.deepEqual([rConsented.status, rConsented.json], [503, { error: "retry" }]);
      } finally {
        await t.db.execute(sql`DROP TRIGGER fail_order_attr_stmt_n4 ON order_attribution`);
      }

      // Before v_late_withdraw withdraws, 8801..8804 are all refused (4) and 8805 is credited (1).
      const beforeLateWithdraw = await creditOf(w);
      assert.deepEqual([money(beforeLateWithdraw), beforeLateWithdraw.totals.refused_orders], [[1, 2500, 0, 2500], 4]);

      // Now v_late_withdraw withdraws analytics consent BEFORE Shopify retries 8805 -> fallback cart link blocks credit immediately!
      const lateWithdraw = await app.request("/v1/batch", {
        method: "POST",
        body: JSON.stringify({
          writeKey: publishableKey,
          events: [{
            event_id: "withdraw_late_after_tx1",
            event_name: "consent_updated",
            occurred_at: "2026-12-20T11:45:00.000Z",
            clientId: "v_late_withdraw",
            consent: { scope: "denied", analytics_storage: "denied", ad_storage: "denied" },
          }],
        }),
      });
      assert.equal(lateWithdraw.status, 202, await lateWithdraw.text());
      const afterLateWithdraw = await creditOf(w);
      assert.deepEqual([money(afterLateWithdraw), afterLateWithdraw.totals.refused_orders], [[0, 0, 0, 0], 5], "post-savepoint withdrawal blocks credit even before retry");

      // 3. If writing `attribution_refusals` itself fails inside Transaction 1, Transaction 1 rolls back WHOLE:
      //    no purchase event commits to `events`, and zero credit is exposed.
      await t.db.execute(sql`CREATE OR REPLACE FUNCTION fail_refusals_n4() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refusals table unavailable'; END $$`);
      await t.db.execute(sql`CREATE TRIGGER fail_refusals_n4 BEFORE INSERT ON attribution_refusals FOR EACH ROW EXECUTE FUNCTION fail_refusals_n4()`);
      try {
        const rFailRefusal = await sendBridgeOrder(8806, { note_attributes: [{ name: "__archway_consent", value: "denied" }] });
        assert.deepEqual([rFailRefusal.status, rFailRefusal.json], [503, { error: "retry" }]);
      } finally {
        await t.db.execute(sql`DROP TRIGGER fail_refusals_n4 ON attribution_refusals`);
      }
      const rolledBack = await t.db.execute(sql`SELECT 1 FROM events WHERE workspace_id = ${w.workspaceId}::uuid AND event_id = 'purchase_8806'`);
      assert.equal(rolledBack.rows.length, 0, "refused order must never commit to events when refusal persistence fails");
      assert.deepEqual([money(await creditOf(w)), (await creditOf(w)).totals.refused_orders], [[0, 0, 0, 0], 5]);

      // 4. Replaying the denied/withdrawn orders stays refused; a genuinely unstated order still earns credit!
      const replayDenied = await sendBridgeOrder(8801, { note_attributes: [{ name: "__archway_consent", value: "denied" }, { name: "__archway_cid", value: "v_denied_1" }] });
      assert.deepEqual([replayDenied.status, replayDenied.json.status], [200, "duplicate"]);
      const replayPrior = await sendBridgeOrder(8804, { note_attributes: [{ name: "__archway_consent", value: "marketing" }, { name: "__archway_cid", value: "v_prior_denied" }] });
      assert.deepEqual([replayPrior.status, replayPrior.json.status], [200, "duplicate"]);
      const unstated = await sendBridgeOrder(8807);
      assert.deepEqual([unstated.status, unstated.json.status], [200, "accepted"]);
      const finalReport = await creditOf(w);
      assert.deepEqual([money(finalReport, "ana"), finalReport.totals.refused_orders], [[1, 2500, 0, 2500], 5]);
    });
  });

  /** A signed post of the public Shopify app's server to the bridge. */
  async function bridge(action: string, body: Body) {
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
