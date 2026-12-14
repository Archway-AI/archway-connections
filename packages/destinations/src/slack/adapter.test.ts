import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { describeAdapter } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import { escapeSlackMrkdwn, slackAdapter, slackConfig } from "./index.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/slack", import.meta.url));
const NOW = new Date("2026-12-11T17:00:00Z");

describe("slack contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) {
    it(`${file}: ${c.name}`, () => runContractCase(slackAdapter, c));
  }
});

describe("slack declarative action destination", () => {
  it("exposes ActionManifest with dynamicFields.channel and resolves live Slack channels cleanly", async () => {
    const manifest = describeAdapter(slackAdapter);
    assert.equal(manifest.type, "slack");
    assert.equal(manifest.actions.length, 1);
    assert.equal(manifest.actions[0]?.key, "post_message");
    assert.deepEqual(manifest.actions[0]?.dynamic_fields, ["channel"]);

    const { fetch, requests } = recordingFetch([
      {
        status: 200,
        body: {
          ok: true,
          channels: [
            { id: "C01GROWTH", name: "growth-alerts", topic: { value: "VIP & Reverse ETL notifications" } },
          ],
          response_metadata: { next_cursor: "cursor_page_2" },
        },
      },
      {
        status: 200,
        body: {
          ok: true,
          channels: [],
          response_metadata: { next_cursor: "cursor_page_3" },
        },
      },
      {
        status: 200,
        body: {
          ok: true,
          channels: [
            { id: "C02OPS", name: "ops", topic: { value: "" } },
          ],
          response_metadata: { next_cursor: "" },
        },
      },
    ]);
    const choices = await slackAdapter.resolveDynamicField!("post_message", "channel", {
      config: slackConfig.parse({ channel: "C01GROWTH" }),
      credentials: { bot_token: "xoxb-secret-token" },
      fetch,
    });
    assert.equal(requests.length, 3);
    assert.equal(requests[0]?.headers.authorization, "Bearer xoxb-secret-token");
    assert.ok(requests[1]?.url.includes("cursor=cursor_page_2"));
    assert.ok(requests[2]?.url.includes("cursor=cursor_page_3"));
    assert.deepEqual(choices, [
      { label: "#growth-alerts", value: "C01GROWTH", description: "VIP & Reverse ETL notifications" },
      { label: "#ops", value: "C02OPS" },
    ]);
  });

  it("escapes Slack mrkdwn broadcasts (<!channel>, links) and omits raw email unless includeUserEmail is true", () => {
    assert.equal(escapeSlackMrkdwn("hi <!channel> <https://evil.test|click> & co"), "hi &lt;!channel&gt; &lt;https://evil.test|click&gt; &amp; co");

    const parsed = parseEvent({
      event_id: "evt_mrkdwn_1",
      event_name: "lead_created",
      occurred_at: NOW.toISOString(),
      source: "server",
      identity: { user_id: "u_1" },
      traits: { email: "private@example.com" },
      consent: { scope: "analytics" },
      properties: { company: "<!here> & Co" },
    });
    assert.equal(parsed.ok, true);

    const cfgDefault = slackConfig.parse({ channel: "C01GROWTH", includeProperties: ["company"] });
    const m1 = slackAdapter.map(parsed.event, { config: cfgDefault, testMode: false, now: NOW });
    assert.equal(m1.kind, "item");
    const serialized = JSON.stringify(m1.item);
    assert.equal(serialized.includes("private@example.com"), false);
    assert.equal(serialized.includes("<!here>"), false);
    assert.ok(serialized.includes("&lt;!here&gt; &amp; Co"));

    const cfgWithEmail = slackConfig.parse({ channel: "C01GROWTH", includeUserEmail: true });
    const m2 = slackAdapter.map(parsed.event, { config: cfgWithEmail, testMode: false, now: NOW });
    assert.equal(m2.kind, "item");
    assert.ok(JSON.stringify(m2.item).includes("private@example.com"));
  });

  it("testMode performs a dry run with zero HTTP requests and never exposes bot_token", async () => {
    const parsed = parseEvent({
      event_id: "evt_slack_dry_1",
      event_name: "purchase",
      occurred_at: NOW.toISOString(),
      source: "server",
      identity: { user_id: "u_1" },
      consent: { scope: "marketing" },
      properties: { order_id: "ord_1", currency: "USD", value_minor: 5000 },
    });
    assert.equal(parsed.ok, true);
    const cfg = slackConfig.parse({ channel: "C01GROWTH" });
    const m = slackAdapter.map(parsed.event, { config: cfg, testMode: true, now: NOW });
    assert.equal(m.kind, "item");
    const { fetch, requests } = recordingFetch([]);
    const res = await slackAdapter.send([{ eventId: "evt_slack_dry_1", item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName }], {
      config: cfg,
      credentials: { bot_token: "xoxb-secret-never-logged" },
      testMode: true,
      fetch,
      now: NOW,
    });
    assert.equal(res.dryRun, true);
    assert.equal(requests.length, 0);
    assert.equal(JSON.stringify(res).includes("xoxb-secret-never-logged"), false);
  });

  it("bounds escaped Slack section fields to <= 2000 chars without broken entities, normalizes HTTP 200 ratelimited to 429, and marks items non-idempotent", async () => {
    const ampFlood = "&".repeat(600);
    const parsed = parseEvent({
      event_id: "evt_slack_bounds_1",
      event_name: "custom_alert",
      occurred_at: NOW.toISOString(),
      source: "server",
      identity: { user_id: "u_1" },
      consent: { scope: "analytics" },
      properties: { order_id: ampFlood, retl_sync: ampFlood, group_id: ampFlood },
    });
    assert.equal(parsed.ok, true);
    const cfg = slackConfig.parse({ channel: "C01GROWTH" });
    const mapped = slackAdapter.map(parsed.event, { config: cfg, testMode: false, now: NOW });
    assert.equal(mapped.kind, "item");

    const mappedItem = { eventId: "evt_slack_bounds_1", item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName };
    // Non-idempotent so ambiguous timeouts become maybe_delivered instead of double-posting
    assert.equal(slackAdapter.idempotent!(mappedItem), false);

    const payload = (mapped.item as { payload: { text: string; blocks: { fields?: { text: string }[] }[] } }).payload;
    assert.ok(payload.text.length <= 3000);
    const fields = payload.blocks[1]?.fields ?? [];
    assert.ok(fields.length >= 5);
    for (const f of fields) {
      assert.ok(f.text.length <= 2000, `field exceeded 2000 chars: ${f.text.length}`);
      assert.equal(/&[a-z]{0,3}…/.test(f.text), false, `truncated mid-entity: ${f.text.slice(-16)}`);
    }

    // HTTP 200 { ok: false, error: "ratelimited" } normalizes to status 429 + Retry-After
    const { fetch } = recordingFetch([
      { status: 200, headers: { "retry-after": "12" }, body: { ok: false, error: "ratelimited" } },
    ]);
    const res = await slackAdapter.send([mappedItem], {
      config: cfg,
      credentials: { bot_token: "xoxb-secret" },
      testMode: false,
      fetch,
      now: NOW,
    });
    assert.equal(res.outcomes[0]?.ok, false);
    if (!res.outcomes[0]?.ok) {
      assert.equal(res.outcomes[0].error.status, 429);
      assert.equal(res.outcomes[0].error.retryAfterMs, 12_000);
      assert.equal(slackAdapter.classify(res.outcomes[0].error), "retry");
    }
  });
});
