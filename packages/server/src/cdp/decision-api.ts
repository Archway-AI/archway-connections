// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { erasurePersonKeyForIdentity, extractNormalizedIdentities } from "@archwayai/connections-cdp";
import { legacyPhonePersonKeys } from "@archwayai/connections-spec";
import { z } from "zod";
import { withScopedClient } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { canonicalUuid, erasureGuardsForKeys, hasAnyErasureTombstone } from "../lifecycle.ts";
import { resolveWorkspaceProfile } from "./profile-resolve.ts";
import type { ResolvedMatchedBy, ResolvedProfilePayload, ResolvedSegment } from "./profile-resolve.ts";

export const DECISION_FIELDS = ["traits", "audiences", "scores", "holdouts", "consent"] as const;
export type DecisionField = (typeof DECISION_FIELDS)[number];

export const DECISION_CACHE_MAX_ENTRIES = 4096;
export const DECISION_CACHE_TTL_MS = 10_000;
/**
 * A read that starts this soon after an invalidation is answered but not cached. A consent withdrawal bumps the
 * generation inside the ingest transaction, before it commits, so a read in that gap can still see the old state.
 */
export const DECISION_CACHE_SETTLE_MS = 2_000;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const noNullByte = (value: string): boolean => !value.includes("\0");
const nonEmptyId = (maxLen: number) => z.string().trim().min(1).max(maxLen).refine(noNullByte);
/** Raw contact and network identifiers never leave the Decision API, whatever the Data Graph allows. */
const RAW_PII_KEY_RE = /(?:^|_)(?:email|e_mail|phone|phone_?number|mobile|mobile_?number|msisdn|tel|telephone|ip|ip_address|ipv4|ipv6)(?:$|_)/i;
const CAMEL_PII_KEY_RE = /(?:Email|Phone|Mobile|Telephone|IpAddress)(?:Number)?$/;
const EMAIL_VALUE_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;

export const ProfileDecisionRequestSchema = z
  .strictObject({
    profile_id: z.string().trim().uuid().optional(),
    customer_id: nonEmptyId(128).optional(),
    email: z.string().trim().email().max(320).refine(noNullByte).optional(),
    phone: z.string().trim().min(7).max(40).refine(noNullByte).optional(),
    external_id: nonEmptyId(128).optional(),
    instance_id: nonEmptyId(128).optional(),
    fields: z.array(z.enum(DECISION_FIELDS)).min(1).max(DECISION_FIELDS.length).default([...DECISION_FIELDS]),
    trait_keys: z
      .array(nonEmptyId(128).refine((key) => !FORBIDDEN_KEYS.has(key), { message: "reserved trait key" }))
      .max(50)
      .optional(),
    bypass_cache: z.boolean().default(false),
  })
  .refine(
    (body) =>
      body.profile_id !== undefined ||
      body.customer_id !== undefined ||
      body.email !== undefined ||
      body.phone !== undefined ||
      body.external_id !== undefined ||
      body.instance_id !== undefined,
    { message: "at least one identifier is required" },
  );

export type ProfileDecisionRequest = z.output<typeof ProfileDecisionRequestSchema>;

export type HoldoutAssignment = {
  journey_id: string;
  split_node_id: string;
  arm: string;
  is_holdout: boolean;
  assigned_at: string;
};

/** What the decision says about the person. It excludes `as_of` and `cache`, so its ETag only changes with the state. */
export type DecisionState =
  | { status: "erased"; profile_id: string | null }
  | { status: "not_found" }
  | {
      status: "resolved";
      profile_id: string;
      matched_by: ResolvedMatchedBy;
      traits?: Record<string, unknown>;
      audiences?: ResolvedSegment[];
      scores?: Record<string, unknown>;
      holdouts?: HoldoutAssignment[];
      consent?: ResolvedProfilePayload["consent"];
    };

export type ProfileDecision = {
  state: DecisionState;
  as_of: string;
  etag: string;
  cache: "HIT" | "MISS";
};

type CacheEntry = {
  state: Extract<DecisionState, { status: "resolved" }>;
  etag: string;
  /** Tombstone hashes for the profile and the lookup keys. A hit is refused once any of them exists. */
  tombstoneHashes: string[];
  expiresAt: number;
};

