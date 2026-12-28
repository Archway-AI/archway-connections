// Frequency cap storage, Admin API and journey worker deferral without PostgreSQL: a fake pg client under the real Drizzle
// session holds the few tables these paths touch. Every SQL text the code sends is recorded, so tests can also prove what was NOT queried.
// The last block runs the paths that live in other modules (profile merge, manual review approval) against PostgreSQL 18.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { after, before, describe, it } from "node:test";
import type { ChannelActionPort, FrequencyCapPolicyInput, JourneyGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Hono } from "hono";
import { HttpCampaignsChannelActionPort } from "../src/cdp/campaigns-channel-port.ts";
import {
  evaluateProfileFrequencyCap,
  mapJourneyChannelToCapChannel,
  maxPolicyLookbackSec,
  mountFrequencyCapRoutes,
} from "../src/cdp/frequency-cap-runtime.ts";
import { runJourneyWorkerCycle } from "../src/cdp/journey-worker.ts";
import type { Db } from "../src/db/client.ts";
import * as schema from "../src/db/schema.ts";
import type { Deps } from "../src/deps.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const WS = "11111111-1111-4111-8111-111111111111";
const OTHER_WS = "22222222-2222-4222-8222-222222222222";
const PROFILE = "33333333-3333-4333-8333-333333333333";
const JOURNEY = "44444444-4444-4444-8444-444444444444";
const VERSION = "55555555-5555-4555-8555-555555555555";

type SendRow = { workspace_id: string; profile_id: string; channel: string; transactional: boolean; idempotency_key: string; sent_at: string; journey_run_id: string | null; node_id: string | null };
type RunRow = { run_id: string; status: string; current_node_id: string; next_wake_at: string | null; lease_owner: string | null };
type Step = { node_id: string; outcome: string; detail: Record<string, unknown> };

/** The tables behind frequency caps and one journey run, answered by SQL text. Unknown statements return no rows. */
function fakeWorld(opts: { graph?: JourneyGraph; nodeStatuses?: Record<string, string>; now?: () => Date } = {}) {
  const sql: string[] = [];
  const policies = new Map<string, unknown>();
  const sends: SendRow[] = [];
  const runs = new Map<string, RunRow>();
  const steps: Step[] = [];
  const parked: { node: string; status: string; wakeAt: string | null }[] = [];
  const inAppMessages: string[] = [];
  const rows = (r: unknown[]) => ({ rows: r, rowCount: r.length, command: "", fields: [] });

  const answer = (text: string, p: unknown[]): unknown[] => {
    if (/INSERT INTO cdp_frequency_cap_policies/.test(text)) {
      policies.set(String(p[0]), JSON.parse(String(p[1])));
      return [];
    }
    if (/SELECT policy_json FROM cdp_frequency_cap_policies/.test(text)) {
      return policies.has(String(p[0])) ? [{ policy_json: policies.get(String(p[0])) }] : [];
    }
    if (/DELETE FROM cdp_frequency_cap_policies/.test(text)) {
      return policies.delete(String(p[0])) ? [{ workspace_id: p[0] }] : [];
    }
    if (/DELETE FROM cdp_frequency_sends/.test(text)) {
      const [workspace_id, idempotency_key] = p as [string, string];
      const idx = sends.findIndex((s) => s.workspace_id === workspace_id && s.idempotency_key === idempotency_key);
      if (idx >= 0) sends.splice(idx, 1);
      return [];
    }
    if (/INSERT INTO cdp_frequency_sends/.test(text)) {
      const [workspace_id, profile_id, channel, transactional, journey_run_id, node_id, idempotency_key, sent_at] = p as [string, string, string, boolean, string | null, string | null, string, string];
      if (!sends.some((s) => s.workspace_id === workspace_id && s.idempotency_key === idempotency_key)) {
        sends.push({ workspace_id, profile_id, channel, transactional, journey_run_id, node_id, idempotency_key, sent_at });
        return [{ inserted: 1 }];
      }
      return [];
    }
    if (/FROM cdp_frequency_sends/.test(text)) {
      const hasExclude = text.includes("idempotency_key <>");
      const ws = String(p[0]);
      const profile = String(p[1]);
      const since = String(p[2]);
      const excludeKey = hasExclude ? String(p[3]) : undefined;
      const limit = Number(hasExclude ? p[4] : p[3]);
      return sends
        .filter((s) => s.workspace_id === ws && s.profile_id === profile && Date.parse(s.sent_at) >= Date.parse(since) && (!excludeKey || s.idempotency_key !== excludeKey))
        .sort((a, b) => Date.parse(b.sent_at) - Date.parse(a.sent_at))
        .slice(0, limit)
        .map((s) => ({ channel: s.channel, transactional: s.transactional, sent_at: new Date(s.sent_at) }));
    }
    if (/WITH due AS/.test(text)) {
      const now = Date.parse(String(p[0]));
      return [...runs.values()]
        .filter((r) => r.status === "waiting_time" && r.next_wake_at !== null && Date.parse(r.next_wake_at) <= now)
        .map((r) => {
          Object.assign(r, { status: "running", lease_owner: String(p[2]) });
          return {
            workspace_id: WS, run_id: r.run_id, journey_id: JOURNEY, journey_version_id: VERSION, profile_id: PROFILE,
            current_node_id: r.current_node_id, context_vars: {}, trigger_payload: {}, correlation_key: null, timeout_at: null,
          };
        });
    }
    if (/FROM journey_versions/.test(text)) return opts.graph ? [{ version_id: VERSION, graph_json: opts.graph }] : [];
    if (/FROM journey_node_status/.test(text)) {
      return Object.entries(opts.nodeStatuses ?? {}).map(([node_id, status]) => ({ journey_id: JOURNEY, node_id, status }));
    }
    if (/AS owns_lease/.test(text)) {
      return [{ tombstoned: false, suppressed: false, owns_lease: [...runs.values()].some((r) => r.status === "running") }];
    }
    if (/SELECT profile_id, attributes, traits_cache, suppressed_at FROM cdp_profiles/.test(text)) {
      return [{ profile_id: PROFILE, attributes: {}, traits_cache: {}, suppressed_at: null }];
    }
    if (/UPDATE journey_runs\s+SET current_node_id = \$4/.test(text)) {
      const run = runs.get(String(p[1]));
      if (!run || run.status !== "running" || run.lease_owner !== p[2]) return [];
      Object.assign(run, { current_node_id: String(p[3]), status: String(p[4]), next_wake_at: (p[5] as string | null) ?? null, lease_owner: null });
      parked.push({ node: String(p[3]), status: String(p[4]), wakeAt: (p[5] as string | null) ?? null });
      return [{ run_id: run.run_id }];
    }
    if (/status = 'awaiting_review'/.test(text)) {
      const run = [...runs.values()].find((r) => r.status === "running");
      if (!run) return [];
      Object.assign(run, { status: "awaiting_review", lease_owner: null });
      return [{ run_id: run.run_id }];
    }
    if (/INSERT INTO in_app_messages/.test(text)) {
      inAppMessages.push(String(p[1]));
      return [];
    }
    if (/INSERT INTO journey_run_steps/.test(text)) {
      const [, , nodeIds, outcomes, details] = p as [unknown, unknown, string[], string[], string[]];
      nodeIds.forEach((node_id, i) => steps.push({ node_id, outcome: outcomes[i]!, detail: JSON.parse(details[i]!) }));
      return [];
    }
    if (/WITH input_rows AS/.test(text)) {
      const [, runIds, , , statuses] = p as [string[], string[], string[], string[], string[]];
      return runIds.flatMap((runId, i) => {
        const run = runs.get(runId);
        if (!run || run.status !== "running") return [];
        run.status = statuses[i]!;
        return [{ workspace_id: WS, run_id: runId, status: run.status }];
      });
    }
    return [];
  };

  const client = {
    getTransactionStatus: () => "I",
    readyForQuery: true,
    activeQuery: null,
    queryQueue: [],
    query: async (config: string | { text: string }, params: unknown[] = []) => {
      const text = typeof config === "string" ? config : config.text;
      sql.push(text);
      return rows(answer(text, params));
    },
  };
  const db = drizzle({ client: client as never, schema }) as unknown as Db;
  const deps = { db, cdpEnabled: true, now: opts.now ?? (() => new Date()), adapters: {}, secretKey: "", fetch } as unknown as Deps;
  const addRun = (over: Partial<RunRow> = {}) => {
    const run: RunRow = { run_id: randomUUID(), status: "waiting_time", current_node_id: "n_entry", next_wake_at: "2000-01-01T00:00:00.000Z", lease_owner: null, ...over };
    runs.set(run.run_id, run);
    return run;
  };
  const addSend = (channel: string, sentAt: string, over: Partial<SendRow> = {}) =>
    sends.push({ workspace_id: WS, profile_id: PROFILE, channel, transactional: false, idempotency_key: randomUUID(), sent_at: sentAt, journey_run_id: null, node_id: null, ...over });
  return { db, deps, sql, policies, sends, runs, steps, parked, inAppMessages, addRun, addSend };
}

