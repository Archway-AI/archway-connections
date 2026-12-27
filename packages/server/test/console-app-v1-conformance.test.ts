// Comprehensive `archway.console-app.v1` plug-in conformance, RS256 OIDC (`storeScope: "optional"`),
// single-flight `/readyz`, DNS-pinned SSRF-safe JWKS, dual-credential rejection, audit actor stamping,
// and Node HTTP server hardening verification suite against live PostgreSQL 18.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { generateKeyPairSync, randomUUID, sign as signBytes, type KeyObject } from "node:crypto";
import type { ClientRequest, IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";
import { ConnectionsAdminClient } from "@archwayai/connections-mcp";
import { sql } from "drizzle-orm";
import { createApp, MAX_ADMIN_BODY_BYTES } from "../src/app.ts";
import { depsFromEnv } from "../src/config.ts";
import {
  buildStoreScope,
  CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS,
  createPinnedAppRegistry,
  parseStoreScope,
  resolveAppDeepLink,
  validateConsoleAppManifest,
} from "../src/console-app-manifest.ts";
import {
  DEFAULT_HEADERS_TIMEOUT_MS,
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  isBlockedIpAddress,
  normalizeUuidLower,
  parseStrictCanonicalHttpsUrl,
  resolveServerTimeouts,
} from "../src/console-http.ts";
import {
  assertUnambiguousAdminAuthMode,
  createConnectionsConsoleOidcResolver,
  createConsoleOidcVerifier,
  createStaticOrgScopeAuthorizer,
  JWKS_MAX_BYTES,
  parseConsoleOrgGrantsJson,
  parseConsoleStoreBindingsJson,
  pinnedJwksFetch,
  rejectDualCredentials,
  S2S_HEADER_NONCE,
  S2S_HEADER_SIGNATURE,
  S2S_HEADER_TIMESTAMP,
  validateConsoleOidcConfig,
  type ConsoleOidcConfig,
  type ConsoleOidcVerifier,
  type HttpsTransport,
} from "../src/console-oidc.ts";
import { lookupRecipients } from "../src/cdp/recipients.ts";
import { resolvePathnameFromRawUrl, startConnectionsServer } from "../src/http-server.ts";
import { actionLedgerConfigFromEnv, createActionLedgerBridge, receiptSigningBytes, RECEIPT_VERSION } from "../src/governance/action-ledger-bridge.ts";
import { Metrics } from "../src/metrics.ts";
import { startOpsServer } from "../src/ops-server.ts";
import { newWorkerState } from "../src/worker.ts";
import {
  ADMIN_KEY,
  countPoolSql,
  createTestApp,
  createTestDb,
  fakeAdapter,
  SECRET_KEY,
  seedWorkspace,
  type TestApp,
  fixtureCredentials,
} from "./helpers.ts";

const MANIFEST_URL = new URL("../../../console-app.manifest.json", import.meta.url);
const MANIFEST_RAW = JSON.parse(readFileSync(MANIFEST_URL, "utf8")) as Record<string, unknown>;

const ISSUER = "https://console.example.test";
const AUDIENCE = "https://api.connections.example.test";
const CLIENT_ID = "archway-connections-test";
const ORG_ID = "org_conformance_1";
const STORE_A = "11111111-1111-4111-8111-111111111111";
const STORE_B = "22222222-2222-4222-8222-222222222222";

async function callOn(
  targetApp: ReturnType<typeof createApp>,
  method: string,
  path: string,
  opts: { token?: string; headers?: Record<string, string>; body?: unknown } = {},
) {
  const headers: Record<string, string> = {
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
    ...opts.headers,
  };
  const res = await targetApp.request(path, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, json: json as Record<string, unknown>, text, headers: res.headers };
}

function base64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function createEphemeralIdp(initialKid = "conn-key-1", nowMs: () => number = Date.now) {
  let counter = 1;
  const makeKey = (kid: string) => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const exported = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    return {
      kid,
      privateKey,
      publicJwk: { ...exported, kid, use: "sig", alg: "RS256" },
    };
  };
  let active = makeKey(initialKid);
  let published = [active];

  return {
    issuer: ISSUER,
    audience: AUDIENCE,
    clientId: CLIENT_ID,
    currentKid: () => active.kid,
    jwks: () => ({ keys: published.map((k) => ({ ...k.publicJwk })) }),
    rotateKey(keepPrevious = false): string {
      counter += 1;
      const next = makeKey(`conn-key-${counter}`);
      active = next;
      published = keepPrevious ? [...published, next] : [next];
      return next.kid;
    },
    sign(
      claimsOverrides: Readonly<Record<string, unknown>> = {},
      opts: { kid?: string; headerOverrides?: Readonly<Record<string, unknown>>; privateKey?: KeyObject } = {},
    ): string {
      const nowSec = Math.floor(nowMs() / 1000);
      const header: Record<string, unknown> = {
        alg: "RS256",
        typ: "at+jwt",
        kid: opts.kid ?? active.kid,
        ...opts.headerOverrides,
      };
      for (const [k, v] of Object.entries(header)) {
        if (v === undefined) delete header[k];
      }
      const claims: Record<string, unknown> = {
        iss: ISSUER,
        aud: AUDIENCE,
        azp: CLIENT_ID,
        sub: "usr_operator_1",
        jti: randomUUID(),
        iat: nowSec,
        exp: nowSec + 900,
        actor_kind: "person",
        org_id: ORG_ID,
        org_role: "admin",
        store_id: STORE_A,
        ...claimsOverrides,
      };
      for (const [k, v] of Object.entries(claims)) {
        if (v === undefined) delete claims[k];
      }
      const encH = base64UrlJson(header);
      const encC = base64UrlJson(claims);
      const sig = signBytes("RSA-SHA256", Buffer.from(`${encH}.${encC}`, "ascii"), opts.privateKey ?? active.privateKey);
      return `${encH}.${encC}.${sig.toString("base64url")}`;
    },
  };
}

function assertAdminHeaders(headers: Headers, label: string): void {
  assert.equal(headers.get("cache-control"), "private, no-store", `${label}: cache-control`);
  const vary = (headers.get("vary") ?? "").toLowerCase();
  assert.ok(vary.split(",").map((s) => s.trim()).includes("authorization"), `${label}: vary=${vary}`);
  assert.equal(headers.get("x-content-type-options"), "nosniff", `${label}: x-content-type-options`);
  assert.equal(headers.get("referrer-policy"), "no-referrer", `${label}: referrer-policy`);
}

function assertProbeHeaders(headers: Headers, label: string): void {
  assert.equal(headers.get("cache-control"), "no-store", `${label}: cache-control`);
  assert.equal(headers.get("x-content-type-options"), "nosniff", `${label}: x-content-type-options`);
  assert.equal(headers.get("referrer-policy"), "no-referrer", `${label}: referrer-policy`);
}

async function sendRawHttpRequest(
  port: number,
  rawRequest: string,
): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    socket.on("error", reject);
    socket.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const sep = text.indexOf("\r\n\r\n");
      const head = sep === -1 ? text : text.slice(0, sep);
      const body = sep === -1 ? "" : text.slice(sep + 4);
      const lines = head.split("\r\n");
      const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(lines[0] ?? "");
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(":");
        if (colon !== -1) {
          headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
        }
      }
      resolve({ status: Number(statusMatch?.[1] ?? 0), headers, body });
    });
  });
}

function portableJourneyGraph() {
  return {
    entryNodeId: "n_entry",
    nodes: [
      { id: "n_entry", type: "entry", triggerKind: "event", eventName: "purchase", next: "n_wait" },
      { id: "n_wait", type: "time_delay", delaySec: 3600, next: null },
    ],
    exitRules: [],
  };
}

function fullJourneyGraph() {
  return {
    journeyId: randomUUID(),
    versionId: randomUUID(),
    versionNum: 1,
    ...portableJourneyGraph(),
  };
}

describe("archway.console-app.v1 manifest, pinned registry, deep links, and secret scan", () => {
  it("validates static console-app.manifest.json, pins registry, resolves /admin/money, and rejects raw secrets & traversal", async () => {
    const validated = validateConsoleAppManifest(MANIFEST_RAW);
    assert.equal(validated.ok, true, validated.ok ? "" : JSON.stringify(validated.issues));
    if (!validated.ok) return;

    assert.equal(validated.manifest.schema, "archway.console-app.v1");
    assert.equal(validated.manifest.appSlug, "connections");
    assert.equal(validated.manifest.displayName, "Connections");
    assert.equal(validated.manifest.category, "data");
    assert.equal(validated.manifest.tier, 1);
    assert.equal(validated.manifest.launcherOrder, 60);
    assert.equal(validated.manifest.storeScope, "optional");
    assert.equal(validated.manifest.surfaces.healthPath, "/healthz");
    assert.equal(validated.manifest.surfaces.readyPath, "/readyz");
    assert.equal(validated.manifest.surfaces.configBasePath, "/v1/config");
    assert.equal(validated.manifest.surfaces.mcpPath, "/mcp/manifest");
    assert.deepEqual(validated.manifest.auth.actorKinds, ["person"]);
    assert.deepEqual(validated.manifest.auth.roleMap, {
      owner: "operator",
      admin: "operator",
      member: "read_only",
      viewer: "read_only",
    });

    const registry = createPinnedAppRegistry([MANIFEST_RAW]);
    assert.equal(registry.hasSlug("connections"), true);
    assert.equal(registry.getBySlug("connections")?.displayName, "Connections");
    assert.equal(registry.getByAudience("https://api.connections.archwayai.com")?.appSlug, "connections");
    assert.throws(() => createPinnedAppRegistry([MANIFEST_RAW, MANIFEST_RAW]), /Duplicate console-app slug/);

    // Value-only secret check: benign deepLinks keys ("tokens", "passkeys") MUST be accepted
    const withBenignKeys = validateConsoleAppManifest({
      ...MANIFEST_RAW,
      deepLinks: {
        destination_money: "/admin/money",
        tokens: "/settings/tokens",
        passkeys: "/settings/passkeys",
      },
    });
    assert.equal(withBenignKeys.ok, true);

    // Raw secret values MUST be rejected (constructed dynamically to avoid literal key prefixes in source)
    const secretPrefixes = [
      `${"re"}_${"live"}_1234567890`,
      `${"sk"}_${"live"}_abcdef123456`,
      `${"whsec"}_abcdef12345678`,
      `Bearer ${"secret"}token99999`,
      "-----BEGIN PRIVATE KEY-----",
    ];
    for (const secretVal of secretPrefixes) {
      const bad = validateConsoleAppManifest({ ...MANIFEST_RAW, displayName: secretVal });
      assert.equal(bad.ok, false, `expected secret value to be rejected: ${secretVal.slice(0, 8)}`);
    }

    // Deep-link resolution & traversal protection
    const moneyUrl = resolveAppDeepLink(validated.manifest, "destination_money");
    assert.equal(moneyUrl, "https://connections.archwayai.com/admin/money");
    assert.throws(() => resolveAppDeepLink(validated.manifest, "unknown_link"), /Unknown deep link/);
    assert.throws(() => resolveAppDeepLink(validated.manifest, "__proto__"), /Unknown deep link/);
    const withParam = validateConsoleAppManifest({
      ...MANIFEST_RAW,
      deepLinks: { item: "/items/{id}" },
    });
    assert.equal(withParam.ok, true);
    if (withParam.ok) {
      assert.equal(resolveAppDeepLink(withParam.manifest, "item", { id: "abc_1" }), "https://connections.archwayai.com/items/abc_1");
      assert.throws(() => resolveAppDeepLink(withParam.manifest, "item", { id: ".." }), /Invalid deep link parameter/);
      assert.throws(() => resolveAppDeepLink(withParam.manifest, "item", { id: "../secret" }), /Invalid deep link parameter/);
      assert.throws(() => resolveAppDeepLink(withParam.manifest, "item", {}), /Missing deep link parameter/);
      assert.throws(() => resolveAppDeepLink(withParam.manifest, "item", { id: "a", extra: "b" }), /Unexpected deep link parameter/);
    }

    // Store scope helpers canonicalize UUIDs to lowercase
    assert.equal(buildStoreScope(STORE_A.toUpperCase()), `store:${STORE_A}`);
    assert.equal(parseStoreScope(`store:${STORE_A.toUpperCase()}`), STORE_A);
    assert.equal(parseStoreScope("invalid"), null);

    // URL canonicalization rejects non-canonical / private URLs
    assert.equal(parseStrictCanonicalHttpsUrl("https://connections.archwayai.com")?.origin, "https://connections.archwayai.com");
    assert.equal(parseStrictCanonicalHttpsUrl("https://connections.archwayai.com:443"), null);
    assert.equal(parseStrictCanonicalHttpsUrl("https://169.254.169.254/latest"), null);
    assert.equal(parseStrictCanonicalHttpsUrl("http://connections.archwayai.com"), null);
  });
});

