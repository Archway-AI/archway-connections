/**
 * Canonical `archway.config-adapter.v1` contract.
 *
 * Exact 1:1 parity with `@archwayai/config-kit/adapter` (`archway.config-adapter.v1`)
 * for seamless 1-line import swap once `@archwayai/config-kit@0.2.0` is published to npm.
 */
import { timingSafeEqual } from "node:crypto";
import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_SAFETY_MAX_DEPTH,
  FORBIDDEN_OBJECT_KEYS,
  hasControlChar,
  hasLoneSurrogate,
  isForbiddenSecretFieldName,
  isPlainObject,
  scanForRawSecrets,
  scanStringForRawSecrets,
  SHA256_HEX_PATTERN,
} from "./config-adapter-kit-internal.ts";
import type { ScanForRawSecretsOptions } from "./config-adapter-kit-internal.ts";

export const CONFIG_ADAPTER_CONTRACT_VERSION = "archway.config-adapter.v1" as const;
export type ConfigAdapterContractVersion = typeof CONFIG_ADAPTER_CONTRACT_VERSION;

export const CONFIG_ACTOR_KINDS = ["person", "agent"] as const;
export type ConfigActorKind = (typeof CONFIG_ACTOR_KINDS)[number];

export const CONFIG_SURFACES = ["http", "console", "cli", "mcp", "file"] as const;
export type ConfigSurface = (typeof CONFIG_SURFACES)[number];

export const CONFIG_ADAPTER_ERROR_CODES = [
  "VALIDATION_FAILED",
  "UNSUPPORTED_SCHEMA_VERSION",
  "SECRET_DETECTED",
  "TENANT_MISMATCH",
  "STALE_PLAN",
  "DESTRUCTIVE_NOT_AUTHORIZED",
  "WRITE_FORBIDDEN",
  "IDEMPOTENCY_CONFLICT",
] as const;

export type ConfigAdapterErrorCode = (typeof CONFIG_ADAPTER_ERROR_CODES)[number];

export const CONFIG_ADAPTER_ERROR_STATUS_CODES: Readonly<Record<ConfigAdapterErrorCode, number>> =
  Object.freeze({
    VALIDATION_FAILED: 422,
    UNSUPPORTED_SCHEMA_VERSION: 422,
    SECRET_DETECTED: 422,
    TENANT_MISMATCH: 403,
    STALE_PLAN: 409,
    DESTRUCTIVE_NOT_AUTHORIZED: 403,
    WRITE_FORBIDDEN: 403,
    IDEMPOTENCY_CONFLICT: 409,
  });

const VALID_ACTOR_KINDS: ReadonlySet<string> = new Set(CONFIG_ACTOR_KINDS);
const VALID_SURFACES: ReadonlySet<string> = new Set(CONFIG_SURFACES);
const VALID_ERROR_CODES: ReadonlySet<string> = new Set(CONFIG_ADAPTER_ERROR_CODES);
const PLAN_HASH_PATTERN = /^(?:sha256:)?[0-9a-f]{64}$/;
const SAFE_ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const REDACTED_MARKER = "[REDACTED]";
const INVALID_LABEL = "<invalid>";

const SAFE_DEFAULT_ERROR_MESSAGES: Readonly<Record<ConfigAdapterErrorCode, string>> = Object.freeze(
  {
    VALIDATION_FAILED: "Config validation failed.",
    UNSUPPORTED_SCHEMA_VERSION: "Config schema or schema version is not supported by this adapter.",
    SECRET_DETECTED:
      "Plaintext secret or forbidden secret field detected; raw secret values are never echoed.",
    TENANT_MISMATCH: "Config plan tenant does not match the active tenant context.",
    STALE_PLAN: "Config plan is missing required revision/hash fields or is stale.",
    DESTRUCTIVE_NOT_AUTHORIZED:
      "Destructive config apply requires an authorized person principal with explicit confirmation.",
    WRITE_FORBIDDEN: "Principal is not authorized to mutate configuration for this tenant.",
    IDEMPOTENCY_CONFLICT:
      "Idempotency key was already used with a different configuration apply payload.",
  },
);