const policy = (over: Partial<FrequencyCapPolicyInput> = {}): FrequencyCapPolicyInput => ({ workspaceId: WS, rules: [], ...over });

describe("frequency cap helpers", () => {
  it("maps journey channels to cap channels, and nothing else", () => {
    assert.deepEqual(
      ["email", "sms", "push", "in_app_feed", "in_app_modal", "webhook", "", "__proto__", "constructor"].map(mapJourneyChannelToCapChannel),
      ["email", "sms", "push", "in_app", "in_app", null, null, null, null],
    );
  });

  it("looks back as far as the longest rule window or cooldown", () => {
    assert.equal(maxPolicyLookbackSec({ workspaceId: WS, rules: [] }), 0);
    assert.equal(maxPolicyLookbackSec({ workspaceId: WS, rules: [], quietHours: { startHour: 22, endHour: 8, timezone: "UTC" } }), 0);
    assert.equal(maxPolicyLookbackSec({
      workspaceId: WS,
      rules: [
        { id: "day", scope: "email", maxSends: 1, windowSec: 86_400, allowTransactionalOverride: false },
        { id: "hour", scope: "all_channels", maxSends: 3, windowSec: 3_600, allowTransactionalOverride: false },
      ],
      cooldownSec: { sms: 172_800, push: 60 },
    }), 172_800);
  });
});

