// The person keys that the step links are at least the person keys that ingest guards (`guardKeys` of prepareEvent), for every type of event and every consent.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import type { SourceRow } from "../src/ingest.ts";
import { guardKeysOf, prepareEvent } from "../src/ingest.ts";
import { startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
before(async () => { h = await startAttribution(); });
after(async () => { await h?.t.drop(); });

const BASE = { event_id: "guard_event_001", occurred_at: "2026-12-06T10:00:00Z" };
const WHO = { identity: { instance_id: "  iid_pad ", user_id: " uid_pad " }, traits: { email: " Guard.One@Example.test ", phone: "+1 (555) 010-1000" } };
const TYPES: Record<string, Record<string, unknown>> = {
  track: { type: "track", event_name: "page_view" }, page: { type: "page" }, screen: { type: "screen" }, identify: { type: "identify" },
  group: { type: "group", properties: { account_id: "acct_1" } },
  alias: { type: "alias", previousId: "  old_prev ", properties: { previous_id: "old_prev" } },
  aliasUuid: { type: "alias", previousId: "6F9619FF-8B86-D011-B42D-00C04FC964FF" },
  consent: { type: "consent", event_name: "consent_updated" },
  segmentUser: { type: "track", event_name: "page_view", userId: " uid_seg ", anonymousId: "anon_seg", identity: undefined },
};
const CONSENTS: [string, unknown][] = [["none", undefined], ["marketing", { scope: "marketing" }], ["analytics", { scope: "analytics" }], ["denied", { scope: "denied" }], ["unknown", { scope: "unknown" }], ["gpc", { scope: "marketing", gpc: true }]];

describe("the keys of the step contain every key that ingest guards", () => {
  for (const [typeName, shape] of Object.entries(TYPES)) {
    for (const [consentName, consent] of CONSENTS) {
      it(`${typeName} with consent ${consentName}`, () => {
        const raw = { ...BASE, ...WHO, ...shape, ...(consent ? { consent } : {}) };
        const parsed = parseEvent(raw, { source: "web" });
        assert.ok(parsed.ok, JSON.stringify(parsed));
        const source = { workspaceId: h.w.workspaceId } as unknown as SourceRow;
        for (const stated of [true, false]) {
          const guarded: string[] = prepareEvent(h.t.deps, source, parsed.event, stated, raw).guardKeys;
          const mine: Set<string> = new Set<string>(guardKeysOf(parsed.event, raw));
          const missing: string[] = guarded.filter((k: string) => !mine.has(k));
          assert.deepEqual(missing, [], `keys that ingest guards and the step does not link (stated ${stated})`);
        }
      });
    }
  }
});