export interface ConfigPrincipal {
  readonly actorId: string;
  readonly actorKind: ConfigActorKind;
  readonly role: string;
  readonly canWrite: boolean;
  readonly canApplyDestructive: boolean;
}

export interface TenantContext {
  readonly tenantId: string;
  readonly principal: ConfigPrincipal;
  readonly surface: ConfigSurface;
  readonly idempotencyKey?: string;
}

export interface ConfigPlanEnvelope<TPlan = unknown> {
  readonly tenantId: string;
  readonly schema: string;
  readonly configVersion: string;
  readonly observedRevision: string;
  readonly desiredContentSha256: string;
  readonly planHash: string;
  readonly prune: boolean;
  readonly hasChanges: boolean;
  readonly destructiveCount: number;
  readonly raw: TPlan;
}

export interface ApplyResult<TConfig = unknown> {
  readonly applied: boolean;
  readonly dryRun: boolean;
  readonly idempotentReplay: boolean;
  readonly beforeRevision: string;
  readonly afterRevision: string;
  readonly planHash: string;
  readonly effectiveConfig: TConfig;
}

export interface ConfigPlanOptions {
  readonly prune?: boolean;
}

export interface ConfigApplyOptions {
  readonly dryRun?: boolean;
  readonly authorizeDestructive?: boolean;
}

export interface ConfigAdapter<Config = unknown, Plan = unknown> {
  readonly contractVersion: ConfigAdapterContractVersion;
  readonly appSlug: string;
  readonly schema: string;
  readonly configVersion: string;
  validate(input: unknown): Config;
  export(ctx: TenantContext): Promise<Config>;
  plan(
    ctx: TenantContext,
    desired: Config,
    options?: ConfigPlanOptions,
  ): Promise<ConfigPlanEnvelope<Plan>>;
  /**
   * Applies a previously planned configuration change. Implementations MUST independently
   * reconstruct the plan from live tenant state + validated desired config, pass that trusted
   * reconstruction via `expectedPlan` to `assertPlanPreconditions(...)`, and execute operations
   * strictly from the trusted server-side reconstruction (never trusting caller-supplied
   * `plan.destructiveCount` or unverified `plan.raw`).
   */
  apply(
    ctx: TenantContext,
    plan: ConfigPlanEnvelope<Plan>,
    options?: ConfigApplyOptions,
  ): Promise<ApplyResult<Config>>;
}

export interface ConfigAdapterBinding {
  readonly contractVersion?: string;
  readonly appSlug?: string;
  readonly schema: string;
  readonly configVersion: string;
}

export interface AssertPlanPreconditionsOptions extends ConfigApplyOptions {
  readonly currentRevision?: string;
  readonly expectedPlanHash?: string;
  /**
   * Independently reconstructed plan computed server-side from live tenant state and validated
   * desired configuration. When provided, caller-supplied `observedRevision`, `planHash`,
   * `desiredContentSha256`, `prune`, `hasChanges`, and `destructiveCount` are verified against
   * `expectedPlan` (rejecting any mismatch with `STALE_PLAN`), and destructive authorization uses
   * `expectedPlan.destructiveCount` rather than untrusted caller-supplied counts.
   */
  readonly expectedPlan?: ConfigPlanEnvelope<unknown>;
}