describe("evaluateProfileFrequencyCap", () => {
  const at = new Date("2026-06-01T12:00:00.000Z");

  it("allows everything and reads no history when the workspace has no policy", async () => {
    const w = fakeWorld();
    w.addSend("email", "2026-06-01T11:59:00.000Z");
    const result = await evaluateProfileFrequencyCap(w.db, { workspaceId: WS, profileId: PROFILE, channel: "email", at });
    assert.deepEqual(result, { verdict: { allowed: true }, policyApplied: false, priorSendCount: 0 });
    assert.ok(!w.sql.some((s) => s.includes("cdp_frequency_sends")), "no ledger query without a policy");
  });

  it("reads only the ledger window the policy can see, newest first", async () => {
    const w = fakeWorld();
    w.policies.set(WS, policy({ rules: [{ id: "email_day", scope: "email", maxSends: 2, windowSec: 86_400 }] }));
    w.addSend("email", "2026-05-30T12:00:00.000Z");
    w.addSend("email", "2026-06-01T08:00:00.000Z");
    const one = await evaluateProfileFrequencyCap(w.db, { workspaceId: WS, profileId: PROFILE, channel: "email", at });
    assert.deepEqual([one.verdict.allowed, one.policyApplied, one.priorSendCount], [true, true, 1]);
    w.addSend("email", "2026-06-01T09:00:00.000Z");
    const two = await evaluateProfileFrequencyCap(w.db, { workspaceId: WS, profileId: PROFILE, channel: "email", at });
    assert.deepEqual(two.verdict, { allowed: false, reason: "channel_cap", retryAfterSec: 72_001, matchedRuleId: "email_day" });
  });

  it("lets a transactional send through a rule that allows the override, and through quiet hours", async () => {
    const w = fakeWorld();
    w.policies.set(WS, policy({
      rules: [
        { id: "email_day", scope: "email", maxSends: 1, windowSec: 86_400, allowTransactionalOverride: true },
        { id: "hard_cap", scope: "all_channels", maxSends: 5, windowSec: 86_400 },
      ],
      quietHours: { startHour: 9, endHour: 17, timezone: "UTC" },
    }));
    w.addSend("email", "2026-06-01T08:00:00.000Z");
    const marketing = await evaluateProfileFrequencyCap(w.db, { workspaceId: WS, profileId: PROFILE, channel: "email", at });
    assert.equal(marketing.verdict.allowed, false);
    const receipt = await evaluateProfileFrequencyCap(w.db, { workspaceId: WS, profileId: PROFILE, channel: "email", at, transactional: true });
    assert.deepEqual(receipt.verdict, { allowed: true });
    // A rule without the override still counts a transactional send against its cap.
    for (let i = 0; i < 4; i++) w.addSend("sms", `2026-06-01T0${i}:00:00.000Z`, { transactional: true });
    const capped = await evaluateProfileFrequencyCap(w.db, { workspaceId: WS, profileId: PROFILE, channel: "email", at, transactional: true });
    assert.deepEqual([capped.verdict.allowed, !capped.verdict.allowed && capped.verdict.matchedRuleId], [false, "hard_cap"]);
  });

  it("refuses a stored policy that no longer parses or belongs to another workspace", async () => {
    const w = fakeWorld();
    w.policies.set(WS, { ...policy(), workspaceId: OTHER_WS });
    await assert.rejects(evaluateProfileFrequencyCap(w.db, { workspaceId: WS, profileId: PROFILE, channel: "email", at }), /invalid/);
    w.policies.set(WS, { ...policy(), quietHours: { startHour: 1, endHour: 2, timezone: "Mars/Olympus" } });
    await assert.rejects(evaluateProfileFrequencyCap(w.db, { workspaceId: WS, profileId: PROFILE, channel: "email", at }), /invalid/);
  });
});

describe("frequency cap Admin API", () => {
  function setup() {
    const w = fakeWorld({ now: () => new Date("2026-06-01T12:00:00.000Z") });
    const admin = new Hono();
    mountFrequencyCapRoutes(admin, w.deps, async (ref) => (ref === WS || ref === "acme" ? { id: WS } : undefined));
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await admin.request(path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: res.status, json: await res.json() as Record<string, unknown> };
    };
    return { w, call };
  }
  const base = "/workspaces/acme/cdp/frequency-caps";
  const rules = [{ id: "email_day", scope: "email", maxSends: 1, windowSec: 86_400 }];

  it("stores, reads and deletes the workspace policy, always under the workspace's own id", async () => {
    const { w, call } = setup();
    assert.deepEqual(await call("GET", base), { status: 200, json: { policy: null } });
    const put = await call("PUT", base, { rules, cooldownSec: { sms: 3600 } });
    assert.equal(put.status, 200);
    const stored = { workspaceId: WS, rules: [{ ...rules[0], allowTransactionalOverride: false }], cooldownSec: { sms: 3600 } };
    assert.deepEqual(put.json, { policy: stored });
    assert.deepEqual(w.policies.get(WS), stored);
    assert.deepEqual(await call("GET", base), { status: 200, json: { policy: stored } });
    assert.deepEqual(await call("DELETE", base), { status: 200, json: { deleted: true } });
    assert.deepEqual(await call("DELETE", base), { status: 200, json: { deleted: false } });
    assert.deepEqual(await call("GET", base), { status: 200, json: { policy: null } });
    assert.equal((await call("GET", "/workspaces/nope/cdp/frequency-caps")).status, 404);
  });

  it("rejects an invalid timezone, a bad rule and another workspace's id with 400 and stores nothing", async () => {
    const { w, call } = setup();
    const bad = [
      { rules: [], quietHours: { startHour: 22, endHour: 8, timezone: "Not/AZone" } },
      { rules: [], quietHours: { startHour: 8, endHour: 8, timezone: "UTC" } },
      { rules: [{ id: "x", scope: "fax", maxSends: 1, windowSec: 60 }] },
      { rules: [{ id: "x", scope: "email", maxSends: 0, windowSec: 60 }] },
      { rules: [{ ...rules[0] }, { ...rules[0] }] },
      { rules, surprise: true },
      { rules, workspaceId: OTHER_WS },
      "not an object",
    ];
    for (const body of bad) {
      const res = await call("PUT", base, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.json.error, "invalid_policy");
      assert.equal(typeof res.json.detail, "string");
    }
    assert.equal(w.policies.size, 0);
  });

  it("evaluates a dry run from supplied sends or the stored ledger and writes no rows", async () => {
    const { w, call } = setup();
    await call("PUT", base, { rules });
    const afterPut = w.sql.length;
    const supplied = await call("POST", `${base}/evaluate`, { channel: "email", prior_sends: [{ channel: "email", sent_at: "2026-06-01T11:00:00Z" }] });
    assert.deepEqual(supplied, {
      status: 200,
      json: {
        verdict: { allowed: false, reason: "channel_cap", retryAfterSec: 82_801, matchedRuleId: "email_day" },
        policy_applied: true, prior_send_count: 1, at: "2026-06-01T12:00:00.000Z",
      },
    });
    const fromLedger = await call("POST", `${base}/evaluate`, { profile_id: PROFILE, channel: "email", at: "2026-06-01T12:00:00Z" });
    assert.deepEqual([fromLedger.status, fromLedger.json.verdict, fromLedger.json.prior_send_count], [200, { allowed: true }, 0]);
    const receipt = await call("POST", `${base}/evaluate`, { channel: "email", transactional: true, prior_sends: [{ channel: "email", sent_at: "2026-06-01T11:00:00Z" }] });
    assert.equal((receipt.json.verdict as { allowed: boolean }).allowed, false, "the rule has no transactional override");
    assert.equal((await call("POST", `${base}/evaluate`, { channel: "email" })).status, 400);
    assert.equal((await call("POST", `${base}/evaluate`, { channel: "fax", profile_id: PROFILE })).status, 400);
    assert.equal((await call("POST", `${base}/evaluate`, { channel: "email", profile_id: "nope" })).status, 400);
    assert.ok(w.sql.slice(afterPut).every((s) => /^\s*SELECT /.test(s)), "a dry run only reads");
    assert.equal(w.sends.length, 0);
  });
});

