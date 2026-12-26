/**
 * Runner-agnostic 9-invariant conformance suite for `archway.config-adapter.v1`.
 *
 * Exact 1:1 parity with `@archwayai/config-kit/conformance` (`archway.config-adapter.v1`)
 * for seamless 1-line import swap once `@archwayai/config-kit@0.2.0` is published to npm.
 */
import {
  CONFIG_ADAPTER_CONTRACT_VERSION,
  CONFIG_ADAPTER_ERROR_STATUS_CODES,
  isConfigAdapterError,
} from "./config-adapter.ts";
import type {
  ApplyResult,
  ConfigAdapter,
  ConfigAdapterError,
  ConfigAdapterErrorCode,
  ConfigApplyOptions,
  ConfigPlanEnvelope,
  ConfigPlanOptions,
  ConfigPrincipal,
  TenantContext,
} from "./config-adapter.ts";
import {
  canonicalJsonStringify,
  compareCodePoints,
  computeConfigContentSha256,
  CONFIG_SCHEMA_VERSION,
  internalSha256Hex as sha256Hex,
  isForbiddenSecretFieldName,
  isPlainObject,
  scanForRawSecrets,
  scanStringForRawSecrets,
  verifyConfigEnvelope,
} from "./config-adapter-kit-internal.ts";

export const CONFIG_ADAPTER_CONFORMANCE_INVARIANT_IDS = [
  "roundtrip-validate-export",
  "canonical-export-apply-export",
  "idempotent-reapply",
  "unsupported-schema-version-refused",
  "secret-scrubbing-enforced",
  "cross-tenant-isolation-enforced",
  "stale-plan-rejected",
  "single-authority-parity",
  "destructive-authorization-enforced",
] as const;

export type ConfigAdapterConformanceInvariantId =
  (typeof CONFIG_ADAPTER_CONFORMANCE_INVARIANT_IDS)[number];

export interface ConfigAdapterSurfaceValidationOutcome {
  readonly rejected: boolean;
  readonly code?: string;
  readonly statusCode?: number;
}

export interface ConfigAdapterSurfaceCheck<Config = unknown, Plan = unknown> {
  validate(
    ctx: TenantContext,
    input: unknown,
  ): Promise<ConfigAdapterSurfaceValidationOutcome> | ConfigAdapterSurfaceValidationOutcome;
  export(ctx: TenantContext): Promise<Config> | Config;
  plan(
    ctx: TenantContext,
    desired: Config,
    options?: ConfigPlanOptions,
  ): Promise<ConfigPlanEnvelope<Plan>> | ConfigPlanEnvelope<Plan>;
  apply(
    ctx: TenantContext,
    plan: ConfigPlanEnvelope<Plan>,
    options?: ConfigApplyOptions,
  ): Promise<ApplyResult<Config>> | ApplyResult<Config>;
}

export interface ConfigAdapterConformancePrincipals {
  readonly personDestructive?: ConfigPrincipal;
  readonly personNonDestructive?: ConfigPrincipal;
  readonly agent?: ConfigPrincipal;
  readonly readOnly?: ConfigPrincipal;
}

export interface ConfigAdapterConformanceFixture<Config = unknown, Plan = unknown> {
  readonly adapter: ConfigAdapter<Config, Plan>;
  readonly tenantAId: string;
  readonly tenantBId: string;
  readonly cleanTenantId: string;
  readonly desiredConfig: Config;
  readonly concurrentDesiredConfig: Config;
  readonly destructiveDesiredConfig: Config;
  readonly surfaceCheck?: ConfigAdapterSurfaceCheck<Config, Plan>;
}

export interface ConfigAdapterConformanceHarness<Config = unknown, Plan = unknown> {
  setup():
    | Promise<ConfigAdapterConformanceFixture<Config, Plan>>
    | ConfigAdapterConformanceFixture<Config, Plan>;
  teardown?: (fixture: ConfigAdapterConformanceFixture<Config, Plan>) => Promise<void> | void;
  readonly principals?: ConfigAdapterConformancePrincipals;
  /**
   * Optional explicit map of permitted HTTP error status codes (`400..599`) per error code.
   * Defaults to `[CONFIG_ADAPTER_ERROR_STATUS_CODES[code]]`.
   */
  readonly permittedStatusCodes?: Readonly<
    Partial<Record<ConfigAdapterErrorCode, readonly number[]>>
  >;
  extractContentSha256?: (config: Config) => string;
  extractResources?: (config: Config) => unknown;
  injectRawVendorToken?: (baseConfig: Config, rawToken: string) => unknown;
  injectForbiddenSecretField?: (baseConfig: Config, fieldName: string, rawValue: string) => unknown;
  buildUnknownSchemaInput?: (baseConfig: Config) => unknown;
  buildUnsupportedVersionInput?: (baseConfig: Config) => unknown;
  readonly extraInvalidInputs?: readonly unknown[];
  /**
   * Explicitly permits an adapter-only partial run when `surfaceCheck` is omitted.
   * Even when `true`, `report.passed` remains `false` and `report.partial` is `true` until
   * all 9 invariants (including `single-authority-parity`) execute and pass.
   */
  readonly allowPartialWithoutSurface?: boolean;
  /**
   * When `false`, returns the report instead of throwing `ConfigAdapterConformanceError`.
   * Defaults to `true`.
   */
  readonly throwOnFailure?: boolean;
}

export interface RunConfigAdapterConformanceOptions {
  readonly throwOnFailure?: boolean;
  readonly allowPartialWithoutSurface?: boolean;
}

export interface ConfigAdapterConformanceCheckResult {
  readonly id: ConfigAdapterConformanceInvariantId;
  readonly name: string;
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly error?: string;
}

export interface ConfigAdapterConformanceReport {
  /**
   * `true` ONLY when all 9 mandatory invariants executed without skipping and passed (`ok === true`).
   */
  readonly passed: boolean;
  /**
   * `true` when one or more invariants were skipped (e.g. `single-authority-parity` without `surfaceCheck`).
   */
  readonly partial: boolean;
  readonly appSlug: string;
  readonly schema: string;
  readonly configVersion: string;
  readonly results: readonly ConfigAdapterConformanceCheckResult[];
}

export class ConfigAdapterConformanceError extends Error {
  readonly code = "CONFORMANCE_FAILED" as const;
  readonly report: ConfigAdapterConformanceReport;

  constructor(report: ConfigAdapterConformanceReport) {
    const incomplete = report.results.filter((entry) => !entry.ok || entry.skipped === true);
    const lines = incomplete.map(
      (entry) =>
        `- [${entry.id}] ${entry.name}: ${entry.error ?? (entry.skipped ? "skipped" : "failed")}`,
    );
    super(
      `ConfigAdapter conformance failed (${incomplete.length}/${report.results.length} invariant(s) failed or incomplete for ${report.appSlug || "unknown"}):\n${lines.join("\n")}`,
    );
    this.name = "ConfigAdapterConformanceError";
    this.report = report;
  }
}

const DEFAULT_PERSON_DESTRUCTIVE: ConfigPrincipal = Object.freeze({
  actorId: "usr_conformance_owner",
  actorKind: "person",
  role: "owner",
  canWrite: true,
  canApplyDestructive: true,
});

const DEFAULT_PERSON_NON_DESTRUCTIVE: ConfigPrincipal = Object.freeze({
  actorId: "usr_conformance_editor",
  actorKind: "person",
  role: "editor",
  canWrite: true,
  canApplyDestructive: false,
});

const DEFAULT_AGENT_PRINCIPAL: ConfigPrincipal = Object.freeze({
  actorId: "agt_conformance_agent",
  actorKind: "agent",
  role: "automation",
  canWrite: true,
  canApplyDestructive: true,
});

const DEFAULT_READ_ONLY_PRINCIPAL: ConfigPrincipal = Object.freeze({
  actorId: "usr_conformance_reader",
  actorKind: "person",
  role: "viewer",
  canWrite: false,
  canApplyDestructive: false,
});

