import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CONFIG_ADAPTER_CONFORMANCE_INVARIANT_IDS,
  CONFIG_ADAPTER_CONTRACT_VERSION,
  CONFIG_ADAPTER_ERROR_CODES,
  CONFIG_ADAPTER_ERROR_STATUS_CODES,
  ConfigAdapterConformanceError,
  ConfigAdapterError,
  CONNECTIONS_CONFIG_V1_SCHEMA_ID,
  CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
  assertConfigSchemaAndVersion,
  assertNoAdapterSecrets,
  assertPlanPreconditions,
  assertValidTenantContext,
  isConfigAdapterError,
  runConfigAdapterConformanceSuite,
  validateConnectionsConfigV1,
} from "./index.ts";
import type { ConfigAdapter, ConfigPlanEnvelope, TenantContext } from "./index.ts";
import { scanStringForRawSecrets } from "./config-adapter-kit-internal.ts";

const VALID_SHA = "a".repeat(64);
const VALID_SHA_B = "b".repeat(64);
const VALID_PLAN_HASH = `sha256:${"c".repeat(64)}`;

function makeCtx(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    tenantId: "11111111-1111-4111-8111-111111111111",
    surface: "http",
    principal: {
      actorId: "usr_owner_1",
      actorKind: "person",
      role: "owner",
      canWrite: true,
      canApplyDestructive: true,
    },
    ...overrides,
  };
}

function makePlan(overrides: Partial<ConfigPlanEnvelope<unknown>> = {}): ConfigPlanEnvelope<unknown> {
  return {
    tenantId: "11111111-1111-4111-8111-111111111111",
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    configVersion: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    observedRevision: `sha256:${VALID_SHA}`,
    desiredContentSha256: VALID_SHA_B,
    planHash: VALID_PLAN_HASH,
    prune: false,
    hasChanges: true,
    destructiveCount: 0,
    raw: {},
    ...overrides,
  };
}

