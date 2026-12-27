// Identity Resolution (IDR), 10-op deterministic attribute patch ledger, consent precedence, and erasure tombstones.
import { createHash } from "node:crypto";
import { canonicalPhoneDigits, sanitizeIdentityId } from "@archwayai/connections-spec";

export type IdentityType = "customer_id" | "email_hash" | "phone_hash" | "instance_id" | "external_id";

export const IDENTITY_PRIORITY: Readonly<Record<IdentityType, number>> = Object.freeze({
  customer_id: 10,
  email_hash: 20,
  phone_hash: 30,
  external_id: 35,
  instance_id: 40,
});

export interface NormalizedIdentityKey {
  readonly idType: IdentityType;
  readonly idValueNorm: string;
  readonly priority: number;
}

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

/** Extracts normalized, poison-ID-filtered identity keys ordered from highest to lowest authority. */
export function extractNormalizedIdentities(input: {
  customerId?: string | null;
  email?: string | null;
  phone?: string | null;
  externalId?: string | null;
  instanceId?: string | null;
}): NormalizedIdentityKey[] {
  const out: NormalizedIdentityKey[] = [];
  const customerId = sanitizeIdentityId(input.customerId);
  if (customerId) out.push({ idType: "customer_id", idValueNorm: customerId, priority: IDENTITY_PRIORITY.customer_id });

  const email = input.email?.trim().toLowerCase();
  if (email && email.includes("@")) {
    out.push({ idType: "email_hash", idValueNorm: sha256Hex(email), priority: IDENTITY_PRIORITY.email_hash });
  }

  const digits = canonicalPhoneDigits(input.phone);
  if (digits) {
    out.push({ idType: "phone_hash", idValueNorm: sha256Hex(digits), priority: IDENTITY_PRIORITY.phone_hash });
  }

  const externalId = sanitizeIdentityId(input.externalId);
  if (externalId) out.push({ idType: "external_id", idValueNorm: externalId, priority: IDENTITY_PRIORITY.external_id });

  const instanceId = sanitizeIdentityId(input.instanceId);
  if (instanceId) out.push({ idType: "instance_id", idValueNorm: instanceId, priority: IDENTITY_PRIORITY.instance_id });

  return out;
}

export type ProfilePatchOp =
  | { readonly op: "set"; readonly key: string; readonly value: unknown }
  | { readonly op: "setOnce"; readonly key: string; readonly value: unknown }
  | { readonly op: "add"; readonly key: string; readonly delta: number }
  | { readonly op: "append"; readonly key: string; readonly value: unknown }
  | { readonly op: "prepend"; readonly key: string; readonly value: unknown }
  | { readonly op: "prependOnce"; readonly key: string; readonly value: unknown }
  | { readonly op: "remove"; readonly key: string; readonly value: unknown }
  | { readonly op: "unset"; readonly key: string }
  | { readonly op: "max"; readonly key: string; readonly value: number }
  | { readonly op: "min"; readonly key: string; readonly value: number }
  | { readonly op: "clearAll" };

const FORBIDDEN_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertSafePatchKey(key: string): string {
  if (!key || FORBIDDEN_PATCH_KEYS.has(key)) {
    throw new Error(`Forbidden profile patch key: "${key}".`);
  }
  return key;
}

/** Applies a deterministic 10-op profile attribute patch ledger without mutating the input object. */
export function applyProfilePatch(
  current: Readonly<Record<string, unknown>>,
  ops: readonly ProfilePatchOp[],
): Record<string, unknown> {
  const nextObj = (): Record<string, unknown> => Object.create(null) as Record<string, unknown>;
  let next = nextObj();
  for (const [k, v] of Object.entries(current)) {
    if (!FORBIDDEN_PATCH_KEYS.has(k)) next[k] = v;
  }
  for (const patch of ops) {
    if (patch.op === "clearAll") {
      next = nextObj();
      continue;
    }
    const key = assertSafePatchKey(patch.key);
    switch (patch.op) {
      case "set":
        next[key] = patch.value;
        break;
      case "setOnce":
        if (next[key] === undefined || next[key] === null) next[key] = patch.value;
        break;
      case "add": {
        const prev = typeof next[key] === "number" ? (next[key] as number) : 0;
        next[key] = prev + patch.delta;
        break;
      }
      case "append": {
        const arr = Array.isArray(next[key]) ? [...(next[key] as unknown[])] : [];
        arr.push(patch.value);
        next[key] = arr;
        break;
      }
      case "prepend": {
        const arr = Array.isArray(next[key]) ? [...(next[key] as unknown[])] : [];
        arr.unshift(patch.value);
        next[key] = arr;
        break;
      }
      case "prependOnce": {
        const arr = Array.isArray(next[key]) ? [...(next[key] as unknown[])] : [];
        if (!arr.some((item) => item === patch.value)) arr.unshift(patch.value);
        next[key] = arr;
        break;
      }
      case "remove": {
        const arr = Array.isArray(next[key]) ? (next[key] as unknown[]) : [];
        next[key] = arr.filter((item) => item !== patch.value);
        break;
      }
      case "unset":
        delete next[key];
        break;
      case "max": {
        const prev = typeof next[key] === "number" ? (next[key] as number) : Number.NEGATIVE_INFINITY;
        next[key] = Math.max(prev, patch.value);
        break;
      }
      case "min": {
        const prev = typeof next[key] === "number" ? (next[key] as number) : Number.POSITIVE_INFINITY;
        next[key] = Math.min(prev, patch.value);
        break;
      }
    }
  }
  return Object.fromEntries(Object.entries(next));
}