export interface ConfigAdapterErrorOptions {
  readonly statusCode?: number;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

function isValidHttpErrorStatus(statusCode: unknown): statusCode is number {
  return (
    typeof statusCode === "number" &&
    Number.isSafeInteger(statusCode) &&
    statusCode >= 400 &&
    statusCode <= 599
  );
}

function sanitizeErrorName(name: unknown): string {
  if (
    typeof name !== "string" ||
    !SAFE_ERROR_NAME_PATTERN.test(name) ||
    isForbiddenSecretFieldName(name) ||
    scanStringForRawSecrets(name) !== null
  ) {
    return "Error";
  }
  return name;
}

function sanitizeErrorProjection(error: Error): {
  readonly name: string;
  readonly message: string;
} {
  const safeName = sanitizeErrorName(error.name);
  const safeMessage =
    typeof error.message === "string" &&
    error.message.length > 0 &&
    !hasLoneSurrogate(error.message) &&
    scanStringForRawSecrets(error.message) === null
      ? error.message
      : REDACTED_MARKER;
  return { name: safeName, message: safeMessage };
}

function sanitizeErrorCause(code: ConfigAdapterErrorCode, cause: unknown): unknown {
  if (cause === undefined || code === "SECRET_DETECTED") {
    return undefined;
  }
  if (cause instanceof Error) {
    return Object.freeze(sanitizeErrorProjection(cause));
  }
  if (typeof cause === "string") {
    if (cause.length === 0 || hasLoneSurrogate(cause) || scanStringForRawSecrets(cause) !== null) {
      return REDACTED_MARKER;
    }
    return cause;
  }
  return undefined;
}

function sanitizeDetailValue(value: unknown, depth: number, ancestors: Set<object>): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : INVALID_LABEL;
  }
  if (typeof value === "string") {
    return scanStringForRawSecrets(value) !== null || hasLoneSurrogate(value)
      ? REDACTED_MARKER
      : value;
  }
  if (typeof value !== "object") {
    return REDACTED_MARKER;
  }
  if (depth >= DEFAULT_SAFETY_MAX_DEPTH || ancestors.has(value)) {
    return "[TRUNCATED]";
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (!desc || desc.get !== undefined || desc.set !== undefined) {
          out.push(null);
          continue;
        }
        out.push(sanitizeDetailValue(desc.value, depth + 1, ancestors));
      }
      return out;
    }

    if (!isPlainObject(value)) {
      if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString();
      }
      if (value instanceof Error) {
        return sanitizeErrorProjection(value);
      }
      return "[NON_PLAIN_OBJECT]";
    }

    const out: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
      if (hasLoneSurrogate(key) || hasControlChar(key)) continue;
      // Omit secret-bearing property names (raw token keys or forbidden secret field names).
      if (isForbiddenSecretFieldName(key) || scanStringForRawSecrets(key) !== null) continue;

      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) continue;
      if (desc.value === undefined) continue;

      const nextVal = sanitizeDetailValue(desc.value, depth + 1, ancestors);
      Object.defineProperty(out, key, {
        value: nextVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function sanitizeErrorMessage(code: ConfigAdapterErrorCode, message: string): string {
  const fallback = SAFE_DEFAULT_ERROR_MESSAGES[code] ?? "Config adapter error.";
  if (typeof message !== "string" || message.trim().length === 0) {
    return fallback;
  }
  if (scanStringForRawSecrets(message) !== null || hasLoneSurrogate(message)) {
    return fallback;
  }
  return message;
}

function resolveStatusCode(code: ConfigAdapterErrorCode, explicit?: number): number {
  if (isValidHttpErrorStatus(explicit)) {
    return explicit;
  }
  return CONFIG_ADAPTER_ERROR_STATUS_CODES[code] ?? 500;
}

/**
 * Structured error thrown by canonical `ConfigAdapter` implementations and precondition guards.
 * Automatically scrubs raw secret tokens from `message`, omits secret-bearing property names and
 * raw secret values from `details`, and never attaches raw `cause` errors or stacks to the public
 * error instance.
 */
export class ConfigAdapterError extends Error {
  readonly code: ConfigAdapterErrorCode;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ConfigAdapterErrorCode,
    message: string,
    options: ConfigAdapterErrorOptions = {},
  ) {
    const safeMessage = sanitizeErrorMessage(code, message);
    const safeCause = sanitizeErrorCause(code, options.cause);
    super(safeMessage, safeCause !== undefined ? { cause: safeCause } : undefined);
    this.name = "ConfigAdapterError";
    this.code = code;
    this.statusCode = resolveStatusCode(code, options.statusCode);
    if (options.details !== undefined && isPlainObject(options.details)) {
      const sanitized = sanitizeDetailValue(options.details, 0, new Set<object>());
      if (isPlainObject(sanitized)) {
        this.details = sanitized;
      }
    }
  }
}

/**
 * Type guard recognizing `ConfigAdapterError` instances (including across dual-package boundaries)
 * with valid error codes and HTTP error status bounds (`400..599`).
 */
export function isConfigAdapterError(value: unknown): value is ConfigAdapterError {
  if (!(value instanceof Error)) {
    return false;
  }
  if (!(value instanceof ConfigAdapterError) && value.name !== "ConfigAdapterError") {
    return false;
  }
  const candidate = value as { readonly code?: unknown; readonly statusCode?: unknown };
  return (
    typeof candidate.code === "string" &&
    VALID_ERROR_CODES.has(candidate.code) &&
    isValidHttpErrorStatus(candidate.statusCode)
  );
}

function isSafeNonEmptyString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !hasControlChar(value) &&
    !hasLoneSurrogate(value)
  );
}