describe("archway.config-adapter.v1 contract, scrubbing & guards", () => {
  it("exports canonical contract version, all 8 typed error codes, statusCode mappings, and strict type guard", () => {
    assert.equal(CONFIG_ADAPTER_CONTRACT_VERSION, "archway.config-adapter.v1");
    assert.deepEqual([...CONFIG_ADAPTER_ERROR_CODES], [
      "VALIDATION_FAILED",
      "UNSUPPORTED_SCHEMA_VERSION",
      "SECRET_DETECTED",
      "TENANT_MISMATCH",
      "STALE_PLAN",
      "DESTRUCTIVE_NOT_AUTHORIZED",
      "WRITE_FORBIDDEN",
      "IDEMPOTENCY_CONFLICT",
    ]);
    assert.equal(CONFIG_ADAPTER_CONFORMANCE_INVARIANT_IDS.length, 9);
    assert.deepEqual(CONFIG_ADAPTER_ERROR_STATUS_CODES, {
      VALIDATION_FAILED: 422,
      UNSUPPORTED_SCHEMA_VERSION: 422,
      SECRET_DETECTED: 422,
      TENANT_MISMATCH: 403,
      STALE_PLAN: 409,
      DESTRUCTIVE_NOT_AUTHORIZED: 403,
      WRITE_FORBIDDEN: 403,
      IDEMPOTENCY_CONFLICT: 409,
    });

    for (const code of CONFIG_ADAPTER_ERROR_CODES) {
      const err = new ConfigAdapterError(code, `failed: ${code}`);
      assert.equal(err.name, "ConfigAdapterError");
      assert.equal(err.code, code);
      assert.equal(err.statusCode, CONFIG_ADAPTER_ERROR_STATUS_CODES[code]);
      assert.equal("status" in err, false, "ConfigAdapterError must expose statusCode, not status");
      assert.equal(isConfigAdapterError(err), true);
    }

    assert.equal(isConfigAdapterError(new Error("plain")), false);
    assert.equal(
      isConfigAdapterError({
        name: "ConfigAdapterError",
        code: "STALE_PLAN",
        statusCode: 200,
      }),
      false,
      "out-of-range statusCode must not satisfy isConfigAdapterError",
    );
  });

  it("scrubs raw secrets from ConfigAdapterError message, details, nested Error names, secret-bearing keys, and cause", () => {
    const rawToken = ["sk", "live", "ScrubbingProbeToken0123456789"].join("_");
    const nestedErr = new Error(`boom ${rawToken}`);
    nestedErr.name = `apiKey_${rawToken}`;

    const err = new ConfigAdapterError("VALIDATION_FAILED", `leaked ${rawToken}`, {
      details: {
        apiKey: "should-be-omitted",
        [rawToken]: "key-should-be-omitted",
        safeField: `embedded ${rawToken}`,
        nested: nestedErr,
      },
      cause: nestedErr,
    });

    assert.equal(err.message.includes(rawToken), false);
    assert.equal((err.stack ?? "").includes(rawToken), false);
    const serialized = JSON.stringify({ details: err.details, cause: err.cause });
    assert.equal(serialized.includes(rawToken), false);
    assert.equal(serialized.includes("should-be-omitted"), false);
    assert.equal(serialized.includes("key-should-be-omitted"), false);
    assert.equal(err.cause instanceof Error, false, "raw Error instances must never be attached as cause");

    const secretErr = new ConfigAdapterError("SECRET_DETECTED", `secret ${rawToken}`, {
      cause: new Error(`cause ${rawToken}`),
    });
    assert.equal(secretErr.cause, undefined, "SECRET_DETECTED must never retain a cause");
    assert.equal(secretErr.message.includes(rawToken), false);
  });

  it("enforces lone UTF-16 surrogate rejection, schema binding, write authority, and expectedPlan reconstruction", () => {
    const binding = {
      contractVersion: CONFIG_ADAPTER_CONTRACT_VERSION,
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      configVersion: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    };

    // Lone UTF-16 surrogate in ctx.tenantId -> VALIDATION_FAILED
    assert.throws(
      () => assertValidTenantContext(makeCtx({ tenantId: "tenant-\ud800-bad" })),
      (err: unknown) => isConfigAdapterError(err) && err.code === "VALIDATION_FAILED",
    );

    // Invalid surface -> VALIDATION_FAILED without echoing value
    const secretSurface = ["sk", "live", "SurfaceSecretToken0123456789"].join("_");
    assert.throws(
      () => assertValidTenantContext(makeCtx({ surface: secretSurface as TenantContext["surface"] })),
      (err: unknown) =>
        isConfigAdapterError(err) &&
        err.code === "VALIDATION_FAILED" &&
        !err.message.includes(secretSurface),
    );

    // Lone UTF-16 surrogate in plan.tenantId -> TENANT_MISMATCH without echoing tenantId in details
    const secretTenant = "plain-tenant-id-never-echo-98765";
    assert.throws(
      () => assertPlanPreconditions(makeCtx({ tenantId: secretTenant }), binding, makePlan({ tenantId: "tenant-\ud800-bad" })),
      (err: unknown) =>
        isConfigAdapterError(err) &&
        err.code === "TENANT_MISMATCH" &&
        !JSON.stringify({ message: err.message, details: err.details }).includes(secretTenant),
    );

    // Unknown schema / unsupported version -> UNSUPPORTED_SCHEMA_VERSION
    assert.throws(
      () => assertConfigSchemaAndVersion({ schema: "archway.unknown.config.v1", schema_version: "1" }, binding),
      (err: unknown) => isConfigAdapterError(err) && err.code === "UNSUPPORTED_SCHEMA_VERSION",
    );
    assert.throws(
      () => assertConfigSchemaAndVersion({ schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID, schema_version: "2" }, binding),
      (err: unknown) => isConfigAdapterError(err) && err.code === "UNSUPPORTED_SCHEMA_VERSION",
    );

    // canWrite: false -> WRITE_FORBIDDEN without attaching caller-supplied actorId or role in details
    const secretActorId = "plain-actor-id-never-echo-12345";
    const secretRole = "plain-role-never-echo-54321";
    assert.throws(
      () =>
        assertPlanPreconditions(
          makeCtx({
            principal: {
              actorId: secretActorId,
              actorKind: "person",
              role: secretRole,
              canWrite: false,
              canApplyDestructive: false,
            },
          }),
          binding,
          makePlan(),
          { dryRun: true },
        ),
      (err: unknown) => {
        if (!isConfigAdapterError(err) || err.code !== "WRITE_FORBIDDEN") return false;
        const dump = JSON.stringify({ message: err.message, details: err.details });
        return !dump.includes(secretActorId) && !dump.includes(secretRole);
      },
    );

    // Tampered destructiveCount: 0 when trusted expectedPlan has destructiveCount: 2 -> STALE_PLAN
    const trustedDestructive = makePlan({ prune: true, destructiveCount: 2 });
    const tamperedPlan = makePlan({ prune: true, destructiveCount: 0 });
    assert.throws(
      () =>
        assertPlanPreconditions(makeCtx(), binding, tamperedPlan, {
          dryRun: false,
          authorizeDestructive: true,
          expectedPlan: trustedDestructive,
        }),
      (err: unknown) => isConfigAdapterError(err) && err.code === "STALE_PLAN",
    );

    // Matching expectedPlan with destructiveCount > 0 still fails closed without explicit person confirmation
    assert.throws(
      () =>
        assertPlanPreconditions(makeCtx(), binding, trustedDestructive, {
          dryRun: false,
          expectedPlan: trustedDestructive,
        }),
      (err: unknown) => isConfigAdapterError(err) && err.code === "DESTRUCTIVE_NOT_AUTHORIZED",
    );

    // Forbidden secret field rejected by assertNoAdapterSecrets without echoing value
    const rawSecret = "plain-secret-never-echo-xyz";
    assert.throws(
      () => assertNoAdapterSecrets({ resources: { apiKey: rawSecret } }),
      (err: unknown) =>
        isConfigAdapterError(err) &&
        err.code === "SECRET_DETECTED" &&
        !JSON.stringify({ message: err.message, details: err.details }).includes(rawSecret),
    );
  });

  it("rejects tightened forbidden secret field names, secret-bearing object keys, and token patterns without echoing raw secrets", () => {
    const plainValue = "not-a-prefixed-token-but-still-secret-999";
    for (const fieldName of [
      "apiKey",
      "apiToken",
      "secretKey",
      "passphrase",
      "webhookSecret",
      "webhook-secret",
      "bridgeToken",
      "jwtSecret",
      "encryptionKey",
      "sharedSecret",
    ]) {
      const res = validateConnectionsConfigV1({
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        resources: {
          destinations: [
            {
              type: "webhook",
              name: "Orders Hook",
              config: {
                url: "https://hooks.example.test/events",
                [fieldName]: plainValue,
              },
            },
          ],
        },
      });
      assert.equal(res.valid, false, `${fieldName} must be rejected`);
      assert.equal(res.issues[0]?.code, "raw_secret_forbidden", `${fieldName} code`);
      assert.equal(JSON.stringify(res).includes(plainValue), false, `${fieldName} must never echo plaintext value`);
    }

    const tokenPatterns = [
      ["sk", "live", "1234567890abcdefghij"].join("_"),
      ["sk", "proj", "1234567890abcdefghijklmnop"].join("-"),
      ["shpua", "1234567890abcdef1234"].join("_"),
      ["aw", "live", "1234567890abcdefghij"].join("_"),
    ];
    for (const rawToken of tokenPatterns) {
      const resVal = validateConnectionsConfigV1({
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        resources: {
          destinations: [
            {
              type: "webhook",
              name: "Orders Hook",
              config: {
                url: "https://hooks.example.test/events",
                note: rawToken,
              },
            },
          ],
        },
      });
      assert.equal(resVal.valid, false);
      assert.equal(resVal.issues[0]?.code, "raw_secret_forbidden");
      assert.equal(JSON.stringify(resVal).includes(rawToken), false);

      // Secret smuggled as an object key must also fail closed without echoing the key
      const resKey = validateConnectionsConfigV1({
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        resources: {
          destinations: [
            {
              type: "webhook",
              name: "Orders Hook",
              config: {
                url: "https://hooks.example.test/events",
                [rawToken]: "innocent",
              },
            },
          ],
        },
      });
      assert.equal(resKey.valid, false);
      assert.equal(resKey.issues[0]?.code, "raw_secret_forbidden");
      assert.equal(JSON.stringify(resKey).includes(rawToken), false);
    }
  });

  it("runConfigAdapterConformanceSuite reports failures and throws ConfigAdapterConformanceError for a broken adapter", async () => {
    interface FakeConfig {
      readonly schema: string;
      readonly schema_version: string;
      readonly content_sha256: string;
      readonly resources: Record<string, unknown>;
    }

    const baseCfg: FakeConfig = {
      schema: "archway.fake.config.v1",
      schema_version: "1",
      content_sha256: VALID_SHA,
      resources: { x: 1 },
    };

    const brokenAdapter: ConfigAdapter<FakeConfig, unknown> = {
      contractVersion: CONFIG_ADAPTER_CONTRACT_VERSION,
      appSlug: "fake",
      schema: "archway.fake.config.v1",
      configVersion: "1",
      validate() {
        return baseCfg;
      },
      async export() {
        return baseCfg;
      },
      async plan(ctx): Promise<ConfigPlanEnvelope<unknown>> {
        return {
          tenantId: ctx.tenantId,
          schema: "archway.fake.config.v1",
          configVersion: "1",
          observedRevision: `sha256:${VALID_SHA}`,
          desiredContentSha256: VALID_SHA_B,
          planHash: VALID_PLAN_HASH,
          prune: false,
          hasChanges: true,
          destructiveCount: 0,
          raw: {},
        };
      },
      async apply(_ctx, plan) {
        return {
          applied: true,
          dryRun: false,
          idempotentReplay: false,
          beforeRevision: plan.observedRevision,
          afterRevision: `sha256:${VALID_SHA_B}`,
          planHash: plan.planHash,
          effectiveConfig: baseCfg,
        };
      },
    };

    const harness = {
      setup: async () => ({
        adapter: brokenAdapter,
        tenantAId: "11111111-1111-4111-8111-111111111111",
        tenantBId: "22222222-2222-4222-8222-222222222222",
        cleanTenantId: "33333333-3333-4333-8333-333333333333",
        desiredConfig: { ...baseCfg, content_sha256: VALID_SHA_B, resources: { x: 2 } },
        concurrentDesiredConfig: { ...baseCfg, content_sha256: "d".repeat(64), resources: { x: 3 } },
        destructiveDesiredConfig: { ...baseCfg, content_sha256: "e".repeat(64), resources: {} },
      }),
    };

    const report = await runConfigAdapterConformanceSuite(harness, {
      throwOnFailure: false,
      allowPartialWithoutSurface: true,
    });
    assert.equal(report.passed, false);
    assert.equal(report.results.length, 9);
    const failedCount = report.results.filter((r) => !r.ok).length;
    assert.ok(failedCount >= 6, `expected broken adapter to fail multiple invariants, got ${failedCount}`);

    await assert.rejects(
      () =>
        runConfigAdapterConformanceSuite(harness, {
          throwOnFailure: true,
          allowPartialWithoutSurface: true,
        }),
      (err: unknown) => err instanceof ConfigAdapterConformanceError && err.report.passed === false,
    );
  });
});

