// Live storage and Admin API for the pure frequency cap engine in @archwayai/connections-cdp.
// One policy per workspace, one ledger row per counted send. The journey worker evaluates before a send and records after it.
import {
  evaluateFrequencyCap,
  FREQUENCY_CAP_CHANNELS,
  FrequencyCapError,
  FrequencyCapPolicySchema,
} from "@archwayai/connections-cdp";
import type { FrequencyCapChannel, FrequencyCapPolicy, FrequencyCapVerdict, PriorSendInput } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { runWithWorkspaceScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";

/** Matches the engine's history bound, so the newest sends always fit. */
const MAX_PRIOR_SENDS = 10_000;

const JOURNEY_TO_CAP_CHANNEL: Readonly<Record<string, FrequencyCapChannel>> = {
  email: "email",
  sms: "sms",
  push: "push",
  in_app_feed: "in_app",
  in_app_modal: "in_app",
};

export function mapJourneyChannelToCapChannel(channel: string): FrequencyCapChannel | null {
  return Object.hasOwn(JOURNEY_TO_CAP_CHANNEL, channel) ? JOURNEY_TO_CAP_CHANNEL[channel]! : null;
}

/** How far back a verdict can look: the longest rule window or cooldown. 0 when only quiet hours apply. */
export function maxPolicyLookbackSec(policy: FrequencyCapPolicy): number {
  const cooldowns = Object.values(policy.cooldownSec ?? {}).filter((sec): sec is number => typeof sec === "number");
  return Math.max(0, ...policy.rules.map((rule) => rule.windowSec), ...cooldowns);
}

function isUndefinedTable(error: unknown): boolean {
  for (let e: unknown = error; e && typeof e === "object"; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === "42P01") return true;
  }
  return false;
}

/** A stored policy is parsed again on read: it must still be valid and still belong to this workspace, or nothing is sent. */
function parseStoredPolicy(workspaceId: string, raw: unknown): FrequencyCapPolicy {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new FrequencyCapError("Stored frequency cap policy is invalid.");
    }
  }
  const parsed = FrequencyCapPolicySchema.safeParse(value);
  if (!parsed.success || parsed.data.workspaceId.toLowerCase() !== workspaceId.toLowerCase()) {
    throw new FrequencyCapError("Stored frequency cap policy is invalid.");
  }
  return parsed.data;
}

export async function loadWorkspaceFrequencyCapPolicy(db: Db, workspaceId: string): Promise<FrequencyCapPolicy | null> {
  let rows: { policy_json: unknown }[];
  try {
    rows = (await runWithWorkspaceScope(workspaceId, () =>
      db.execute<{ policy_json: unknown }>(
        sql`SELECT policy_json FROM cdp_frequency_cap_policies WHERE workspace_id = ${workspaceId}::uuid LIMIT 1`,
      ),
    )).rows;
  } catch (error) {
    // A core-only database has no CDP tables, so it has no policy.
    if (isUndefinedTable(error)) return null;
    throw error;
  }
  return rows[0] ? parseStoredPolicy(workspaceId, rows[0].policy_json) : null;
}

function parseWorkspacePolicyInput(workspaceId: string, rawInput: unknown): FrequencyCapPolicy {
  const input: Record<string, unknown> = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? { ...rawInput } : {};
  if (input.workspaceId !== undefined) {
    if (typeof input.workspaceId !== "string" || input.workspaceId.toLowerCase() !== workspaceId.toLowerCase()) {
      throw new FrequencyCapError("Invalid frequency cap policy: workspaceId must match this workspace.");
    }
  }
  const parsed = FrequencyCapPolicySchema.safeParse({ ...input, workspaceId });
  if (!parsed.success) {
    throw new FrequencyCapError(`Invalid frequency cap policy: ${parsed.error.issues[0]?.message ?? "rejected"}.`);
  }
  return parsed.data;
}

/** Throws `FrequencyCapError` on invalid input or another workspace's id. The stored policy always carries this workspace's id. */
export async function upsertWorkspaceFrequencyCapPolicy(db: Db, workspaceId: string, rawInput: unknown): Promise<FrequencyCapPolicy> {
  const policy = parseWorkspacePolicyInput(workspaceId, rawInput);
  await runWithWorkspaceScope(workspaceId, () =>
    db.execute(
      sql`INSERT INTO cdp_frequency_cap_policies (workspace_id, policy_json, updated_at)
          VALUES (${workspaceId}::uuid, ${JSON.stringify(policy)}::jsonb, now())
          ON CONFLICT (workspace_id) DO UPDATE SET policy_json = EXCLUDED.policy_json, updated_at = EXCLUDED.updated_at`,
    ),
  );
  return policy;
}

export async function deleteWorkspaceFrequencyCapPolicy(db: Db, workspaceId: string): Promise<boolean> {
  try {
    const res = await runWithWorkspaceScope(workspaceId, () =>
      db.execute<{ workspace_id: string }>(
        sql`DELETE FROM cdp_frequency_cap_policies WHERE workspace_id = ${workspaceId}::uuid RETURNING workspace_id`,
      ),
    );
    return res.rows.length > 0;
  } catch (error) {
    if (isUndefinedTable(error)) return false;
    throw error;
  }
}

