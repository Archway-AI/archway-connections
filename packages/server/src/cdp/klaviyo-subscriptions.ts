import { eq, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { lockDestinations } from "../admin/segment-bridge.ts";
import type { ConnectionsAdminPrincipal } from "../console-oidc.ts";
import { destinations } from "../db/schema.ts";
import { inTransaction, nowOf, type Deps } from "../deps.ts";
import { OutcomeUnknownError } from "../governance/action-ledger-bridge.ts";
import { getRequestGovernanceBridge, governAdminMutation } from "../governance/routes.ts";
import { acquireErasureLocks, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { canonicalJson } from "../retl/runner.ts";
import { sha256Hex } from "../secrets.ts";
import { isIsolatedTestWorkspace } from "../test-workspace.ts";
import { testReceiver, type Action, type Channel, type Provider, type Receiver } from "./klaviyo-test-receiver.ts";
import { COOKIE_CONSENT_SOURCE } from "./consent-channels.ts";
import { channelSuppression } from "./recipients.ts";
import { TcpaEvidenceSchema } from "./tcpa.ts";

const channels = ["email", "sms"] as const;
const confirmation = z.strictObject({
  channel: z.enum(channels), action: z.enum(["subscribe", "unsubscribe"]),
  revision: z.string().regex(/^[a-f0-9]{64}$/), confirm: z.literal(true),
});
type Target = { workspaceId: string; profileId: string };
type Consent = "subscribed" | "unsubscribed" | "not_subscribed" | "pending_double_opt_in" | "suppressed" | "unknown";
type Job = { action: Action; accepted: boolean; revision: string };
type Endpoint = {
  channel: Channel;
  endpoint_id: string;
  address: string;
  active: boolean;
  suppressed: boolean;
  consent_id: string | null;
  consent: Consent;
  source: string | null;
  evidence: { tcpa?: unknown } | null;
  conflict: boolean;
  job: Job | null;
};
type Decision = {
  state: "ready" | "matched" | "blocked" | "pending" | "uncertain";
  action: Action | null;
  reason: string | null;
};

export async function subscriptionTestReceiver(deps: Deps, workspaceId: string, lock = false) {
  const binding = deps.klaviyoSubscriptionTest;
  if (!binding || binding.workspaceId !== workspaceId) return;
  const receiver = testReceiver(binding.origin);
  if (!receiver) return;
  const routes = lock ? await lockDestinations(deps, workspaceId)
    : await deps.db.select({ testMode: destinations.testMode }).from(destinations)
      .where(eq(destinations.workspaceId, workspaceId));
  if (await isIsolatedTestWorkspace(deps, workspaceId, routes)) return receiver;
}

async function endpoints(deps: Deps, { workspaceId, profileId }: Target) {
  if (await isProfileTombstoned(deps.db, workspaceId, profileId)) return;
  const profile = await deps.db.execute<{ suppressed: boolean }>(sql`
    SELECT suppressed_at IS NOT NULL AS suppressed FROM cdp_profiles
    WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid`);
  if (!profile.rows[0]) return;
  const asOf = nowOf(deps).toISOString();
  const rows = await deps.db.execute<Endpoint>(sql`
    SELECT e.channel, e.endpoint_id, e.address_or_token AS address, e.status = 'active' AS active,
      (e.status = 'suppressed' OR ${profile.rows[0].suppressed} OR coalesce(sup.channel_suppressed, false)) AS suppressed,
      l.consent_id, coalesce(l.status, 'unknown') AS consent, l.source, l.evidence,
      coalesce(l.conflict, false) AS conflict,
      CASE WHEN j.action IS NOT NULL THEN json_build_object(
        'action', j.action, 'accepted', j.accepted, 'revision', j.revision) END AS job
    FROM cdp_channel_endpoints e
    LEFT JOIN cdp_klaviyo_test_jobs j USING (workspace_id, endpoint_id)
    LEFT JOIN LATERAL (
      ${channelSuppression(sql`e.workspace_id`, sql`e.profile_id`, sql`e.endpoint_id`, sql`e.channel`, true, asOf)}
    ) sup ON true
    LEFT JOIN LATERAL (
      SELECT latest.*, count(*) OVER () > 1 AS conflict FROM (
        SELECT c.consent_id, c.status, c.source, c.evidence FROM cdp_consent_ledger c
        WHERE c.workspace_id = e.workspace_id AND c.profile_id = e.profile_id AND c.channel = e.channel
          AND c.purpose = 'marketing' AND c.effective_at <= ${asOf}::timestamptz
          AND (c.endpoint_id IS NULL OR c.endpoint_id = e.endpoint_id)
          AND NOT EXISTS (SELECT 1 FROM cdp_split_grants g WHERE g.consent_id = c.consent_id)
        ORDER BY c.effective_at DESC FETCH FIRST 1 ROW WITH TIES
      ) latest ORDER BY consent_id LIMIT 1
    ) l ON true
    WHERE e.workspace_id = ${workspaceId}::uuid AND e.profile_id = ${profileId}::uuid AND e.channel IN ('email','sms')`);
  return rows.rows;
}

function localBlock(endpoint: Endpoint) {
  const { channel, address, active, consent, evidence } = endpoint;
  if (endpoint.suppressed || consent === "suppressed") return "suppressed";
  if (!active || !(channel === "email"
    ? address.endsWith(".test") && z.email().max(320).safeParse(address).success
    : /^\+1[2-9]\d\d55501\d\d$/.test(address))) return "invalid_endpoint";
  if (endpoint.conflict) return "conflicting_consent";
  if (consent === "pending_double_opt_in") return "pending_double_opt_in";
  if (endpoint.source === COOKIE_CONSENT_SOURCE || (consent !== "subscribed" && consent !== "unsubscribed")) return "no_consent";
  if (channel === "sms" && consent === "subscribed" && !TcpaEvidenceSchema.safeParse(evidence?.tcpa).success) {
    return "sms_proof_required";
  }
}

function submitted(accepted: boolean): Decision {
  return accepted ? { state: "pending", action: null, reason: "job_pending" }
    : { state: "uncertain", action: null, reason: "job_uncertain" };
}

function decision(endpoint: Endpoint, provider: Provider): Decision {
  const { consent, job } = endpoint;
  if (provider === "suppressed") return { state: "blocked", action: null, reason: "suppressed" };
  if (job && (provider === "unknown" || provider === "never_subscribed"
    || (job.action === "unsubscribe" && provider === "subscribed"))) {
    return submitted(job.accepted);
  }
  if (consent === provider) return { state: "matched", action: null, reason: null };
  if (provider === "unsubscribed") return { state: "blocked", action: null, reason: "provider_unsubscribed" };
  if (provider === "unknown") return { state: "blocked", action: null, reason: "provider_unavailable" };
  if (consent === "unsubscribed" && provider === "never_subscribed") {
    return { state: "matched", action: null, reason: null };
  }
  return { state: "ready", action: consent === "subscribed" ? "subscribe" : "unsubscribe", reason: null };
}

type Observation = { endpoint: Endpoint; remote: Awaited<ReturnType<Receiver["lookup"]>> };

async function review(target: Target, rows: Endpoint[], channel: Channel, receiver: Receiver, previous?: Observation) {
  const matching = rows.filter(row => row.channel === channel);
  const endpoint = matching[0];
  const block = !endpoint ? "missing_endpoint" : matching.length > 1 ? "ambiguous_endpoint" : localBlock(endpoint);
  const prior = previous && canonicalJson(previous.endpoint) === canonicalJson(endpoint) ? previous.remote : undefined;
  const remote = endpoint && !block ? prior ?? await receiver.lookup(channel, endpoint.address) : { status: "unknown" } as const;
  const verdict: Decision = endpoint && !block ? decision(endpoint, remote.status)
    : { state: "blocked", action: null, reason: block ?? "missing_endpoint" };
  const revision = sha256Hex(canonicalJson([target, channel, endpoint, remote]));
  const consent = !endpoint || endpoint.conflict || matching.length > 1 || endpoint.source === COOKIE_CONSENT_SOURCE
    ? "unknown" : endpoint.consent;
  return { endpoint, remote, view: { channel, consent, provider: remote.status, revision, ...verdict } };
}

// Commit a claim before issuing HTTP. A crash, timed-out request or lost reply must never repeat a grant.
async function claim(deps: Deps, target: Target, endpoint: Endpoint, input: z.infer<typeof confirmation>) {
  const { workspaceId, profileId } = target;
  return inTransaction(deps, async tx => {
    if (!await subscriptionTestReceiver(tx, workspaceId, true)) return false;
    await acquireErasureLocks(tx.db, [profileLockKey(workspaceId, profileId)]);
    const current = (await endpoints(tx, target))?.filter(row => row.channel === input.channel);
    if (current?.length !== 1 || canonicalJson(current[0]) !== canonicalJson(endpoint)) return false;
    await tx.db.execute(sql`
      INSERT INTO cdp_klaviyo_test_jobs (workspace_id, endpoint_id, revision, action)
      VALUES (${workspaceId}::uuid, ${endpoint.endpoint_id}::uuid, ${input.revision}, ${input.action})
      ON CONFLICT (workspace_id, endpoint_id) DO UPDATE
      SET revision = excluded.revision, action = excluded.action, accepted = false`);
    return true;
  });
}

export function mountKlaviyoSubscriptionTest(
  admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
  principals: WeakMap<Request, ConnectionsAdminPrincipal>,
) {
  const path = "/workspaces/:ws/cdp/profiles/:profileId/klaviyo-subscriptions";
  const handle = async (c: Context) => {
    c.header("cache-control", "no-store");
    const workspace = await workspaceOf(c.req.param("ws")!);
    const profileId = z.uuid().safeParse(c.req.param("profileId"));
    const receiver = workspace && await subscriptionTestReceiver(deps, workspace.id);
    if (!workspace || !receiver || !profileId.success) return c.json({ error: "not_found" }, 404);
    const writing = c.req.method === "POST";
    const actor = principals.get(c.req.raw);
    if (writing && (actor?.authSource !== "console_oidc" || actor.actorKind !== "person" || !actor.actor.trim() ||
      actor.localRole !== "operator" || (actor.orgRole !== "admin" && actor.orgRole !== "owner"))) {
      return c.json({ error: "forbidden" }, 403);
    }
    const target = { workspaceId: workspace.id, profileId: profileId.data.toLowerCase() };
    const input = writing ? confirmation.safeParse(await c.req.json().catch(() => null)) : null;
    if (input && !input.success) return c.json({ error: "invalid_body" }, 400);
    const rows = await endpoints(deps, target);
    if (!rows) return c.json({ error: "not_found" }, 404);
    const response = async (current: Endpoint[], previous?: Observation) => {
      const results = await Promise.all(channels.map(channel => review(target, current, channel, receiver, previous)));
      return c.json({ test_mode: true, channels: results.map(result => result.view) });
    };
    if (!input) return response(rows);
    const body = input.data;
    const stale = () => c.json({ error: "review_changed" }, 409);
    const { endpoint, remote, view } = await review(target, rows, body.channel, receiver);
    if (!endpoint || view.action !== body.action || view.revision !== body.revision) return stale();
    const bridge = getRequestGovernanceBridge(c) ?? deps.actionLedgerBridge;
    const receipt = async (accepted: boolean) => {
      // Keep a 202 pending. Re-read local consent so a slow response cannot mask a newer withdrawal.
      const current = await endpoints(deps, target);
      if (!current) return c.json({ error: "not_found" }, 404);
      const job = { revision: body.revision, action: body.action, accepted };
      return response(current, { endpoint: { ...endpoint, job }, remote });
    };
    const unknown = new OutcomeUnknownError();
    return governAdminMutation(c, deps, {
      workspaceId: workspace.id, actionType: "connections.audience_sync.activate", riskTier: "medium",
      summary: "Submit a Klaviyo subscription test job",
      impactPreview: { test_mode: true, channel: body.channel, action: body.action },
      idempotencyKey: "subscription-" + body.revision,
    }, async () => {
      if (bridge && bridge.mode !== "off") {
        const rechecked = await receiver.lookup(body.channel, endpoint.address);
        if (canonicalJson(rechecked) !== canonicalJson(remote)) return stale();
      }
      if (!await claim(deps, target, endpoint, body)) return stale();
      const accepted = await receiver.submit(body.channel, endpoint.address, body.action);
      if (!accepted) throw unknown;
      await deps.db.execute(sql`
        UPDATE cdp_klaviyo_test_jobs SET accepted = true WHERE workspace_id = ${workspace.id}::uuid
        AND endpoint_id = ${endpoint.endpoint_id}::uuid AND revision = ${body.revision}`);
      return receipt(true);
    }).catch((error: unknown) => {
      if (error !== unknown) throw error;
      return receipt(false);
    });
  };
  admin.get(path, handle);
  admin.post(path, handle);
}