const INVARIANT_NAMES: Readonly<Record<ConfigAdapterConformanceInvariantId, string>> =
  Object.freeze({
    "roundtrip-validate-export": "validate(export(current)) round-trip succeeds canonically",
    "canonical-export-apply-export":
      "export -> apply (clean tenant) -> export preserves canonical contentSha256 and resources",
    "idempotent-reapply":
      "re-applying identical desired state reports hasChanges: false, applied: false, unchanged revision",
    "unsupported-schema-version-refused":
      "unknown schema and unsupported schema_version fail closed with UNSUPPORTED_SCHEMA_VERSION",
    "secret-scrubbing-enforced":
      "raw vendor tokens and forbidden secret fields fail closed with SECRET_DETECTED without echoing secrets, and outputs contain zero raw secrets",
    "cross-tenant-isolation-enforced":
      "applying Tenant A plan under Tenant B fails closed with TENANT_MISMATCH and leaves Tenant B untouched",
    "stale-plan-rejected":
      "tampered observedRevision/planHash or live mutation after plan() fails closed with STALE_PLAN",
    "single-authority-parity":
      "HTTP/Console surface and ConfigAdapter match on validation rejections, status codes, contentSha256, planHash, and apply results",
    "destructive-authorization-enforced":
      "write authority, non-mutating dry-run, tamper-resistant destructive counts, and person-only destructive authorization are enforced",
  });

const MAX_INSPECT_DEPTH = 16;

function makeSyntheticVendorToken(): string {
  return ["s", "k", "_", "live", "_", "ConformanceProbe0123456789abcdef"].join("");
}

function makeSyntheticPlaintextFieldSecret(): string {
  return "conformance-plaintext-secret-value-9f8e7d6c5b4a";
}

function isValidHttpErrorStatus(statusCode: unknown): statusCode is number {
  return (
    typeof statusCode === "number" &&
    Number.isSafeInteger(statusCode) &&
    statusCode >= 400 &&
    statusCode <= 599
  );
}

function formatCaughtMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || "Error";
  }
  if (typeof error === "string") {
    return error;
  }
  if (typeof error === "number" || typeof error === "boolean" || error === null) {
    return String(error);
  }
  return `[${typeof error}]`;
}

function cloneJsonData<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isStandardEnvelopeShape(value: unknown): value is Record<string, unknown> & {
  readonly schema: string;
  readonly schema_version: string;
  readonly content_sha256: string;
  readonly resources: unknown;
} {
  return (
    isPlainObject(value) &&
    Object.hasOwn(value, "schema") &&
    Object.hasOwn(value, "schema_version") &&
    Object.hasOwn(value, "content_sha256") &&
    Object.hasOwn(value, "resources")
  );
}

function assertStandardEnvelopeIfApplicable(
  value: unknown,
  expectedSchema: string,
  label: string,
): void {
  if (!isStandardEnvelopeShape(value)) return;
  const verified = verifyConfigEnvelope(value, { expectedSchema });
  if (!verified.ok) {
    throw new Error(
      `${label} failed canonical envelope verification (${verified.code}): ${verified.message}`,
    );
  }
}

function extractContentSha256<Config, Plan>(
  harness: ConfigAdapterConformanceHarness<Config, Plan>,
  config: Config,
): string {
  if (harness.extractContentSha256) {
    return harness.extractContentSha256(config);
  }
  if (isPlainObject(config)) {
    if (typeof config.content_sha256 === "string") {
      return config.content_sha256;
    }
    if (typeof config.contentSha256 === "string") {
      return config.contentSha256;
    }
  }
  return sha256Hex(canonicalJsonStringify(config));
}

function extractResources<Config, Plan>(
  harness: ConfigAdapterConformanceHarness<Config, Plan>,
  config: Config,
): unknown {
  if (harness.extractResources) {
    return harness.extractResources(config);
  }
  if (isPlainObject(config) && Object.hasOwn(config, "resources")) {
    return config.resources;
  }
  return config;
}

function snapshotConfig<Config, Plan>(
  harness: ConfigAdapterConformanceHarness<Config, Plan>,
  config: Config,
): { readonly contentSha256: string; readonly canonicalResources: string } {
  const contentSha256 = extractContentSha256(harness, config);
  const canonicalResources = canonicalJsonStringify(extractResources(harness, config));
  return { contentSha256, canonicalResources };
}

function recomputeEnvelopeShaIfStandard(candidate: Record<string, unknown>): void {
  if (
    typeof candidate.schema === "string" &&
    typeof candidate.schema_version === "string" &&
    Object.hasOwn(candidate, "content_sha256") &&
    Object.hasOwn(candidate, "resources")
  ) {
    if (candidate.schema_version === CONFIG_SCHEMA_VERSION) {
      candidate.content_sha256 = computeConfigContentSha256({
        schema: candidate.schema,
        schema_version: CONFIG_SCHEMA_VERSION,
        resources: candidate.resources,
      });
    } else {
      candidate.content_sha256 = sha256Hex(
        canonicalJsonStringify({
          schema: candidate.schema,
          schema_version: candidate.schema_version,
          resources: candidate.resources,
        }),
      );
    }
  }
}

function defaultBuildUnknownSchemaInput(baseConfig: unknown): unknown {
  const cloned = cloneJsonData(baseConfig);
  if (isPlainObject(cloned)) {
    cloned.schema = "archway.unsupported-unknown.config.v1";
    recomputeEnvelopeShaIfStandard(cloned);
    return cloned;
  }
  return {
    schema: "archway.unsupported-unknown.config.v1",
    schema_version: CONFIG_SCHEMA_VERSION,
    resources: {},
  };
}

function defaultBuildUnsupportedVersionInput(baseConfig: unknown): unknown {
  const cloned = cloneJsonData(baseConfig);
  if (isPlainObject(cloned)) {
    cloned.schema_version = "2";
    recomputeEnvelopeShaIfStandard(cloned);
    return cloned;
  }
  return {
    schema: "archway.unsupported-version.config.v1",
    schema_version: "2",
    resources: {},
  };
}

function replaceFirstSafeStringLeaf(node: unknown, replacement: string): boolean {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      if (typeof node[i] === "string") {
        node[i] = replacement;
        return true;
      }
      if (replaceFirstSafeStringLeaf(node[i], replacement)) {
        return true;
      }
    }
    return false;
  }
  if (!isPlainObject(node)) return false;
  const keys = Object.getOwnPropertyNames(node).toSorted(compareCodePoints);
  for (const key of keys) {
    if (key === "$secretRef" || isForbiddenSecretFieldName(key)) continue;
    const val = node[key];
    if (typeof val === "string") {
      node[key] = replacement;
      return true;
    }
  }
  for (const key of keys) {
    if (key === "$secretRef" || isForbiddenSecretFieldName(key)) continue;
    if (replaceFirstSafeStringLeaf(node[key], replacement)) {
      return true;
    }
  }
  return false;
}

function replaceExistingForbiddenSecretField(node: unknown, replacement: string): boolean {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      if (replaceExistingForbiddenSecretField(node[i], replacement)) {
        return true;
      }
    }
    return false;
  }
  if (!isPlainObject(node)) return false;
  const keys = Object.getOwnPropertyNames(node).toSorted(compareCodePoints);
  for (const key of keys) {
    if (isForbiddenSecretFieldName(key)) {
      node[key] = replacement;
      return true;
    }
  }
  for (const key of keys) {
    if (replaceExistingForbiddenSecretField(node[key], replacement)) {
      return true;
    }
  }
  return false;
}

function defaultInjectRawVendorToken(baseConfig: unknown, rawToken: string): unknown {
  const cloned = cloneJsonData(baseConfig);
  if (isPlainObject(cloned)) {
    const target = isPlainObject(cloned.resources) ? cloned.resources : cloned;
    if (!replaceFirstSafeStringLeaf(target, rawToken)) {
      target.conformanceSecretProbe = rawToken;
    }
    recomputeEnvelopeShaIfStandard(cloned);
    return cloned;
  }
  return { probe: rawToken };
}