function safeStringEquals(a: string, b: string): boolean {
  if (hasLoneSurrogate(a) || hasLoneSurrogate(b)) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function sanitizeOpaqueLabel(value: string): string {
  if (value.length > 128 || hasControlChar(value) || hasLoneSurrogate(value)) {
    return INVALID_LABEL;
  }
  if (scanStringForRawSecrets(value) !== null) {
    return REDACTED_MARKER;
  }
  return value;
}

function sanitizeUntrustedLabel(value: unknown): string {
  return typeof value === "string" ? sanitizeOpaqueLabel(value) : INVALID_LABEL;
}

/**
 * Validates that a `TenantContext` carries non-empty safe tenant/actor identifiers, a valid
 * `actorKind` (`"person" | "agent"`), explicit boolean authority flags, a known `surface`, and
 * (when provided) a safe `idempotencyKey`. Throws `ConfigAdapterError("VALIDATION_FAILED")` on
 * any malformed context.
 */
export function assertValidTenantContext(ctx: TenantContext): void {
  if (!isPlainObject(ctx)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "TenantContext must be a plain object.");
  }
  if (!isSafeNonEmptyString(ctx.tenantId)) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      "TenantContext.tenantId must be a non-empty string without control characters or lone surrogates.",
    );
  }
  if (!isPlainObject(ctx.principal)) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      "TenantContext.principal must be a plain object.",
    );
  }
  if (!isSafeNonEmptyString(ctx.principal.actorId)) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      "ConfigPrincipal.actorId must be a non-empty string without control characters.",
    );
  }
  if (
    typeof ctx.principal.actorKind !== "string" ||
    !VALID_ACTOR_KINDS.has(ctx.principal.actorKind)
  ) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      'ConfigPrincipal.actorKind must be "person" or "agent".',
    );
  }
  if (!isSafeNonEmptyString(ctx.principal.role)) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      "ConfigPrincipal.role must be a non-empty string without control characters.",
    );
  }
  if (typeof ctx.principal.canWrite !== "boolean") {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      "ConfigPrincipal.canWrite must be a boolean.",
    );
  }
  if (typeof ctx.principal.canApplyDestructive !== "boolean") {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      "ConfigPrincipal.canApplyDestructive must be a boolean.",
    );
  }
  if (typeof ctx.surface !== "string" || !VALID_SURFACES.has(ctx.surface)) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      'TenantContext.surface must be one of "http", "console", "cli", "mcp", or "file".',
    );
  }
  if (ctx.idempotencyKey !== undefined && !isSafeNonEmptyString(ctx.idempotencyKey)) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      "TenantContext.idempotencyKey must be a non-empty string without control characters when provided.",
    );
  }
}

/**
 * Pure guard enforcing that a raw config envelope's `schema` and `schema_version` match the
 * owning adapter. Rejects unknown schemas and unsupported `schema_version` values fail-closed
 * with `ConfigAdapterError("UNSUPPORTED_SCHEMA_VERSION")` without coercing untrusted objects.
 */