describe("journey worker send_message under frequency caps", () => {
  const graphFor = (channel: "email" | "sms" | "push" | "in_app_feed" | "in_app_modal"): JourneyGraph => ({
    journeyId: JOURNEY,
    versionId: VERSION,
    versionNum: 1,
    entryNodeId: "n_entry",
    exitRules: [],
    nodes: [
      { id: "n_entry", type: "entry", triggerKind: "event", eventName: "cart_updated", next: "n_send" },
      { id: "n_send", type: "send_message", channel, templateVersionId: "tmpl_1", next: null },
    ],
  });

  function setup(opts: { at: string; channel?: Parameters<typeof graphFor>[0]; nodeStatus?: string; send?: ChannelActionPort["send"]; policy?: FrequencyCapPolicyInput }) {
    const w = fakeWorld({ graph: graphFor(opts.channel ?? "email"), nodeStatuses: { n_send: opts.nodeStatus ?? "live" }, now: () => new Date(opts.at) });
    if (opts.policy) w.policies.set(WS, opts.policy);
    const run = w.addRun();
    const calls: { channel: string; idempotencyKey: string }[] = [];
    const channelPort: ChannelActionPort = {
      send: async (req) => {
        calls.push({ channel: req.channel, idempotencyKey: req.idempotencyKey });
        return opts.send ? opts.send(req) : { sendId: "snd_1", status: "sent" };
      },
      retract: async () => {},
    };
    const cycle = () => runJourneyWorkerCycle(w.deps, { workerId: "freqcap-test", channelPort });
    return { w, run, calls, cycle, key: `journey:${JOURNEY}:run:${run.run_id}:node:n_send` };
  }

  it("sends as before and touches no frequency cap table beyond the policy read when the workspace has no policy", async () => {
    const t = setup({ at: "2026-06-01T12:00:00.000Z" });
    t.w.addSend("email", "2026-06-01T11:59:00.000Z");
    const summary = await t.cycle();
    assert.deepEqual([summary.claimed, summary.completed, summary.deferred, summary.messagesSent], [1, 1, 0, 1]);
    assert.equal(t.calls.length, 1);
    assert.deepEqual(t.w.steps.map((s) => s.outcome), ["advanced", "sent"]);
    assert.equal(t.w.sql.filter((s) => s.includes("cdp_frequency_cap_policies")).length, 1, "one policy read per workspace per cycle");
    assert.ok(!t.w.sql.some((s) => s.includes("cdp_frequency_sends")), "no ledger read or write without a policy");
    assert.equal(t.w.sends.length, 1);
  });

  it("records a sent message once under its idempotency key, so the next send in the window defers", async () => {
    const t = setup({ at: "2026-06-01T12:00:00.000Z", policy: policy({ rules: [{ id: "email_day", scope: "email", maxSends: 1, windowSec: 86_400 }] }) });
    const summary = await t.cycle();
    assert.deepEqual([summary.completed, summary.messagesSent], [1, 1]);
    assert.deepEqual(t.w.sends.map((s) => [s.channel, s.idempotency_key, s.sent_at, s.journey_run_id, s.node_id, s.transactional]), [
      ["email", t.key, "2026-06-01T12:00:00.000Z", t.run.run_id, "n_send", false],
    ]);
    const second = t.w.addRun();
    const next = await t.cycle();
    assert.deepEqual([next.deferred, next.messagesSent], [1, 0]);
    assert.equal(t.calls.length, 1, "the second run was not sent");
    assert.equal(t.w.runs.get(second.run_id)!.status, "waiting_time");
    assert.equal(t.w.sends.length, 1);
  });

  const deferrals: { name: string; at: string; channel?: Parameters<typeof graphFor>[0]; policy: FrequencyCapPolicyInput; history: [string, string][]; expect: Record<string, unknown> }[] = [
    {
      name: "channel cap",
      at: "2026-06-01T12:00:00.000Z",
      policy: policy({ rules: [{ id: "email_day", scope: "email", maxSends: 2, windowSec: 86_400 }] }),
      history: [["email", "2026-06-01T06:00:00.000Z"], ["email", "2026-06-01T10:00:00.000Z"], ["sms", "2026-06-01T11:00:00.000Z"]],
      expect: { reason: "channel_cap", retry_after_sec: 64_801, matched_rule_id: "email_day", wake_at: "2026-06-02T06:00:01.000Z" },
    },
    {
      name: "global cap across channels",
      at: "2026-06-01T12:00:00.000Z",
      channel: "in_app_modal",
      policy: policy({ rules: [{ id: "all_day", scope: "all_channels", maxSends: 3, windowSec: 86_400 }] }),
      history: [["sms", "2026-06-01T01:00:00.000Z"], ["push", "2026-06-01T02:00:00.000Z"], ["email", "2026-06-01T03:00:00.000Z"]],
      expect: { cap_channel: "in_app", reason: "global_cap", retry_after_sec: 46_801, matched_rule_id: "all_day", wake_at: "2026-06-02T01:00:01.000Z" },
    },
    {
      name: "cooldown",
      at: "2026-06-01T12:00:00.000Z",
      channel: "sms",
      policy: policy({ cooldownSec: { sms: 3_600 } }),
      history: [["sms", "2026-06-01T11:50:00.000Z"]],
      expect: { cap_channel: "sms", reason: "cooldown", retry_after_sec: 3_000, wake_at: "2026-06-01T12:50:00.000Z" },
    },
    {
      // 01:30 EDT on the night New York falls back to EST: quiet hours end at 08:00 EST, 7.5 hours later, not the 6.5 a wall clock shows.
      name: "quiet hours across the DST fall-back",
      at: "2026-11-01T05:30:00.000Z",
      channel: "push",
      policy: policy({ quietHours: { startHour: 21, endHour: 8, timezone: "America/New_York" } }),
      history: [],
      expect: { cap_channel: "push", reason: "quiet_hours", retry_after_sec: 27_000, wake_at: "2026-11-01T13:00:00.000Z" },
    },
  ];

  for (const c of deferrals) {
    it(`parks the run at the send node under a ${c.name}, calls no channel and records nothing`, async () => {
      const t = setup({ at: c.at, channel: c.channel, policy: c.policy });
      for (const [channel, sentAt] of c.history) t.w.addSend(channel, sentAt);
      const before = t.w.sends.length;
      const summary = await t.cycle();
      assert.deepEqual([summary.claimed, summary.deferred, summary.completed, summary.messagesSent], [1, 1, 0, 0]);
      assert.equal(t.calls.length, 0, "no message left");
      assert.deepEqual(t.w.parked, [{ node: "n_send", status: "waiting_time", wakeAt: c.expect.wake_at }]);
      const channel = c.channel ?? "email";
      assert.deepEqual(t.w.steps.find((s) => s.outcome === "frequency_cap_deferred"), {
        node_id: "n_send", outcome: "frequency_cap_deferred",
        detail: { channel, cap_channel: mapJourneyChannelToCapChannel(channel), ...c.expect },
      });
      assert.equal(t.w.sends.length, before, "a deferred send never burns the cap");
    });
  }

  it("sends once the deferral wake time passes and the cap has cleared", async () => {
    let now = "2026-06-01T12:00:00.000Z";
    const w = fakeWorld({ graph: graphFor("sms"), nodeStatuses: { n_send: "live" }, now: () => new Date(now) });
    w.policies.set(WS, policy({ cooldownSec: { sms: 3_600 } }));
    w.addSend("sms", "2026-06-01T11:50:00.000Z");
    w.addRun();
    const sent: string[] = [];
    const channelPort: ChannelActionPort = { send: async (req) => (sent.push(req.idempotencyKey), { sendId: "s", status: "sent" }), retract: async () => {} };
    assert.equal((await runJourneyWorkerCycle(w.deps, { workerId: "w", channelPort })).deferred, 1);
    now = "2026-06-01T12:49:59.000Z";
    assert.equal((await runJourneyWorkerCycle(w.deps, { workerId: "w", channelPort })).claimed, 0, "not due before the wake time");
    now = "2026-06-01T12:50:00.000Z";
    const woke = await runJourneyWorkerCycle(w.deps, { workerId: "w", channelPort });
    assert.deepEqual([woke.claimed, woke.completed, woke.messagesSent, sent.length, w.sends.length], [1, 1, 1, 1, 2]);
  });

  for (const status of ["deferred", "skipped", "suppressed", "held_for_review"] as const) {
    it(`does not count a ${status} channel result toward the cap`, async () => {
      const t = setup({
        at: "2026-06-01T12:00:00.000Z",
        policy: policy({ rules: [{ id: "email_day", scope: "email", maxSends: 5, windowSec: 86_400 }] }),
        send: async () => ({ sendId: "snd_x", status }),
      });
      await t.cycle();
      assert.equal(t.calls.length, 1);
      assert.equal(t.w.sends.length, 0);
    });
  }

  it("queues a manually reviewed in-app message without burning the cap until operator approval", async () => {
    const t = setup({ at: "2026-06-01T12:00:00.000Z", channel: "in_app_feed", nodeStatus: "manual", policy: policy({ rules: [{ id: "inapp", scope: "in_app", maxSends: 3, windowSec: 3_600 }] }) });
    const summary = await t.cycle();
    assert.deepEqual([summary.waiting, summary.messagesSent], [1, 0]);
    assert.equal(t.calls.length, 0, "a manual in-app message is queued for review, not sent through the port");
    assert.equal(t.w.inAppMessages.length, 1);
    assert.equal(t.w.sends.length, 0, "awaiting_review does not burn cap quota before operator approval");
  });

  it("holds a manual in-app message under the cap instead of queueing it", async () => {
    const t = setup({ at: "2026-06-01T12:00:00.000Z", channel: "in_app_feed", nodeStatus: "manual", policy: policy({ rules: [{ id: "inapp", scope: "in_app", maxSends: 1, windowSec: 3_600 }] }) });
    t.w.addSend("in_app", "2026-06-01T11:30:00.000Z");
    const summary = await t.cycle();
    assert.deepEqual([summary.deferred, summary.waiting], [1, 0]);
    assert.equal(t.w.inAppMessages.length, 0);
    assert.equal(t.w.sends.length, 1);
  });

  it("parks the run for retry without sending when the stored policy is invalid", async () => {
    const t = setup({ at: "2026-06-01T12:00:00.000Z" });
    t.w.policies.set(WS, { workspaceId: WS, rules: "nope" });
    const summary = await t.cycle();
    assert.deepEqual([summary.deferred, summary.failed, summary.messagesSent, t.calls.length], [1, 0, 0, 0]);
    assert.equal(t.w.steps.some((s) => s.outcome === "frequency_cap_policy_error"), true);
    assert.equal(t.w.parked[0]?.status, "waiting_time");
  });

  it("reserves under advisory lock before channelPort.send and releases if the send throws", async () => {
    let sawReservationDuringSend = false;
    const t = setup({
      at: "2026-06-01T12:00:00.000Z",
      policy: policy({ rules: [{ id: "email_day", scope: "email", maxSends: 1, windowSec: 86_400 }] }),
      send: async () => {
        sawReservationDuringSend = true;
        throw new Error("downstream timeout");
      },
    });
    const summary = await t.cycle();
    assert.equal(sawReservationDuringSend, true);
    assert.equal(summary.failed, 1);
    assert.ok(t.w.sql.some((s) => s.includes("pg_advisory_xact_lock")), "reservation takes a per-profile advisory lock");
    assert.equal(t.w.sends.length, 0, "failed send releases its reserved cap slot");
  });

  it("releases a dry-run send's slot, so the first live send after shadow cutover is not capped", async () => {
    const cap = policy({ rules: [{ id: "email_day", scope: "email", maxSends: 1, windowSec: 86_400 }] });
    const shadowPort = new HttpCampaignsChannelActionPort({ db: {} as never, shadowFence: { dryRunAll: true, keepClickHouse: true } });
    const t = setup({ at: "2026-06-01T12:00:00.000Z", policy: cap, send: (req) => shadowPort.send(req) });
    const shadow = await t.cycle();
    assert.deepEqual([shadow.completed, shadow.deferred, shadow.messagesSent], [1, 0, 1]);
    assert.ok(t.w.sql.some((s) => s.includes("pg_advisory_xact_lock")), "a dry run still reserves under the advisory lock");
    assert.deepEqual(t.w.steps.find((s) => s.outcome === "sent"), {
      node_id: "n_send", outcome: "sent", detail: { send_id: `dry_run:${t.key}`, channel: "email", dry_run: true },
    });
    assert.equal(t.w.sends.length, 0, "a dry-run send leaves no ledger row");

    // Cutover: the next run goes out for real under the same one-per-day cap.
    t.w.addRun();
    const live = await runJourneyWorkerCycle(t.w.deps, {
      workerId: "freqcap-test",
      channelPort: { send: async () => ({ sendId: "snd_live", status: "sent" }), retract: async () => {} },
    });
    assert.deepEqual([live.completed, live.deferred, live.messagesSent], [1, 0, 1]);
    assert.equal(t.w.sends.length, 1, "the live send records its own row");
  });

  it("treats a dry_run: send id without the flag as a dry run, but keeps a slot when dryRun is explicitly false", async () => {
    const t = setup({
      at: "2026-06-01T12:00:00.000Z",
      policy: policy({ rules: [{ id: "email_day", scope: "email", maxSends: 1, windowSec: 86_400 }] }),
      send: async (req) => ({ sendId: `dry_run:${req.idempotencyKey}`, status: "sent" }),
    });
    const summary = await t.cycle();
    assert.deepEqual([summary.completed, summary.messagesSent], [1, 1]);
    assert.equal(t.w.sends.length, 0);

    const live = setup({
      at: "2026-06-01T12:00:00.000Z",
      policy: policy({ rules: [{ id: "email_day", scope: "email", maxSends: 1, windowSec: 86_400 }] }),
      send: async () => ({ sendId: "dry_run:esp_real_msg_1", status: "sent", dryRun: false }),
    });
    const liveSummary = await live.cycle();
    assert.deepEqual([liveSummary.completed, liveSummary.messagesSent], [1, 1]);
    assert.equal(live.w.sends.length, 1, "explicit dryRun: false keeps its frequency cap slot");
  });

  it("does not count its own prior ledger row or delete a previously sent row on retry failure", async () => {
    const runId = randomUUID();
    const idempotencyKey = `journey:${JOURNEY}:run:${runId}:node:n_send`;
    const w = fakeWorld({ graph: graphFor("email"), nodeStatuses: { n_send: "live" }, now: () => new Date("2026-06-01T12:00:00.000Z") });
    w.policies.set(WS, policy({ rules: [{ id: "email_day", scope: "email", maxSends: 1, windowSec: 86_400 }] }));
    // Attempt 1 already sent and kept its ledger row, then crashed before advancing the run.
    w.addSend("email", "2026-06-01T11:59:00.000Z", { idempotency_key: idempotencyKey, journey_run_id: runId, node_id: "n_send" });
    w.addRun({ run_id: runId, current_node_id: "n_send" });
    let called = 0;
    const channelPort: ChannelActionPort = {
      send: async () => {
        called += 1;
        return { sendId: "retry_5xx", status: "deferred" };
      },
      retract: async () => {},
    };
    const summary = await runJourneyWorkerCycle(w.deps, { workerId: "w", channelPort });
    assert.equal(called, 1, "retry does not self-block against its own prior row");
    assert.equal(summary.deferred, 1);
    assert.equal(w.sends.length, 1, "retry failure must NOT delete Attempt 1's already-sent ledger row");
    assert.equal(w.sends[0]!.idempotency_key, idempotencyKey);
  });
});