describe("DNS-pinned SSRF-safe pinnedJwksFetch and JWKS hardening", () => {
  it("blocks private/reserved/IMDS IPv4 and IPv6 addresses, redirects, and oversized streams", async () => {
    for (const badIp of [
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.1.1",
      "100.64.0.1",
      "::1",
      "fc00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::93.184.216.34",
      "2001:db8::1",
      "fe80::1%en0",
    ]) {
      assert.equal(isBlockedIpAddress(badIp), true, `expected blocked IP: ${badIp}`);
    }
    assert.equal(isBlockedIpAddress("93.184.216.34"), false);
    assert.equal(isBlockedIpAddress("2606:2800:220:1:248:1893:25c8:1946"), false);

    // Rejects private DNS resolution without invoking transport
    let transportCalls = 0;
    const mockTransport: HttpsTransport = (_opts, _onRes) => {
      transportCalls += 1;
      throw new Error("should not connect");
    };
    const blockedFetch = pinnedJwksFetch(
      async () => [{ address: "169.254.169.254", family: 4 }],
      mockTransport,
    );
    await assert.rejects(() => blockedFetch("https://console.example.test/.well-known/jwks.json"), /Blocked/);
    assert.equal(transportCalls, 0);

    // Rejects mixed public + private DNS resolution fail-closed
    const mixedFetch = pinnedJwksFetch(
      async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ],
      mockTransport,
    );
    await assert.rejects(() => mixedFetch("https://console.example.test/.well-known/jwks.json"), /Blocked/);
    assert.equal(transportCalls, 0);

    // Early abort on HTTP 302 redirect and oversized content-length (413)
    const makeStreamTransport = (
      statusCode: number,
      headers: Record<string, string>,
      chunks: Buffer[],
    ): { transport: HttpsTransport; wasDestroyed: () => boolean } => {
      let destroyed = false;
      const transport: HttpsTransport = (opts, onResponse) => {
        assert.equal(opts.rejectUnauthorized, true);
        assert.equal(opts.servername, "console.example.test");
        assert.equal(typeof opts.lookup, "function");
        const req = Object.assign(new EventEmitter(), {
          end() {
            const res = Object.assign(new PassThrough(), {
              statusCode,
              headers,
            });
            const origDestroy = res.destroy.bind(res);
            res.destroy = ((...args: Parameters<typeof origDestroy>) => {
              destroyed = true;
              return origDestroy(...args);
            }) as typeof res.destroy;
            onResponse(res as unknown as IncomingMessage);
            for (const c of chunks) {
              if (!res.destroyed) res.write(c);
            }
            if (!res.destroyed) res.end();
          },
          destroy() {
            destroyed = true;
            return req;
          },
        }) as unknown as ClientRequest;
        return req;
      };
      return { transport, wasDestroyed: () => destroyed };
    };

    const redir = makeStreamTransport(302, { location: "https://evil.example/jwks.json" }, []);
    const redirFetch = pinnedJwksFetch(async () => [{ address: "93.184.216.34", family: 4 }], redir.transport);
    const redirRes = await redirFetch("https://console.example.test/.well-known/jwks.json");
    assert.equal(redirRes.status, 302);
    assert.equal(redir.wasDestroyed(), true);

    const bigHeader = makeStreamTransport(200, { "content-length": String(JWKS_MAX_BYTES + 1) }, []);
    const bigHeaderFetch = pinnedJwksFetch(async () => [{ address: "93.184.216.34", family: 4 }], bigHeader.transport);
    const bigHeaderRes = await bigHeaderFetch("https://console.example.test/.well-known/jwks.json");
    assert.equal(bigHeaderRes.status, 413);
    assert.equal(bigHeader.wasDestroyed(), true);

    // Chunked streaming body exceeding 256 KiB cap aborts stream & destroys request
    const oversizedChunks = [Buffer.alloc(160 * 1024, 0x41), Buffer.alloc(160 * 1024, 0x42)];
    const bigStream = makeStreamTransport(200, { "content-type": "application/json" }, oversizedChunks);
    const bigStreamFetch = pinnedJwksFetch(async () => [{ address: "93.184.216.34", family: 4 }], bigStream.transport);
    const bigStreamRes = await bigStreamFetch("https://console.example.test/.well-known/jwks.json");
    await assert.rejects(() => bigStreamRes.text(), /exceeded limit/);
    assert.equal(bigStream.wasDestroyed(), true);
  });

  it("enforces single-flight JWKS refresh, 30s cooldown, private-JWK rejection, and duplicate-kid poisoning", async () => {
    let clockMs = 1_800_000_000_000;
    const idp = createEphemeralIdp("k1", () => clockMs);
    const wsId = randomUUID();
    let fetchCount = 0;
    let releaseFetch!: () => void;
    let gate: Promise<void> | undefined;

    const cfg: ConsoleOidcConfig = {
      issuer: ISSUER,
      audience: AUDIENCE,
      clientId: CLIENT_ID,
      storeScope: "optional",
      bindings: new Map([[`${ORG_ID}\0${STORE_A}`, wsId]]),
    };

    const verifier = createConsoleOidcVerifier(cfg, {
      nowMs: () => clockMs,
      refreshCooldownMs: 30_000,
      fetchJwks: async () => {
        fetchCount += 1;
        if (gate) await gate;
        return new Response(JSON.stringify(idp.jwks()), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    // Concurrent calls coalesce into a single JWKS fetch
    gate = new Promise<void>((r) => { releaseFetch = r; });
    const tok1 = idp.sign();
    const pending = Promise.all([verifier.verify(tok1), verifier.verify(tok1), verifier.verify(tok1)]);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fetchCount, 1);
    releaseFetch();
    gate = undefined;
    const results = await pending;
    assert.ok(results.every((r) => r.ok));

    // Rotate key within 30s cooldown: unknown kid must NOT trigger fetch until cooldown passes
    const nextKid = idp.rotateKey(false);
    const tok2 = idp.sign({}, { kid: nextKid });
    const duringCooldown = await verifier.verify(tok2);
    assert.equal(duringCooldown.ok, false);
    assert.equal(fetchCount, 1);

    // Advance past 30s cooldown: single refresh loads rotated key and verifies cleanly
    clockMs += 31_000;
    const afterCooldown = await verifier.verify(tok2);
    assert.equal(afterCooldown.ok, true);
    assert.equal(fetchCount, 2);

    // Duplicate kid and private JWK fields fail closed
    const badJwk = idp.jwks().keys[0]!;
    const dupVerifier = createConsoleOidcVerifier(cfg, {
      nowMs: () => clockMs,
      jwks: { keys: [badJwk, badJwk] },
    });
    assert.deepEqual(await dupVerifier.verify(tok2), { ok: false, status: 401, error: "unauthorized" });

    const privVerifier = createConsoleOidcVerifier(cfg, {
      nowMs: () => clockMs,
      jwks: { keys: [{ ...badJwk, d: "AQAB" }] },
    });
    assert.deepEqual(await privVerifier.verify(tok2), { ok: false, status: 401, error: "unauthorized" });
  });
});

it("requires an independent review of the exact target plan before promoting a disabled destination", async ctx => {
  const t = await createTestApp({ adapters: { meta: fakeAdapter("meta", "marketing"), ga4: fakeAdapter("ga4", "analytics") } });
  ctx.after(() => t.drop());
  const source = await seedWorkspace(t, { slug: "draft" });
  const target = await seedWorkspace(t, { slug: "preview" });
  const initial = await t.call("POST", "/admin/v1/workspaces/draft/destinations", {
    admin: true,
    body: {
      type: "meta", name: "Purchase", enabled: false, test_mode: true, credential_ref: "draft_slot",
      event_filter: { source_ids: [source.httpSourceId] }, config: {},
    },
  });
  assert.equal(initial.status, 201, initial.text);

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const grants = new Map<string, { approver: string; digest: string }>();
  const settlements: string[] = [];
  const settlementKeys = new Set<string>();
  let redeemed = 0;
  const proposals: Array<{
    actor: { id: string };
    workspace_id: string;
    config_review: { request_sha256: string; expected_revision: string; plan_hash: string };
  }> = [];
  const ledger = createActionLedgerBridge(actionLedgerConfigFromEnv({
    CONNECTIONS_ACTION_LEDGER_MODE: "enforced",
    CONNECTIONS_ACTION_LEDGER_CONFIG_REVIEW: "independent",
    CONNECTIONS_ACTION_LEDGER_URL: "https://ledger.example.test",
    CONNECTIONS_ACTION_LEDGER_RECEIPT_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
  }), {
    fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body));
      const path = new URL(String(url)).pathname;
      if (path === "/v1/actions/propose") {
        proposals.push(body);
        // Reuse the same action to check the approved digest even when the ledger gives a stale answer.
        return Response.json({ action_id: "promotion", status: "pending_approval" });
      }
      if (path === "/v1/warrants/redeem") {
        if (body.warrant_token === "old-ledger") return Response.json({ action_id: "promotion", warrant_id: "old" });
        const grant = grants.get(body.warrant_token);
        if (!grant) return Response.json({ error: "warrant_invalid" }, { status: 403 });
        grants.delete(body.warrant_token);
        return Response.json({
          action_id: "promotion", warrant_id: `warrant_${++redeemed}`,
          config_review: { approver: { kind: "person", id: grant.approver }, request_sha256: grant.digest },
        });
      }
      assert.equal(path, "/v1/actions/promotion/settle");
      settlements.push(`${body.warrant_id}:${body.outcome}`);
      settlementKeys.add(new Headers(init?.headers).get("idempotency-key")!);
      const unsigned = { ...body, action_id: "promotion", version: RECEIPT_VERSION, key_id: "fixture" };
      const signature = signBytes(null, receiptSigningBytes(unsigned), privateKey).toString("base64url");
      return Response.json({ receipt: { ...unsigned, signature } });
    },
  });
  const idp = createEphemeralIdp();
  const { adminKey: _removedAdminKey, ...deps } = t.deps;
  const startApp = () => createApp({
    ...deps, actionLedgerBridge: ledger,
    consoleOidc: {
      issuer: ISSUER, audience: AUDIENCE, clientId: CLIENT_ID, storeScope: "optional",
      bindings: new Map([[ORG_ID + "\0" + STORE_A, source.workspaceId], [ORG_ID + "\0" + STORE_B, target.workspaceId]]),
    },
    consoleOidcOptions: { jwks: idp.jwks() },
  });
  const app = startApp();
  const token = idp.sign({ sub: "operator", store_id: STORE_B });
  const draft = await callOn(app, "GET", "/v1/config/export", { token: idp.sign({ store_id: STORE_A }) });
  assert.equal(draft.status, 200, draft.text);
  const config = draft.json.config;
  const bind = (slot: string, type = "meta") => ({ config, overlay: { resources: { destinations: [
    { name: "Purchase", type, credentialRef: { $secretRef: "env:" + slot } },
  ] } } });
  const plan = async (slot: string, type = "meta") => {
    const desired = bind(slot, type);
    const diff = await callOn(app, "POST", "/v1/config/diff", { token, body: desired });
    assert.equal(diff.status, 200, diff.text);
    return {
      ...desired, dry_run: false, expected_revision: diff.json.current_revision, plan_hash: diff.json.plan_hash,
      idempotency_key: "promotion_001",
    };
  };
  const submit = (body: object, warrant?: string, path = "/v1/config/apply") =>
    callOn(app, "POST", path, { token, body, headers: warrant ? { "x-archway-warrant": warrant } : {} });
  const reviewed = await plan("preview_slot");
  const adminPath = "/admin/v1/workspaces/preview/config/apply";
  const legacy = { config: { schemaVersion: "archway.connections.config/1", destinations: [] }, dry_run: false };
  assert.equal((await submit(legacy, undefined, adminPath)).status, 403);
  const sharedKeyApp = createApp({ ...t.deps, actionLedgerBridge: ledger });
  assert.equal((await callOn(sharedKeyApp, "POST", adminPath, { token: ADMIN_KEY, body: reviewed })).status, 403);
  for (const field of ["expected_revision", "plan_hash", "idempotency_key"]) {
    const incomplete = await submit({ ...reviewed, [field]: undefined });
    assert.equal(incomplete.status, 400);
    assert.equal(incomplete.json.error, "config_review_incomplete");
  }
  assert.equal(proposals.length, 0);
  const awaiting = await submit(reviewed);
  assert.equal(awaiting.status, 428, awaiting.text);
  const card = proposals[0]!;
  const approve = (warrant: string, approver: string) => {
    grants.set(warrant, { approver, digest: card.config_review.request_sha256 });
  };
  approve("self", "console:operator");
  const self = await submit(reviewed, "self");
  assert.equal(self.status, 403);
  assert.equal(self.json.error, "independent_review_required");
  const refused = await ledger.receipts.get(target.workspaceId, "promotion");
  assert.equal((await submit(reviewed, "self")).status, 403);
  assert.equal(card.actor.id, "console:operator");
  assert.equal(card.workspace_id, target.workspaceId);
  assert.equal(card.config_review.expected_revision, reviewed.expected_revision);
  assert.equal(card.config_review.plan_hash, reviewed.plan_hash);
  assert.match(card.config_review.request_sha256, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(card), /preview_slot|draft_slot|Purchase/);

  assert.equal((await submit(reviewed, "old-ledger")).json.error, "independent_review_required");

  const destination = await plan("preview_slot", "ga4");
  assert.notEqual(destination.plan_hash, reviewed.plan_hash);
  approve("substitute", "console:reviewer");
  assert.equal((await submit(destination, "substitute")).json.error, "warrant_invalid");
  const switched = await plan("alternate_slot");
  assert.notEqual(switched.plan_hash, reviewed.plan_hash);
  approve("switch", "console:reviewer");
  const wrong = await submit(switched, "switch");
  assert.equal(wrong.status, 403);
  assert.equal(wrong.json.error, "warrant_invalid");
  const read = () => t.call("GET", "/admin/v1/workspaces/preview/destinations", { admin: true });
  assert.deepEqual((await read()).json, []);

  await ctx.test("settles every consumed refusal once without applying or accepting a second use", () => {
    assert.deepEqual(settlements, ["warrant_1:failed", "old:failed", "warrant_2:failed", "warrant_3:failed"]);
    assert.equal(refused?.verified, true);
    assert.equal(refused?.receipt?.warrant_id, "warrant_1");
    assert.equal(refused?.receipt?.outcome, "failed");
  });

  approve("approved", "console:reviewer");
  const applied = await submit(reviewed, "approved", adminPath);
  assert.equal(applied.status, 200, applied.text);
  assert.equal(applied.json.applied, true);
  assert.equal((await ledger.receipts.get(target.workspaceId, "promotion"))?.verified, true);
  const local = await read();
  assert.equal(local.json.length, 1);
  assert.equal(local.json[0].credential_ref, "preview_slot");
  assert.deepEqual(local.json[0].event_filter.source_ids, [target.httpSourceId]);
  assert.equal(local.json[0].enabled, false);
  assert.equal(local.json[0].test_mode, true);
  const fresh = await callOn(app, "POST", "/v1/config/diff", { token, body: bind("preview_slot") });
  assert.equal(fresh.status, 200, fresh.text);
  assert.equal(fresh.json.has_changes, false);
  const beforeStale = proposals.length;
  await ctx.test("recovers a lost response only for the same person, workspace, review policy and request", async () => {
    const recovered = await callOn(startApp(), "POST", "/v1/config/apply", {
      token: idp.sign({ sub: "operator", store_id: STORE_B }), body: reviewed,
    });
    assert.equal(recovered.status, 200);
    assert.deepEqual(recovered.json, { ...applied.json, idempotent_replay: true });
    assert.equal((await submit(switched)).json.code, "IDEMPOTENCY_CONFLICT");
    const other = await callOn(app, "POST", adminPath, {
      token: idp.sign({ sub: "colleague", store_id: STORE_B }), body: reviewed,
    });
    assert.equal(other.json.code, "IDEMPOTENCY_CONFLICT");
    const elsewhere = await callOn(app, "POST", "/v1/config/apply", {
      token: idp.sign({ sub: "operator", store_id: STORE_A }), body: reviewed,
    });
    assert.equal(elsewhere.json.code, "REVISION_MISMATCH");
    assert.equal((await t.call("POST", adminPath, { admin: true, body: reviewed })).json.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(proposals.length, beforeStale);
    assert.deepEqual((await read()).json, local.json);
  });
  const stale = await submit({ ...switched, idempotency_key: "stale_plan" }, "stale");
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, "REVISION_MISMATCH");
  assert.equal(proposals.length, beforeStale);
  assert.deepEqual((await read()).json, local.json);
  assert.equal(settlementKeys.size, 5);
  assert.equal(settlements.at(-1), "warrant_4:succeeded");
  const ordinary = { ...await plan("preview_slot"), idempotency_key: "ordinary" };
  assert.equal((await t.call("POST", adminPath, { admin: true, body: ordinary })).status, 200);
  assert.equal((await submit(ordinary)).json.code, "IDEMPOTENCY_CONFLICT");

  await ctx.test("checks permission to prune before proposing or redeeming an independent review", async () => {
    const desired = { config: applied.json.rollback_snapshot, prune: true };
    const before = proposals.length;
    const previouslyRedeemed = redeemed;
    const preview = await submit({ ...desired, dry_run: true });
    assert.equal(preview.status, 200, preview.text);
    assert.equal((preview.json.plan as { summary: { delete: number } }).summary.delete, 1);
    assert.equal(proposals.length, before);

    const prune = {
      ...desired, dry_run: false, expected_revision: preview.json.revision, plan_hash: preview.json.plan_hash,
      idempotency_key: "prune_preview",
    };
    const confirmed = { ...prune, authorize_destructive: true };
    assert.equal((await submit(confirmed)).status, 428);
    assert.equal(proposals.length, before + 1);
    grants.set("prune", { approver: "console:reviewer", digest: proposals.at(-1)!.config_review.request_sha256 });

    const denied = await submit(prune, "prune");
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json.code, "DESTRUCTIVE_NOT_AUTHORIZED");
    assert.equal(proposals.length, before + 1);
    assert.equal(redeemed, previouslyRedeemed);
    assert.deepEqual((await read()).json, local.json);

    const removed = await submit(confirmed, "prune");
    assert.equal(removed.status, 200, removed.text);
    assert.equal((removed.json.applied_counts as { pruned: number }).pruned, 1);
    assert.deepEqual((await read()).json, []);
    assert.equal(redeemed, previouslyRedeemed + 1);
    const replay = await submit(confirmed);
    assert.equal(replay.status, 200, replay.text);
    assert.deepEqual(replay.json, { ...removed.json, idempotent_replay: true });
    const missingConfirmation = await submit(prune);
    assert.equal(missingConfirmation.status, 409);
    assert.equal(missingConfirmation.json.code, "IDEMPOTENCY_CONFLICT");
    assert.ok(!missingConfirmation.text.includes("prune_preview"));
    assert.equal(proposals.length, before + 2);
    assert.equal(redeemed, previouslyRedeemed + 1);
  });
});

