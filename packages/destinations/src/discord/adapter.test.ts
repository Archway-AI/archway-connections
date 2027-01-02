import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeAdapter } from "@archwayai/connections-sdk";
import { recordingFetch } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import {
  discordAdapter,
  discordConfig,
  discordWebhookUrlProblem,
  escapeDiscordMentions,
  redactDiscordWebhookUrl,
} from "./index.ts";
import type { DiscordWebhookPayload } from "./index.ts";

const NOW = new Date("2026-12-11T17:00:00Z");
const VALID_WEBHOOK_URL = "https://discord.com/api/webhooks/123456789012345678/abcDEF_0123456789-secretWebhookTokenXYZ";
const VALID_LEGACY_HOST_URL = "https://discordapp.com/api/webhooks/123456789012345678/abcDEF_0123456789-secretWebhookTokenXYZ";

function makeEvent(over: Record<string, unknown> = {}) {
  const parsed = parseEvent({
    event_id: "evt_discord_1",
    event_name: "purchase",
    occurred_at: NOW.toISOString(),
    source: "server",
    identity: { instance_id: "iid_1", user_id: "u_1" },
    traits: { email: "private@example.com" },
    consent: { scope: "marketing" },
    properties: { order_id: "ord_42", currency: "USD", value_minor: 14950 },
    ...over,
  });
  assert.equal(parsed.ok, true);
  return parsed.event;
}