/**
 * A per-process LRU of resolved decisions. Keys carry the workspace generation, so bumping it makes every older
 * entry for that workspace unreachable at once. Erased and missing profiles are never cached.
 */
export class DecisionCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly generations = new Map<string, number>();
  private readonly invalidatedAt = new Map<string, number>();
  private epoch = 0;
  private epochInvalidatedAt = Number.NEGATIVE_INFINITY;

  readonly maxEntries: number;
  readonly ttlMs: number;
  readonly settleMs: number;
  private readonly clock: () => number;

  constructor(opts: { maxEntries?: number; ttlMs?: number; settleMs?: number; clock?: () => number } = {}) {
    this.maxEntries = opts.maxEntries ?? DECISION_CACHE_MAX_ENTRIES;
    this.ttlMs = opts.ttlMs ?? DECISION_CACHE_TTL_MS;
    this.settleMs = opts.settleMs ?? DECISION_CACHE_SETTLE_MS;
    this.clock = opts.clock ?? (() => performance.now());
  }

  /** The generation a read must carry to store its result. It changes on every invalidation of the workspace. */
  token(workspaceId: string): string {
    return `${this.epoch}:${this.generations.get(workspaceId) ?? 0}`;
  }

  now(): number {
    return this.clock();
  }

  get(key: string): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    if (entry.expiresAt <= this.clock()) return undefined;
    this.entries.set(key, entry);
    return entry;
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  /** Stores only when no invalidation happened since `startedAt`, nor within `settleMs` before it. */
  set(workspaceId: string, token: string, startedAt: number, key: string, entry: Omit<CacheEntry, "expiresAt">): void {
    if (this.token(workspaceId) !== token) return;
    const lastInvalidation = Math.max(this.invalidatedAt.get(workspaceId) ?? Number.NEGATIVE_INFINITY, this.epochInvalidatedAt);
    if (startedAt - lastInvalidation < this.settleMs) return;
    this.entries.delete(key);
    this.entries.set(key, { ...entry, expiresAt: this.clock() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  invalidate(workspaceId?: string, opts: { settle?: boolean } = {}): void {
    const settle = opts.settle !== false;
    const at = this.clock();
    if (workspaceId === undefined) {
      this.epoch += 1;
      if (settle) this.epochInvalidatedAt = at;
      this.entries.clear();
      return;
    }
    const ws = workspaceId.toLowerCase();
    this.generations.set(ws, (this.generations.get(ws) ?? 0) + 1);
    if (settle) this.invalidatedAt.set(ws, at);
  }

  get size(): number {
    return this.entries.size;
  }
}

const decisionCache = new DecisionCache();

/** Makes every cached decision of the workspace (or of every workspace, when omitted) unreachable. */
export function invalidateProfileDecisionCache(workspaceId?: string, opts?: { settle?: boolean }): void {
  decisionCache.invalidate(workspaceId, opts);
}

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

/** JSON with object keys sorted at every depth, so equal states hash equally. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function decisionEtag(state: DecisionState): string {
  return `"${sha256Hex(canonicalJson(state)).slice(0, 32)}"`;
}

/** Drops email-shaped strings, and values other than flags under raw-PII keys, at every depth. */
export function scrubRawPii(value: unknown): { keep: true; value: unknown } | { keep: false } {
  if (typeof value === "string") return EMAIL_VALUE_RE.test(value) ? { keep: false } : { keep: true, value };
  if (Array.isArray(value)) {
    return { keep: true, value: value.flatMap((item) => { const s = scrubRawPii(item); return s.keep ? [s.value] : []; }) };
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if ((RAW_PII_KEY_RE.test(key) || CAMEL_PII_KEY_RE.test(key)) && entry !== null && typeof entry !== "boolean") continue;
      const s = scrubRawPii(entry);
      if (s.keep) Object.defineProperty(out, key, { value: s.value, enumerable: true });
    }
    return { keep: true, value: out };
  }
  return { keep: true, value };
}

function projectTraits(attributes: Record<string, unknown>, traitKeys: readonly string[] | undefined): Record<string, unknown> {
  const scrubbed = scrubRawPii(attributes);
  const all = scrubbed.keep ? (scrubbed.value as Record<string, unknown>) : {};
  if (!traitKeys) return all;
  const out: Record<string, unknown> = {};
  for (const key of traitKeys) {
    if (Object.hasOwn(all, key)) Object.defineProperty(out, key, { value: all[key], enumerable: true });
  }
  return out;
}

type HoldoutRow = { journey_id: string; split_node_id: string; arm: string; is_holdout: boolean; assigned_at: Date | string };

/**
 * The first `random_split` assignment of the profile at each split node of each active journey, ordered by journey
 * and node. The journey worker logs one step per assignment with `{ arm, is_holdout, bucket }` in its detail.
 */
export const HOLDOUTS_SQL = `
SELECT DISTINCT ON (r.journey_id, s.node_id)
  r.journey_id::text AS journey_id,
  s.node_id AS split_node_id,
  coalesce(nullif(s.detail ->> 'arm', ''), CASE WHEN (s.detail ->> 'is_holdout')::boolean THEN 'holdout' ELSE 'treatment' END) AS arm,
  (s.detail ->> 'is_holdout')::boolean AS is_holdout,
  s.executed_at AS assigned_at
FROM journey_runs r
JOIN journeys j
  ON j.workspace_id = r.workspace_id AND j.journey_id = r.journey_id AND j.status = 'active'
JOIN journey_run_steps s
  ON s.workspace_id = r.workspace_id AND s.run_id = r.run_id
 AND s.outcome = 'random_split' AND jsonb_typeof(s.detail -> 'is_holdout') = 'boolean'
WHERE r.workspace_id = $1::uuid AND r.profile_id = $2::uuid
ORDER BY r.journey_id, s.node_id, s.executed_at, s.step_log_id
`;

async function loadHoldouts(deps: Deps, workspaceId: string, profileId: string): Promise<HoldoutAssignment[]> {
  const rows = await withScopedClient(
    deps.db,
    { kind: "workspace", workspaceId },
    async (client) => (await client.query<HoldoutRow>(HOLDOUTS_SQL, [workspaceId, profileId])).rows,
    {
      beginSql: "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      setupSql: ["SET LOCAL statement_timeout = '5000'", "SET LOCAL lock_timeout = '3000'"],
    },
  );
  return rows.map((row) => ({
    journey_id: canonicalUuid(row.journey_id),
    split_node_id: row.split_node_id,
    arm: row.arm,
    is_holdout: row.is_holdout,
    assigned_at: (row.assigned_at instanceof Date ? row.assigned_at : new Date(row.assigned_at)).toISOString(),
  }));
}

function lookupKeys(input: ProfileDecisionRequest) {
  const identities = extractNormalizedIdentities({
    customerId: input.customer_id ?? null,
    email: input.email ?? null,
    phone: input.phone ?? null,
    externalId: input.external_id ?? null,
    instanceId: input.instance_id ?? null,
  });
  return { profileId: input.profile_id ? canonicalUuid(input.profile_id) : null, identities };
}

/**
 * Resolves the person and returns only the requested decision fields. Raw email, phone and the identity list never
 * appear: an email or phone match is reported by its hash. Erased and missing profiles are never served from cache.
 */
export async function decideProfile(deps: Deps, workspaceId: string, input: ProfileDecisionRequest): Promise<ProfileDecision> {
  const result = await readDecision(deps, workspaceId, input) ?? await readDecision(deps, workspaceId, input);
  if (!result) throw new DecisionChangedError();
  return result;
}

export class DecisionChangedError extends Error {}

async function readDecision(deps: Deps, workspaceId: string, input: ProfileDecisionRequest): Promise<ProfileDecision | null> {
  const ws = workspaceId.toLowerCase();
  const fields = [...new Set(input.fields)].sort();
  const traitKeys = input.trait_keys && fields.includes("traits") ? [...new Set(input.trait_keys)].sort() : undefined;
  const keys = lookupKeys(input);
  const identifiersHash = sha256Hex(canonicalJson([keys.profileId, keys.identities.map((k) => [k.idType, k.idValueNorm])]));
  const token = decisionCache.token(ws);
  const cacheKey = canonicalJson([ws, token, identifiersHash, fields, traitKeys ?? null]);

  const want = new Set<DecisionField>(fields);
  let hit = input.bypass_cache ? undefined : decisionCache.get(cacheKey);
  if (hit) {
    if (await hasAnyErasureTombstone(deps.db, ws, hit.tombstoneHashes)
      || decisionCache.token(ws) !== token || hit.expiresAt <= decisionCache.now()) {
      decisionCache.delete(cacheKey);
      hit = undefined;
    } else if (!want.has("consent")) {
      return { state: hit.state, as_of: nowOf(deps).toISOString(), etag: hit.etag, cache: "HIT" };
    }
  }

  // Another server can commit a withdrawal without advancing this process's cache generation.
  // Use the same scoped resolver for hits and misses, including split grants and raw transitions.
  const startedAt = decisionCache.now();
  const resolve = () => resolveWorkspaceProfile(deps, ws, {
    ...(input.profile_id !== undefined ? { profile_id: input.profile_id } : {}),
    ...(input.customer_id !== undefined ? { customer_id: input.customer_id } : {}),
    ...(input.email !== undefined ? { email: input.email } : {}),
    ...(input.phone !== undefined ? { phone: input.phone } : {}),
    ...(input.external_id !== undefined ? { external_id: input.external_id } : {}),
    ...(input.instance_id !== undefined ? { instance_id: input.instance_id } : {}),
    include_events: false,
    events_limit: 1,
    include_objects: false,
  });

  let resolved = await resolve();
  let holdouts: HoldoutAssignment[] | undefined;
  if (resolved.status === "resolved" && want.has("holdouts")) {
    const id = resolved.profile.profile_id;
    if (hit && hit.state.profile_id === id && hit.expiresAt > decisionCache.now()) {
      holdouts = hit.state.holdouts;
    } else {
      holdouts = await loadHoldouts(deps, ws, id);
      // Holdouts use a separate transaction that may have waited behind the consent writer.
      if (want.has("consent")) {
        resolved = await resolve();
        if (resolved.status === "resolved" && resolved.profile.profile_id !== id) return null;
      }
    }
  }
  if (decisionCache.token(ws) !== token) return null;

  if (resolved.status !== "resolved") {
    const state: DecisionState =
      resolved.status === "erased" ? { status: "erased", profile_id: resolved.profile_id } : { status: "not_found" };
    return { state, as_of: resolved.as_of, etag: decisionEtag(state), cache: "MISS" };
  }

  const profile = resolved.profile;
  const state: Extract<DecisionState, { status: "resolved" }> = {
    status: "resolved",
    profile_id: profile.profile_id,
    matched_by: { id_type: profile.matched_by.id_type, id_value_norm: profile.matched_by.id_value_norm },
    ...(want.has("traits") ? { traits: projectTraits(profile.attributes, traitKeys) } : {}),
    ...(want.has("audiences") ? { audiences: profile.segments.map((s) => ({ audience_id: s.audience_id, name: s.name })) } : {}),
    ...(want.has("scores") ? { scores: profile.scores } : {}),
    ...(holdouts ? { holdouts } : {}),
    ...(want.has("consent") ? { consent: profile.consent } : {}),
  };
  const etag = decisionEtag(state);
  if (hit) {
    if (hit.etag === etag && hit.expiresAt > decisionCache.now()) {
      return { state: hit.state, as_of: resolved.as_of, etag, cache: "HIT" };
    }
    decisionCache.delete(cacheKey);
    // A changed decision must not extend the lifetime of reused assignments.
    if (holdouts && holdouts === hit.state.holdouts) return null;
  }
  const personKeys = [
    `uid:${profile.profile_id}`,
    `profile:${profile.profile_id}`,
    ...profile.identities.map((i) => erasurePersonKeyForIdentity({ idType: i.id_type, idValueNorm: i.id_value_norm, priority: i.priority })),
    ...keys.identities.map(erasurePersonKeyForIdentity),
    ...legacyPhonePersonKeys(input.phone),
    ...(keys.profileId ? [`uid:${keys.profileId}`, `profile:${keys.profileId}`] : []),
  ];
  decisionCache.set(ws, token, startedAt, cacheKey, {
    state,
    etag,
    tombstoneHashes: erasureGuardsForKeys(ws, personKeys).tombstoneHashes,
  });
  return { state, as_of: resolved.as_of, etag, cache: "MISS" };
}