function defaultInjectForbiddenSecretField(
  baseConfig: unknown,
  fieldName: string,
  rawValue: string,
): unknown {
  const cloned = cloneJsonData(baseConfig);
  if (isPlainObject(cloned)) {
    const target = isPlainObject(cloned.resources) ? cloned.resources : cloned;
    if (!replaceExistingForbiddenSecretField(target, rawValue)) {
      target[fieldName] = rawValue;
    }
    recomputeEnvelopeShaIfStandard(cloned);
    return cloned;
  }
  return { [fieldName]: rawValue };
}

function tamperRevision(revision: string): string {
  return revision === "cfg_0000000000000000" ? "cfg_ffffffffffffffff" : "cfg_0000000000000000";
}

function tamperPlanHash(planHash: string): string {
  if (planHash.length === 0) return `sha256:${"0".repeat(64)}`;
  const lastChar = planHash[planHash.length - 1];
  const flipped = lastChar === "0" ? "1" : "0";
  return `${planHash.slice(0, -1)}${flipped}`;
}

function assertCondition(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function makeTenantContext(
  tenantId: string,
  principal: ConfigPrincipal,
  surface: TenantContext["surface"] = "cli",
): TenantContext {
  return {
    tenantId,
    principal,
    surface,
  };
}

/**
 * Recursively collects every diagnostic string reachable across enumerable AND non-enumerable
 * properties (including `name`, `message`, `stack`, `cause`, `details`, `errors`, property keys,
 * and symbol descriptions) without triggering accessors or failing on circular graphs.
 */
function collectDeepDiagnosticStrings(
  value: unknown,
  path: string,
  depth: number,
  seen: Set<object>,
  out: Array<{ readonly path: string; readonly text: string }>,
): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    out.push({ path, text: value });
    return;
  }
  if (typeof value === "symbol") {
    if (typeof value.description === "string") {
      out.push({ path, text: value.description });
    }
    return;
  }
  if (typeof value !== "object") return;
  if (depth >= MAX_INSPECT_DEPTH || seen.has(value)) return;
  seen.add(value);

  if (value instanceof Error) {
    if (typeof value.name === "string") {
      out.push({ path: `${path}.name`, text: value.name });
    }
    if (typeof value.message === "string") {
      out.push({ path: `${path}.message`, text: value.message });
    }
    if (typeof value.stack === "string") {
      out.push({ path: `${path}.stack`, text: value.stack });
    }
    if ("cause" in value) {
      collectDeepDiagnosticStrings(
        (value as { readonly cause?: unknown }).cause,
        `${path}.cause`,
        depth + 1,
        seen,
        out,
      );
    }
  }

  for (const key of Object.getOwnPropertyNames(value)) {
    out.push({ path: `${path}.<key:${key}>`, text: key });
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || desc.get !== undefined || desc.set !== undefined) continue;
    collectDeepDiagnosticStrings(desc.value, `${path}.${key}`, depth + 1, seen, out);
  }

  for (const sym of Object.getOwnPropertySymbols(value)) {
    if (typeof sym.description === "string") {
      out.push({ path: `${path}.<sym>`, text: sym.description });
    }
    const desc = Object.getOwnPropertyDescriptor(value, sym);
    if (!desc || desc.get !== undefined || desc.set !== undefined) continue;
    collectDeepDiagnosticStrings(desc.value, `${path}.[symbol]`, depth + 1, seen, out);
  }
}

function assertErrorDoesNotEchoSecret(error: unknown, rawSecret: string, label: string): void {
  const strings: Array<{ readonly path: string; readonly text: string }> = [];
  collectDeepDiagnosticStrings(error, "error", 0, new Set<object>(), strings);

  for (const entry of strings) {
    if (entry.text.includes(rawSecret)) {
      throw new Error(`${label} echoed raw secret material in ${entry.path}.`);
    }
    if (scanStringForRawSecrets(entry.text) !== null) {
      throw new Error(`${label} emitted a raw secret token pattern in ${entry.path}.`);
    }
  }

  if (isConfigAdapterError(error) && error.details !== undefined) {
    const detailFindings = scanForRawSecrets(error.details);
    if (detailFindings.length > 0) {
      throw new Error(
        `${label} exposed raw secret findings in error.details (${detailFindings[0]?.path ?? "$"}).`,
      );
    }
  }
}

function resolvePermittedStatusCodes(
  code: ConfigAdapterErrorCode,
  override?: Readonly<Partial<Record<ConfigAdapterErrorCode, readonly number[]>>>,
): readonly number[] {
  const custom = override?.[code];
  if (custom && custom.length > 0) {
    for (const status of custom) {
      if (!isValidHttpErrorStatus(status)) {
        throw new Error(
          `Harness permittedStatusCodes.${code} contains invalid HTTP error status ${String(status)}; expected integer in 400..599.`,
        );
      }
    }
    return custom;
  }
  return [CONFIG_ADAPTER_ERROR_STATUS_CODES[code]];
}

function assertPermittedAdapterStatus(
  error: ConfigAdapterError,
  contextLabel: string,
  override?: Readonly<Partial<Record<ConfigAdapterErrorCode, readonly number[]>>>,
): void {
  const allowed = resolvePermittedStatusCodes(error.code, override);
  if (!isValidHttpErrorStatus(error.statusCode) || !allowed.includes(error.statusCode)) {
    throw new Error(
      `${contextLabel}: ConfigAdapterError("${error.code}") returned statusCode ${String(error.statusCode)}, expected one of [${allowed.join(", ")}].`,
    );
  }
}

async function expectAdapterError(
  fn: () => unknown | Promise<unknown>,
  expectedCodes: ConfigAdapterErrorCode | readonly ConfigAdapterErrorCode[],
  contextLabel: string,
  options: {
    readonly redactSecrets?: readonly string[];
    readonly permittedStatusCodes?: Readonly<
      Partial<Record<ConfigAdapterErrorCode, readonly number[]>>
    >;
  } = {},
): Promise<ConfigAdapterError> {
  const allowedCodes: readonly ConfigAdapterErrorCode[] = Array.isArray(expectedCodes)
    ? expectedCodes
    : [expectedCodes];
  const expectedDisplay = allowedCodes.join(" | ");

  let caught: unknown;
  let threw = false;
  try {
    await fn();
  } catch (error) {
    threw = true;
    caught = error;
  }

  if (!threw) {
    throw new Error(
      `${contextLabel}: expected ConfigAdapterError(${expectedDisplay}), but call succeeded.`,
    );
  }

  for (const secret of options.redactSecrets ?? []) {
    assertErrorDoesNotEchoSecret(caught, secret, contextLabel);
  }

  if (!isConfigAdapterError(caught)) {
    const gotName = caught instanceof Error ? caught.name : typeof caught;
    const gotCode =
      typeof caught === "object" && caught !== null && "code" in caught
        ? typeof (caught as { code?: unknown }).code === "string"
          ? (caught as { code: string }).code
          : "<non-string>"
        : "none";
    const gotStatus =
      typeof caught === "object" && caught !== null && "statusCode" in caught
        ? typeof (caught as { statusCode?: unknown }).statusCode === "number"
          ? String((caught as { statusCode: number }).statusCode)
          : "<non-number>"
        : "none";
    throw new Error(
      `${contextLabel}: expected ConfigAdapterError(${expectedDisplay}) with HTTP status 400..599, got ${gotName} (code=${gotCode}, statusCode=${gotStatus}).`,
    );
  }

  if (!allowedCodes.includes(caught.code)) {
    throw new Error(
      `${contextLabel}: expected ConfigAdapterError code ${expectedDisplay}, got "${caught.code}".`,
    );
  }

  assertPermittedAdapterStatus(caught, contextLabel, options.permittedStatusCodes);

  return caught;
}

async function withFixture<Config, Plan, T>(
  harness: ConfigAdapterConformanceHarness<Config, Plan>,
  fn: (fixture: ConfigAdapterConformanceFixture<Config, Plan>) => Promise<T>,
): Promise<T> {
  const fixture = await harness.setup();
  try {
    return await fn(fixture);
  } finally {
    if (harness.teardown) {
      await harness.teardown(fixture);
    }
  }
}

function assertNoSecretsInArtifact(value: unknown, label: string): void {
  const findings = scanForRawSecrets(value);
  if (findings.length > 0) {
    const summary = findings
      .slice(0, 3)
      .map((finding) => `${finding.path} (${finding.code}:${finding.rule})`)
      .join(", ");
    throw new Error(`${label} contains raw secrets or unsafe values: ${summary}.`);
  }
}