describe("live PG18 conformance: /healthz, /readyz single-flight, deep-links, OIDC storeScope=optional, audit actor, and security headers", () => {
  let t: TestApp;
  let wsA: Awaited<ReturnType<typeof seedWorkspace>>;
  let wsB: Awaited<ReturnType<typeof seedWorkspace>>;
  let wsC: Awaited<ReturnType<typeof seedWorkspace>>;

  before(async () => {
    t = await createTestApp({
      cdpEnabled: true,
      adapters: {
        ga4: fakeAdapter("ga4", "analytics"),
        meta: fakeAdapter("meta", "marketing"),
      },
      credentials: fixtureCredentials({
        CONNECTIONS_GA4_TOKEN: "tok_ga4_secret",
        CONNECTIONS_META_TOKEN: "tok_meta_secret",
      }),
    });
    wsA = await seedWorkspace(t, { slug: "ws-a", destinations: [{ type: "meta", name: "meta-a" }] });
    wsB = await seedWorkspace(t, { slug: "ws-b", destinations: [{ type: "meta", name: "meta-b" }] });
    wsC = await seedWorkspace(t, { slug: "ws-c", destinations: [{ type: "meta", name: "meta-c" }] });
  });

  after(async () => {
    await t.drop();
  });

  it("enforces /healthz (zero DB), /readyz stall-safe single-flight, real /admin/money deep-link, no .well-known, and PROBE_SECURITY_HEADERS on GET & non-GET 404s", async () => {
    // 1. /healthz never queries PostgreSQL
    const sqlCounter = countPoolSql(t.runtimePool);
    try {
      const h = await t.call("GET", "/healthz");
      assert.equal(h.status, 200);
      assert.deepEqual(h.json, { ok: true });
      assertProbeHeaders(h.headers, "GET /healthz");
      assert.equal(sqlCounter.count, 0, "/healthz must never touch the database");
    } finally {
      sqlCounter.restore();
    }

    // 2. /readyz succeeds against live PG18 and via ConnectionsAdminClient.readyz()
    const r = await t.call("GET", "/readyz");
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ready: true });
    assertProbeHeaders(r.headers, "GET /readyz");

    const client = new ConnectionsAdminClient({
      baseUrl: "http://connections.local",
      adminKey: ADMIN_KEY,
      fetch: (input, init) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        return Promise.resolve(t.app.request(`${u.pathname}${u.search}`, init));
      },
    });
    assert.deepEqual(await client.readyz(), { ready: true });

    // 3. No /.well-known/archway-console-app.json route mounted
    const wellKnown = await t.call("GET", "/.well-known/archway-console-app.json");
    assert.equal(wellKnown.status, 404);

    // 4. Real /admin/money deep-link from manifest serves 200 HTML
    const validated = validateConsoleAppManifest(MANIFEST_RAW);
    assert.equal(validated.ok, true);
    if (validated.ok) {
      const resolvedMoney = new URL(resolveAppDeepLink(validated.manifest, "destination_money"));
      const moneyRes = await t.call("GET", resolvedMoney.pathname);
      assert.equal(moneyRes.status, 200);
      assert.match(moneyRes.headers.get("content-type") ?? "", /^text\/html/i);
      assert.ok(moneyRes.text.includes("Destination amounts"));
    }

    // 5. PROBE_SECURITY_HEADERS on GET (200) and non-GET (404) across all probe/discovery endpoints
    for (const path of ["/healthz", "/readyz", "/v1/config/schema.json", "/mcp/manifest"]) {
      const okRes = await t.call("GET", path);
      assert.equal(okRes.status, 200, `GET ${path}`);
      assertProbeHeaders(okRes.headers, `GET ${path}`);

      const postRes = await t.call("POST", path);
      assert.equal(postRes.status, 404, `POST ${path}`);
      assertProbeHeaders(postRes.headers, `POST ${path}`);
    }

    // 6. Stall-safe true single-flight /readyz: coalesces concurrent calls AND keeps max 1 DB probe
    //    in-flight across repeated timed-out calls during a prolonged DB stall!
    let probeCalls = 0;
    let releaseStall!: (ok: boolean) => void;
    let stalledGate = new Promise<boolean>((resolve) => {
      releaseStall = resolve;
    });
    const stalledApp = createApp({
      ...t.deps,
      readinessTimeoutMs: 120,
      readinessCheck: () => {
        probeCalls += 1;
        return stalledGate;
      },
    });

    // Wave 1: 4 concurrent requests during stall -> all time out 503 with redacted error, 1 probe total
    const wave1 = await Promise.all(
      Array.from({ length: 4 }, () => stalledApp.request("/readyz")),
    );
    for (const res of wave1) {
      assert.equal(res.status, 503);
      assertProbeHeaders(res.headers, "stalled wave1 /readyz");
      assert.deepEqual(await res.json(), { ready: false, error: "readiness_unavailable" });
    }
    assert.equal(probeCalls, 1, "wave 1 must coalesce to 1 DB probe");

    // Wave 2: arrives AFTER wave 1 timed out while probe #1 is STILL in-flight -> MUST NOT launch probe #2!
    const wave2 = await Promise.all([stalledApp.request("/readyz"), stalledApp.request("/readyz")]);
    for (const res of wave2) {
      assert.equal(res.status, 503);
      assertProbeHeaders(res.headers, "stalled wave2 /readyz");
      assert.deepEqual(await res.json(), { ready: false, error: "readiness_unavailable" });
    }
    assert.equal(probeCalls, 1, "repeated timed-out calls during a stall must keep max 1 DB probe in-flight");

    // Release probe #1; next request starts probe #2 and succeeds
    releaseStall(true);
    await new Promise((r) => setTimeout(r, 20));
    stalledGate = Promise.resolve(true);
    const recovered = await stalledApp.request("/readyz");
    assert.equal(recovered.status, 200);
    assert.deepEqual(await recovered.json(), { ready: true });
    assert.equal(probeCalls, 2);

    // Throwing readinessCheck returns redacted 503 (never leaks error message)
    const failingApp = createApp({
      ...t.deps,
      readinessCheck: async () => {
        throw new Error("PG_SECRET_CONN_STRING_DETAIL");
      },
    });
    const failRes = await failingApp.request("/readyz");
    assert.equal(failRes.status, 503);
    assertProbeHeaders(failRes.headers, "failing /readyz");
    const failText = await failRes.text();
    assert.equal(failText.includes("PG_SECRET_CONN_STRING_DETAIL"), false);
    assert.deepEqual(JSON.parse(failText), { ready: false, error: "readiness_unavailable" });
  });

  it("enforces storeScope=optional OIDC store-scoped & org-scoped isolation, role mapping, headers, and audit actor stamping", async () => {
    const idp = createEphemeralIdp();
    const baseOidcConfig: ConsoleOidcConfig = {
      issuer: ISSUER,
      audience: AUDIENCE,
      clientId: CLIENT_ID,
      storeScope: "optional",
      bindings: new Map([
        [`${ORG_ID}\0${STORE_A}`, wsA.workspaceId.toUpperCase()],
        [`${ORG_ID}\0${STORE_B}`, wsB.workspaceId],
      ]),
    };

    const { adminKey: _removedAdminKey, ...depsWithoutAdminKey } = t.deps;

    // App A: storeScope="optional" WITHOUT authorizeOrgScope (org-scoped JWT -> 403 store_selection_required)
    const appNoOrgGrant = createApp({
      ...depsWithoutAdminKey,
      consoleOidc: baseOidcConfig,
      consoleOidcOptions: { jwks: idp.jwks() },
    });

    // --- Store-scoped JWT (operator) on appNoOrgGrant ---
    const storeAOperatorTok = idp.sign({
      sub: "usr_alice_01",
      org_role: "owner",
      store_id: STORE_A.toUpperCase(),
    });

    // Missing X-Archway-Workspace defaults to store-bound wsA on /v1/config/export
    const expDefault = await callOn(appNoOrgGrant, "GET", "/v1/config/export", { token: storeAOperatorTok });
    assert.equal(expDefault.status, 200, expDefault.text);
    assertAdminHeaders(expDefault.headers, "store export default");

    // Uppercase UUID & slug both work for wsA
    assert.equal(
      (await callOn(appNoOrgGrant, "GET", "/v1/config/export", {
        token: storeAOperatorTok,
        headers: { "x-archway-workspace": wsA.workspaceId.toUpperCase() },
      })).status,
      200,
    );
    assert.equal(
      (await callOn(appNoOrgGrant, "GET", "/v1/config/export", {
        token: storeAOperatorTok,
        headers: { "x-archway-workspace": "ws-a" },
      })).status,
      200,
    );
    assert.equal(
      (await callOn(appNoOrgGrant, "GET", `/admin/v1/workspaces/${wsA.workspaceId.toUpperCase()}/destinations`, {
        token: storeAOperatorTok,
      })).status,
      200,
    );
    assert.equal(
      (await callOn(appNoOrgGrant, "GET", "/admin/v1/workspaces/ws-a/destinations", {
        token: storeAOperatorTok,
      })).status,
      200,
    );

    // GET /admin/v1/workspaces returns ONLY wsA
    const wsListStore = await callOn(appNoOrgGrant, "GET", "/admin/v1/workspaces", { token: storeAOperatorTok });
    assert.equal(wsListStore.status, 200);
    assert.deepEqual(
      (wsListStore.json as unknown as Array<{ id: string }>).map((w) => w.id),
      [wsA.workspaceId],
    );

    // POST /admin/v1/workspaces -> 403 under Console OIDC
    const createWsDenied = await callOn(appNoOrgGrant, "POST", "/admin/v1/workspaces", {
      token: storeAOperatorTok,
      body: { slug: "ws-denied", name: "Denied" },
    });
    assert.equal(createWsDenied.status, 403);
    assert.deepEqual(createWsDenied.json, { error: "forbidden" });
    assertAdminHeaders(createWsDenied.headers, "POST /workspaces 403");

    // GET /metrics -> 403 for store-scoped token
    const metricsStoreDenied = await callOn(appNoOrgGrant, "GET", "/metrics", { token: storeAOperatorTok });
    assert.equal(metricsStoreDenied.status, 403);
    assert.deepEqual(metricsStoreDenied.json, { error: "forbidden" });
    assertAdminHeaders(metricsStoreDenied.headers, "store /metrics 403");

    // Conflicting tenant headers -> 403
    const conflictHeaderCases: ReadonlyArray<Record<string, string>> = [
      { "x-workspace-id": wsB.workspaceId },
      { "x-archway-workspace-id": wsB.workspaceId },
      { "x-store-id": STORE_B },
      { "x-archway-workspace": "ws-b" },
    ];
    for (const conflictHeaders of conflictHeaderCases) {
      const r1 = await callOn(appNoOrgGrant, "GET", "/admin/v1/workspaces/ws-a/destinations", {
        token: storeAOperatorTok,
        headers: conflictHeaders,
      });
      assert.equal(r1.status, 403, `admin conflict ${JSON.stringify(conflictHeaders)}`);
      assert.deepEqual(r1.json, { error: "forbidden" });
      assertAdminHeaders(r1.headers, `admin conflict ${JSON.stringify(conflictHeaders)}`);

      const r2 = await callOn(appNoOrgGrant, "GET", "/v1/config/export", {
        token: storeAOperatorTok,
        headers: { "x-archway-workspace": "ws-a", ...conflictHeaders },
      });
      assert.equal(r2.status, 403, `v1 conflict ${JSON.stringify(conflictHeaders)}`);
      assert.deepEqual(r2.json, { error: "forbidden" });
    }
    const queryConflict = await callOn(appNoOrgGrant, "GET", "/v1/config/export?workspace=ws-b", {
      token: storeAOperatorTok,
      headers: { "x-archway-workspace": "ws-a" },
    });
    assert.equal(queryConflict.status, 403);

    // Cross-tenant UUID (zero DB lookup) and cross-tenant/non-existent slug (zero existence oracle -> both 403!)
    const sqlCounter = countPoolSql(t.runtimePool);
    try {
      const crossUuid = await callOn(appNoOrgGrant, "GET", `/admin/v1/workspaces/${wsB.workspaceId}/destinations`, {
        token: storeAOperatorTok,
      });
      assert.equal(crossUuid.status, 403);
      assert.deepEqual(crossUuid.json, { error: "forbidden" });
      assert.equal(sqlCounter.count, 0, "cross-tenant UUID must fail closed before DB lookup");
    } finally {
      sqlCounter.restore();
    }

    const crossSlug = await callOn(appNoOrgGrant, "GET", "/admin/v1/workspaces/ws-b/destinations", {
      token: storeAOperatorTok,
    });
    const missingSlug = await callOn(appNoOrgGrant, "GET", "/admin/v1/workspaces/does-not-exist/destinations", {
      token: storeAOperatorTok,
    });
    assert.equal(crossSlug.status, 403);
    assert.equal(missingSlug.status, 403);
    assert.deepEqual(crossSlug.json, missingSlug.json);

    const crossV1Slug = await callOn(appNoOrgGrant, "GET", "/v1/config/export", {
      token: storeAOperatorTok,
      headers: { "x-archway-workspace": "ws-b" },
    });
    const missingV1Slug = await callOn(appNoOrgGrant, "GET", "/v1/config/export", {
      token: storeAOperatorTok,
      headers: { "x-archway-workspace": "does-not-exist" },
    });
    assert.equal(crossV1Slug.status, 403);
    assert.equal(missingV1Slug.status, 403);

    // Org-scoped JWT (store_id absent) WITHOUT org grant -> 403 store_selection_required
    const orgOperatorTok = idp.sign({ sub: "usr_org_ops", org_role: "admin", store_id: undefined });
    const orgDenied = await callOn(appNoOrgGrant, "GET", "/admin/v1/workspaces", { token: orgOperatorTok });
    assert.equal(orgDenied.status, 403);
    assert.deepEqual(orgDenied.json, { error: "store_selection_required" });
    assertAdminHeaders(orgDenied.headers, "org without grant");

    // --- Role gating (member / viewer -> read_only) ---
    for (const roRole of ["member", "viewer"] as const) {
      const roTok = idp.sign({ sub: `usr_${roRole}`, org_role: roRole, store_id: STORE_A });
      assert.equal((await callOn(appNoOrgGrant, "GET", "/v1/config/export", { token: roTok })).status, 200);
      assert.equal(
        (await callOn(appNoOrgGrant, "POST", "/v1/config/validate", {
          token: roTok,
          body: { config: { schema: "archway.connections.config.v1", schema_version: "1", resources: {} } },
        })).status,
        200,
      );
      assert.equal(
        (await callOn(appNoOrgGrant, "POST", "/v1/config/diff", {
          token: roTok,
          body: { config: { schema: "archway.connections.config.v1", schema_version: "1", resources: {} } },
        })).status,
        200,
      );
      assert.equal(
        (await callOn(appNoOrgGrant, "GET", "/admin/v1/workspaces/ws-a/destinations", { token: roTok })).status,
        200,
      );
      assert.equal(
        (await callOn(appNoOrgGrant, "POST", "/admin/v1/workspaces/ws-a/config/validate", {
          token: roTok,
          body: { config: { schema: "archway.connections.config.v1", schema_version: "1", resources: {} } },
        })).status,
        200,
      );
      assert.equal(
        (await callOn(appNoOrgGrant, "POST", "/admin/v1/workspaces/ws-a/config/diff", {
          token: roTok,
          body: { config: { schema: "archway.connections.config.v1", schema_version: "1", resources: {} } },
        })).status,
        200,
      );

      // Mutations & /metrics strictly forbidden (403)
      for (const [m, p, b] of [
        ["POST", "/v1/config/apply", { config: { schema: "archway.connections.config.v1", schema_version: "1", resources: {} }, dry_run: true }],
        ["POST", "/admin/v1/workspaces/ws-a/config/apply", { config: { schema: "archway.connections.config.v1", schema_version: "1", resources: {} }, dry_run: true }],
        ["POST", "/admin/v1/workspaces/ws-a/destinations", { type: "meta", name: "blocked" }],
        ["POST", "/admin/v1/workspaces/ws-a/erasures", { email: "person@example.com" }],
        ["POST", `/admin/v1/workspaces/ws-a/destinations/${wsA.dests["meta-a"]!}/money`, { money: { purchase: "revenue", refund: "refund" } }],
        ["POST", "/admin/v1/workspaces/ws-a/cdp/journeys", { name: "blocked" }],
        ["GET", "/metrics", undefined],
      ] as const) {
        const res = await callOn(appNoOrgGrant, m, p, { token: roTok, body: b });
        assert.equal(res.status, 403, `${roRole} ${m} ${p}`);
        assert.deepEqual(res.json, { error: "forbidden" });
        assertAdminHeaders(res.headers, `${roRole} ${m} ${p}`);
      }
    }

    // --- JWT claim & algorithm rejection ---
    const nowSec = Math.floor(Date.now() / 1000);
    const algNoneTok = `${base64UrlJson({ alg: "none", kid: idp.currentKid() })}.${base64UrlJson({
      iss: ISSUER,
      aud: AUDIENCE,
      azp: CLIENT_ID,
      sub: "usr_none",
      iat: nowSec,
      exp: nowSec + 600,
      actor_kind: "person",
      org_id: ORG_ID,
      org_role: "admin",
      store_id: STORE_A,
    })}.${Buffer.alloc(256, 1).toString("base64url")}`;

    for (const [label, tok, expectedStatus] of [
      ["agent actor", idp.sign({ actor_kind: "agent" }), 403],
      ["alg=none", algNoneTok, 401],
      ["wrong aud", idp.sign({ aud: "https://other.example.test" }), 401],
      ["wrong azp", idp.sign({ azp: "wrong-client" }), 403],
      ["expired", idp.sign({ iat: nowSec - 1200, exp: nowSec - 600 }), 401],
      ["TTL > 3600s", idp.sign({ iat: nowSec, exp: nowSec + 7200 }), 401],
      ["store_ids array", idp.sign({ store_ids: [STORE_A] }), 403],
      ["store_role without store_id", idp.sign({ store_id: undefined, store_role: "admin" }), 403],
    ] as const) {
      const res = await callOn(appNoOrgGrant, "GET", "/admin/v1/workspaces", { token: tok });
      assert.equal(res.status, expectedStatus, `rejected ${label}`);
      assertAdminHeaders(res.headers, `rejected ${label}`);
    }

    // --- App B: storeScope="optional" WITH authorizeOrgScope grant ([wsA, wsB]) ---
    const orgGrants = parseConsoleOrgGrantsJson(
      JSON.stringify({ [ORG_ID]: [wsA.workspaceId.toUpperCase(), wsB.workspaceId] }),
    );
    assert.ok(orgGrants);
    const appWithOrgGrant = createApp({
      ...depsWithoutAdminKey,
      consoleOidc: baseOidcConfig,
      consoleOidcOptions: {
        jwks: idp.jwks(),
        authorizeOrgScope: createStaticOrgScopeAuthorizer(orgGrants),
      },
    });

    const orgList = await callOn(appWithOrgGrant, "GET", "/admin/v1/workspaces", { token: orgOperatorTok });
    assert.equal(orgList.status, 200);
    const orgWsIds = (orgList.json as unknown as Array<{ id: string }>).map((w) => w.id).sort();
    assert.deepEqual(orgWsIds, [wsA.workspaceId, wsB.workspaceId].sort());

    assert.equal((await callOn(appWithOrgGrant, "GET", "/admin/v1/workspaces/ws-a/destinations", { token: orgOperatorTok })).status, 200);
    assert.equal((await callOn(appWithOrgGrant, "GET", "/admin/v1/workspaces/ws-b/destinations", { token: orgOperatorTok })).status, 200);
    assert.equal((await callOn(appWithOrgGrant, "GET", "/admin/v1/workspaces/ws-c/destinations", { token: orgOperatorTok })).status, 403);
    assert.equal((await callOn(appWithOrgGrant, "GET", `/admin/v1/workspaces/${wsC.workspaceId}/destinations`, { token: orgOperatorTok })).status, 403);

    // /v1/config/* under org-scoped JWT: requires explicit workspace on export/diff/apply, allows workspace-less validate
    assert.equal((await callOn(appWithOrgGrant, "GET", "/v1/config/export", { token: orgOperatorTok })).status, 400);
    assert.equal(
      (await callOn(appWithOrgGrant, "POST", "/v1/config/validate", {
        token: orgOperatorTok,
        body: { config: { schema: "archway.connections.config.v1", schema_version: "1", resources: {} } },
      })).status,
      200,
    );
    assert.equal(
      (await callOn(appWithOrgGrant, "GET", "/v1/config/export", {
        token: orgOperatorTok,
        headers: { "x-archway-workspace": "ws-a" },
      })).status,
      200,
    );
    assert.equal(
      (await callOn(appWithOrgGrant, "GET", "/v1/config/export", {
        token: orgOperatorTok,
        headers: { "x-archway-workspace": "ws-c" },
      })).status,
      403,
    );
    // Org-scoped token presenting X-Store-Id -> 403
    assert.equal(
      (await callOn(appWithOrgGrant, "GET", "/v1/config/export", {
        token: orgOperatorTok,
        headers: { "x-archway-workspace": "ws-a", "x-store-id": STORE_A },
      })).status,
      403,
    );

    // /metrics: 200 for org operator, 403 for org read_only
    const orgMetricsOk = await callOn(appWithOrgGrant, "GET", "/metrics", { token: orgOperatorTok });
    assert.equal(orgMetricsOk.status, 200);
    assertAdminHeaders(orgMetricsOk.headers, "org operator /metrics");

    const orgReadOnlyTok = idp.sign({ sub: "usr_org_ro", org_role: "viewer", store_id: undefined });
    const orgMetricsRo = await callOn(appWithOrgGrant, "GET", "/metrics", { token: orgReadOnlyTok });
    assert.equal(orgMetricsRo.status, 403);
    assertAdminHeaders(orgMetricsRo.headers, "org read_only /metrics");

    // --- Audit actor stamping in live PG18 `journey_versions` ---
    // 1. Via POST /v1/config/apply (live apply) with Console OIDC operator JWT
    const exportA = await callOn(appNoOrgGrant, "GET", "/v1/config/export", { token: storeAOperatorTok });
    assert.equal(exportA.status, 200);
    const currentConfig = exportA.json.config as {
      schema: string;
      schema_version: string;
      resources: Record<string, unknown>;
    };
    const desiredWithJourney = {
      schema: currentConfig.schema,
      schema_version: currentConfig.schema_version,
      resources: {
        ...currentConfig.resources,
        cdp: {
          ...((currentConfig.resources.cdp as Record<string, unknown> | undefined) ?? {}),
          journeys: [
            {
              name: "OIDC Config Journey",
              graph: portableJourneyGraph(),
            },
          ],
        },
      },
    };
    const diffRes = await callOn(appNoOrgGrant, "POST", "/v1/config/diff", {
      token: storeAOperatorTok,
      body: { config: desiredWithJourney },
    });
    assert.equal(diffRes.status, 200, diffRes.text);
    const applyRes = await callOn(appNoOrgGrant, "POST", "/v1/config/apply", {
      token: storeAOperatorTok,
      headers: {
        "if-match": `"${String(exportA.json.revision)}"`,
        "idempotency-key": `oidc-audit-${randomUUID()}`,
      },
      body: {
        config: desiredWithJourney,
        dry_run: false,
        plan_hash: diffRes.json.plan_hash,
      },
    });
    assert.equal(applyRes.status, 200, applyRes.text);
    assertAdminHeaders(applyRes.headers, "POST /v1/config/apply");

    const configVersionRows = await t.db.execute<{ actor_kind: string; actor_id: string | null }>(
      sql`SELECT v.actor_kind, v.actor_id
          FROM journey_versions v
          JOIN journeys j ON j.workspace_id = v.workspace_id AND j.journey_id = v.journey_id
          WHERE v.workspace_id = ${wsA.workspaceId}::uuid AND j.name = 'OIDC Config Journey'`,
    );
    assert.equal(configVersionRows.rows.length, 1);
    assert.equal(configVersionRows.rows[0]?.actor_kind, "person");
    assert.equal(configVersionRows.rows[0]?.actor_id, "console:usr_alice_01");

    // 2. Via CDP POST /admin/v1/workspaces/:ws/cdp/journeys with Console OIDC operator JWT
    const bobTok = idp.sign({ sub: "usr_bob_02", org_role: "admin", store_id: STORE_A });
    const cdpGraph = fullJourneyGraph();
    const cdpJourneyRes = await callOn(appNoOrgGrant, "POST", "/admin/v1/workspaces/ws-a/cdp/journeys", {
      token: bobTok,
      body: { name: "OIDC CDP Journey", status: "draft", graph: cdpGraph },
    });
    assert.equal(cdpJourneyRes.status, 201, cdpJourneyRes.text);
    assertAdminHeaders(cdpJourneyRes.headers, "POST cdp/journeys");

    const cdpVersionRows = await t.db.execute<{ actor_kind: string; actor_id: string | null }>(
      sql`SELECT v.actor_kind, v.actor_id
          FROM journey_versions v
          JOIN journeys j ON j.workspace_id = v.workspace_id AND j.journey_id = v.journey_id
          WHERE v.workspace_id = ${wsA.workspaceId}::uuid AND j.name = 'OIDC CDP Journey'`,
    );
    assert.equal(cdpVersionRows.rows.length, 1);
    assert.equal(cdpVersionRows.rows[0]?.actor_kind, "person");
    assert.equal(cdpVersionRows.rows[0]?.actor_id, "console:usr_bob_02");

    // 3. Via POST /admin/v1/workspaces/:ws/cdp/journeys/import with Console OIDC operator JWT
    const carolTok = idp.sign({ sub: "usr_carol_03", org_role: "admin", store_id: STORE_A });
    const importRes = await callOn(appNoOrgGrant, "POST", "/admin/v1/workspaces/ws-a/cdp/journeys/import", {
      token: carolTok,
      body: {
        schemaVersion: "archway.journey/1",
        journey: {
          name: "OIDC Imported Journey",
          graph: portableJourneyGraph(),
        },
      },
    });
    assert.equal(importRes.status, 200, importRes.text);
    const importedVersionRows = await t.db.execute<{ actor_kind: string; actor_id: string | null }>(
      sql`SELECT v.actor_kind, v.actor_id
          FROM journey_versions v
          JOIN journeys j ON j.workspace_id = v.workspace_id AND j.journey_id = v.journey_id
          WHERE v.workspace_id = ${wsA.workspaceId}::uuid AND j.name = 'OIDC Imported Journey'`,
    );
    assert.equal(importedVersionRows.rows.length, 1);
    assert.equal(importedVersionRows.rows[0]?.actor_kind, "person");
    assert.equal(importedVersionRows.rows[0]?.actor_id, "console:usr_carol_03");

    // 4. `cdp_data_graphs.updated_by` stamping across PUT /cdp/data-graph, POST /v1/config/apply, and legacy POST /admin/v1/workspaces/:ws/config/apply
    const makeMinimalDataGraph = (nicknameSensitivity: "public" | "internal" | "pii") => ({
      parentModel: "person",
      models: {
        person: {
          name: "person",
          kind: "parent",
          tableName: "cdp_profiles",
          primaryKey: "profile_id",
          columns: {
            profile_id: {
              name: "profile_id",
              valueType: "uuid",
              sensitivity: "public",
              allowed_uses: ["segmentation", "personalization"],
            },
            nickname: {
              name: "nickname",
              valueType: "string",
              sensitivity: nicknameSensitivity,
              allowed_uses: ["segmentation", "personalization"],
            },
          },
          relations: [],
        },
      },
    });
    const daveTok = idp.sign({ sub: "usr_dave_04", org_role: "admin", store_id: STORE_A });
    const putGraphRes = await callOn(appNoOrgGrant, "PUT", "/admin/v1/workspaces/ws-a/cdp/data-graph", {
      token: daveTok,
      body: { graph: makeMinimalDataGraph("public") },
    });
    assert.equal(putGraphRes.status, 200, putGraphRes.text);
    const graphAfterPut = await t.db.execute<{ updated_by: string }>(
      sql`SELECT updated_by FROM cdp_data_graphs WHERE workspace_id = ${wsA.workspaceId}::uuid`,
    );
    assert.equal(graphAfterPut.rows[0]?.updated_by, "console:usr_dave_04");

    const eveTok = idp.sign({ sub: "usr_eve_05", org_role: "owner", store_id: STORE_A });
    const exportBeforeGraphApply = await callOn(appNoOrgGrant, "GET", "/v1/config/export", { token: eveTok });
    assert.equal(exportBeforeGraphApply.status, 200);
    const baseCfgV1 = exportBeforeGraphApply.json.config as {
      schema: string;
      schema_version: string;
      resources: Record<string, unknown>;
    };
    const desiredGraphV1 = {
      schema: baseCfgV1.schema,
      schema_version: baseCfgV1.schema_version,
      resources: {
        ...baseCfgV1.resources,
        cdp: {
          ...((baseCfgV1.resources.cdp as Record<string, unknown> | undefined) ?? {}),
          dataGraph: makeMinimalDataGraph("internal"),
        },
      },
    };
    const graphDiffV1 = await callOn(appNoOrgGrant, "POST", "/v1/config/diff", {
      token: eveTok,
      body: { config: desiredGraphV1 },
    });
    assert.equal(graphDiffV1.status, 200, graphDiffV1.text);
    const graphApplyV1 = await callOn(appNoOrgGrant, "POST", "/v1/config/apply", {
      token: eveTok,
      headers: {
        "if-match": `"${String(exportBeforeGraphApply.json.revision)}"`,
        "idempotency-key": `oidc-graph-v1-${randomUUID()}`,
      },
      body: {
        config: desiredGraphV1,
        dry_run: false,
        plan_hash: graphDiffV1.json.plan_hash,
      },
    });
    assert.equal(graphApplyV1.status, 200, graphApplyV1.text);
    const graphAfterV1Apply = await t.db.execute<{ updated_by: string }>(
      sql`SELECT updated_by FROM cdp_data_graphs WHERE workspace_id = ${wsA.workspaceId}::uuid`,
    );
    assert.equal(graphAfterV1Apply.rows[0]?.updated_by, "console:usr_eve_05");

    const frankTok = idp.sign({ sub: "usr_frank_06", org_role: "owner", store_id: STORE_A });
    const legacyApplyGraph = await callOn(appNoOrgGrant, "POST", "/admin/v1/workspaces/ws-a/config/apply", {
      token: frankTok,
      body: {
        config: {
          schemaVersion: "archway.connections.config/1",
          cdp: { dataGraph: makeMinimalDataGraph("pii") },
        },
        dry_run: false,
      },
    });
    assert.equal(legacyApplyGraph.status, 200, legacyApplyGraph.text);
    const graphAfterLegacyApply = await t.db.execute<{ updated_by: string }>(
      sql`SELECT updated_by FROM cdp_data_graphs WHERE workspace_id = ${wsA.workspaceId}::uuid`,
    );
    assert.equal(graphAfterLegacyApply.rows[0]?.updated_by, "console:usr_frank_06");

    // --- Regression: Org-scoped conflicting x-archway-workspace-id vs x-workspace-id on POST /v1/config/validate -> 403 ---
    const validMinimalConfigBody = {
      config: { schema: "archway.connections.config.v1", schema_version: "1", resources: {} },
    };
    for (const conflictHeaders of [
      { "x-archway-workspace-id": wsA.workspaceId, "x-workspace-id": wsB.workspaceId },
      { "x-archway-workspace-id": "ws-a", "x-workspace-id": wsB.workspaceId },
      { "x-archway-workspace-id": "ws-a", "x-workspace-id": "ws-b" },
      { "x-archway-workspace-id": wsA.workspaceId, "x-workspace-id": "   " },
    ]) {
      const conflictValidate = await callOn(appWithOrgGrant, "POST", "/v1/config/validate", {
        token: orgOperatorTok,
        headers: conflictHeaders,
        body: validMinimalConfigBody,
      });
      assert.equal(
        conflictValidate.status,
        403,
        `expected 403 on org-scoped conflicting validate headers ${JSON.stringify(conflictHeaders)}: ${conflictValidate.text}`,
      );
      assertAdminHeaders(conflictValidate.headers, "org-scoped conflicting validate");
    }
    // Matching x-archway-workspace-id + x-workspace-id (including slug + uppercase UUID of same workspace) -> 200
    for (const matchingHeaders of [
      { "x-archway-workspace-id": wsA.workspaceId, "x-workspace-id": wsA.workspaceId.toUpperCase() },
      { "x-archway-workspace-id": "ws-a", "x-workspace-id": wsA.workspaceId.toUpperCase() },
    ]) {
      const okValidate = await callOn(appWithOrgGrant, "POST", "/v1/config/validate", {
        token: orgOperatorTok,
        headers: matchingHeaders,
        body: validMinimalConfigBody,
      });
      assert.equal(okValidate.status, 200, `expected 200 on matching validate headers: ${okValidate.text}`);
    }

    // --- Regression: Empty or duplicate distinct ?workspace= query params -> 403 under OIDC, 400 WORKSPACE_CONFLICT in static mode ---
    for (const badQuery of ["?workspace=", "?workspace=%20", "?workspace=ws-a&workspace=ws-b"]) {
      const oidcBadQuery = await callOn(appNoOrgGrant, "GET", `/v1/config/export${badQuery}`, {
        token: storeAOperatorTok,
      });
      assert.equal(oidcBadQuery.status, 403, `OIDC ${badQuery} must return 403`);
      assert.deepEqual(oidcBadQuery.json, { error: "forbidden" });
      assertAdminHeaders(oidcBadQuery.headers, `OIDC bad query ${badQuery}`);

      const staticBadQuery = await t.call("GET", `/v1/config/export${badQuery}`, { admin: true });
      assert.equal(staticBadQuery.status, 400, `static ${badQuery} must keep 400 WORKSPACE_CONFLICT`);
      assert.equal((staticBadQuery.json.error as { code?: string }).code, "WORKSPACE_CONFLICT");
    }
  });

  it("blocks cross-tenant workspace takeover via UUID-shaped workspaces.slug across /v1/config/*, /admin/v1/workspaces/:ws/*, and /cdp/profiles/recipients/*", async () => {
    const iso = await createTestApp({
      cdpEnabled: true,
      adapters: { fake: fakeAdapter("fake", "marketing") },
    });
    try {
      const victim = await seedWorkspace(iso, { slug: "victim-ws" });
      const missingBoundId = randomUUID();
      const attackerVsExisting = await seedWorkspace(iso, { slug: "attacker-existing-tmp" });
      const attackerVsMissing = await seedWorkspace(iso, { slug: "attacker-missing-tmp" });

      // Force attacker workspaces to take UUID-shaped slugs matching victim.workspaceId and missingBoundId.
      await iso.db.execute(
        sql`UPDATE workspaces SET slug = ${victim.workspaceId} WHERE id = ${attackerVsExisting.workspaceId}::uuid`,
      );
      await iso.db.execute(
        sql`UPDATE workspaces SET slug = ${missingBoundId} WHERE id = ${attackerVsMissing.workspaceId}::uuid`,
      );

      // Seed distinct destinations & CDP profiles in victim and both attacker workspaces.
      const createDest = async (wsId: string, name: string) => {
        const res = await iso.call("POST", `/admin/v1/workspaces/${wsId}/destinations`, {
          admin: true,
          body: { type: "fake", name, enabled: true, config: {} },
        });
        assert.equal(res.status, 201, res.text);
      };
      await createDest(victim.slug, "Victim Dest");
      await createDest(attackerVsExisting.workspaceId, "Attacker Existing Dest");
      await createDest(attackerVsMissing.workspaceId, "Attacker Missing Dest");

      const createProfile = async (wsRef: string, email: string) => {
        const res = await iso.call("POST", `/admin/v1/workspaces/${wsRef}/cdp/profiles`, {
          admin: true,
          body: {
            email,
            consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
          },
        });
        assert.equal(res.status, 201, res.text);
        return res.json.profile_id as string;
      };
      const victimProfileId = await createProfile(victim.slug, "victim@example.test");
      const attackerExistingProfileId = await createProfile(
        attackerVsExisting.workspaceId,
        "attacker-existing@example.test",
      );
      const attackerMissingProfileId = await createProfile(
        attackerVsMissing.workspaceId,
        "attacker-missing@example.test",
      );

      const idp = createEphemeralIdp();
      const { adminKey: _removed, ...depsNoKey } = iso.deps;
      const oidcApp = createApp({
        ...depsNoKey,
        consoleOidc: {
          issuer: ISSUER,
          audience: AUDIENCE,
          clientId: CLIENT_ID,
          storeScope: "optional",
          bindings: new Map([
            [`${ORG_ID}\0${STORE_A}`, victim.workspaceId],
            [`${ORG_ID}\0${STORE_B}`, missingBoundId],
          ]),
        },
        consoleOidcOptions: { jwks: idp.jwks() },
      });

      const missingTok = idp.sign({ sub: "usr_missing", org_role: "owner", store_id: STORE_B });
      const victimTok = idp.sign({ sub: "usr_victim", org_role: "owner", store_id: STORE_A });

      // 1. Token bound to missingBoundId MUST NEVER fall back to attackerVsMissing (whose slug === missingBoundId)!
      assert.equal((await callOn(oidcApp, "GET", "/v1/config/export", { token: missingTok })).status, 404);
      assert.equal(
        (await callOn(oidcApp, "GET", `/v1/config/export?workspace=${missingBoundId}`, { token: missingTok })).status,
        404,
      );
      assert.equal(
        (await callOn(oidcApp, "GET", `/admin/v1/workspaces/${missingBoundId}/destinations`, { token: missingTok }))
          .status,
        404,
      );
      assert.equal(
        (
          await callOn(
            oidcApp,
            "GET",
            `/admin/v1/workspaces/${missingBoundId}/cdp/profiles/${attackerMissingProfileId}/recipient`,
            { token: missingTok },
          )
        ).status,
        404,
      );
      assert.equal(
        (
          await callOn(oidcApp, "POST", `/admin/v1/workspaces/${missingBoundId}/cdp/profiles/recipients/batch`, {
            token: missingTok,
            body: { profile_ids: [attackerMissingProfileId] },
          })
        ).status,
        404,
      );
      // Direct lookupRecipients with UUID ref must NEVER match slug either.
      const directMissing = await lookupRecipients(
        iso.deps.db,
        missingBoundId,
        [attackerMissingProfileId],
        "email",
        "marketing",
        new Date().toISOString(),
      );
      assert.deepEqual(directMissing, []);

      // 2. Token bound to victim.workspaceId resolves strictly victim (attackerVsExisting cannot take over OR DoS victim!).
      const victimExport = await callOn(oidcApp, "GET", "/v1/config/export", { token: victimTok });
      assert.equal(victimExport.status, 200, victimExport.text);
      assert.ok(victimExport.text.includes("Victim Dest"));
      assert.ok(!victimExport.text.includes("Attacker Existing Dest"));

      const victimDests = await callOn(oidcApp, "GET", `/admin/v1/workspaces/${victim.workspaceId}/destinations`, {
        token: victimTok,
      });
      assert.equal(victimDests.status, 200, victimDests.text);
      assert.ok(victimDests.text.includes("Victim Dest"));
      assert.ok(!victimDests.text.includes("Attacker Existing Dest"));

      // Recipient endpoints resolve victim's profile and NEVER expose attacker's colliding workspace profile.
      const attackerRecip = await callOn(
        oidcApp,
        "GET",
        `/admin/v1/workspaces/${victim.workspaceId}/cdp/profiles/${attackerExistingProfileId}/recipient`,
        { token: victimTok },
      );
      assert.equal(attackerRecip.status, 404);

      const batchRecip = await callOn(
        oidcApp,
        "POST",
        `/admin/v1/workspaces/${victim.workspaceId}/cdp/profiles/recipients/batch`,
        {
          token: victimTok,
          body: { profile_ids: [victimProfileId, attackerExistingProfileId] },
        },
      );
      assert.equal(batchRecip.status, 200, batchRecip.text);
      const batchRows = batchRecip.json.recipients as Array<{
        profile_id: string;
        status: string;
        address?: string;
      }>;
      assert.equal(batchRows.length, 2);
      assert.equal(batchRows[0]?.status, "ok");
      assert.equal(batchRows[0]?.address, "victim@example.test");
      assert.equal(batchRows[1]?.status, "not_found");
    } finally {
      await iso.drop();
    }
  });

  it("blocks storeScope 'none' and empty org allowedTenantIds fail-closed across resolver, createApp, and startOpsServer", async () => {
    const idp = createEphemeralIdp();
    const { adminKey: _removed, ...depsNoKey } = t.deps;
    const noneConfig: ConsoleOidcConfig = {
      issuer: ISSUER,
      audience: AUDIENCE,
      clientId: CLIENT_ID,
      storeScope: "none",
      bindings: new Map(),
    };
    const noneVerifier = createConsoleOidcVerifier(noneConfig, { jwks: idp.jwks() });

    assert.throws(
      () => createConnectionsConsoleOidcResolver(noneConfig, { jwks: idp.jwks() }),
      /does not support storeScope "none"/,
    );
    assert.throws(
      () => createConnectionsConsoleOidcResolver(noneVerifier),
      /does not support storeScope "none"/,
    );
    assert.throws(
      () => createApp({ ...depsNoKey, consoleOidc: noneConfig, consoleOidcOptions: { jwks: idp.jwks() } }),
      /does not support storeScope "none"/,
    );
    assert.throws(
      () => createApp({ ...depsNoKey, consoleOidcVerifier: noneVerifier }),
      /does not support storeScope "none"/,
    );
    assert.throws(
      () =>
        startOpsServer(
          { ...depsNoKey, consoleOidc: noneConfig, consoleOidcOptions: { jwks: idp.jwks() } },
          newWorkerState(),
          new Metrics(),
          { port: 0 },
        ),
      /does not support storeScope "none"/,
    );
    assert.throws(
      () => startOpsServer({ ...depsNoKey, consoleOidcVerifier: noneVerifier }, newWorkerState(), new Metrics(), { port: 0 }),
      /does not support storeScope "none"/,
    );

    // Custom verifier (without storeScope property) returning org principal with empty allowedTenantIds
    // AND real verifier whose authorizeOrgScope returns empty allowedTenantIds must BOTH deny fail-closed (403).
    const customEmptyOrgVerifier: ConsoleOidcVerifier = {
      verify: async () => ({
        ok: true,
        principal: {
          authSource: "console_oidc",
          actor: "console:usr_empty_org",
          subject: "usr_empty_org",
          actorKind: "person",
          orgId: ORG_ID,
          orgRole: "owner",
          localRole: "operator",
          scope: "org",
          storeId: null,
          storeRole: null,
          commerceOrgId: null,
          tenantId: null,
          allowedTenantIds: [],
          jti: null,
          issuedAt: Math.floor(Date.now() / 1000),
          expiresAt: Math.floor(Date.now() / 1000) + 60,
        },
      }),
    };
    const emptyGrantApp1 = createApp({ ...depsNoKey, consoleOidcVerifier: customEmptyOrgVerifier });
    const emptyGrantApp2 = createApp({
      ...depsNoKey,
      consoleOidc: {
        issuer: ISSUER,
        audience: AUDIENCE,
        clientId: CLIENT_ID,
        storeScope: "optional",
        bindings: new Map([[`${ORG_ID}\0${STORE_A}`, wsA.workspaceId]]),
      },
      consoleOidcOptions: {
        jwks: idp.jwks(),
        authorizeOrgScope: () => ({ allowed: true, allowedTenantIds: [] }),
      },
    });
    const orgTok = idp.sign({ sub: "usr_empty_org", org_role: "owner", store_id: undefined });

    for (const appCase of [emptyGrantApp1, emptyGrantApp2]) {
      for (const [method, path, body] of [
        ["GET", "/metrics", undefined],
        ["GET", "/admin/v1/workspaces", undefined],
        ["GET", "/admin/v1/destinations/catalog", undefined],
        [
          "POST",
          "/v1/config/validate",
          { config: { schema: "archway.connections.config.v1", schema_version: "1", resources: {} } },
        ],
      ] as const) {
        const res = await callOn(appCase, method, path, { token: orgTok, ...(body ? { body } : {}) });
        assert.equal(res.status, 403, `empty org allowedTenantIds must be denied on ${method} ${path}: ${res.text}`);
        assert.deepEqual(res.json, { error: "store_selection_required" });
        assertAdminHeaders(res.headers, `empty org ${method} ${path}`);
      }
    }
  });

  it("rejects dual credentials BEFORE auth resolvers in static & OIDC modes and enforces uniform admin headers across 200/400/401/403/404/413/500", async () => {
    const idp = createEphemeralIdp();
    let jwksFetches = 0;
    const { adminKey: _removed, ...depsNoKey } = t.deps;
    const oidcApp = createApp({
      ...depsNoKey,
      consoleOidc: {
        issuer: ISSUER,
        audience: AUDIENCE,
        clientId: CLIENT_ID,
        storeScope: "optional",
        bindings: new Map([[`${ORG_ID}\0${STORE_A}`, wsA.workspaceId]]),
      },
      consoleOidcOptions: {
        fetchJwks: async () => {
          jwksFetches += 1;
          return new Response(JSON.stringify(idp.jwks()), { status: 200 });
        },
      },
    });

    const conflictingHeaderCases: ReadonlyArray<Record<string, string>> = [
      { [S2S_HEADER_SIGNATURE]: "0".repeat(64) },
      { [S2S_HEADER_TIMESTAMP]: "1800000000" },
      { [S2S_HEADER_NONCE]: "nonce_1234567890abcd" },
      { "x-archway-signature": "sig" },
      { "x-api-key": "k" },
      { "x-admin-key": "k" },
      { "x-admin-token": "k" },
      { "x-archway-admin-key": "k" },
      { "x-connections-admin-key": "k" },
    ];

    for (const extra of conflictingHeaderCases) {
      for (const path of ["/v1/config/export", "/admin/v1/workspaces", "/metrics"]) {
        // Static mode
        const staticRes = await t.call("GET", path, { admin: true, headers: extra });
        assert.equal(staticRes.status, 401, `static dual ${path} ${Object.keys(extra).join(",")}`);
        assert.deepEqual(staticRes.json, { error: "dual_credentials_rejected" });
        assertAdminHeaders(staticRes.headers, `static dual ${path}`);

        // OIDC mode (must reject BEFORE touching JWKS!)
        const oidcRes = await oidcApp.request(path, {
          headers: { authorization: `Bearer ${idp.sign()}`, ...extra },
        });
        assert.equal(oidcRes.status, 401, `oidc dual ${path} ${Object.keys(extra).join(",")}`);
        assert.deepEqual(await oidcRes.json(), { error: "dual_credentials_rejected" });
        assertAdminHeaders(oidcRes.headers, `oidc dual ${path}`);
      }
    }
    assert.equal(jwksFetches, 0, "dual credentials must be rejected before OIDC resolver fetches JWKS");

    // Comma-merged Authorization header rejected directly by rejectDualCredentials and HTTP routes
    assert.deepEqual(rejectDualCredentials({ authorization: "Bearer a, Bearer b" }), {
      ok: false,
      status: 401,
      error: "dual_credentials_rejected",
    });
    const mergedRes = await t.call("GET", "/admin/v1/workspaces", {
      headers: { authorization: `Bearer ${ADMIN_KEY}, Bearer other` },
    });
    assert.equal(mergedRes.status, 401);
    assert.deepEqual(mergedRes.json, { error: "dual_credentials_rejected" });
    assertAdminHeaders(mergedRes.headers, "merged Authorization");

    // Uniform admin security headers across 200, 400, 401, 403, 404, 413, 500
    const r200 = await t.call("GET", "/v1/config/export", { admin: true, headers: { "x-archway-workspace": "ws-a" } });
    assert.equal(r200.status, 200);
    assertAdminHeaders(r200.headers, "status 200");

    const r400 = await t.call("GET", "/v1/config/export", { admin: true });
    assert.equal(r400.status, 400);
    assertAdminHeaders(r400.headers, "status 400");

    const r401 = await t.call("GET", "/admin/v1/workspaces");
    assert.equal(r401.status, 401);
    assertAdminHeaders(r401.headers, "status 401");

    const r403 = await oidcApp.request("/metrics", { headers: { authorization: `Bearer ${idp.sign()}` } });
    assert.equal(r403.status, 403);
    assertAdminHeaders(r403.headers, "status 403");

    const r404Admin = await t.call("GET", "/admin/v1/nonexistent-route", { admin: true });
    assert.equal(r404Admin.status, 404);
    assertAdminHeaders(r404Admin.headers, "status 404 admin");

    const r404Config = await t.call("DELETE", "/v1/config/export", { admin: true });
    assert.equal(r404Config.status, 404);
    assertAdminHeaders(r404Config.headers, "status 404 config");

    const oversizedPayload = JSON.stringify({ pad: "x".repeat(MAX_ADMIN_BODY_BYTES + 1024) });
    const r413V1 = await t.call("POST", "/v1/config/validate", { admin: true, raw: oversizedPayload });
    assert.equal(r413V1.status, 413);
    assertAdminHeaders(r413V1.headers, "status 413 v1/config");

    const r413Admin = await t.call("POST", "/admin/v1/workspaces/ws-a/destinations", { admin: true, raw: oversizedPayload });
    assert.equal(r413Admin.status, 413);
    assertAdminHeaders(r413Admin.headers, "status 413 admin");

    const crashingApp = createApp({
      ...t.deps,
      log: () => {},
      db: {
        select: () => {
          throw new Error("simulated_db_failure");
        },
      } as unknown as TestApp["deps"]["db"],
    });
    const r500 = await crashingApp.request("/admin/v1/workspaces", {
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(r500.status, 500);
    assertAdminHeaders(r500.headers, "status 500");
  });

  it("hardens startConnectionsServer (65s/66s/30s timeouts, raw TCP duplicate Authorization rejection, cleanup on failure) and ops-server", async () => {
    const started = await startConnectionsServer({
      deps: t.deps,
      port: 0,
      host: "127.0.0.1",
    });
    try {
      assert.equal(started.keepAliveTimeout, DEFAULT_KEEP_ALIVE_TIMEOUT_MS);
      assert.equal(started.headersTimeout, DEFAULT_HEADERS_TIMEOUT_MS);
      assert.equal(started.requestTimeout, DEFAULT_REQUEST_TIMEOUT_MS);

      // Raw TCP duplicate Authorization headers rejected BEFORE @hono/node-server merges/drops them
      for (const path of ["/v1/config/export", "/admin/v1/workspaces", "/metrics"]) {
        const raw = [
          `GET ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${started.port}`,
          `Authorization: Bearer ${ADMIN_KEY}`,
          `Authorization: Bearer second-token`,
          "Connection: close",
          "",
          "",
        ].join("\r\n");
        const res = await sendRawHttpRequest(started.port, raw);
        assert.equal(res.status, 401, `raw TCP duplicate auth on ${path}`);
        assert.deepEqual(JSON.parse(res.body), { error: "dual_credentials_rejected" });
        assert.equal(res.headers["cache-control"], "private, no-store");
        assert.ok((res.headers["vary"] ?? "").toLowerCase().includes("authorization"));
        assert.equal(res.headers["x-content-type-options"], "nosniff");
        assert.equal(res.headers["referrer-policy"], "no-referrer");
      }

      // Protocol-relative URL (`//admin/v1/workspaces`) must NOT be misparsed as `/admin/v1/workspaces`
      assert.equal(resolvePathnameFromRawUrl("//admin/v1/workspaces"), "//admin/v1/workspaces");
      assert.equal(resolvePathnameFromRawUrl("//evil/metrics"), "//evil/metrics");
      const rawProtoRel = [
        "GET //admin/v1/workspaces HTTP/1.1",
        `Host: 127.0.0.1:${started.port}`,
        `Authorization: Bearer ${ADMIN_KEY}`,
        "Authorization: Bearer second-token",
        "Connection: close",
        "",
        "",
      ].join("\r\n");
      const protoRelRes = await sendRawHttpRequest(started.port, rawProtoRel);
      assert.equal(protoRelRes.status, 404, "protocol-relative //admin/v1/workspaces must return 404, not 401");

      // Explicit `options.port` evaluates `env.PORT` lazily so an unrelated invalid `env.PORT` does not fail startup.
      const lazyPortServer = await startConnectionsServer({
        deps: t.deps,
        port: 0,
        host: "127.0.0.1",
        env: { PORT: "not-a-number" },
      });
      await lazyPortServer.close();

      // Listen failure (EADDRINUSE) calls closeDeps cleanly
      let closeDepsCalled = false;
      await assert.rejects(
        () =>
          startConnectionsServer({
            deps: t.deps,
            port: started.port,
            host: "127.0.0.1",
            closeDeps: async () => {
              closeDepsCalled = true;
            },
          }),
        /EADDRINUSE/,
      );
      assert.equal(closeDepsCalled, true, "closeDeps must run when server.listen fails");
    } finally {
      await started.close();
    }

    // Invalid `port` fails closed at the top of `startOpsServer` before constructing resolver or binding.
    for (const badPort of [-1, 65_536, 1.5, Number.NaN]) {
      assert.throws(
        () => startOpsServer(t.deps, newWorkerState(), new Metrics(), { port: badPort }),
        /Invalid port/,
      );
    }

    // Hardened ops-server: timeouts, probe headers, admin headers, dual-cred rejection, stall-safe single-flight /readyz
    const state = newWorkerState();
    state.lastCycleAt = new Date();
    let opsProbes = 0;
    let releaseOpsStall!: (ok: boolean) => void;
    const opsStall = new Promise<boolean>((r) => {
      releaseOpsStall = r;
    });
    const opsServer = await startOpsServer(
      {
        ...t.deps,
        readinessCheck: () => {
          opsProbes += 1;
          return opsStall;
        },
      },
      state,
      new Metrics(),
      { port: 0, readinessTimeoutMs: 120 },
    );
    const opsPort = (opsServer.address() as { port: number }).port;
    try {
      assert.equal(opsServer.keepAliveTimeout, DEFAULT_KEEP_ALIVE_TIMEOUT_MS);
      assert.equal(opsServer.headersTimeout, DEFAULT_HEADERS_TIMEOUT_MS);
      assert.equal(opsServer.requestTimeout, DEFAULT_REQUEST_TIMEOUT_MS);

      const opsHealth = await fetch(`http://127.0.0.1:${opsPort}/healthz`);
      assert.equal(opsHealth.status, 200);
      assertProbeHeaders(opsHealth.headers, "ops /healthz");

      const opsHealthSlash = await fetch(`http://127.0.0.1:${opsPort}/healthz/`);
      assert.equal(opsHealthSlash.status, 200);
      assertProbeHeaders(opsHealthSlash.headers, "ops /healthz/");

      const opsUnknown = await fetch(`http://127.0.0.1:${opsPort}/unknown/`);
      assert.equal(opsUnknown.status, 404);
      assertProbeHeaders(opsUnknown.headers, "ops /unknown/ 404");

      const opsReady1 = await Promise.all([
        fetch(`http://127.0.0.1:${opsPort}/readyz`),
        fetch(`http://127.0.0.1:${opsPort}/readyz`),
      ]);
      for (const res of opsReady1) {
        assert.equal(res.status, 503);
        assertProbeHeaders(res.headers, "ops /readyz stalled");
        const body = (await res.json()) as { ready: boolean; database: boolean; stopping: boolean };
        assert.deepEqual(body, { ready: false, database: false, stopping: false });
      }
      const opsReady2 = await fetch(`http://127.0.0.1:${opsPort}/readyz`);
      assert.equal(opsReady2.status, 503);
      assert.equal(opsProbes, 1, "ops-server /readyz must keep max 1 DB probe in flight across timed-out calls");
      releaseOpsStall(true);

      const opsMetrics = await fetch(`http://127.0.0.1:${opsPort}/metrics`);
      assert.equal(opsMetrics.status, 200);
      assertAdminHeaders(opsMetrics.headers, "ops /metrics");

      const opsPostMetrics = await fetch(`http://127.0.0.1:${opsPort}/metrics`, { method: "POST" });
      assert.equal(opsPostMetrics.status, 404);
      assertAdminHeaders(opsPostMetrics.headers, "ops POST /metrics 404");

      const opsDual = await fetch(`http://127.0.0.1:${opsPort}/metrics`, {
        headers: {
          authorization: `Bearer ${ADMIN_KEY}`,
          [S2S_HEADER_SIGNATURE]: "0".repeat(64),
        },
      });
      assert.equal(opsDual.status, 401);
      assert.deepEqual(await opsDual.json(), { error: "dual_credentials_rejected" });
      assertAdminHeaders(opsDual.headers, "ops /metrics dual cred");

      // Protocol-relative //evil/metrics must return 404 + probe headers, never match /metrics.
      const opsProtoRel = await sendRawHttpRequest(
        opsPort,
        `GET //evil/metrics HTTP/1.1\r\nHost: 127.0.0.1:${opsPort}\r\nConnection: close\r\n\r\n`,
      );
      assert.equal(opsProtoRel.status, 404);
      assert.equal(opsProtoRel.headers["cache-control"], "no-store");
      assert.equal(opsProtoRel.headers["x-content-type-options"], "nosniff");
      assert.equal(opsProtoRel.headers["referrer-policy"], "no-referrer");
    } finally {
      await new Promise<void>((r) => opsServer.close(() => r()));
    }

    // Non-loopback ops-server in Console OIDC mode: enforce org operator, reject store-scoped, read_only, x-store-id, and POST /metrics
    const opsIdp = createEphemeralIdp();
    const { adminKey: _removedOpsKey, ...opsDepsNoKey } = t.deps;
    const oidcOpsState = newWorkerState();
    oidcOpsState.lastCycleAt = new Date();
    const oidcOpsServer = await startOpsServer(
      {
        ...opsDepsNoKey,
        consoleOidc: {
          issuer: ISSUER,
          audience: AUDIENCE,
          clientId: CLIENT_ID,
          storeScope: "optional",
          bindings: new Map([[`${ORG_ID}\0${STORE_A}`, wsA.workspaceId]]),
          orgGrants: new Map([[ORG_ID, [wsA.workspaceId]]]),
        },
        consoleOidcOptions: {
          jwks: opsIdp.jwks(),
          authorizeOrgScope: createStaticOrgScopeAuthorizer(new Map([[ORG_ID, [wsA.workspaceId]]])),
        },
      },
      oidcOpsState,
      new Metrics(),
      { host: "0.0.0.0", port: 0 },
    );
    const oidcOpsPort = (oidcOpsServer.address() as { port: number }).port;
    try {
      const orgOpTok = opsIdp.sign({ sub: "usr_ops_op", org_role: "owner", store_id: undefined });
      const orgRoTok = opsIdp.sign({ sub: "usr_ops_ro", org_role: "viewer", store_id: undefined });
      const storeOpTok = opsIdp.sign({ sub: "usr_ops_store", org_role: "owner", store_id: STORE_A });

      const unauth = await fetch(`http://127.0.0.1:${oidcOpsPort}/metrics`);
      assert.equal(unauth.status, 401);
      assertAdminHeaders(unauth.headers, "oidc ops unauth /metrics");

      const storeDenied = await fetch(`http://127.0.0.1:${oidcOpsPort}/metrics`, {
        headers: { authorization: `Bearer ${storeOpTok}` },
      });
      assert.equal(storeDenied.status, 403);
      assertAdminHeaders(storeDenied.headers, "oidc ops store /metrics");

      const roDenied = await fetch(`http://127.0.0.1:${oidcOpsPort}/metrics`, {
        headers: { authorization: `Bearer ${orgRoTok}` },
      });
      assert.equal(roDenied.status, 403);
      assertAdminHeaders(roDenied.headers, "oidc ops ro /metrics");

      const xStoreDenied = await fetch(`http://127.0.0.1:${oidcOpsPort}/metrics`, {
        headers: { authorization: `Bearer ${orgOpTok}`, "x-store-id": STORE_A },
      });
      assert.equal(xStoreDenied.status, 403);
      assertAdminHeaders(xStoreDenied.headers, "oidc ops x-store-id /metrics");

      const postDenied = await fetch(`http://127.0.0.1:${oidcOpsPort}/metrics`, {
        method: "POST",
        headers: { authorization: `Bearer ${orgOpTok}` },
      });
      assert.equal(postDenied.status, 404);
      assertAdminHeaders(postDenied.headers, "oidc ops POST /metrics");

      const okMetrics = await fetch(`http://127.0.0.1:${oidcOpsPort}/metrics/`, {
        headers: { authorization: `Bearer ${orgOpTok}` },
      });
      assert.equal(okMetrics.status, 200);
      assertAdminHeaders(okMetrics.headers, "oidc ops trailing-slash /metrics/");
    } finally {
      await new Promise<void>((r) => oidcOpsServer.close(() => r()));
    }
  });
});