export interface ConsentLedgerEntry {
  readonly channel: "email" | "sms" | "whatsapp" | "push" | "in_app" | "ads" | "analytics";
  readonly purpose: string;
  readonly status: "subscribed" | "not_subscribed" | "unsubscribed" | "suppressed" | "pending_double_opt_in";
  readonly effectiveAt: string;
}

/** Resolves effective per-(channel, purpose) consent state from an append-only ledger as of `asOf` (latest effectiveAt <= asOf wins; future entries are ignored). */
export function resolveConsentState(
  entries: readonly ConsentLedgerEntry[],
  asOf: string | Date = new Date(),
): Record<string, ConsentLedgerEntry["status"]> {
  const asOfMs = asOf instanceof Date ? asOf.getTime() : Date.parse(asOf);
  const latest = new Map<string, { status: ConsentLedgerEntry["status"]; ts: number }>();
  for (const entry of entries) {
    const ts = Date.parse(entry.effectiveAt);
    if (!Number.isFinite(ts) || (Number.isFinite(asOfMs) && ts > asOfMs)) continue;
    const key = `${entry.channel}:${entry.purpose}`;
    const prev = latest.get(key);
    if (!prev || ts >= prev.ts) latest.set(key, { status: entry.status, ts });
  }
  return Object.fromEntries([...latest.entries()].map(([k, v]) => [k, v.status]));
}

/** Maps a normalized CDP identity to the canonical server person-key prefix (`em:`/`ph:`/`uid:`/`iid:`). */
export function erasurePersonKeyForIdentity(id: NormalizedIdentityKey): string {
  switch (id.idType) {
    case "email_hash": return `em:${id.idValueNorm}`;
    case "phone_hash": return `ph:${id.idValueNorm}`;
    case "instance_id": return `iid:${id.idValueNorm}`;
    case "customer_id":
    case "external_id": return `uid:${id.idValueNorm}`;
  }
}

/** Computes the canonical tombstone hash matching `erasePerson` (`sha256("erasure:" + personKey)`). */
export function erasureTombstoneHash(personKey: string): string {
  return sha256Hex(`erasure:${personKey}`);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns true if any normalized identity key (or canonical lowercase UUID alias) is tombstoned, blocking late/backfill resurrection. */
export function isErasedByTombstone(
  identities: readonly NormalizedIdentityKey[],
  tombstoneHashes: ReadonlySet<string>,
): boolean {
  for (const id of identities) {
    const serverHash = erasureTombstoneHash(erasurePersonKeyForIdentity(id));
    if (tombstoneHashes.has(serverHash) || tombstoneHashes.has(id.idValueNorm)) return true;
    if ((id.idType === "customer_id" || id.idType === "external_id") && UUID_RE.test(id.idValueNorm)) {
      const lower = id.idValueNorm.toLowerCase();
      if (
        tombstoneHashes.has(erasureTombstoneHash(`uid:${lower}`)) ||
        tombstoneHashes.has(erasureTombstoneHash(`profile:${lower}`))
      ) {
        return true;
      }
    }
  }
  return false;
}

export interface IdentityPolicy {
  readonly strict_auth: boolean;
  readonly max_instance_ids: number;
  readonly max_email_hashes: number;
  readonly max_phone_hashes: number;
  readonly denylist_values: readonly string[];
  readonly enable_account_graph: boolean;
  readonly enable_household_graph: boolean;
}

export const DEFAULT_IDENTITY_POLICY: IdentityPolicy = Object.freeze({
  strict_auth: false, max_instance_ids: 50, max_email_hashes: 10, max_phone_hashes: 10,
  denylist_values: Object.freeze([]), enable_account_graph: true, enable_household_graph: false,
});

export type IdentityConflictReason = "cardinality_cap" | "strict_auth_collision" | "denylisted_identifier";
export type IdentityConflict = Pick<NormalizedIdentityKey, "idType" | "idValueNorm"> & { reason: IdentityConflictReason };

/** Compare contact placeholders after exactly the same normalization used to create their keys. */
export function identityDenylist(policy: IdentityPolicy): ReadonlySet<string> {
  const blocked = new Set<string>();
  for (const raw of ["null", "undefined", "test@test.com", "0000000000", ...policy.denylist_values]) {
    const normalized = raw.trim().toLowerCase();
    blocked.add(normalized);
    if (normalized.includes("@")) blocked.add(sha256Hex(normalized));
    const digits = canonicalPhoneDigits(normalized);
    if (digits) blocked.add(sha256Hex(digits));
  }
  return blocked;
}

/** Check the proposed union before an identity owner is changed. Repeated observations count once. */
export function identityConflict(
  policy: IdentityPolicy,
  identities: readonly Pick<NormalizedIdentityKey, "idType" | "idValueNorm">[],
  blocked = identityDenylist(policy),
): IdentityConflict | undefined {
  const limits: Partial<Record<IdentityType, number>> = {
    instance_id: policy.max_instance_ids, email_hash: policy.max_email_hashes, phone_hash: policy.max_phone_hashes,
    ...(policy.strict_auth ? { customer_id: 1 } : {}),
  };
  const values = new Map<IdentityType, Set<string>>();
  for (const { idType, idValueNorm } of identities) {
    const value = idValueNorm.trim().toLowerCase();
    if (blocked.has(value) || !sanitizeIdentityId(idValueNorm)) return { reason: "denylisted_identifier", idType, idValueNorm };
    const limit = limits[idType];
    if (!limit) continue;
    const seen = values.get(idType) ?? new Set<string>();
    seen.add(idType === "customer_id" && UUID_RE.test(value) ? value : idValueNorm);
    if (seen.size > limit) return { reason: idType === "customer_id" ? "strict_auth_collision" : "cardinality_cap", idType, idValueNorm };
    values.set(idType, seen);
  }
  return undefined;
}
