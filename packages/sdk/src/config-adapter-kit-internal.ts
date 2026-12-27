/**
 * Internal zero-dependency primitives mirrored verbatim from `@archwayai/config-kit`
 * (`internal.ts`, `secrets.ts`, `envelope.ts`) so `config-adapter.ts` and
 * `config-adapter-conformance.ts` maintain exact 1:1 parity until `@archwayai/config-kit@0.2.0`
 * is published to npm. Not re-exported from `@archwayai/connections-sdk`.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export const CONFIG_SCHEMA_VERSION = "1" as const;
export const CONFIG_SCHEMA_PATTERN = /^archway\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.config\.v1$/;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export const DEFAULT_SAFETY_MAX_DEPTH = 64;
export const DEFAULT_SAFETY_MAX_VALUES = 100_000;
const CANONICAL_DEFAULT_MAX_BYTES = 16 * 1024 * 1024;

export function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

export function hasWhitespaceOrControlChar(value: string): boolean {
  return /\s/.test(value) || hasControlChar(value);
}

export function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export const SECRET_REF_SCHEMES = [
  "env",
  "custody",
  "connect",
  "vault",
  "kms",
  "aws-sm",
  "doppler",
] as const;

export const ENV_PLACEHOLDER_PATTERN = /^\$\{[A-Z_][A-Z0-9_]{0,127}\}$/;
const AUTH_HEADER_PLACEHOLDER_PATTERN = /^(?:(?:Bearer|Basic)\s+)?\$\{[A-Z_][A-Z0-9_]{0,127}\}$/;

export const FORBIDDEN_SECRET_FIELD_NAMES = [
  "apiKey",
  "apiKeys",
  "apiToken",
  "secretKey",
  "accessToken",
  "refreshToken",
  "privateKey",
  "password",
  "passwd",
  "passphrase",
  "clientSecret",
  "webhookSecret",
  "signingSecret",
  "signingSecrets",
  "serviceSecret",
  "hmacSecret",
  "jwtSecret",
  "authToken",
  "bearerToken",
  "authorization",
  "encryptionKey",
  "masterKey",
  "sessionSecret",
  "sharedSecret",
  "bridgeToken",
] as const;

const SECRET_REF_IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$/;
const PLAIN_ENGLISH_WORD_PATTERN = /^[A-Za-z]?[a-z]+$/;
const AUTH_HEADER_SCHEME_PATTERN =
  /(?:^|[\s=:'"`(,[{])authorization\s*[:=]\s*(?:bearer|basic)\s+(\$\{[A-Z_][A-Z0-9_]{0,127}\}|[^\s'"`,)\]}]{8,})/gi;
const BEARER_OR_BASIC_TOKEN_PATTERN =
  /(?:^|[\s=:'"`(,[{])(?:bearer|basic)\s+(\$\{[A-Z_][A-Z0-9_]{0,127}\}|[^\s'"`,)\]}]{16,})/gi;
const URL_EMBEDDED_CREDENTIALS_PATTERN =
  /:\/\/(?<=\b([a-z][a-z0-9+.-]*):\/\/)(?:[^/\s:@]*:[^/\s@]+|[^/\s:@]+:[^/\s@]*)@[^\s/]+/gi;
const URL_PLACEHOLDER_CREDENTIALS_PATTERN =
  /^[a-z][a-z0-9+.-]*:\/\/(?:[^/\s:@]*|\$\{[A-Z_][A-Z0-9_]{0,127}\}):\$\{[A-Z_][A-Z0-9_]{0,127}\}@[^\s/]+$/i;

function normalizeFieldName(name: string): string {
  return name.replace(/[_.\-\s]+/g, "").toLowerCase();
}

const NORMALIZED_FORBIDDEN_FIELDS: readonly string[] =
  FORBIDDEN_SECRET_FIELD_NAMES.map(normalizeFieldName);

interface RawSecretRule {
  readonly rule: string;
  readonly pattern: RegExp;
}

function buildRawSecretRules(): readonly RawSecretRule[] {
  const awsAccessPrefixes = [["A", "K", "I", "A"].join(""), ["A", "S", "I", "A"].join("")].join(
    "|",
  );
  const pemBegin = ["-----", "BEGIN"].join("");
  const pemEnd = "-----";
  const jwtPrefix = ["ey", "J"].join("");
  const stripePrefixes = [["s", "k"].join(""), ["r", "k"].join(""), ["p", "k"].join("")].join("|");
  const providerSkPrefix = ["s", "k", "-"].join("");
  const shopifyPrefixes = [
    ["shp", "at"].join(""),
    ["shp", "ca"].join(""),
    ["shp", "pa"].join(""),
    ["shp", "ss"].join(""),
    ["shp", "ua"].join(""),
  ].join("|");
  const githubClassicPrefixes = [
    ["g", "hp"].join(""),
    ["g", "ho"].join(""),
    ["g", "hu"].join(""),
    ["g", "hs"].join(""),
    ["g", "hr"].join(""),
  ].join("|");
  const githubFineGrainedPrefix = ["git", "hub", "_", "pat", "_"].join("");
  const slackPrefix = ["x", "ox"].join("");
  const webhookSigningPrefix = ["wh", "sec", "_"].join("");
  const archwayPrefix = ["ar", "ch"].join("");
  const archwayShortPrefixes = [["a", "w"].join(""), ["a", "l"].join("")].join("|");
  const mcpTokenPrefix = ["m", "cp", "_"].join("");
  const connectTaskTokenPrefix = ["c", "tk", "_"].join("");

  return [
    {
      rule: "aws_access_key",
      pattern: new RegExp(`\\b(?:${awsAccessPrefixes})[0-9A-Z]{16}\\b`),
    },
    {
      rule: "pem_private_key",
      pattern: new RegExp(`${pemBegin}(?=\\s)[A-Z0-9\\s]*?\\sPRIVATE KEY${pemEnd}`),
    },
    {
      rule: "jwt_token",
      pattern: new RegExp(
        `\\.${jwtPrefix}(?<=\\b${jwtPrefix}[A-Za-z0-9_-]{8,}\\.${jwtPrefix})[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b`,
      ),
    },
    {
      rule: "stripe_api_key",
      pattern: new RegExp(`\\b(?:${stripePrefixes})_(?:live|test)_[A-Za-z0-9_-]{12,}\\b`),
    },
    {
      rule: "provider_sk_key",
      pattern: new RegExp(
        `(?:^|[\\s=:'"\`(,[{/:])${providerSkPrefix}(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\\b`,
      ),
    },
    {
      rule: "shopify_token",
      pattern: new RegExp(`\\b(?:${shopifyPrefixes})_[A-Za-z0-9_-]{16,}\\b`),
    },
    {
      rule: "github_token",
      pattern: new RegExp(`\\b(?:${githubClassicPrefixes})_[A-Za-z0-9_]{16,}\\b`),
    },
    {
      rule: "github_fine_grained_token",
      pattern: new RegExp(`\\b${githubFineGrainedPrefix}[A-Za-z0-9_]{20,}\\b`),
    },
    {
      rule: "slack_token",
      pattern: new RegExp(`\\b${slackPrefix}[baprs]-[A-Za-z0-9-]{10,}\\b`),
    },
    {
      rule: "webhook_signing_secret",
      pattern: new RegExp(`\\b${webhookSigningPrefix}[A-Za-z0-9_-]{12,}\\b`),
    },
    {
      rule: "archway_api_key",
      pattern: new RegExp(
        `\\b(?:${archwayPrefix}_(?:live|test|sk)|(?:${archwayShortPrefixes})_(?:live|test))_[A-Za-z0-9_-]{12,}\\b`,
      ),
    },
    {
      rule: "connect_service_token",
      pattern: new RegExp(
        `\\b(?:${mcpTokenPrefix}[0-9a-f]{32,}|${connectTaskTokenPrefix}[0-9a-f]{64})\\b`,
      ),
    },
  ];
}

const RAW_SECRET_RULES: readonly RawSecretRule[] = buildRawSecretRules();

function isCredentialShapedToken(token: string): boolean {
  if (token.length >= 24) return true;
  return !PLAIN_ENGLISH_WORD_PATTERN.test(token);
}

function isSecretRefLeaf(value: unknown): value is { readonly $secretRef: string } {
  if (!isPlainObject(value)) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  const keys = Object.getOwnPropertyNames(value);
  if (keys.length !== 1 || keys[0] !== "$secretRef") return false;
  const desc = Object.getOwnPropertyDescriptor(value, "$secretRef");
  if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
    return false;
  }
  return typeof desc.value === "string";
}

function validateSecretRefLeaf(
  value: unknown,
  allowedSchemesInput?: readonly string[] | ReadonlySet<string>,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  if (!isSecretRefLeaf(value)) {
    return {
      ok: false,
      code: "INVALID_SECRET_REF_OBJECT",
      message:
        'Secret reference must be a plain single-key object: { "$secretRef": "<scheme>:<id>" }.',
    };
  }
  const raw = value.$secretRef;
  if (raw.length === 0 || hasWhitespaceOrControlChar(raw) || hasLoneSurrogate(raw)) {
    return {
      ok: false,
      code: "INVALID_SECRET_REF_SYNTAX",
      message:
        "Secret reference must not be empty or contain whitespace, control characters, or lone surrogates.",
    };
  }
  const colonIndex = raw.indexOf(":");
  if (colonIndex <= 0) {
    return {
      ok: false,
      code: "INVALID_SECRET_REF_SYNTAX",
      message: 'Secret reference must use "<scheme>:<identifier>" syntax.',
    };
  }
  const scheme = raw.slice(0, colonIndex);
  const identifier = raw.slice(colonIndex + 1);
  const allowedSchemes =
    allowedSchemesInput instanceof Set
      ? allowedSchemesInput
      : new Set(allowedSchemesInput ?? SECRET_REF_SCHEMES);
  if (!allowedSchemes.has(scheme)) {
    return {
      ok: false,
      code: "DISALLOWED_SECRET_REF_SCHEME",
      message: `Secret reference scheme "${scheme}" is not in the allowed scheme list.`,
    };
  }
  if (!SECRET_REF_IDENTIFIER_PATTERN.test(identifier) || identifier.includes("..")) {
    return {
      ok: false,
      code: "INVALID_SECRET_REF_SYNTAX",
      message:
        "Secret reference identifier must be 1..128 safe characters ([A-Za-z0-9_./:-]) without path traversal.",
    };
  }
  if (scanStringForRawSecrets(identifier) !== null || scanStringForRawSecrets(raw) !== null) {
    return {
      ok: false,
      code: "RAW_SECRET_IN_REF",
      message:
        "Secret reference identifier looks like a raw secret literal rather than a symbolic reference.",
    };
  }
  return { ok: true };
}

export function isForbiddenSecretFieldName(
  fieldName: string,
  additionalForbiddenFieldNames?: readonly string[],
): boolean {
  const normalized = normalizeFieldName(fieldName);
  if (normalized.length === 0) return false;
  for (const forbidden of NORMALIZED_FORBIDDEN_FIELDS) {
    if (normalized === forbidden || normalized.endsWith(forbidden)) {
      return true;
    }
  }
  if (additionalForbiddenFieldNames) {
    for (const extra of additionalForbiddenFieldNames) {
      const normalizedExtra = normalizeFieldName(extra);
      if (
        normalizedExtra.length > 0 &&
        (normalized === normalizedExtra || normalized.endsWith(normalizedExtra))
      ) {
        return true;
      }
    }
  }
  return false;
}

export interface ScanForRawSecretsOptions {
  readonly basePath?: string;
  readonly allowedSchemes?: readonly string[] | ReadonlySet<string>;
  readonly additionalForbiddenFieldNames?: readonly string[];
  readonly allowEnvPlaceholders?: boolean;
  readonly maxDepth?: number;
  readonly maxValues?: number;
}

export interface SecretScanFinding {
  readonly path: string;
  readonly code:
    | "FORBIDDEN_SECRET_FIELD"
    | "RAW_SECRET_TOKEN"
    | "INVALID_SECRET_REF"
    | "FORBIDDEN_KEY"
    | "NON_PLAIN_OBJECT"
    | "MAX_DEPTH_EXCEEDED"
    | "MAX_VALUES_EXCEEDED";
  readonly rule: string;
  readonly message: string;
}

export function scanStringForRawSecrets(
  value: string,
  options: { readonly allowEnvPlaceholders?: boolean } = {},
): string | null {
  const allowEnvPlaceholders = options.allowEnvPlaceholders === true;
  if (allowEnvPlaceholders && ENV_PLACEHOLDER_PATTERN.test(value)) {
    return null;
  }
  for (const { rule, pattern } of RAW_SECRET_RULES) {
    if (pattern.test(value)) return rule;
  }
  for (const match of value.matchAll(URL_EMBEDDED_CREDENTIALS_PATTERN)) {
    const matchedUrl = `${match[1]}${match[0]}`;
    if (allowEnvPlaceholders && URL_PLACEHOLDER_CREDENTIALS_PATTERN.test(matchedUrl)) continue;
    return "url_embedded_credentials";
  }
  for (const match of value.matchAll(AUTH_HEADER_SCHEME_PATTERN)) {
    const token = match[1];
    if (token && !(allowEnvPlaceholders && ENV_PLACEHOLDER_PATTERN.test(token))) {
      return "auth_header_credential";
    }
  }
  for (const match of value.matchAll(BEARER_OR_BASIC_TOKEN_PATTERN)) {
    const token = match[1];
    if (!token) continue;
    if (allowEnvPlaceholders && ENV_PLACEHOLDER_PATTERN.test(token)) continue;
    if (isCredentialShapedToken(token)) return "auth_header_credential";
  }
  return null;
}

function isAuthorizationFieldName(fieldName: string): boolean {
  const normalized = normalizeFieldName(fieldName);
  return normalized === "authorization" || normalized.endsWith("authorization");
}

function isPermittedPlaceholderForSecretField(
  fieldName: string,
  value: string,
  allowEnvPlaceholders: boolean,
): boolean {
  if (!allowEnvPlaceholders) return false;
  if (ENV_PLACEHOLDER_PATTERN.test(value)) return true;
  if (isAuthorizationFieldName(fieldName) && AUTH_HEADER_PLACEHOLDER_PATTERN.test(value)) {
    return true;
  }
  return false;
}

function resolvePositiveLimit(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer.`);
  }
  return value;
}

export function scanForRawSecrets(
  value: unknown,
  options: ScanForRawSecretsOptions = {},
): SecretScanFinding[] {
  const findings: SecretScanFinding[] = [];
  const maxDepth = resolvePositiveLimit(options.maxDepth, DEFAULT_SAFETY_MAX_DEPTH, "maxDepth");
  const maxValues = resolvePositiveLimit(options.maxValues, DEFAULT_SAFETY_MAX_VALUES, "maxValues");
  const allowEnvPlaceholders = options.allowEnvPlaceholders === true;
  const ancestors = new Set<object>();
  let visitedValues = 0;
  let valueCapReported = false;

  const visit = (node: unknown, path: string, depth: number): void => {
    visitedValues += 1;
    if (visitedValues > maxValues) {
      if (!valueCapReported) {
        valueCapReported = true;
        findings.push({
          path: path || "$",
          code: "MAX_VALUES_EXCEEDED",
          rule: "max_values",
          message: `Configuration exceeds maximum secret scan node budget (${maxValues}).`,
        });
      }
      return;
    }
    if (depth > maxDepth) {
      findings.push({
        path: path || "$",
        code: "MAX_DEPTH_EXCEEDED",
        rule: "max_depth",
        message: `Configuration exceeds maximum scan nesting depth (${maxDepth}).`,
      });
      return;
    }
    if (typeof node === "string") {
      const rule = scanStringForRawSecrets(node, { allowEnvPlaceholders });
      if (rule !== null) {
        findings.push({
          path: path || "$",
          code: "RAW_SECRET_TOKEN",
          rule,
          message: `Raw secret pattern (${rule}) detected; replace with a { "$secretRef": "..." } reference.`,
        });
      }
      return;
    }
    if (node === null || typeof node !== "object") return;
    if (ancestors.has(node)) return;

    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        if (Object.getPrototypeOf(node) !== Array.prototype) {
          findings.push({
            path: path || "$",
            code: "NON_PLAIN_OBJECT",
            rule: "non_plain_array",
            message: "Arrays with custom prototypes cannot be scanned safely.",
          });
          return;
        }
        if (Object.getOwnPropertySymbols(node).length > 0) {
          findings.push({
            path: path || "$",
            code: "NON_PLAIN_OBJECT",
            rule: "symbol_property",
            message: "Arrays with symbol properties cannot be scanned safely.",
          });
        }
        for (const ownName of Object.getOwnPropertyNames(node).toSorted(compareCodePoints)) {
          if (FORBIDDEN_OBJECT_KEYS.has(ownName)) {
            const badPath = path ? `${path}.${ownName}` : ownName;
            findings.push({
              path: badPath,
              code: "FORBIDDEN_KEY",
              rule: "forbidden_object_key",
              message: `Forbidden prototype-pollution key "${ownName}" detected.`,
            });
            const badDesc = Object.getOwnPropertyDescriptor(node, ownName);
            if (badDesc && badDesc.get === undefined && badDesc.set === undefined) {
              visit(badDesc.value, badPath, depth + 1);
            }
          }
        }
        for (let i = 0; i < node.length; i += 1) {
          const itemPath = path ? `${path}[${i}]` : `[${i}]`;
          const desc = Object.getOwnPropertyDescriptor(node, i);
          if (!desc || desc.get !== undefined || desc.set !== undefined) {
            findings.push({
              path: itemPath,
              code: "NON_PLAIN_OBJECT",
              rule: "sparse_or_accessor",
              message: "Sparse array hole or accessor cannot be scanned safely.",
            });
            continue;
          }
          visit(desc.value, itemPath, depth + 1);
        }
        return;
      }

      if (!isPlainObject(node)) {
        findings.push({
          path: path || "$",
          code: "NON_PLAIN_OBJECT",
          rule: "non_plain_object",
          message: "Non-plain objects cannot be verified free of raw secrets.",
        });
        return;
      }
      if (Object.getOwnPropertySymbols(node).length > 0) {
        findings.push({
          path: path || "$",
          code: "NON_PLAIN_OBJECT",
          rule: "symbol_property",
          message: "Objects with symbol properties cannot be verified free of raw secrets.",
        });
      }

      const ownKeys = Object.getOwnPropertyNames(node).toSorted(compareCodePoints);
      const hasSecretRefKey = Object.hasOwn(node, "$secretRef");
      if (hasSecretRefKey) {
        const checked = validateSecretRefLeaf(node, options.allowedSchemes);
        if (checked.ok) return;
        findings.push({
          path: path || "$",
          code: "INVALID_SECRET_REF",
          rule: checked.code.toLowerCase(),
          message: checked.message,
        });
      }

      for (const key of ownKeys) {
        const nextPath = path ? `${path}.${key}` : key;
        const desc = Object.getOwnPropertyDescriptor(node, key);
        if (FORBIDDEN_OBJECT_KEYS.has(key)) {
          findings.push({
            path: nextPath,
            code: "FORBIDDEN_KEY",
            rule: "forbidden_object_key",
            message: `Forbidden prototype-pollution key "${key}" detected.`,
          });
          if (desc && desc.get === undefined && desc.set === undefined) {
            visit(desc.value, nextPath, depth + 1);
          }
          continue;
        }
        if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
          findings.push({
            path: nextPath,
            code: "NON_PLAIN_OBJECT",
            rule: "non_enumerable_or_accessor",
            message: `Non-enumerable or accessor property "${key}" cannot be verified free of raw secrets.`,
          });
          continue;
        }
        const child = desc.value;
        if (hasSecretRefKey && key === "$secretRef") {
          if (typeof child !== "string") visit(child, nextPath, depth + 1);
          continue;
        }
        if (scanStringForRawSecrets(key, { allowEnvPlaceholders }) !== null) {
          findings.push({
            path: path || "$",
            code: "RAW_SECRET_TOKEN",
            rule: "secret_object_key",
            message: 'Raw secret pattern detected in object key; replace with a { "$secretRef": "..." } reference.',
          });
        }
        if (isForbiddenSecretFieldName(key, options.additionalForbiddenFieldNames)) {
          if (child === null || child === undefined) continue;
          if (isPlainObject(child) && Object.hasOwn(child, "$secretRef")) {
            const checked = validateSecretRefLeaf(child, options.allowedSchemes);
            if (checked.ok) continue;
            visit(child, nextPath, depth + 1);
            continue;
          }
          if (typeof child === "string") {
            if (isPermittedPlaceholderForSecretField(key, child, allowEnvPlaceholders)) continue;
            findings.push({
              path: nextPath,
              code: "FORBIDDEN_SECRET_FIELD",
              rule: "forbidden_secret_field",
              message: `Secret-bearing field "${key}" must use { "$secretRef": "..." } instead of a raw string.`,
            });
            const tokenRule = scanStringForRawSecrets(child, { allowEnvPlaceholders });
            if (tokenRule !== null) {
              findings.push({
                path: nextPath,
                code: "RAW_SECRET_TOKEN",
                rule: tokenRule,
                message: `Raw secret pattern (${tokenRule}) detected; replace with a { "$secretRef": "..." } reference.`,
              });
            }
            continue;
          }
          if (isAuthorizationFieldName(key) && isPlainObject(child)) {
            visit(child, nextPath, depth + 1);
            continue;
          }
          findings.push({
            path: nextPath,
            code: "FORBIDDEN_SECRET_FIELD",
            rule: "forbidden_secret_field",
            message: `Secret-bearing field "${key}" must be null or a valid { "$secretRef": "..." } leaf object.`,
          });
          visit(child, nextPath, depth + 1);
          continue;
        }
        visit(child, nextPath, depth + 1);
      }
    } finally {
      ancestors.delete(node);
    }
  };

  visit(value, options.basePath ?? "", 0);
  return findings;
}

export function internalSha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function canonicalizeValue(
  value: unknown,
  path: string,
  depth: number,
  ancestors: Set<object>,
  budget: { values: number; bytes: number },
): unknown {
  budget.values += 1;
  if (budget.values > DEFAULT_SAFETY_MAX_VALUES) {
    throw new Error(`Canonical JSON value count exceeds limit (${DEFAULT_SAFETY_MAX_VALUES}).`);
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Non-finite number at ${path || "$"}.`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "string") {
    if (hasLoneSurrogate(value)) throw new Error(`Lone surrogate string at ${path || "$"}.`);
    return value;
  }
  if (typeof value !== "object") {
    throw new Error(`Unrepresentable value at ${path || "$"}.`);
  }
  if (depth >= DEFAULT_SAFETY_MAX_DEPTH) {
    throw new Error(`Canonical JSON nesting depth exceeds limit (${DEFAULT_SAFETY_MAX_DEPTH}).`);
  }
  if (ancestors.has(value)) {
    throw new Error(`Circular reference at ${path || "$"}.`);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length > 0) {
        throw new Error(`Non-plain array at ${path || "$"}.`);
      }
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
          throw new Error(`Sparse array or accessor at ${path}[${i}].`);
        }
        out.push(
          desc.value === undefined
            ? null
            : canonicalizeValue(desc.value, `${path}[${i}]`, depth + 1, ancestors, budget),
        );
      }
      return out;
    }
    if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error(`Non-plain object at ${path || "$"}.`);
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value).toSorted(compareCodePoints)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new Error(`Forbidden object key "${key}" at ${path || "$"}.`);
      }
      if (hasLoneSurrogate(key)) {
        throw new Error(`Lone surrogate key at ${path || "$"}.`);
      }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
        throw new Error(`Non-enumerable or accessor key "${key}" at ${path || "$"}.`);
      }
      if (desc.value === undefined) continue;
      Object.defineProperty(out, key, {
        value: canonicalizeValue(desc.value, path ? `${path}.${key}` : key, depth + 1, ancestors, budget),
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

export function canonicalJsonStringify(value: unknown): string {
  const budget = { values: 0, bytes: 0 };
  const canonical = canonicalizeValue(value, "", 0, new Set<object>(), budget);
  const text = JSON.stringify(canonical);
  if (Buffer.byteLength(text, "utf8") > CANONICAL_DEFAULT_MAX_BYTES) {
    throw new Error(`Canonical JSON exceeds maximum byte limit (${CANONICAL_DEFAULT_MAX_BYTES}).`);
  }
  return text;
}

export function computeConfigContentSha256(input: {
  readonly schema: string;
  readonly schema_version?: typeof CONFIG_SCHEMA_VERSION;
  readonly resources: unknown;
}): string {
  return internalSha256Hex(
    canonicalJsonStringify({
      schema: input.schema,
      schema_version: input.schema_version ?? CONFIG_SCHEMA_VERSION,
      resources: input.resources,
    }),
  );
}

const ALLOWED_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  "schema",
  "schema_version",
  "content_sha256",
  "resources",
]);

export function verifyConfigEnvelope(
  envelope: unknown,
  options: { readonly expectedSchema?: string } = {},
): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string } {
  if (!isPlainObject(envelope)) {
    return { ok: false, code: "INVALID_ENVELOPE", message: "Config envelope must be a plain JSON object." };
  }
  if (Object.getOwnPropertySymbols(envelope).length > 0) {
    return { ok: false, code: "INVALID_ENVELOPE", message: "Config envelope must not contain symbol properties." };
  }
  const fields = new Map<string, unknown>();
  for (const key of Object.getOwnPropertyNames(envelope)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      return { ok: false, code: "INVALID_ENVELOPE", message: `Config envelope contains forbidden key "${key}".` };
    }
    const desc = Object.getOwnPropertyDescriptor(envelope, key);
    if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
      return {
        ok: false,
        code: "INVALID_ENVELOPE",
        message: `Config envelope property "${key}" must be an enumerable data property.`,
      };
    }
    if (!ALLOWED_ENVELOPE_KEYS.has(key)) {
      return { ok: false, code: "INVALID_ENVELOPE", message: `Config envelope contains unexpected property "${key}".` };
    }
    fields.set(key, desc.value);
  }
  const schemaVal = fields.get("schema");
  if (typeof schemaVal !== "string") {
    return { ok: false, code: "INVALID_ENVELOPE", message: 'Config envelope requires a string "schema" field.' };
  }
  if (!CONFIG_SCHEMA_PATTERN.test(schemaVal)) {
    return { ok: false, code: "SCHEMA_MISMATCH", message: `Config envelope schema does not match ${CONFIG_SCHEMA_PATTERN.source}.` };
  }
  if (options.expectedSchema !== undefined && schemaVal !== options.expectedSchema) {
    return { ok: false, code: "SCHEMA_MISMATCH", message: `Expected config schema "${options.expectedSchema}".` };
  }
  if (fields.get("schema_version") !== CONFIG_SCHEMA_VERSION) {
    return { ok: false, code: "INVALID_ENVELOPE", message: `Config envelope schema_version must be "${CONFIG_SCHEMA_VERSION}".` };
  }
  const declaredSha = fields.get("content_sha256");
  if (typeof declaredSha !== "string" || !SHA256_HEX_PATTERN.test(declaredSha)) {
    return {
      ok: false,
      code: "INVALID_ENVELOPE",
      message: 'Config envelope "content_sha256" must be a 64-character lowercase hex SHA-256 digest.',
    };
  }
  if (!fields.has("resources") || fields.get("resources") === undefined) {
    return { ok: false, code: "INVALID_ENVELOPE", message: 'Config envelope requires a "resources" field.' };
  }
  let actualSha256: string;
  try {
    actualSha256 = computeConfigContentSha256({
      schema: schemaVal,
      schema_version: CONFIG_SCHEMA_VERSION,
      resources: fields.get("resources"),
    });
  } catch (error) {
    return {
      ok: false,
      code: "INVALID_ENVELOPE",
      message: error instanceof Error ? error.message : "Config envelope resources could not be canonicalized.",
    };
  }
  const declaredBytes = Buffer.from(declaredSha, "hex");
  const actualBytes = Buffer.from(actualSha256, "hex");
  if (declaredBytes.length !== actualBytes.length || !timingSafeEqual(declaredBytes, actualBytes)) {
    return { ok: false, code: "HASH_MISMATCH", message: "Config envelope content_sha256 mismatch." };
  }
  return { ok: true };
}