describe("startup fail-closed validation (auth modes, CONSOLE_ORG_GRANTS_JSON, timeouts, and depsFromEnv OIDC)", () => {
  it("validates parseConsoleOrgGrantsJson, parseConsoleStoreBindingsJson, and ambiguous auth/timeout startup fail-closed", async () => {
    const validUuid = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
    const parsedGrants = parseConsoleOrgGrantsJson(JSON.stringify({ org_1: [validUuid, validUuid.toLowerCase()] }));
    assert.ok(parsedGrants);
    assert.deepEqual(parsedGrants.get("org_1"), [validUuid.toLowerCase()]);

    for (const badGrants of [
      undefined,
      "",
      "not-json",
      "[]",
      "{}",
      JSON.stringify({ org_1: [] }),
      JSON.stringify({ org_1: "all" }),
      JSON.stringify({ org_1: [123] }),
      JSON.stringify({ org_1: ["not-a-uuid"] }),
      '{"__proto__": ["11111111-1111-4111-8111-111111111111"]}',
      JSON.stringify({ constructor: ["11111111-1111-4111-8111-111111111111"] }),
    ]) {
      assert.equal(parseConsoleOrgGrantsJson(badGrants), null, `expected invalid org grants: ${String(badGrants)}`);
    }

    assert.equal(parseConsoleStoreBindingsJson("[]"), null);
    assert.equal(
      parseConsoleStoreBindingsJson(JSON.stringify([{ orgId: ORG_ID, storeId: STORE_A, tenantId: "not-uuid" }])),
      null,
    );

    // Ambiguous auth mode throws BEFORE DB or socket creation
    assert.throws(
      () =>
        assertUnambiguousAdminAuthMode(
          { CONSOLE_OIDC_ENABLED: "true", CONNECTIONS_ADMIN_KEY: "secret" },
          CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS,
        ),
      /Ambiguous admin auth configuration/,
    );
    assert.throws(
      () =>
        assertUnambiguousAdminAuthMode(
          { CONSOLE_OIDC_ENABLED: "maybe" },
          CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS,
        ),
      /Invalid CONSOLE_OIDC_ENABLED/,
    );
    // Empty/whitespace static key does NOT conflict with CONSOLE_OIDC_ENABLED=true
    assert.equal(
      assertUnambiguousAdminAuthMode(
        { CONSOLE_OIDC_ENABLED: "true", CONNECTIONS_ADMIN_KEY: "   " },
        CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS,
      ).mode,
      "oidc",
    );

    // Invalid timeout bounds rejected before DB/socket bind
    assert.throws(() => resolveServerTimeouts({ keepAliveTimeoutMs: 500 }), /Invalid keepAliveTimeoutMs/);
    assert.throws(
      () => resolveServerTimeouts({ keepAliveTimeoutMs: 65_000, headersTimeoutMs: 65_000 }),
      /Invalid headersTimeoutMs/,
    );
    assert.throws(() => resolveServerTimeouts({ requestTimeoutMs: 0 }), /Invalid requestTimeoutMs/);

    await assert.rejects(
      () =>
        startConnectionsServer({
          env: {
            DATABASE_URL: "postgresql://invalid:invalid@127.0.0.1:1/never_connected",
            CONNECTIONS_SECRET_KEY: SECRET_KEY,
            CONNECTIONS_ADMIN_KEY: ADMIN_KEY,
            HTTP_KEEP_ALIVE_TIMEOUT_MS: "500",
          },
          port: 0,
        }),
      /Invalid keepAliveTimeoutMs/,
    );

    await assert.rejects(
      () =>
        depsFromEnv({
          DATABASE_URL: "postgresql://invalid:invalid@127.0.0.1:1/never_connected",
          CONNECTIONS_SECRET_KEY: SECRET_KEY,
          CONSOLE_OIDC_ENABLED: "true",
          CONNECTIONS_ADMIN_KEY: ADMIN_KEY,
        }),
      /Ambiguous admin auth configuration/,
    );

    await assert.rejects(
      () =>
        depsFromEnv({
          DATABASE_URL: "postgresql://invalid:invalid@127.0.0.1:1/never_connected",
          CONNECTIONS_SECRET_KEY: SECRET_KEY,
          CONSOLE_OIDC_ENABLED: "true",
          CONSOLE_OIDC_ISSUER: ISSUER,
          CONSOLE_OIDC_AUDIENCE: AUDIENCE,
          CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
          // Missing both CONSOLE_STORE_BINDINGS_JSON and CONSOLE_ORG_GRANTS_JSON
        }),
      /CONSOLE_OIDC_ENABLED=true requires valid Console OIDC configuration/,
    );

    // validateConsoleOidcConfig accepts CONSOLE_ORG_GRANTS_JSON alone on storeScope="optional"
    const orgOnlyCfg = validateConsoleOidcConfig({
      CONSOLE_OIDC_ISSUER: ISSUER,
      CONSOLE_OIDC_AUDIENCE: AUDIENCE,
      CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
      CONSOLE_ORG_GRANTS_JSON: JSON.stringify({ [ORG_ID]: [validUuid] }),
    });
    assert.equal(orgOnlyCfg.ok, true);
    if (orgOnlyCfg.ok) {
      assert.equal(orgOnlyCfg.config.storeScope, "optional");
      assert.deepEqual(orgOnlyCfg.config.orgGrants?.get(ORG_ID), [normalizeUuidLower(validUuid)]);
    }

    // createApp fails closed when BOTH adminKey and consoleOidc are provided
    const testDb = await createTestDb();
    try {
      assert.throws(
        () =>
          createApp({
            db: testDb.db,
            pool: testDb.pool,
            adapters: {},
            credentials: fixtureCredentials({}),
            fetch,
            secretKey: SECRET_KEY,
            adminKey: ADMIN_KEY,
            consoleOidc: {
              issuer: ISSUER,
              audience: AUDIENCE,
              clientId: CLIENT_ID,
              storeScope: "optional",
              bindings: new Map([[`${ORG_ID}\0${STORE_A}`, validUuid]]),
            },
          }),
        /Ambiguous admin auth configuration/,
      );

      // depsFromEnv boots cleanly in Console OIDC mode with CONSOLE_ORG_GRANTS_JSON (zero CONNECTIONS_ADMIN_KEY!)
      const built = await depsFromEnv({
        DATABASE_URL: testDb.url,
        CONNECTIONS_SECRET_KEY: SECRET_KEY,
        CONNECTIONS_MIGRATE: "0",
        CONSOLE_OIDC_ENABLED: "true",
        CONSOLE_OIDC_ISSUER: ISSUER,
        CONSOLE_OIDC_AUDIENCE: AUDIENCE,
        CONSOLE_OIDC_CLIENT_ID: CLIENT_ID,
        CONSOLE_ORG_GRANTS_JSON: JSON.stringify({ [ORG_ID]: [validUuid] }),
      });
      try {
        assert.equal(built.deps.adminKey, undefined);
        assert.ok(built.deps.consoleOidc);
        assert.ok(built.deps.consoleOidcOptions?.authorizeOrgScope);
        assert.ok(built.deps.pool);
        const app = createApp(built.deps);
        const ready = await app.request("/readyz");
        assert.equal(ready.status, 200);
        assert.deepEqual(await ready.json(), { ready: true });
      } finally {
        await built.close();
      }
    } finally {
      await testDb.drop();
    }
  });
});