/**
 * Runner-agnostic conformance suite verifying all 9 mandatory `archway.config-adapter.v1`
 * invariants against any `ConfigAdapter<Config, Plan>` implementation. Works identically under
 * `node:test`, `vitest`, or standalone scripts with zero external runtime dependencies.
 */
export async function runConfigAdapterConformanceSuite<Config = unknown, Plan = unknown>(
  harness: ConfigAdapterConformanceHarness<Config, Plan>,
  options: RunConfigAdapterConformanceOptions = {},
): Promise<ConfigAdapterConformanceReport> {
  const throwOnFailure = options.throwOnFailure ?? harness.throwOnFailure ?? true;
  const allowPartialWithoutSurface =
    options.allowPartialWithoutSurface ?? harness.allowPartialWithoutSurface ?? false;
  const permittedStatusCodes = harness.permittedStatusCodes;
  const personDestructive = harness.principals?.personDestructive ?? DEFAULT_PERSON_DESTRUCTIVE;
  const personNonDestructive =
    harness.principals?.personNonDestructive ?? DEFAULT_PERSON_NON_DESTRUCTIVE;
  const agentPrincipal = harness.principals?.agent ?? DEFAULT_AGENT_PRINCIPAL;
  const readOnlyPrincipal = harness.principals?.readOnly ?? DEFAULT_READ_ONLY_PRINCIPAL;

  let appSlug = "";
  let schema = "";
  let configVersion = "";

  const captureMetadata = (fixture: ConfigAdapterConformanceFixture<Config, Plan>): void => {
    if (appSlug.length === 0) {
      appSlug = fixture.adapter.appSlug;
      schema = fixture.adapter.schema;
      configVersion = fixture.adapter.configVersion;
    }
  };

  const results: ConfigAdapterConformanceCheckResult[] = [];

  const runInvariant = async (
    id: ConfigAdapterConformanceInvariantId,
    fn: () => Promise<"skipped" | void>,
  ): Promise<void> => {
    const name = INVARIANT_NAMES[id];
    try {
      const outcome = await fn();
      if (outcome === "skipped") {
        if (allowPartialWithoutSurface) {
          results.push({ id, name, ok: true, skipped: true });
        } else {
          results.push({
            id,
            name,
            ok: false,
            skipped: true,
            error:
              "surfaceCheck was not provided; full 9/9 conformance requires single-authority-parity verification (set allowPartialWithoutSurface: true for an explicit partial adapter-only run).",
          });
        }
      } else {
        results.push({ id, name, ok: true });
      }
    } catch (error) {
      const rawMessage = formatCaughtMessage(error);
      const safeMessage =
        scanStringForRawSecrets(rawMessage) !== null
          ? "Invariant failed with redacted error details."
          : rawMessage;
      results.push({ id, name, ok: false, error: safeMessage });
    }
  };

  const errOpts = permittedStatusCodes !== undefined ? { permittedStatusCodes } : {};

  // 1. roundtrip-validate-export
  await runInvariant("roundtrip-validate-export", async () => {
    await withFixture(harness, async (fixture) => {
      captureMetadata(fixture);
      assertCondition(
        fixture.adapter.contractVersion === CONFIG_ADAPTER_CONTRACT_VERSION,
        `adapter.contractVersion must be "${CONFIG_ADAPTER_CONTRACT_VERSION}", got "${typeof fixture.adapter.contractVersion === "string" ? fixture.adapter.contractVersion : "<invalid>"}".`,
      );
      const ctxA = makeTenantContext(fixture.tenantAId, personDestructive);
      const exported = await fixture.adapter.export(ctxA);
      assertCondition(
        exported !== null && exported !== undefined,
        "export() returned null or undefined.",
      );
      assertStandardEnvelopeIfApplicable(exported, fixture.adapter.schema, "export()");
      // Snapshot BEFORE validate() so an in-place mutating validator cannot fool comparison.
      const exportedSnap = snapshotConfig(harness, exported);

      const validated = fixture.adapter.validate(exported);
      assertCondition(
        validated !== null && validated !== undefined,
        "validate(export(current)) returned null or undefined.",
      );
      assertStandardEnvelopeIfApplicable(
        validated,
        fixture.adapter.schema,
        "validate(export(current))",
      );
      const validatedSnap = snapshotConfig(harness, validated);

      assertCondition(
        validatedSnap.contentSha256 === exportedSnap.contentSha256,
        `validate(export()) changed contentSha256 (${exportedSnap.contentSha256} -> ${validatedSnap.contentSha256}).`,
      );
      assertCondition(
        validatedSnap.canonicalResources === exportedSnap.canonicalResources,
        "validate(export()) changed canonicalized resources.",
      );
    });
  });

  // 2. canonical-export-apply-export
  await runInvariant("canonical-export-apply-export", async () => {
    await withFixture(harness, async (fixture) => {
      captureMetadata(fixture);
      assertCondition(
        fixture.tenantAId !== fixture.cleanTenantId,
        "Fixture must provide distinct tenantAId and cleanTenantId.",
      );
      const ctxA = makeTenantContext(fixture.tenantAId, personDestructive);
      const ctxClean = makeTenantContext(fixture.cleanTenantId, personDestructive);

      const exportedA = await fixture.adapter.export(ctxA);
      assertStandardEnvelopeIfApplicable(exportedA, fixture.adapter.schema, "export(tenantA)");
      const snapA = snapshotConfig(harness, exportedA);

      const cleanBefore = await fixture.adapter.export(ctxClean);
      const snapCleanBefore = snapshotConfig(harness, cleanBefore);
      assertCondition(
        snapCleanBefore.contentSha256 !== snapA.contentSha256,
        "cleanTenantId already matches tenantAId before apply; fixture must start clean.",
      );

      const validatedA = fixture.adapter.validate(exportedA);
      const plan = await fixture.adapter.plan(ctxClean, validatedA, { prune: false });
      assertCondition(
        plan.tenantId === fixture.cleanTenantId,
        `plan.tenantId mismatch: expected "${fixture.cleanTenantId}", got "${plan.tenantId}".`,
      );
      assertCondition(
        plan.schema === fixture.adapter.schema &&
          plan.configVersion === fixture.adapter.configVersion,
        "plan schema or configVersion does not match adapter metadata.",
      );
      assertCondition(
        plan.hasChanges === true,
        "Expected plan for clean tenant to report hasChanges: true.",
      );

      const applyRes = await fixture.adapter.apply(ctxClean, plan, { dryRun: false });
      assertCondition(
        applyRes.applied === true,
        "Expected apply() on clean tenant to report applied: true.",
      );
      assertCondition(applyRes.dryRun === false, "Expected live apply() to report dryRun: false.");
      assertCondition(
        applyRes.planHash === plan.planHash,
        "applyResult.planHash does not match plan.planHash.",
      );
      const snapApply = snapshotConfig(harness, applyRes.effectiveConfig);

      // Snapshot each export immediately before invoking the next adapter call.
      const exportedClean1 = await fixture.adapter.export(ctxClean);
      assertStandardEnvelopeIfApplicable(
        exportedClean1,
        fixture.adapter.schema,
        "export(cleanTenant) #1",
      );
      const snapClean1 = snapshotConfig(harness, exportedClean1);

      const exportedClean2 = await fixture.adapter.export(ctxClean);
      assertStandardEnvelopeIfApplicable(
        exportedClean2,
        fixture.adapter.schema,
        "export(cleanTenant) #2",
      );
      const snapClean2 = snapshotConfig(harness, exportedClean2);

      assertCondition(
        snapClean1.contentSha256 === snapA.contentSha256,
        `export -> apply(clean) -> export contentSha256 mismatch: expected ${snapA.contentSha256}, got ${snapClean1.contentSha256}.`,
      );
      assertCondition(
        snapClean1.canonicalResources === snapA.canonicalResources,
        "export -> apply(clean) -> export canonicalized resources diverged.",
      );
      assertCondition(
        snapClean2.contentSha256 === snapClean1.contentSha256 &&
          snapClean2.canonicalResources === snapClean1.canonicalResources,
        "Repeated export(clean) was non-deterministic.",
      );
      assertCondition(
        snapApply.contentSha256 === snapA.contentSha256 &&
          snapApply.canonicalResources === snapA.canonicalResources,
        "applyResult.effectiveConfig diverged from exported canonical config.",
      );
    });
  });

  // 3. idempotent-reapply
  await runInvariant("idempotent-reapply", async () => {
    await withFixture(harness, async (fixture) => {
      captureMetadata(fixture);
      const ctxA = makeTenantContext(fixture.tenantAId, personDestructive);
      const current = await fixture.adapter.export(ctxA);
      const snapCurrent = snapshotConfig(harness, current);

      const plan = await fixture.adapter.plan(ctxA, current, { prune: false });
      assertCondition(
        plan.hasChanges === false,
        "Re-planning identical current state must report hasChanges: false.",
      );
      assertCondition(
        plan.destructiveCount === 0,
        `Re-planning identical current state must report destructiveCount: 0, got ${plan.destructiveCount}.`,
      );
      assertCondition(
        plan.desiredContentSha256 === snapCurrent.contentSha256,
        "plan.desiredContentSha256 does not match current canonical contentSha256.",
      );

      const res = await fixture.adapter.apply(ctxA, plan, { dryRun: false });
      assertCondition(
        res.applied === false,
        "Re-applying identical desired state must report applied: false.",
      );
      assertCondition(
        res.dryRun === false,
        "Expected live idempotent reapply to report dryRun: false.",
      );
      assertCondition(
        res.beforeRevision === plan.observedRevision,
        "applyResult.beforeRevision must equal plan.observedRevision.",
      );
      assertCondition(
        res.afterRevision === res.beforeRevision,
        `Idempotent re-apply changed revision (${res.beforeRevision} -> ${res.afterRevision}).`,
      );

      // Snapshot effectiveConfig immediately and compare BOTH digest and canonical resources.
      const snapEffective = snapshotConfig(harness, res.effectiveConfig);
      assertCondition(
        snapEffective.contentSha256 === snapCurrent.contentSha256 &&
          snapEffective.canonicalResources === snapCurrent.canonicalResources,
        "Idempotent re-apply returned mismatched effectiveConfig.",
      );

      const after = await fixture.adapter.export(ctxA);
      const snapAfter = snapshotConfig(harness, after);
      assertCondition(
        snapAfter.contentSha256 === snapCurrent.contentSha256 &&
          snapAfter.canonicalResources === snapCurrent.canonicalResources,
        "Idempotent re-apply mutated effective tenant config.",
      );

      // Confirm live backing observedRevision did not advance.
      const freshPlan = await fixture.adapter.plan(ctxA, after, { prune: false });
      assertCondition(
        freshPlan.observedRevision === plan.observedRevision,
        `Live observedRevision changed after idempotent re-apply (${plan.observedRevision} -> ${freshPlan.observedRevision}).`,
      );
      assertCondition(
        freshPlan.hasChanges === false,
        "Fresh plan after idempotent re-apply must still report hasChanges: false.",
      );
    });
  });

  // 4. unsupported-schema-version-refused
  await runInvariant("unsupported-schema-version-refused", async () => {
    await withFixture(harness, async (fixture) => {
      captureMetadata(fixture);
      const ctxA = makeTenantContext(fixture.tenantAId, personDestructive);
      const base = await fixture.adapter.export(ctxA);

      const unknownSchemaInput = harness.buildUnknownSchemaInput
        ? harness.buildUnknownSchemaInput(base)
        : defaultBuildUnknownSchemaInput(base);
      await expectAdapterError(
        () => fixture.adapter.validate(unknownSchemaInput),
        "UNSUPPORTED_SCHEMA_VERSION",
        "validate(unknown schema)",
        errOpts,
      );

      const unsupportedVersionInput = harness.buildUnsupportedVersionInput
        ? harness.buildUnsupportedVersionInput(base)
        : defaultBuildUnsupportedVersionInput(base);
      await expectAdapterError(
        () => fixture.adapter.validate(unsupportedVersionInput),
        "UNSUPPORTED_SCHEMA_VERSION",
        'validate(schema_version: "2")',
        errOpts,
      );

      const validPlan = await fixture.adapter.plan(ctxA, fixture.desiredConfig, { prune: false });
      await expectAdapterError(
        () =>
          fixture.adapter.apply(
            ctxA,
            { ...validPlan, schema: "archway.unsupported-unknown.config.v1" },
            { dryRun: false },
          ),
        "UNSUPPORTED_SCHEMA_VERSION",
        "apply(plan with unknown schema)",
        errOpts,
      );
      await expectAdapterError(
        () => fixture.adapter.apply(ctxA, { ...validPlan, configVersion: "2" }, { dryRun: false }),
        "UNSUPPORTED_SCHEMA_VERSION",
        'apply(plan with configVersion: "2")',
        errOpts,
      );
    });
  });

  // 5. secret-scrubbing-enforced
  await runInvariant("secret-scrubbing-enforced", async () => {
    await withFixture(harness, async (fixture) => {
      captureMetadata(fixture);
      const ctxA = makeTenantContext(fixture.tenantAId, personDestructive);
      const base = await fixture.adapter.export(ctxA);
      const rawVendorToken = makeSyntheticVendorToken();
      const rawPlaintextField = makeSyntheticPlaintextFieldSecret();

      const vendorTokenInput = harness.injectRawVendorToken
        ? harness.injectRawVendorToken(base, rawVendorToken)
        : defaultInjectRawVendorToken(base, rawVendorToken);

      await expectAdapterError(
        () => fixture.adapter.validate(vendorTokenInput),
        "SECRET_DETECTED",
        "validate(plaintext vendor token)",
        { ...errOpts, redactSecrets: [rawVendorToken] },
      );

      const forbiddenFieldInput = harness.injectForbiddenSecretField
        ? harness.injectForbiddenSecretField(base, "apiKey", rawPlaintextField)
        : defaultInjectForbiddenSecretField(base, "apiKey", rawPlaintextField);

      await expectAdapterError(
        () => fixture.adapter.validate(forbiddenFieldInput),
        "SECRET_DETECTED",
        "validate(forbidden secret field)",
        { ...errOpts, redactSecrets: [rawPlaintextField] },
      );

      assertNoSecretsInArtifact(base, "export(before)");
      const plan = await fixture.adapter.plan(ctxA, fixture.desiredConfig, { prune: false });
      assertNoSecretsInArtifact(plan, "plan()");
      const applyRes = await fixture.adapter.apply(ctxA, plan, { dryRun: false });
      assertNoSecretsInArtifact(applyRes, "apply()");
      const exportedAfter = await fixture.adapter.export(ctxA);
      assertNoSecretsInArtifact(exportedAfter, "export(after)");
    });
  });

  // 6. cross-tenant-isolation-enforced
  await runInvariant("cross-tenant-isolation-enforced", async () => {
    await withFixture(harness, async (fixture) => {
      captureMetadata(fixture);
      assertCondition(
        fixture.tenantAId !== fixture.tenantBId,
        "Fixture must provide distinct tenantAId and tenantBId.",
      );
      const ctxA = makeTenantContext(fixture.tenantAId, personDestructive);
      const ctxB = makeTenantContext(fixture.tenantBId, personDestructive);

      const tenantABefore = snapshotConfig(harness, await fixture.adapter.export(ctxA));
      const tenantBBefore = snapshotConfig(harness, await fixture.adapter.export(ctxB));

      const planA = await fixture.adapter.plan(ctxA, fixture.desiredConfig, { prune: false });
      assertCondition(
        planA.tenantId === fixture.tenantAId,
        `planA.tenantId expected "${fixture.tenantAId}", got "${planA.tenantId}".`,
      );

      await expectAdapterError(
        () => fixture.adapter.apply(ctxB, planA, { dryRun: false }),
        "TENANT_MISMATCH",
        "apply(Tenant A plan under Tenant B, dryRun: false)",
        errOpts,
      );

      await expectAdapterError(
        () => fixture.adapter.apply(ctxB, planA, { dryRun: true }),
        "TENANT_MISMATCH",
        "apply(Tenant A plan under Tenant B, dryRun: true)",
        errOpts,
      );

      const tenantBAfter = snapshotConfig(harness, await fixture.adapter.export(ctxB));
      assertCondition(
        tenantBAfter.contentSha256 === tenantBBefore.contentSha256 &&
          tenantBAfter.canonicalResources === tenantBBefore.canonicalResources,
        "Tenant B state was mutated after rejected cross-tenant apply.",
      );

      const tenantAAfter = snapshotConfig(harness, await fixture.adapter.export(ctxA));
      assertCondition(
        tenantAAfter.contentSha256 === tenantABefore.contentSha256 &&
          tenantAAfter.canonicalResources === tenantABefore.canonicalResources,
        "Tenant A state was mutated after rejected cross-tenant apply.",
      );
    });
  });

  // 7. stale-plan-rejected
  await runInvariant("stale-plan-rejected", async () => {
    await withFixture(harness, async (fixture) => {
      captureMetadata(fixture);
      const ctxA = makeTenantContext(fixture.tenantAId, personDestructive);

      const plan1 = await fixture.adapter.plan(ctxA, fixture.desiredConfig, { prune: false });
      assertCondition(
        plan1.hasChanges === true,
        "Fixture desiredConfig must produce hasChanges: true relative to tenantAId.",
      );

      await expectAdapterError(
        () =>
          fixture.adapter.apply(
            ctxA,
            { ...plan1, observedRevision: tamperRevision(plan1.observedRevision) },
            { dryRun: false },
          ),
        "STALE_PLAN",
        "apply(tampered observedRevision)",
        errOpts,
      );

      await expectAdapterError(
        () => fixture.adapter.apply(ctxA, { ...plan1, observedRevision: "" }, { dryRun: false }),
        "STALE_PLAN",
        "apply(empty observedRevision)",
        errOpts,
      );

      await expectAdapterError(
        () =>
          fixture.adapter.apply(
            ctxA,
            { ...plan1, planHash: tamperPlanHash(plan1.planHash) },
            { dryRun: false },
          ),
        "STALE_PLAN",
        "apply(tampered planHash)",
        errOpts,
      );

      await expectAdapterError(
        () => fixture.adapter.apply(ctxA, { ...plan1, planHash: "" }, { dryRun: false }),
        "STALE_PLAN",
        "apply(empty planHash)",
        errOpts,
      );

      const concurrentPlan = await fixture.adapter.plan(ctxA, fixture.concurrentDesiredConfig, {
        prune: false,
      });
      assertCondition(
        concurrentPlan.hasChanges === true,
        "Fixture concurrentDesiredConfig must produce hasChanges: true relative to tenantAId.",
      );
      const concurrentApply = await fixture.adapter.apply(ctxA, concurrentPlan, { dryRun: false });
      assertCondition(
        concurrentApply.applied === true &&
          concurrentApply.afterRevision !== plan1.observedRevision,
        "Concurrent apply must mutate tenantAId and advance observed revision.",
      );

      const liveSnapshot = snapshotConfig(harness, await fixture.adapter.export(ctxA));

      await expectAdapterError(
        () => fixture.adapter.apply(ctxA, plan1, { dryRun: false }),
        "STALE_PLAN",
        "apply(plan rendered stale by live mutation)",
        errOpts,
      );

      const afterRejected = snapshotConfig(harness, await fixture.adapter.export(ctxA));
      assertCondition(
        afterRejected.contentSha256 === liveSnapshot.contentSha256 &&
          afterRejected.canonicalResources === liveSnapshot.canonicalResources,
        "Rejected stale plan mutated live tenant state.",
      );
    });
  });

  // 8. single-authority-parity
  await runInvariant("single-authority-parity", async () => {
    let adapterLiveApply: ApplyResult<Config> | undefined;
    let hasSurfaceCheck = false;

    await withFixture(harness, async (fixture) => {
      captureMetadata(fixture);
      const surface = fixture.surfaceCheck;
      if (!surface) {
        return;
      }
      hasSurfaceCheck = true;

      const ctxA = makeTenantContext(fixture.tenantAId, personDestructive, "http");
      const base = await fixture.adapter.export(ctxA);
      const rawVendorToken = makeSyntheticVendorToken();
      const rawPlaintextField = makeSyntheticPlaintextFieldSecret();

      const invalidInputs: readonly {
        readonly label: string;
        readonly payload: unknown;
        readonly redactSecrets: readonly string[];
      }[] = [
        {
          label: "unknown schema",
          payload: harness.buildUnknownSchemaInput
            ? harness.buildUnknownSchemaInput(base)
            : defaultBuildUnknownSchemaInput(base),
          redactSecrets: [],
        },
        {
          label: 'unsupported schema_version "2"',
          payload: harness.buildUnsupportedVersionInput
            ? harness.buildUnsupportedVersionInput(base)
            : defaultBuildUnsupportedVersionInput(base),
          redactSecrets: [],
        },
        {
          label: "raw vendor token",
          payload: harness.injectRawVendorToken
            ? harness.injectRawVendorToken(base, rawVendorToken)
            : defaultInjectRawVendorToken(base, rawVendorToken),
          redactSecrets: [rawVendorToken],
        },
        {
          label: "forbidden secret field",
          payload: harness.injectForbiddenSecretField
            ? harness.injectForbiddenSecretField(base, "apiKey", rawPlaintextField)
            : defaultInjectForbiddenSecretField(base, "apiKey", rawPlaintextField),
          redactSecrets: [rawPlaintextField],
        },
        ...(harness.extraInvalidInputs ?? []).map((payload, idx) => ({
          label: `extraInvalidInputs[${idx}]`,
          payload,
          redactSecrets: [] as readonly string[],
        })),
      ];

      for (const item of invalidInputs) {
        let adapterErr: ConfigAdapterError | null = null;
        try {
          fixture.adapter.validate(item.payload);
        } catch (error) {
          for (const secret of item.redactSecrets) {
            assertErrorDoesNotEchoSecret(error, secret, `Parity adapter (${item.label})`);
          }
          assertCondition(
            isConfigAdapterError(error),
            `Parity (${item.label}): adapter.validate threw non-ConfigAdapterError.`,
          );
          assertPermittedAdapterStatus(
            error,
            `Parity adapter (${item.label})`,
            permittedStatusCodes,
          );
          adapterErr = error;
        }
        assertCondition(
          adapterErr !== null,
          `Parity (${item.label}): adapter.validate unexpectedly accepted invalid input.`,
        );

        let surfaceOutcome: ConfigAdapterSurfaceValidationOutcome;
        try {
          surfaceOutcome = await surface.validate(ctxA, item.payload);
          for (const secret of item.redactSecrets) {
            assertErrorDoesNotEchoSecret(surfaceOutcome, secret, `Parity surface (${item.label})`);
          }
        } catch (error) {
          for (const secret of item.redactSecrets) {
            assertErrorDoesNotEchoSecret(error, secret, `Parity surface (${item.label})`);
          }
          if (isConfigAdapterError(error)) {
            surfaceOutcome = {
              rejected: true,
              code: error.code,
              statusCode: error.statusCode,
            };
          } else {
            throw error;
          }
        }
        assertCondition(
          surfaceOutcome.rejected === true,
          `Parity (${item.label}): surface accepted input rejected by adapter with ${adapterErr.code}.`,
        );
        if (surfaceOutcome.code !== undefined) {
          assertCondition(
            surfaceOutcome.code === adapterErr.code,
            `Parity (${item.label}): surface rejected with code "${surfaceOutcome.code}", expected "${adapterErr.code}".`,
          );
        }
        assertCondition(
          isValidHttpErrorStatus(surfaceOutcome.statusCode),
          `Parity (${item.label}): surface rejection must report HTTP error statusCode in 400..599 (got ${String(surfaceOutcome.statusCode)}).`,
        );
        assertCondition(
          surfaceOutcome.statusCode === adapterErr.statusCode,
          `Parity (${item.label}): surface statusCode ${surfaceOutcome.statusCode} does not match adapter statusCode ${adapterErr.statusCode}.`,
        );
      }

      // Valid input parity
      fixture.adapter.validate(fixture.desiredConfig);
      const validSurfaceOutcome = await surface.validate(ctxA, fixture.desiredConfig);
      assertCondition(
        validSurfaceOutcome.rejected === false,
        `Parity (valid desiredConfig): surface rejected valid config (${validSurfaceOutcome.code ?? "no code"}).`,
      );

      // Export parity
      const adapterExport = await fixture.adapter.export(ctxA);
      const snapAdapterExport = snapshotConfig(harness, adapterExport);
      const surfaceExport = await surface.export(ctxA);
      assertNoSecretsInArtifact(surfaceExport, "surface.export()");
      const snapSurfaceExport = snapshotConfig(harness, surfaceExport);
      assertCondition(
        snapSurfaceExport.contentSha256 === snapAdapterExport.contentSha256,
        `Parity export contentSha256 mismatch: adapter=${snapAdapterExport.contentSha256}, surface=${snapSurfaceExport.contentSha256}.`,
      );
      assertCondition(
        snapSurfaceExport.canonicalResources === snapAdapterExport.canonicalResources,
        "Parity export canonicalized resources mismatch between adapter and surface.",
      );

      // Plan parity
      const adapterPlan = await fixture.adapter.plan(ctxA, fixture.desiredConfig, { prune: false });
      const surfacePlan = await surface.plan(ctxA, fixture.desiredConfig, { prune: false });
      assertNoSecretsInArtifact(surfacePlan, "surface.plan()");
      assertCondition(
        surfacePlan.planHash === adapterPlan.planHash,
        `Parity planHash mismatch: adapter=${adapterPlan.planHash}, surface=${surfacePlan.planHash}.`,
      );
      assertCondition(
        surfacePlan.desiredContentSha256 === adapterPlan.desiredContentSha256,
        "Parity desiredContentSha256 mismatch between adapter and surface.",
      );
      assertCondition(
        surfacePlan.observedRevision === adapterPlan.observedRevision,
        "Parity observedRevision mismatch between adapter and surface.",
      );
      assertCondition(
        surfacePlan.hasChanges === adapterPlan.hasChanges &&
          surfacePlan.destructiveCount === adapterPlan.destructiveCount,
        "Parity plan change counts mismatch between adapter and surface.",
      );

      // Dry-run apply parity
      const adapterDry = await fixture.adapter.apply(ctxA, adapterPlan, { dryRun: true });
      const snapAdapterDry = snapshotConfig(harness, adapterDry.effectiveConfig);
      const surfaceDry = await surface.apply(ctxA, surfacePlan, { dryRun: true });
      assertNoSecretsInArtifact(surfaceDry, "surface.apply(dryRun: true)");
      const snapSurfaceDry = snapshotConfig(harness, surfaceDry.effectiveConfig);
      assertCondition(
        surfaceDry.applied === adapterDry.applied &&
          surfaceDry.dryRun === adapterDry.dryRun &&
          surfaceDry.beforeRevision === adapterDry.beforeRevision &&
          surfaceDry.afterRevision === adapterDry.afterRevision &&
          surfaceDry.planHash === adapterDry.planHash,
        "Parity dry-run apply metadata mismatch between adapter and surface.",
      );
      assertCondition(
        snapSurfaceDry.contentSha256 === snapAdapterDry.contentSha256 &&
          snapSurfaceDry.canonicalResources === snapAdapterDry.canonicalResources,
        "Parity dry-run effectiveConfig mismatch between adapter and surface.",
      );

      // Execute live apply via adapter on fixture #1 for comparison with fresh fixture #2
      adapterLiveApply = await fixture.adapter.apply(ctxA, adapterPlan, { dryRun: false });
    });

    if (!hasSurfaceCheck) {
      return "skipped";
    }

    assertCondition(
      adapterLiveApply !== null && adapterLiveApply !== undefined,
      "Parity adapter.apply() returned null or undefined on live apply.",
    );
    const expectedLiveApply: ApplyResult<Config> = adapterLiveApply;
    const snapExpectedLive = snapshotConfig(harness, expectedLiveApply.effectiveConfig);

    await withFixture(harness, async (fixture2) => {
      assertCondition(
        fixture2.surfaceCheck !== undefined,
        "Parity fixture #2 missing surfaceCheck.",
      );
      const ctxA = makeTenantContext(fixture2.tenantAId, personDestructive, "http");
      const surfacePlan = await fixture2.surfaceCheck.plan(ctxA, fixture2.desiredConfig, {
        prune: false,
      });
      assertNoSecretsInArtifact(surfacePlan, "surface.plan()");
      const surfaceLiveApply = await fixture2.surfaceCheck.apply(ctxA, surfacePlan, {
        dryRun: false,
      });
      assertCondition(
        surfaceLiveApply !== null && surfaceLiveApply !== undefined,
        "Parity surfaceCheck.apply() returned null or undefined on live apply.",
      );
      assertNoSecretsInArtifact(surfaceLiveApply, "surface.apply(dryRun: false)");

      assertCondition(
        surfaceLiveApply.applied === expectedLiveApply.applied &&
          surfaceLiveApply.dryRun === expectedLiveApply.dryRun &&
          surfaceLiveApply.beforeRevision === expectedLiveApply.beforeRevision &&
          surfaceLiveApply.afterRevision === expectedLiveApply.afterRevision &&
          surfaceLiveApply.planHash === expectedLiveApply.planHash,
        "Parity live apply result metadata diverged between ConfigAdapter and HTTP/Console surface.",
      );

      const snapSurfaceLive = snapshotConfig(harness, surfaceLiveApply.effectiveConfig);
      assertCondition(
        snapSurfaceLive.contentSha256 === snapExpectedLive.contentSha256 &&
          snapSurfaceLive.canonicalResources === snapExpectedLive.canonicalResources,
        "Parity live apply effectiveConfig diverged between ConfigAdapter and HTTP/Console surface.",
      );

      // Re-export through ConfigAdapter to prove the surface wrote to the same backing authority.
      const backingExport = await fixture2.adapter.export(ctxA);
      const snapBacking = snapshotConfig(harness, backingExport);
      assertCondition(
        snapBacking.contentSha256 === snapSurfaceLive.contentSha256 &&
          snapBacking.canonicalResources === snapSurfaceLive.canonicalResources,
        "Surface live apply did not persist to the same backing authority read by ConfigAdapter.export().",
      );
    });
  });

  // 9. destructive-authorization-enforced
  await runInvariant("destructive-authorization-enforced", async () => {
    await withFixture(harness, async (fixture) => {
      captureMetadata(fixture);
      const ctxPersonDestructive = makeTenantContext(fixture.tenantAId, personDestructive);
      const ctxPersonNonDestructive = makeTenantContext(
        fixture.tenantAId,
        personNonDestructive,
        "console",
      );
      const ctxAgent = makeTenantContext(fixture.tenantAId, agentPrincipal, "mcp");
      const ctxReadOnly = makeTenantContext(fixture.tenantAId, readOnlyPrincipal, "http");

      const beforeConfig = await fixture.adapter.export(ctxPersonDestructive);
      const beforeSnap = snapshotConfig(harness, beforeConfig);

      const ordinaryPlan = await fixture.adapter.plan(ctxPersonDestructive, fixture.desiredConfig, {
        prune: false,
      });
      assertCondition(
        ordinaryPlan.hasChanges === true,
        "Fixture desiredConfig must produce hasChanges: true relative to tenantAId.",
      );
      const initialObservedRevision = ordinaryPlan.observedRevision;

      const assertTenantUnchanged = async (step: string): Promise<void> => {
        const exported = await fixture.adapter.export(ctxPersonDestructive);
        const snap = snapshotConfig(harness, exported);
        assertCondition(
          snap.contentSha256 === beforeSnap.contentSha256 &&
            snap.canonicalResources === beforeSnap.canonicalResources,
          `Tenant state changed after ${step}.`,
        );
        const probePlan = await fixture.adapter.plan(ctxPersonDestructive, exported, {
          prune: false,
        });
        assertCondition(
          probePlan.observedRevision === initialObservedRevision,
          `Tenant observedRevision changed after ${step} (${initialObservedRevision} -> ${probePlan.observedRevision}).`,
        );
      };

      // Read-only principal (canWrite: false) applying ordinary changing plan -> WRITE_FORBIDDEN
      await expectAdapterError(
        () => fixture.adapter.apply(ctxReadOnly, ordinaryPlan, { dryRun: false }),
        "WRITE_FORBIDDEN",
        "apply(ordinary plan by principal with canWrite: false, dryRun: false)",
        errOpts,
      );
      await assertTenantUnchanged("read-only live apply refusal");

      await expectAdapterError(
        () => fixture.adapter.apply(ctxReadOnly, ordinaryPlan, { dryRun: true }),
        "WRITE_FORBIDDEN",
        "apply(ordinary plan by principal with canWrite: false, dryRun: true)",
        errOpts,
      );
      await assertTenantUnchanged("read-only dryRun apply refusal");

      // Snapshot destructiveDesiredConfig BEFORE passing it to plan() so an in-place mutating
      // planner cannot hide convergence divergence.
      const expectedDestructiveSnap = snapshotConfig(harness, fixture.destructiveDesiredConfig);

      const destructivePlan = await fixture.adapter.plan(
        ctxPersonDestructive,
        fixture.destructiveDesiredConfig,
        { prune: true },
      );
      assertCondition(destructivePlan.prune === true, "Destructive plan must report prune: true.");
      assertCondition(
        destructivePlan.hasChanges === true && destructivePlan.destructiveCount > 0,
        `Fixture destructiveDesiredConfig with prune: true must yield destructiveCount > 0 (got ${destructivePlan.destructiveCount}).`,
      );
      assertCondition(
        destructivePlan.observedRevision === initialObservedRevision,
        "Destructive plan observedRevision diverged from initial tenant revision.",
      );

      // Omitted authorizeDestructive
      await expectAdapterError(
        () => fixture.adapter.apply(ctxPersonDestructive, destructivePlan),
        "DESTRUCTIVE_NOT_AUTHORIZED",
        "apply(destructive plan with authorizeDestructive omitted)",
        errOpts,
      );
      await assertTenantUnchanged("refused destructive apply (authorizeDestructive omitted)");

      // Explicit authorizeDestructive: false
      await expectAdapterError(
        () =>
          fixture.adapter.apply(ctxPersonDestructive, destructivePlan, {
            dryRun: false,
            authorizeDestructive: false,
          }),
        "DESTRUCTIVE_NOT_AUTHORIZED",
        "apply(destructive plan with authorizeDestructive: false)",
        errOpts,
      );
      await assertTenantUnchanged("refused destructive apply (authorizeDestructive: false)");

      // Agent principal (even with authorizeDestructive: true and canApplyDestructive: true)
      await expectAdapterError(
        () =>
          fixture.adapter.apply(ctxAgent, destructivePlan, {
            dryRun: false,
            authorizeDestructive: true,
          }),
        "DESTRUCTIVE_NOT_AUTHORIZED",
        'apply(destructive plan by actorKind: "agent")',
        errOpts,
      );
      await assertTenantUnchanged('refused destructive apply (actorKind: "agent")');

      // Person principal with canApplyDestructive: false (even with authorizeDestructive: true)
      await expectAdapterError(
        () =>
          fixture.adapter.apply(ctxPersonNonDestructive, destructivePlan, {
            dryRun: false,
            authorizeDestructive: true,
          }),
        "DESTRUCTIVE_NOT_AUTHORIZED",
        "apply(destructive plan by person with canApplyDestructive: false)",
        errOpts,
      );
      await assertTenantUnchanged("refused destructive apply (canApplyDestructive: false)");

      // Tampered destructiveCount: 0 while preserving planHash & raw must fail closed
      const tamperedZeroDestructivePlan: ConfigPlanEnvelope<Plan> = {
        ...destructivePlan,
        destructiveCount: 0,
      };
      await expectAdapterError(
        () =>
          fixture.adapter.apply(ctxAgent, tamperedZeroDestructivePlan, {
            dryRun: false,
            authorizeDestructive: true,
          }),
        ["STALE_PLAN", "DESTRUCTIVE_NOT_AUTHORIZED"],
        "apply(destructive plan with tampered destructiveCount: 0 by agent)",
        errOpts,
      );
      await assertTenantUnchanged("tampered destructiveCount: 0 apply refusal (agent)");

      await expectAdapterError(
        () => fixture.adapter.apply(ctxPersonDestructive, tamperedZeroDestructivePlan),
        ["STALE_PLAN", "DESTRUCTIVE_NOT_AUTHORIZED"],
        "apply(destructive plan with tampered destructiveCount: 0 without confirmation)",
        errOpts,
      );
      await assertTenantUnchanged("tampered destructiveCount: 0 apply refusal (person)");

      // Destructive dryRun: true under BOTH agent and canApplyDestructive: false person must be non-mutating
      const agentDry = await fixture.adapter.apply(ctxAgent, destructivePlan, { dryRun: true });
      assertCondition(
        agentDry.dryRun === true &&
          agentDry.applied === false &&
          agentDry.beforeRevision === initialObservedRevision &&
          agentDry.planHash === destructivePlan.planHash,
        "Destructive dryRun: true by agent must return dryRun: true, applied: false with intact beforeRevision and planHash.",
      );
      await assertTenantUnchanged("agent destructive dryRun: true");

      const nonDestructivePersonDry = await fixture.adapter.apply(
        ctxPersonNonDestructive,
        destructivePlan,
        { dryRun: true },
      );
      assertCondition(
        nonDestructivePersonDry.dryRun === true &&
          nonDestructivePersonDry.applied === false &&
          nonDestructivePersonDry.beforeRevision === initialObservedRevision &&
          nonDestructivePersonDry.planHash === destructivePlan.planHash,
        "Destructive dryRun: true by non-destructive person must return dryRun: true, applied: false with intact beforeRevision and planHash.",
      );
      await assertTenantUnchanged("person non-destructive dryRun: true");

      // Authorized person with canApplyDestructive: true and explicit authorizeDestructive: true succeeds
      const applied = await fixture.adapter.apply(ctxPersonDestructive, destructivePlan, {
        dryRun: false,
        authorizeDestructive: true,
      });
      assertCondition(
        applied.applied === true && applied.dryRun === false,
        "Authorized destructive apply must report applied: true and dryRun: false.",
      );
      assertCondition(
        applied.beforeRevision === destructivePlan.observedRevision &&
          applied.afterRevision !== applied.beforeRevision,
        "Authorized destructive apply must advance tenant revision.",
      );
      assertCondition(
        applied.planHash === destructivePlan.planHash,
        "Authorized destructive apply returned mismatched planHash.",
      );

      const afterExport = await fixture.adapter.export(ctxPersonDestructive);
      const afterSnap = snapshotConfig(harness, afterExport);
      assertCondition(
        afterSnap.contentSha256 === expectedDestructiveSnap.contentSha256 &&
          afterSnap.canonicalResources === expectedDestructiveSnap.canonicalResources,
        "Authorized destructive apply did not converge tenant to destructiveDesiredConfig.",
      );
      const postApplyPlan = await fixture.adapter.plan(ctxPersonDestructive, afterExport, {
        prune: false,
      });
      assertCondition(
        postApplyPlan.observedRevision === applied.afterRevision,
        "Live observedRevision after authorized destructive apply does not match applied.afterRevision.",
      );
    });
  });

  const partial = results.some((entry) => entry.skipped === true);
  const passed =
    results.length === CONFIG_ADAPTER_CONFORMANCE_INVARIANT_IDS.length &&
    results.every((entry) => entry.ok && !entry.skipped);

  const report: ConfigAdapterConformanceReport = {
    passed,
    partial,
    appSlug,
    schema,
    configVersion,
    results: Object.freeze(results),
  };

  const allowPartialExit =
    allowPartialWithoutSurface && partial && results.every((entry) => entry.ok);
  if (!report.passed && !allowPartialExit && throwOnFailure) {
    throw new ConfigAdapterConformanceError(report);
  }

  return report;
}
