// A loopback queue with independently observable consent, pinned to the 2026-10-15 profile APIs.
// https://developers.klaviyo.com/en/reference/bulk_subscribe_profiles
// https://developers.klaviyo.com/en/reference/bulk_unsubscribe_profiles
// https://developers.klaviyo.com/en/reference/get_profiles
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";

const media = "application/vnd.api+json";
const fields = { email: "email", sms: "phone_number" };

export async function subscriptionReceiver(cleanup) {
  const people = new Map();
  const pending = [];
  const receipts = [];
  let loseNextReply = false;
  let reads = 0;
  let invalid = 0;

  function add(id, email, phone) {
    assert.ok(email.endsWith(".test") && /^\+120255501\d\d$/.test(phone));
    const subscriptions = {
      email: { marketing: { consent: "NEVER_SUBSCRIBED", can_receive_email_marketing: false, suppression: [] } },
      sms: { marketing: { consent: "NEVER_SUBSCRIBED", can_receive_sms_marketing: false } },
    };
    const row = {
      type: "profile", id, links: { self: origin + "/api/profiles/" + id },
      attributes: { email, phone_number: phone, subscriptions },
    };
    for (const value of [email, phone]) {
      assert.ok(!people.has(value));
      people.set(value, row);
    }
  }

  function lookup(url) {
    assert.equal(url.pathname, "/api/profiles");
    assert.equal(url.searchParams.get("additional-fields[profile]"), "subscriptions");
    const match = /^equals\((email|phone_number),"([^"]+)"\)$/.exec(url.searchParams.get("filter"));
    assert.ok(match);
    const row = people.get(match[2]);
    assert.ok(row && row.attributes[match[1]] === match[2]);
    reads++;
    return { data: [row], links: { self: url.href } };
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      assert.equal(url.origin, origin);
      assert.equal(req.headers.revision, "2026-10-15");
      assert.equal(req.headers.accept, media);
      assert.ok(!req.headers.authorization && !req.headers.cookie);
      if (req.method === "GET") {
        const result = lookup(url);
        res.writeHead(200, { "content-type": media }).end(JSON.stringify(result));
        return;
      }

      assert.equal(req.method, "POST");
      assert.equal(req.headers["content-type"], media);
      const match = /^\/api\/profile-subscription-bulk-(create|delete)-jobs$/.exec(url.pathname);
      assert.ok(match && !url.search);
      const consent = match[1] === "create" ? "SUBSCRIBED" : "UNSUBSCRIBED";
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const attrs = body.data.attributes.profiles.data[0].attributes;
      const channel = Object.keys(attrs.subscriptions)[0];
      assert.ok(Object.hasOwn(fields, channel));
      const field = fields[channel];
      const row = people.get(attrs[field]);
      assert.ok(row && row.attributes[field] === attrs[field]);
      const profile = { type: "profile", attributes: {
        [field]: row.attributes[field], subscriptions: { [channel]: { marketing: { consent } } },
      } };
      // Reject cross-channel, list, historical import and extra profile writes.
      assert.deepEqual(body, { data: {
        type: "profile-subscription-bulk-" + match[1] + "-job", attributes: { profiles: { data: [profile] } },
      } });
      const receipt = { channel, consent, response: loseNextReply ? "lost" : 202, applied: false };
      pending.push({ row, receipt });
      receipts.push(receipt);
      if (loseNextReply) {
        loseNextReply = false;
        res.destroy();
      } else res.writeHead(202).end();
    } catch {
      invalid++;
      res.writeHead(400).end();
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  cleanup.defer(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    origin, add, receipts,
    loseReply() { loseNextReply = true; },
    settle(channel, consent) {
      const job = pending.shift();
      assert.ok(job);
      assert.deepEqual([job.receipt.channel, job.receipt.consent], [channel, consent]);
      const marketing = job.row.attributes.subscriptions[channel].marketing;
      marketing.consent = consent;
      marketing[`can_receive_${channel}_marketing`] = consent === "SUBSCRIBED";
      job.receipt.applied = true;
    },
    async read(email) {
      const query = new URLSearchParams({ filter: `equals(email,"${email}")`, "additional-fields[profile]": "subscriptions" });
      const response = await fetch(origin + "/api/profiles?" + query, {
        headers: { revision: "2026-10-15", accept: media }, redirect: "error", signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      const { subscriptions } = (await response.json()).data[0].attributes;
      return [subscriptions.email.marketing.consent, subscriptions.sms.marketing.consent];
    },
    verify() {
      assert.ok(reads > 0);
      assert.equal(invalid, 0);
      assert.equal(pending.length, 0);
      assert.ok(receipts.every(row => row.applied));
    },
  };
}