describe("adapter secret scan next to other text", () => {
  const token = (first: string) =>
    [`${["ey", "J"].join("")}${first}`, `${["ey", "J"].join("")}bbbbbbbb`, "cccccccc"].join(".");
  const key = (middle: string) => [["-----", "BEGIN"].join(""), "PRIVATE KEY-----"].join(middle);
  const address = (before: string, credentials: string) =>
    `${before}${["https:", "", `${credentials}@db.example`].join("/")}`;

  for (const [text, rule] of [
    [`see x.${token("aaaaaaaa")} now`, "jwt_token"],
    [`a${token("aaaaaaaa")}`, null],
    [token("aaaa"), null],
    [key(" "), "pem_private_key"],
    [key(" RSA "), "pem_private_key"],
    [key("\nEC\n"), "pem_private_key"],
    [key(""), null],
    [key(" rsa "), null],
    [address("", "user:pass"), "url_embedded_credentials"],
    [[`x${"1".repeat(40)}:`, "", "user:pass@db.example"].join("/"), "url_embedded_credentials"],
    [address("a+b.", ":pass"), "url_embedded_credentials"],
    [address("", "user"), null],
  ] as const) {
    it(`${rule ?? "nothing"} in ${JSON.stringify(text.slice(0, 24))}`, () => {
      assert.equal(scanStringForRawSecrets(text), rule);
    });
  }

  it("permits an address with a placeholder, and finds the real one after it", () => {
    const placeholder = address("DB_", "user:${PASS}");
    const scan = (text: string) => scanStringForRawSecrets(text, { allowEnvPlaceholders: true });
    assert.equal(scan(address("", "user:${PASS}")), null);
    assert.equal(scan(`${placeholder},${address("", "user:pass")}`), "url_embedded_credentials");
  });
});