export type FrequencyCapEvaluation = {
  readonly verdict: FrequencyCapVerdict;
  /** False when the workspace has no policy: every send is allowed and no history was read. */
  readonly policyApplied: boolean;
  readonly priorSendCount: number;
};

export async function evaluateProfileFrequencyCap(db: Db, input: {
  workspaceId: string;
  profileId: string;
  channel: FrequencyCapChannel;
  transactional?: boolean;
  at: Date;
  /** A policy the caller already loaded. `null` means the workspace has none. */
  policy?: FrequencyCapPolicy | null;
  /** History to evaluate instead of the stored ledger (dry runs). */
  overridePriorSends?: readonly PriorSendInput[];
}): Promise<FrequencyCapEvaluation> {
  const policy = input.policy !== undefined ? input.policy : await loadWorkspaceFrequencyCapPolicy(db, input.workspaceId);
  if (!policy) return { verdict: { allowed: true }, policyApplied: false, priorSendCount: 0 };
  const priorSends = input.overridePriorSends ?? await loadPriorSends(db, input.workspaceId, input.profileId, input.at, maxPolicyLookbackSec(policy));
  const verdict = evaluateFrequencyCap(policy, priorSends, {
    channel: input.channel, at: input.at.toISOString(), transactional: Boolean(input.transactional),
  });
  return { verdict, policyApplied: true, priorSendCount: priorSends.length };
}

async function loadPriorSends(db: Db, workspaceId: string, profileId: string, at: Date, lookbackSec: number, excludeIdempotencyKey?: string): Promise<PriorSendInput[]> {
  if (lookbackSec <= 0) return [];
  const since = new Date(at.getTime() - lookbackSec * 1000).toISOString();
  const res = await runWithWorkspaceScope(workspaceId, () =>
    db.execute<{ channel: FrequencyCapChannel; transactional: boolean; sent_at: Date | string }>(
      excludeIdempotencyKey
        ? sql`SELECT channel, transactional, sent_at FROM cdp_frequency_sends
              WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid
                AND sent_at >= ${since}::timestamptz AND idempotency_key <> ${excludeIdempotencyKey}
              ORDER BY sent_at DESC
              LIMIT ${MAX_PRIOR_SENDS}`
        : sql`SELECT channel, transactional, sent_at FROM cdp_frequency_sends
              WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid
                AND sent_at >= ${since}::timestamptz
              ORDER BY sent_at DESC
              LIMIT ${MAX_PRIOR_SENDS}`,
    ),
  );
  return res.rows.map((row) => ({
    channel: row.channel, transactional: Boolean(row.transactional), sentAt: new Date(row.sent_at).toISOString(),
  }));
}

/**
 * Counts one send toward the profile's caps. The idempotency key makes a retried send count once.
 * A profile erased before the write records nothing, so the ledger never outlives its profile.
 */
export async function recordFrequencyCapSend(db: Db, input: {
  workspaceId: string;
  profileId: string;
  channel: FrequencyCapChannel;
  transactional?: boolean;
  journeyRunId?: string;
  nodeId?: string;
  idempotencyKey: string;
  sentAt: Date;
}): Promise<void> {
  await runWithWorkspaceScope(input.workspaceId, () =>
    db.execute(
      sql`INSERT INTO cdp_frequency_sends (workspace_id, profile_id, channel, transactional, journey_run_id, node_id, idempotency_key, sent_at)
          SELECT ${input.workspaceId}::uuid, ${input.profileId}::uuid, ${input.channel}, ${Boolean(input.transactional)},
                 ${input.journeyRunId ?? null}::uuid, ${input.nodeId ?? null}, ${input.idempotencyKey}, ${input.sentAt.toISOString()}::timestamptz
          WHERE EXISTS (
            SELECT 1 FROM cdp_profiles WHERE workspace_id = ${input.workspaceId}::uuid AND profile_id = ${input.profileId}::uuid
          )
          ON CONFLICT (workspace_id, idempotency_key) DO NOTHING`,
    ),
  );
}

/**
 * Atomically checks the workspace frequency cap and reserves a send slot under a per-profile transaction advisory lock.
 * Prevents concurrent journey workers from racing past `maxSends` or cooldowns. Call `releaseFrequencyCapReservation`
 * if the outbound send is deferred, skipped, suppressed, held for review, or fails before leaving.
 */