describe("discord incoming webhook destination", () => {
  it("emits a valid ActionManifest", () => {
    const manifest = describeAdapter(discordAdapter);
    assert.equal(manifest.type, "discord");
    assert.equal(manifest.category, "analytics");
    assert.deepEqual(manifest.credential_keys, ["webhook_url"]);
    assert.equal(manifest.actions.length, 1);
    assert.equal(manifest.actions[0]?.key, "post_webhook");
  });

  it("strictly validates webhook_url against discord.com and discordapp.com /api/webhooks/<id>/<token>", () => {
    assert.equal(discordWebhookUrlProblem(VALID_WEBHOOK_URL), undefined);
    assert.equal(discordWebhookUrlProblem(VALID_LEGACY_HOST_URL), undefined);
    assert.equal(
      redactDiscordWebhookUrl(VALID_WEBHOOK_URL),
      "https://discord.com/api/webhooks/123456789012345678/REDACTED",
    );

    const rejected = [
      "",
      "http://discord.com/api/webhooks/123456789012345678/abcDEF_0123456789-secretWebhookTokenXYZ",
      "https://evil.example/api/webhooks/123456789012345678/abcDEF_0123456789-secretWebhookTokenXYZ",
      "https://discord.com.evil.example/api/webhooks/123456789012345678/abcDEF_0123456789-secretWebhookTokenXYZ",
      "https://user:pass@discord.com/api/webhooks/123456789012345678/abcDEF_0123456789-secretWebhookTokenXYZ",
      "https://discord.com:8443/api/webhooks/123456789012345678/abcDEF_0123456789-secretWebhookTokenXYZ",
      "https://discord.com:443/api/webhooks/123456789012345678/abcDEF_0123456789-secretWebhookTokenXYZ",
      `${VALID_WEBHOOK_URL}?wait=true`,
      `${VALID_WEBHOOK_URL}?`,
      `${VALID_WEBHOOK_URL}#frag`,
      `${VALID_WEBHOOK_URL}#`,
      `${VALID_WEBHOOK_URL}/slack`,
      "https://discord.com/api/webhooks/123456789012345678/abcDEF_0123456789-secret/../other",
      "https://discord.com/api/webhooks/123456789012345678/abc%2fdef0123456789-secretTokenXYZ",
      "https://discord.com/api/webhooks/notdigits/abcDEF_0123456789-secretWebhookTokenXYZ",
      "https://discord.com/api/webhooks/123456789012345678/short",
    ];
    for (const url of rejected) {
      assert.ok(discordWebhookUrlProblem(url), `expected rejection for ${url}`);
    }
  });

  it("refuses invalid webhook_url before any network call and classifies it as reauth", async () => {
    const cfg = discordConfig.parse({});
    const mapped = discordAdapter.map(makeEvent(), { config: cfg, testMode: false, now: NOW });
    assert.equal(mapped.kind, "item");

    const { fetch, requests } = recordingFetch([]);
    const res = await discordAdapter.send(
      [{ eventId: "evt_discord_1", item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName }],
      {
        config: cfg,
        credentials: { webhook_url: "https://evil.example/api/webhooks/123456789012345678/abcDEF_0123456789-secretWebhookTokenXYZ" },
        testMode: false,
        fetch,
        now: NOW,
      },
    );
    assert.equal(requests.length, 0);
    assert.equal(res.outcomes[0]?.ok, false);
    if (!res.outcomes[0]?.ok) {
      assert.equal(discordAdapter.classify(res.outcomes[0].error), "reauth");
    }
  });

  it("escapes Discord mentions, sets allowed_mentions: { parse: [] }, and omits email unless includeUserEmail is true", () => {
    const escaped = escapeDiscordMentions("ping @everyone @HERE <@12345> <@!678> <@&999> <#456> <&789>");
    assert.equal(escaped.includes("@everyone"), false);
    assert.equal(escaped.includes("@HERE"), false);
    assert.equal(escaped.includes("<@"), false);
    assert.equal(escaped.includes("<#"), false);
    assert.equal(escaped.includes("<&"), false);

    const ev = makeEvent({
      event_name: "lead_created",
      properties: {
        email: "prop-private@example.com",
        customer_email: "customer-private@example.com",
        email_address: "addr-private@example.com",
        notes: "Reach out to inline-private@example.com ASAP",
        company: "@everyone & @here <@12345> <#98765> <&555>",
      },
    });

    const cfgDefault = discordConfig.parse({
      titlePrefix: "[@everyone]",
      username: "Bot <@123>",
      includeProperties: ["email", "customer_email", "email_address", "notes", "company"],
    });
    const m1 = discordAdapter.map(ev, { config: cfgDefault, testMode: false, now: NOW });
    assert.equal(m1.kind, "item");
    const payload1 = (m1.item as { payload: DiscordWebhookPayload }).payload;
    assert.deepEqual(payload1.allowed_mentions, { parse: [] });
    const serialized1 = JSON.stringify(payload1);
    assert.equal(serialized1.includes("private@example.com"), false);
    assert.equal(serialized1.includes("prop-private@example.com"), false);
    assert.equal(serialized1.includes("customer-private@example.com"), false);
    assert.equal(serialized1.includes("addr-private@example.com"), false);
    assert.equal(serialized1.includes("inline-private@example.com"), false);
    assert.equal(serialized1.includes("@everyone"), false);
    assert.equal(serialized1.includes("@here"), false);
    assert.equal(serialized1.includes("<@"), false);
    assert.equal(serialized1.includes("<#"), false);
    assert.equal(serialized1.includes("<&"), false);

    const cfgEmail = discordConfig.parse({ includeUserEmail: true, includeProperties: ["email", "customer_email", "notes"] });
    const m2 = discordAdapter.map(ev, { config: cfgEmail, testMode: false, now: NOW });
    assert.equal(m2.kind, "item");
    assert.deepEqual(m1.matchInputs, ["uid"]);
    assert.deepEqual(m2.matchInputs, ["uid", "em"]);
    assert.ok(JSON.stringify(m2.item).includes("private@example.com"));
    assert.ok(JSON.stringify(m2.item).includes("prop-private@example.com"));
    assert.ok(JSON.stringify(m2.item).includes("customer-private@example.com"));
    assert.ok(JSON.stringify(m2.item).includes("inline-private@example.com"));

    // Email-shaped identity.user_id and built-in fields (Order, Group, Reverse ETL) must also be withheld unless includeUserEmail is true.
    const emailUidEvent = {
      ...makeEvent({
        identity: { instance_id: "iid_email_uid", user_id: "uid-email@example.com" },
        traits: {},
      }),
      properties: {
        order_id: "ord_alice@example.com",
        group_id: "team@example.com",
        retl_sync: "sync_bob@example.com",
        "owner@example.com": "non-email-value",
        long_safe: `${"a".repeat(50_000)} @example.com`,
        price_note: "price@1.50",
        at_flood: "a@".repeat(2_000),
      },
    };
    const m3 = discordAdapter.map(emailUidEvent, {
      config: discordConfig.parse({ includeProperties: ["owner@example.com", "long_safe", "price_note", "at_flood"] }),
      testMode: false,
      now: NOW,
    });
    assert.equal(m3.kind, "item");
    assert.deepEqual(m3.matchInputs, []);
    const serialized3 = JSON.stringify(m3.item);
    assert.equal(serialized3.includes("uid-email@example.com"), false);
    assert.equal(serialized3.includes("alice@example.com"), false);
    assert.equal(serialized3.includes("team@example.com"), false);
    assert.equal(serialized3.includes("bob@example.com"), false);
    assert.equal(serialized3.includes("owner@example.com"), false);
    assert.equal(serialized3.includes("at_flood"), false);
    assert.ok(serialized3.includes("long_safe"));
    assert.ok(serialized3.includes("price@1.50"));

    // Internationalized domains and accented/apostrophe local parts must be filtered in both user_id and allowlisted properties when includeUserEmail is false.
    const intlAddresses = [
      "josé@example.com",
      "jose\u0301@example.com",
      "o'connor'@example.com",
      "alice@bücher.de",
      "alice@παράδειγμα.δοκιμή",
      "alice@例え.xn--p1ai",
      "ALICE@EXAMPLE.XN--P1AI",
    ];
    for (const addr of intlAddresses) {
      const intlEvent = {
        ...makeEvent({
          identity: { instance_id: "iid_intl", user_id: addr },
          traits: {},
        }),
        properties: { contact_note: `reach ${addr} here` },
      };
      const mappedIntl = discordAdapter.map(intlEvent, {
        config: discordConfig.parse({ includeProperties: ["contact_note"] }),
        testMode: false,
        now: NOW,
      });
      assert.equal(mappedIntl.kind, "item");
      assert.deepEqual(mappedIntl.matchInputs, [], `expected email-shaped user_id ${addr} omitted from matchInputs`);
      const serializedIntl = JSON.stringify(mappedIntl.item);
      assert.equal(serializedIntl.includes(addr), false, `expected ${addr} filtered from user_id and allowlisted properties`);
      assert.equal(serializedIntl.includes("contact_note"), false, `expected contact_note carrying ${addr} filtered`);
    }
    const m4 = discordAdapter.map(emailUidEvent, {
      config: discordConfig.parse({ includeUserEmail: true }),
      testMode: false,
      now: NOW,
    });
    assert.equal(m4.kind, "item");
    assert.deepEqual(m4.matchInputs, ["uid"]);
    assert.ok(JSON.stringify(m4.item).includes("uid-email@example.com"));
  });

  it("formats large safe-integer minor currency amounts exactly and ignores invalid currency/minor values", () => {
    const exactEvent = {
      ...makeEvent(),
      properties: { order_id: "ord_big", currency: "usd", value_minor: 9007199254740990 },
    };
    const exactMapped = discordAdapter.map(exactEvent, { config: discordConfig.parse({}), testMode: false, now: NOW });
    assert.equal(exactMapped.kind, "item");
    const exactFields = (exactMapped.item as { payload: DiscordWebhookPayload }).payload.embeds[0]!.fields;
    assert.equal(exactFields.find((f) => f.name === "Value")?.value, "USD 90071992547409.90");

    const invalidMoneyEvent = {
      ...makeEvent(),
      properties: { order_id: "ord_bad_money", currency: "123", value_minor: 12.5 },
    };
    const badMapped = discordAdapter.map(invalidMoneyEvent, { config: discordConfig.parse({}), testMode: false, now: NOW });
    assert.equal(badMapped.kind, "item");
    const badFields = (badMapped.item as { payload: DiscordWebhookPayload }).payload.embeds[0]!.fields;
    assert.equal(badFields.find((f) => f.name === "Value"), undefined);
  });

  it("enforces embed limits (title <= 256, field value <= 1024 UTF-16 units including emoji, max 12 fields) and marks items non-idempotent", () => {
    const props: Record<string, unknown> = {
      order_id: "ord_" + "x".repeat(1500),
      currency: "USD",
      value_minor: 9900,
    };
    const extraKeys: string[] = [];
    for (let i = 1; i <= 12; i++) {
      const k = `prop_${i}`;
      extraKeys.push(k);
      props[k] = i === 1 ? "🎉".repeat(600) : "v".repeat(1500);
    }

    const ev = makeEvent({
      event_name: "a".repeat(120),
      properties: props,
    });
    const cfg = discordConfig.parse({
      titlePrefix: "🔥".repeat(40),
      includeProperties: extraKeys,
    });
    const mapped = discordAdapter.map(ev, { config: cfg, testMode: false, now: NOW });
    assert.equal(mapped.kind, "item");
    const mappedItem = {
      eventId: ev.event_id,
      item: mapped.item,
      matchInputs: mapped.matchInputs,
      vendorEventName: mapped.vendorEventName,
    };
    assert.equal(discordAdapter.idempotent!(mappedItem), false);

    const payload = (mapped.item as { payload: DiscordWebhookPayload }).payload;
    const embed = payload.embeds[0]!;
    assert.ok(embed.title.length <= 256);
    assert.equal(embed.title.isWellFormed(), true);
    assert.ok(embed.fields.length <= 12);
    assert.ok(embed.fields.length >= 4);
    let totalChars = embed.title.length + (embed.footer?.text.length ?? 0);
    for (const f of embed.fields) {
      assert.ok(f.name.length >= 1 && f.name.length <= 256);
      assert.ok(f.value.length >= 1 && f.value.length <= 1024, `field ${f.name} exceeded 1024 UTF-16 units: ${f.value.length}`);
      assert.equal(f.value.isWellFormed(), true, `field ${f.name} split a surrogate pair`);
      totalChars += f.name.length + f.value.length;
    }
    assert.ok(totalChars <= 6000, `embed exceeded 6000 chars: ${totalChars}`);
  });

  it("supports testMode dry run without HTTP requests and never exposes the webhook token", async () => {
    const cfg = discordConfig.parse({ titlePrefix: "[VIP]" });
    const mapped = discordAdapter.map(makeEvent(), { config: cfg, testMode: true, now: NOW });
    assert.equal(mapped.kind, "item");
    const { fetch, requests } = recordingFetch([]);
    const res = await discordAdapter.send(
      [{ eventId: "evt_discord_1", item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName }],
      { config: cfg, credentials: { webhook_url: VALID_WEBHOOK_URL }, testMode: true, fetch, now: NOW },
    );
    assert.equal(res.dryRun, true);
    assert.equal(requests.length, 0);
    assert.equal(res.outcomes[0]?.ok, true);
    assert.equal(JSON.stringify(res).includes("secretWebhookTokenXYZ"), false);
    assert.equal(res.http[0]?.url, "https://discord.com/api/webhooks/123456789012345678/REDACTED");
  });

  it("delivers with ?wait=true confirmation, redacts the token from HttpRecord, and classifies 429, 401/403/404, and 400", async () => {
    const cfg = discordConfig.parse({ embedColor: 0x2f80ed });
    const mapped = discordAdapter.map(makeEvent(), { config: cfg, testMode: false, now: NOW });
    assert.equal(mapped.kind, "item");
    const item = { eventId: "evt_discord_1", item: mapped.item, matchInputs: mapped.matchInputs, vendorEventName: mapped.vendorEventName };

    // 200 OK confirmed message delivery with ?wait=true
    {
      const { fetch, requests } = recordingFetch([{ status: 200, body: { id: "1234567890123456789", content: "echoed" } }]);
      const res = await discordAdapter.send([item], {
        config: cfg,
        credentials: { webhook_url: VALID_LEGACY_HOST_URL },
        testMode: false,
        fetch,
        now: NOW,
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.url, `${VALID_LEGACY_HOST_URL}?wait=true`);
      assert.equal(res.outcomes[0]?.ok, true);
      assert.equal(res.http[0]?.url, "https://discordapp.com/api/webhooks/123456789012345678/REDACTED");
      assert.equal(JSON.stringify(res).includes("secretWebhookTokenXYZ"), false);
      assert.equal(JSON.stringify(res).includes("echoed"), false);
      const sentBody = JSON.parse(requests[0]!.bodyText) as DiscordWebhookPayload;
      assert.deepEqual(sentBody.allowed_mentions, { parse: [] });
      assert.equal(sentBody.embeds[0]?.color, 0x2f80ed);
    }

    // 204 No Content also succeeds cleanly
    {
      const { fetch, requests } = recordingFetch([{ status: 204 }]);
      const res = await discordAdapter.send([item], {
        config: cfg,
        credentials: { webhook_url: VALID_WEBHOOK_URL },
        testMode: false,
        fetch,
        now: NOW,
      });
      assert.equal(requests[0]?.url, `${VALID_WEBHOOK_URL}?wait=true`);
      assert.equal(res.outcomes[0]?.ok, true);
    }

    // 429 with Retry-After -> retry
    {
      const { fetch } = recordingFetch([
        { status: 429, headers: { "retry-after": "5" }, body: { message: "You are being rate limited.", retry_after: 5 } },
      ]);
      const res = await discordAdapter.send([item], {
        config: cfg,
        credentials: { webhook_url: VALID_WEBHOOK_URL },
        testMode: false,
        fetch,
        now: NOW,
      });
      assert.equal(res.outcomes[0]?.ok, false);
      if (!res.outcomes[0]?.ok) {
        assert.equal(res.outcomes[0].error.status, 429);
        assert.equal(res.outcomes[0].error.retryAfterMs, 5000);
        assert.equal(discordAdapter.classify(res.outcomes[0].error), "retry");
      }
    }

    // 429 with X-RateLimit-Reset-After -> retry
    {
      const { fetch } = recordingFetch([
        { status: 429, headers: { "x-ratelimit-reset-after": "1.25" }, body: { message: "rate limited" } },
      ]);
      const res = await discordAdapter.send([item], {
        config: cfg,
        credentials: { webhook_url: VALID_WEBHOOK_URL },
        testMode: false,
        fetch,
        now: NOW,
      });
      assert.equal(res.outcomes[0]?.ok, false);
      if (!res.outcomes[0]?.ok) {
        assert.equal(res.outcomes[0].error.status, 429);
        assert.equal(res.outcomes[0].error.retryAfterMs, 1250);
        assert.equal(discordAdapter.classify(res.outcomes[0].error), "retry");
      }
    }

    // 401, 403, 404 -> reauth
    for (const status of [401, 403, 404] as const) {
      const { fetch } = recordingFetch([{ status, body: { code: 10015, message: "Unknown Webhook" } }]);
      const res = await discordAdapter.send([item], {
        config: cfg,
        credentials: { webhook_url: VALID_WEBHOOK_URL },
        testMode: false,
        fetch,
        now: NOW,
      });
      assert.equal(res.outcomes[0]?.ok, false);
      if (!res.outcomes[0]?.ok) {
        assert.equal(res.outcomes[0].error.status, status);
        assert.equal(discordAdapter.classify(res.outcomes[0].error), "reauth");
      }
    }

    // 400 -> drop, and echoed response message never leaks into diagnostics
    {
      const { fetch } = recordingFetch([
        { status: 400, body: { code: 50035, message: "Invalid Form Body: private@example.com secretWebhookTokenXYZ" } },
      ]);
      const res = await discordAdapter.send([item], {
        config: cfg,
        credentials: { webhook_url: VALID_WEBHOOK_URL },
        testMode: false,
        fetch,
        now: NOW,
      });
      assert.equal(res.outcomes[0]?.ok, false);
      if (!res.outcomes[0]?.ok) {
        assert.equal(res.outcomes[0].error.status, 400);
        assert.equal(discordAdapter.classify(res.outcomes[0].error), "drop");
      }
      assert.equal(JSON.stringify(res).includes("private@example.com"), false);
      assert.equal(JSON.stringify(res).includes("secretWebhookTokenXYZ"), false);
      assert.equal(res.http[0]?.responseExcerpt, JSON.stringify({ code: 50035 }));
    }

    // Transport error -> fixed safe message preserving retry & ambiguity flags, never leaking webhook URL/token
    {
      const failingFetch: typeof fetch = async () => {
        const err = new TypeError(`fetch failed for ${VALID_WEBHOOK_URL}`);
        throw err;
      };
      const res = await discordAdapter.send([item], {
        config: cfg,
        credentials: { webhook_url: VALID_WEBHOOK_URL },
        testMode: false,
        fetch: failingFetch,
        now: NOW,
      });
      assert.equal(res.outcomes[0]?.ok, false);
      if (!res.outcomes[0]?.ok) {
        assert.equal(res.outcomes[0].error.message, "Discord webhook request failed");
        assert.equal(res.outcomes[0].error.network, true);
        assert.equal(res.outcomes[0].error.ambiguous, true);
        assert.equal(discordAdapter.classify(res.outcomes[0].error), "retry");
      }
      assert.equal(JSON.stringify(res).includes("secretWebhookTokenXYZ"), false);
    }
  });
});