// CI sets TEST_DATABASE_ADMIN_URL and always runs this block. Without it, the block runs only if the local default server answers.
const pgSkip: string | false = process.env.TEST_DATABASE_ADMIN_URL
  ? false
  : await new Promise((resolve) => {
    const socket = connect(54418, "127.0.0.1");
    socket.once("connect", () => (socket.end(), resolve(false)));
    socket.once("error", () => resolve("no PostgreSQL at 127.0.0.1:54418 and TEST_DATABASE_ADMIN_URL is unset"));
  });

describe("frequency caps on PostgreSQL 18", { skip: pgSkip }, () => {
  let t: TestApp;
  const clock = new Date("2026-06-01T12:00:00.000Z");
  const emailOnePerDay = { id: "email_day", scope: "email", maxSends: 1, windowSec: 86_400 };

  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => clock });
  });
  after(async () => {
    await t.drop();
  });

  async function cappedWorkspace(slug: string, rule: Record<string, unknown>) {
    const w = await seedWorkspace(t, { slug, scope: "analytics" });
    const put = await t.call("PUT", `/admin/v1/workspaces/${slug}/cdp/frequency-caps`, { admin: true, body: { rules: [rule] } });
    assert.equal(put.status, 200, put.text);
    return w;
  }

  async function createProfile(slug: string, customerId: string) {
    const res = await t.call("POST", `/admin/v1/workspaces/${slug}/cdp/profiles`, { admin: true, body: { customer_id: customerId } });
    assert.equal(res.status, 201, res.text);
    return String(res.json.profile_id).toLowerCase();
  }

  /** An active one-send journey that no event triggers, so only `enroll` starts it. */
  async function sendJourney(slug: string, channel: "email" | "in_app_feed", nodeStatus: "live" | "manual") {
    const journeyId = randomUUID();
    const graph: JourneyGraph = {
      journeyId,
      versionId: randomUUID(),
      versionNum: 1,
      entryNodeId: "entry",
      exitRules: [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "freqcap_never_fired", next: "send" },
        { id: "send", type: "send_message", channel, templateVersionId: randomUUID(), next: null },
      ],
    };
    const res = await t.call("POST", `/admin/v1/workspaces/${slug}/cdp/journeys`, {
      admin: true,
      body: { journey_id: journeyId, name: `freqcap ${channel} ${nodeStatus} ${journeyId.slice(0, 8)}`, status: "active", graph, node_statuses: { send: nodeStatus } },
    });
    assert.equal(res.status, 201, res.text);
    return journeyId;
  }

  async function enroll(slug: string, journeyId: string, profileId: string) {
    const res = await t.call("POST", `/admin/v1/workspaces/${slug}/cdp/journeys/${journeyId}/enroll`, { admin: true, body: { profile_id: profileId } });
    assert.equal(res.status, 201, res.text);
    return String(res.json.run_id);
  }

  async function ledger(workspaceId: string) {
    const res = await t.db.execute<{ profile_id: string; channel: string; idempotency_key: string }>(
      sql`SELECT profile_id::text, channel, idempotency_key FROM cdp_frequency_sends WHERE workspace_id = ${workspaceId}::uuid ORDER BY sent_at, idempotency_key`,
    );
    return res.rows;
  }

  function livePort() {
    const calls: string[] = [];
    const port: ChannelActionPort = {
      send: async (req) => (calls.push(req.idempotencyKey), { sendId: `snd_${calls.length}`, status: "sent" }),
      retract: async () => {},
    };
    return { calls, port };
  }

  const cycle = (channelPort: ChannelActionPort) => runJourneyWorkerCycle(t.deps, { workerId: "freqcap-pg", channelPort });

  it("reserves a single shared slot across two live journeys when the first worker's clock is ahead", async () => {
    const w = await cappedWorkspace("fc-overlap", { ...emailOnePerDay, scope: "all_channels" });
    const profileId = await createProfile(w.slug, "fc_overlap_1");
    for (const channel of ["email", "in_app_feed"] as const) {
      await enroll(w.slug, await sendJourney(w.slug, channel, "live"), profileId);
    }
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const attempts: string[] = [];
    const channelPort: ChannelActionPort = {
      send: async req => {
        attempts.push(req.idempotencyKey);
        if (attempts.length === 1) {
          started.resolve();
          await release.promise;
        }
        return { sendId: req.idempotencyKey, status: "sent" };
      },
      retract: async () => {},
    };
    // Both workers have claimed different journeys before the receiver acknowledges the first send.
    const ahead = new Date(clock.getTime() + 1000);
    const first = runJourneyWorkerCycle({ ...t.deps, now: () => ahead }, { workerId: "ahead", limit: 1, channelPort });
    try {
      await Promise.race([started.promise, first]);
      assert.equal(attempts.length, 1);
      const second = await runJourneyWorkerCycle(t.deps, { workerId: "behind", limit: 1, channelPort });
      assert.deepEqual([second.claimed, second.deferred, second.messagesSent, attempts.length], [1, 1, 0, 1]);
    } finally {
      release.resolve();
      await first;
    }
    assert.equal((await first).messagesSent, 1);
    assert.deepEqual((await ledger(w.workspaceId)).map(row => row.idempotency_key), attempts);
    const { rows } = await t.pool.query("SELECT next_wake_at FROM journey_runs WHERE workspace_id=$1 AND status='waiting_time'", [w.workspaceId]);
    assert.equal(rows.length, 1);
    assert.ok(rows[0].next_wake_at.getTime() > ahead.getTime() + 86_400_000);
  });

  it("keeps a message queued without spending a cap slot until the reviewer gives an explicit decision", async () => {
    const w = await cappedWorkspace("fc-review-decision", { ...emailOnePerDay, scope: "all_channels" });
    const profileId = await createProfile(w.slug, "fc_review_decision");
    const journey = await sendJourney(w.slug, "in_app_feed", "manual");
    const run = await enroll(w.slug, journey, profileId);
    const url = `/admin/v1/workspaces/${w.slug}/cdp/journeys/${journey}/runs/${run}/resume`;
    assert.equal((await cycle(livePort().port)).waiting, 1);

    for (const raw of ['{"action":"reject"', "", "{}", '{"decision":"reject"}', '{"action":"release"}']) {
      const response = await t.call("POST", url, { admin: true, raw });
      assert.equal(response.status, 400, raw);
      assert.equal(response.json.error, "invalid_body");
    }
    const held = await t.pool.query(
      `SELECT r.status, m.delivery_status FROM journey_runs r
       JOIN in_app_messages m ON m.workspace_id = r.workspace_id AND m.journey_run_id = r.run_id
       WHERE r.workspace_id = $1 AND r.run_id = $2`, [w.workspaceId, run],
    );
    assert.deepEqual(held.rows, [{ status: "awaiting_review", delivery_status: "queued" }]);
    assert.deepEqual(await ledger(w.workspaceId), []);

    const approved = await t.call("POST", url, { admin: true, body: { action: "approve" } });
    assert.equal(approved.status, 200);
    assert.deepEqual([approved.json.status, approved.json.released_in_app_count], ["completed", 1]);
    assert.equal((await ledger(w.workspaceId)).length, 1);
  });

  it("rechecks a shared cap at manual approval and leaves a losing message queued for later review", async () => {
    const w = await cappedWorkspace("fc-review-race", { id: "one", scope: "all_channels", maxSends: 1, windowSec: 3600 });
    const profileId = await createProfile(w.slug, "fc_review_race");
    const urls = [];
    for (let i = 0; i < 2; i++) {
      const journey = await sendJourney(w.slug, "in_app_feed", "manual");
      const run = await enroll(w.slug, journey, profileId);
      urls.push(`/admin/v1/workspaces/${w.slug}/cdp/journeys/${journey}/runs/${run}/resume`);
    }
    const live = livePort();
    assert.equal((await cycle(live.port)).waiting, 2);
    const approve = (url: string) => t.call("POST", url, { admin: true, body: { action: "approve" } });
    const approvals = await Promise.all(urls.map(approve));
    assert.deepEqual(approvals.map(r => r.status).sort(), [200, 409]);
    const loser = approvals.findIndex(r => r.status === 409);
    assert.equal(approvals[loser]!.json.error, "frequency_cap");
    assert.equal(approvals[loser]!.json.retry_after_sec, 3601);
    const statuses = async () => (await t.pool.query(
      "SELECT delivery_status FROM in_app_messages WHERE workspace_id=$1 ORDER BY delivery_status", [w.workspaceId],
    )).rows.map(row => row.delivery_status);
    assert.deepEqual(await statuses(), ["delivered", "queued"]);
    assert.equal((await ledger(w.workspaceId)).length, 1);
    const original = clock.getTime();
    try {
      clock.setTime(original + 3_601_000);
      assert.equal((await approve(urls[loser]!)).status, 200);
      assert.deepEqual(await statuses(), ["delivered", "delivered"]);
      assert.equal((await ledger(w.workspaceId)).length, 2);
    } finally {
      clock.setTime(original);
    }
  });

  it("leaves no ledger row for a CONNECTIONS_DRY_RUN_ALL send, so the first live send after cutover goes out and then caps", async () => {
    const w = await cappedWorkspace("fc-dry-run", emailOnePerDay);
    const profileId = await createProfile(w.slug, "fc_dry_1");

    await enroll(w.slug, await sendJourney(w.slug, "email", "live"), profileId);
    const shadowPort = new HttpCampaignsChannelActionPort({ db: t.deps.db, now: () => clock, shadowFence: { dryRunAll: true, keepClickHouse: true } });
    const shadow = await cycle(shadowPort);
    assert.deepEqual([shadow.completed, shadow.deferred, shadow.messagesSent], [1, 0, 1]);
    assert.deepEqual(await ledger(w.workspaceId), [], "the shadow send released its reserved slot");

    const live = livePort();
    const liveRunId = await enroll(w.slug, await sendJourney(w.slug, "email", "live"), profileId);
    const first = await cycle(live.port);
    assert.deepEqual([first.completed, first.deferred, first.messagesSent, live.calls.length], [1, 0, 1, 1]);
    assert.deepEqual((await ledger(w.workspaceId)).map((r) => [r.profile_id, r.channel, r.idempotency_key.includes(liveRunId)]), [[profileId, "email", true]]);

    await enroll(w.slug, await sendJourney(w.slug, "email", "live"), profileId);
    const second = await cycle(live.port);
    assert.deepEqual([second.deferred, second.messagesSent, live.calls.length], [1, 0, 1], "the live row still enforces the cap");
  });

  it("moves the anonymous profile's sends to the known profile on identify, so the merged profile is capped at once", async () => {
    const w = await cappedWorkspace("fc-merge", emailOnePerDay);
    const track = await t.call("POST", "/v1/track", {
      key: w.writeKey,
      body: { event_id: "fc_anon_1", event_name: "product_viewed", occurred_at: clock.toISOString(), identity: { instance_id: "cid_fc_anon_1" }, consent: { scope: "analytics" } },
    });
    assert.equal(track.status, 202, track.text);
    const listed = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles`, { admin: true });
    assert.equal(listed.json.count, 1, listed.text);
    const anonId = String(listed.json.profiles[0].profile_id).toLowerCase();

    const live = livePort();
    await enroll(w.slug, await sendJourney(w.slug, "email", "live"), anonId);
    assert.equal((await cycle(live.port)).messagesSent, 1);
    assert.deepEqual((await ledger(w.workspaceId)).map((r) => r.profile_id), [anonId]);

    const knownId = await createProfile(w.slug, "fc_known_1");
    const identify = await t.call("POST", "/v1/identify", {
      key: w.writeKey,
      body: { event_id: "fc_ident_1", occurred_at: clock.toISOString(), identity: { instance_id: "cid_fc_anon_1", user_id: "fc_known_1" }, consent: { scope: "analytics" } },
    });
    assert.equal(identify.status, 202, identify.text);
    const p360 = await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${knownId}`, { admin: true });
    assert.deepEqual(p360.json.merges.map((m: { from_profile_id: string; reason: string }) => [m.from_profile_id.toLowerCase(), m.reason]), [[anonId, "anon_to_known"]]);
    assert.deepEqual((await ledger(w.workspaceId)).map((r) => r.profile_id), [knownId], "the send moved with the merge instead of cascading away");

    await enroll(w.slug, await sendJourney(w.slug, "email", "live"), knownId);
    const merged = await cycle(live.port);
    assert.deepEqual([merged.deferred, merged.messagesSent, live.calls.length], [1, 0, 1]);
  });

  it("records a manually reviewed in-app send on approval, under the freqcap advisory lock, and caps the next in-app send", async () => {
    const w = await cappedWorkspace("fc-review", { id: "inapp_hour", scope: "in_app", maxSends: 1, windowSec: 3_600 });
    const profileId = await createProfile(w.slug, "fc_review_1");
    const journeyId = await sendJourney(w.slug, "in_app_feed", "manual");
    const runId = await enroll(w.slug, journeyId, profileId);
    const live = livePort();
    assert.equal((await cycle(live.port)).waiting, 1);
    assert.equal(live.calls.length, 0, "a manual in-app message is queued, not sent through the port");
    assert.deepEqual(await ledger(w.workspaceId), [], "awaiting review burns no cap quota");

    // Hold the per-profile freqcap lock in another session: approval must wait for it before it records.
    const holder = await t.pool.connect();
    let approving: ReturnType<typeof t.call> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`freqcap:${w.workspaceId.toLowerCase()}:${profileId}`]);
      approving = t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys/${journeyId}/runs/${runId}/resume`, { admin: true, body: { action: "approve" } });
      const early = await Promise.race([approving.then(() => "settled"), new Promise((resolve) => setTimeout(resolve, 300, "blocked"))]);
      assert.equal(early, "blocked", "approval waits on the freqcap advisory lock");
      assert.deepEqual(await ledger(w.workspaceId), []);
    } finally {
      await holder.query("COMMIT");
      holder.release();
    }
    assert.ok(approving);
    const approved = await approving;
    assert.equal(approved.status, 200, approved.text);
    assert.deepEqual([approved.json.status, approved.json.released_in_app_count], ["completed", 1]);
    assert.deepEqual((await ledger(w.workspaceId)).map((r) => [r.profile_id, r.channel, r.idempotency_key]), [
      [profileId, "in_app", `journey:${journeyId}:run:${runId}:node:send`],
    ]);

    await enroll(w.slug, await sendJourney(w.slug, "in_app_feed", "live"), profileId);
    const next = await cycle(live.port);
    assert.deepEqual([next.deferred, next.messagesSent, live.calls.length], [1, 0, 0], "the approved send caps the next in-app send");
  });
});