export function assertConfigSchemaAndVersion(
  input: unknown,
  adapter: Pick<ConfigAdapterBinding, "schema" | "configVersion">,
): void {
  if (!isPlainObject(input)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "Config input must be a plain JSON object.");
  }

  const expectedVersion = adapter.configVersion || CONFIG_SCHEMA_VERSION;
  const schemaVal = Object.hasOwn(input, "schema") ? input.schema : undefined;
  if (typeof schemaVal !== "string" || schemaVal.trim().length === 0) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      'Config input requires a non-empty string "schema" field.',
    );
  }
  if (schemaVal !== adapter.schema) {
    const safeActual = sanitizeOpaqueLabel(schemaVal);
    throw new ConfigAdapterError(
      "UNSUPPORTED_SCHEMA_VERSION",
      `Unsupported config schema "${safeActual}"; expected "${adapter.schema}".`,
      {
        details: {
          expectedSchema: adapter.schema,
          actualSchema: safeActual,
        },
      },
    );
  }

  const versionVal = Object.hasOwn(input, "schema_version") ? input.schema_version : undefined;
  if (versionVal === undefined) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      'Config input requires a "schema_version" field.',
    );
  }
  if (versionVal !== expectedVersion) {
    const safeActual = sanitizeUntrustedLabel(versionVal);
    throw new ConfigAdapterError(
      "UNSUPPORTED_SCHEMA_VERSION",
      `Unsupported config schema_version "${safeActual}"; expected "${expectedVersion}".`,
      {
        details: {
          schema: adapter.schema,
          expectedVersion,
          actualVersion: safeActual,
        },
      },
    );
  }
}

/**
 * Pure guard scanning a config value for raw vendor tokens, forbidden plaintext secret fields,
 * malformed `$secretRef` objects, and prototype-pollution keys. Throws
 * `ConfigAdapterError("SECRET_DETECTED")` without ever echoing raw secret strings.
 */
export function assertNoAdapterSecrets(
  value: unknown,
  options: ScanForRawSecretsOptions = {},
): void {
  const findings = scanForRawSecrets(value, options);
  if (findings.length === 0) return;

  const safeFindings = findings.map((finding) => ({
    path: finding.path,
    code: finding.code,
    rule: finding.rule,
  }));
  const summary = safeFindings
    .slice(0, 5)
    .map((finding) => `${finding.path} (${finding.code}:${finding.rule})`)
    .join(", ");
  const suffix = safeFindings.length > 5 ? ` (+${safeFindings.length - 5} more)` : "";
  throw new ConfigAdapterError(
    "SECRET_DETECTED",
    `Plaintext secret or invalid secret reference detected: ${summary}${suffix}.`,
    {
      details: {
        findingCount: safeFindings.length,
        findings: safeFindings,
      },
    },
  );
}

/**
 * Pure guard enforcing optimistic concurrency between a plan's `observedRevision` and the live
 * tenant revision. Throws `ConfigAdapterError("STALE_PLAN")` on mismatch.
 */
export function assertRevisionMatches(observedRevision: string, currentRevision: string): void {
  if (
    !isSafeNonEmptyString(observedRevision) ||
    !isSafeNonEmptyString(currentRevision) ||
    !safeStringEquals(observedRevision, currentRevision)
  ) {
    throw new ConfigAdapterError(
      "STALE_PLAN",
      "Plan observedRevision does not match the current tenant revision.",
      {
        details: {
          observedRevision: isSafeNonEmptyString(observedRevision)
            ? sanitizeOpaqueLabel(observedRevision)
            : null,
          currentRevision: isSafeNonEmptyString(currentRevision)
            ? sanitizeOpaqueLabel(currentRevision)
            : null,
        },
      },
    );
  }
}

function validatePlanScalarFields(plan: ConfigPlanEnvelope<unknown>, label: string): void {
  if (
    typeof plan.desiredContentSha256 !== "string" ||
    !SHA256_HEX_PATTERN.test(plan.desiredContentSha256)
  ) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      `${label} desiredContentSha256 must be a 64-character lowercase hex SHA-256 digest.`,
    );
  }
  if (typeof plan.prune !== "boolean") {
    throw new ConfigAdapterError("VALIDATION_FAILED", `${label} prune flag must be a boolean.`);
  }
  if (typeof plan.hasChanges !== "boolean") {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      `${label} hasChanges flag must be a boolean.`,
    );
  }
  if (
    typeof plan.destructiveCount !== "number" ||
    !Number.isSafeInteger(plan.destructiveCount) ||
    plan.destructiveCount < 0
  ) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      `${label} destructiveCount must be a non-negative safe integer.`,
    );
  }
  if (plan.destructiveCount > 0 && !plan.hasChanges) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      `${label} reports destructiveCount > 0 while hasChanges is false.`,
    );
  }
}

