// whatsapp is a messaging channel beside email and sms wherever the spec checks one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEvent } from "./index.ts";

const parse = (event_name: string, properties: Record<string, unknown>) =>
  parseEvent({ event_id: "evt_" + event_name, event_name, occurred_at: "2026-12-06T10:00:00Z", properties });

test("whatsapp is accepted as a messaging channel", () => {
  for (const name of ["message_sent", "message_delivered", "message_clicked", "message_bounced", "message_unsubscribed"]) {
    const ok = parse(name, { channel: "whatsapp", message_id: "m_1" });
    assert.ok(ok.ok, `${name}: ${JSON.stringify(!ok.ok && ok.issues)}`);
  }
});

test("the other channels still pass and an unknown channel still fails", () => {
  for (const channel of ["email", "sms", "push", "in_app", "feed"]) assert.ok(parse("message_sent", { channel }).ok, channel);
  assert.equal(parse("message_sent", { channel: "telegram" }).ok, false);
});