export async function reserveFrequencyCapSend(db: Db, input: {
  workspaceId: string;
  profileId: string;
  channel: FrequencyCapChannel;
  transactional?: boolean;
  journeyRunId?: string;
  nodeId?: string;
  idempotencyKey: string;
  at: Date;
  policy: FrequencyCapPolicy;
}): Promise<FrequencyCapEvaluation & { readonly reserved: boolean }> {
  const lockKey = `freqcap:${input.workspaceId.toLowerCase()}:${input.profileId.toLowerCase()}`;
  const lookbackSec = maxPolicyLookbackSec(input.policy);
  return runWithWorkspaceScope(input.workspaceId, () =>
    db.transaction(async (rawTx) => {
      const txDb = rawTx as unknown as Db;
      await txDb.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      const priorSends = await loadPriorSends(txDb, input.workspaceId, input.profileId, input.at, lookbackSec, input.idempotencyKey);
      const verdict = evaluateFrequencyCap(input.policy, priorSends, {
        channel: input.channel, at: input.at.toISOString(), transactional: Boolean(input.transactional),
      });
      if (!verdict.allowed) {
        return { verdict, policyApplied: true, priorSendCount: priorSends.length, reserved: false };
      }
      const inserted = await txDb.execute<{ inserted: number }>(
        sql`INSERT INTO cdp_frequency_sends (workspace_id, profile_id, channel, transactional, journey_run_id, node_id, idempotency_key, sent_at)
            SELECT ${input.workspaceId}::uuid, ${input.profileId}::uuid, ${input.channel}, ${Boolean(input.transactional)},
                   ${input.journeyRunId ?? null}::uuid, ${input.nodeId ?? null}, ${input.idempotencyKey}, ${input.at.toISOString()}::timestamptz
            WHERE EXISTS (
              SELECT 1 FROM cdp_profiles WHERE workspace_id = ${input.workspaceId}::uuid AND profile_id = ${input.profileId}::uuid
            )
            ON CONFLICT (workspace_id, idempotency_key) DO NOTHING
            RETURNING 1 AS inserted`,
      );
      return { verdict, policyApplied: true, priorSendCount: priorSends.length, reserved: inserted.rows.length > 0 };
    }),
  );
}

/** Releases a reserved frequency-cap slot when a send does not leave (deferred, skipped, suppressed, held_for_review, or error). */
export async function releaseFrequencyCapReservation(db: Db, workspaceId: string, idempotencyKey: string): Promise<void> {
  await runWithWorkspaceScope(workspaceId, () =>
    db.execute(
      sql`DELETE FROM cdp_frequency_sends WHERE workspace_id = ${workspaceId}::uuid AND idempotency_key = ${idempotencyKey}`,
    ),
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EvaluateRequestSchema = z.strictObject({
  profile_id: z.string().regex(UUID_RE).optional(),
  channel: z.enum(FREQUENCY_CAP_CHANNELS),
  at: z.iso.datetime({ offset: true }).optional(),
  transactional: z.boolean().optional(),
  /** Optional draft policy to dry-run in place of the saved workspace policy. */
  policy: z.unknown().optional(),
  prior_sends: z.array(z.strictObject({
    channel: z.enum(FREQUENCY_CAP_CHANNELS),
    sent_at: z.iso.datetime({ offset: true }),
    transactional: z.boolean().optional(),
  })).max(MAX_PRIOR_SENDS).optional(),
});

export function mountFrequencyCapRoutes(admin: Hono, deps: Deps, workspaceOf: (ws: string) => Promise<{ id: string } | undefined>): void {
  admin.get("/workspaces/:ws/cdp/frequency-caps", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    return c.json({ policy: await loadWorkspaceFrequencyCapPolicy(deps.db, w.id) });
  });

  admin.put("/workspaces/:ws/cdp/frequency-caps", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body: unknown = await c.req.json().catch(() => null);
    try {
      return c.json({ policy: await upsertWorkspaceFrequencyCapPolicy(deps.db, w.id, body) }, 200);
    } catch (error) {
      if (error instanceof FrequencyCapError) return c.json({ error: "invalid_policy", detail: error.message }, 400);
      throw error;
    }
  });

  admin.delete("/workspaces/:ws/cdp/frequency-caps", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    return c.json({ deleted: await deleteWorkspaceFrequencyCapPolicy(deps.db, w.id) }, 200);
  });

  // A dry run: reads the policy and, for a profile, its ledger. Writes nothing.
  admin.post("/workspaces/:ws/cdp/frequency-caps/evaluate", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = EvaluateRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues.slice(0, 20) }, 400);
    const { profile_id, channel, at, transactional, policy: draftPolicy, prior_sends } = body.data;
    if (!profile_id && !prior_sends) return c.json({ error: "invalid_body", detail: "profile_id or prior_sends is required" }, 400);
    const atDate = at ? new Date(at) : nowOf(deps);
    try {
      const parsedDraft = draftPolicy !== undefined ? parseWorkspacePolicyInput(w.id, draftPolicy) : undefined;
      const result = await evaluateProfileFrequencyCap(deps.db, {
        workspaceId: w.id,
        profileId: profile_id?.toLowerCase() ?? "",
        channel,
        transactional,
        at: atDate,
        ...(parsedDraft !== undefined ? { policy: parsedDraft } : {}),
        ...(prior_sends
          ? { overridePriorSends: prior_sends.map((s) => ({ channel: s.channel, sentAt: s.sent_at, transactional: s.transactional ?? false })) }
          : {}),
      });
      return c.json({
        verdict: result.verdict, policy_applied: result.policyApplied, prior_send_count: result.priorSendCount, at: atDate.toISOString(),
      });
    } catch (error) {
      if (error instanceof FrequencyCapError) return c.json({ error: "invalid_policy", detail: error.message }, 400);
      throw error;
    }
  });
}