/**
 * Pure precondition guard enforced before applying a `ConfigPlanEnvelope`.
 * Verifies fail-closed:
 * 1. Valid `TenantContext` and plain `ConfigPlanEnvelope` (`VALIDATION_FAILED`)
 * 2. Adapter `schema`, `configVersion`, and `contractVersion` binding (`UNSUPPORTED_SCHEMA_VERSION`)
 * 3. Safe non-surrogate tenant binding between `ctx.tenantId` and `plan.tenantId` (`TENANT_MISMATCH`)
 * 4. Write authority on `ctx.principal.canWrite` (`WRITE_FORBIDDEN`)
 * 5. Required `observedRevision` & `planHash`, optional `currentRevision`/`expectedPlanHash`, and
 *    full structural parity against a trusted server-side `expectedPlan` reconstruction (`STALE_PLAN`)
 * 6. Destructive apply authorization (`DESTRUCTIVE_NOT_AUTHORIZED`) evaluated strictly against
 *    `expectedPlan.destructiveCount` when `expectedPlan` is supplied (never trusting tampered
 *    caller-supplied counts): `destructiveCount > 0 && !dryRun && (!principal.canApplyDestructive || principal.actorKind !== "person" || !options.authorizeDestructive)`.
 *
 * Adapters MUST execute operations from their own trusted server-side reconstruction (`expectedPlan`),
 * never trusting unverified caller-supplied `plan.raw` or `plan.destructiveCount`.
 */
export function assertPlanPreconditions(
  ctx: TenantContext,
  adapter: ConfigAdapterBinding,
  plan: ConfigPlanEnvelope<unknown>,
  options: AssertPlanPreconditionsOptions = {},
): void {
  assertValidTenantContext(ctx);

  if (typeof adapter !== "object" || adapter === null) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "Adapter metadata must be an object.");
  }
  if (
    adapter.contractVersion !== undefined &&
    adapter.contractVersion !== CONFIG_ADAPTER_CONTRACT_VERSION
  ) {
    throw new ConfigAdapterError(
      "UNSUPPORTED_SCHEMA_VERSION",
      `Unsupported config adapter contractVersion "${sanitizeUntrustedLabel(adapter.contractVersion)}"; expected "${CONFIG_ADAPTER_CONTRACT_VERSION}".`,
    );
  }
  if (!isSafeNonEmptyString(adapter.schema) || !isSafeNonEmptyString(adapter.configVersion)) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      "Adapter binding must declare non-empty schema and configVersion strings.",
    );
  }

  if (!isPlainObject(plan)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "ConfigPlanEnvelope must be a plain object.");
  }

  if (
    typeof plan.schema !== "string" ||
    plan.schema !== adapter.schema ||
    typeof plan.configVersion !== "string" ||
    plan.configVersion !== adapter.configVersion
  ) {
    throw new ConfigAdapterError(
      "UNSUPPORTED_SCHEMA_VERSION",
      "Plan schema or configVersion does not match the target config adapter.",
      {
        details: {
          expectedSchema: adapter.schema,
          actualSchema: typeof plan.schema === "string" ? sanitizeOpaqueLabel(plan.schema) : null,
          expectedConfigVersion: adapter.configVersion,
          actualConfigVersion:
            typeof plan.configVersion === "string" ? sanitizeOpaqueLabel(plan.configVersion) : null,
        },
      },
    );
  }

  // Reject unpaired UTF-16 surrogates / control chars before UTF-8 buffer comparison.
  if (!isSafeNonEmptyString(plan.tenantId) || !safeStringEquals(plan.tenantId, ctx.tenantId)) {
    throw new ConfigAdapterError(
      "TENANT_MISMATCH",
      "Plan tenantId does not match the active tenant context.",
    );
  }

  if (!ctx.principal.canWrite) {
    throw new ConfigAdapterError(
      "WRITE_FORBIDDEN",
      "Principal does not have write permission to apply configuration changes.",
      {
        details: {
          actorKind: ctx.principal.actorKind,
        },
      },
    );
  }

  if (!isSafeNonEmptyString(plan.observedRevision)) {
    throw new ConfigAdapterError(
      "STALE_PLAN",
      "Plan is missing a required non-empty observedRevision.",
    );
  }

  if (typeof plan.planHash !== "string" || !PLAN_HASH_PATTERN.test(plan.planHash)) {
    throw new ConfigAdapterError("STALE_PLAN", "Plan is missing a valid SHA-256 planHash.");
  }

  if (options.currentRevision !== undefined) {
    assertRevisionMatches(plan.observedRevision, options.currentRevision);
  }

  if (options.expectedPlanHash !== undefined) {
    if (
      typeof options.expectedPlanHash !== "string" ||
      !safeStringEquals(plan.planHash, options.expectedPlanHash)
    ) {
      throw new ConfigAdapterError(
        "STALE_PLAN",
        "Plan planHash does not match the recomputed plan for current state.",
      );
    }
  }

  validatePlanScalarFields(plan, "Plan");

  let authoritativeDestructiveCount = plan.destructiveCount;

  if (options.expectedPlan !== undefined) {
    const trusted = options.expectedPlan;
    if (!isPlainObject(trusted)) {
      throw new ConfigAdapterError(
        "VALIDATION_FAILED",
        "expectedPlan reconstruction must be a plain object.",
      );
    }
    if (
      typeof trusted.schema !== "string" ||
      trusted.schema !== adapter.schema ||
      typeof trusted.configVersion !== "string" ||
      trusted.configVersion !== adapter.configVersion
    ) {
      throw new ConfigAdapterError(
        "UNSUPPORTED_SCHEMA_VERSION",
        "Reconstructed expectedPlan schema or configVersion does not match adapter.",
      );
    }
    if (
      !isSafeNonEmptyString(trusted.tenantId) ||
      !safeStringEquals(trusted.tenantId, ctx.tenantId)
    ) {
      throw new ConfigAdapterError(
        "TENANT_MISMATCH",
        "Reconstructed expectedPlan tenantId does not match the active tenant context.",
      );
    }
    if (
      !isSafeNonEmptyString(trusted.observedRevision) ||
      typeof trusted.planHash !== "string" ||
      !PLAN_HASH_PATTERN.test(trusted.planHash)
    ) {
      throw new ConfigAdapterError(
        "VALIDATION_FAILED",
        "Reconstructed expectedPlan must include valid observedRevision and planHash.",
      );
    }
    validatePlanScalarFields(trusted, "Reconstructed expectedPlan");

    authoritativeDestructiveCount = trusted.destructiveCount;

    if (
      !safeStringEquals(plan.observedRevision, trusted.observedRevision) ||
      !safeStringEquals(plan.planHash, trusted.planHash) ||
      !safeStringEquals(plan.desiredContentSha256, trusted.desiredContentSha256) ||
      plan.prune !== trusted.prune ||
      plan.hasChanges !== trusted.hasChanges ||
      plan.destructiveCount !== trusted.destructiveCount
    ) {
      throw new ConfigAdapterError(
        "STALE_PLAN",
        "Caller-supplied plan does not match the independently reconstructed plan for current state.",
      );
    }
  }

  const dryRun = options.dryRun === true;
  const authorizeDestructive = options.authorizeDestructive === true;

  if (
    authoritativeDestructiveCount > 0 &&
    !dryRun &&
    (!ctx.principal.canApplyDestructive ||
      ctx.principal.actorKind !== "person" ||
      !authorizeDestructive)
  ) {
    throw new ConfigAdapterError(
      "DESTRUCTIVE_NOT_AUTHORIZED",
      "Destructive config apply requires an authorized person principal with explicit authorizeDestructive confirmation.",
      {
        details: {
          destructiveCount: authoritativeDestructiveCount,
          actorKind: ctx.principal.actorKind,
          canApplyDestructive: ctx.principal.canApplyDestructive,
          authorizeDestructive,
        },
      },
    );
  }
}
