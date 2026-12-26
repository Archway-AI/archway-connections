import type { ConsentScope } from "./types.ts";

// Structural subset of @archwayai/pixel's ArchwayBatch. Keep the two SDKs independently installable.
type PixelConsent = { consent_scope: ConsentScope };
type PixelIdentity = { instance_id: string | null; user_id: string | null };
type PixelBatch = {
  sent_at: string;
  consent: PixelConsent;
  events: readonly { consent: PixelConsent; identity: PixelIdentity }[];
};

/** Provide collector and encode to createPixel. On a full opt-out, call withdraw after updating the CMP. */
export function createPixelCollector({ writeKey, collector = "/collect/v1/batch", fetch: send = fetch }: {
  writeKey: string;
  collector?: string;
  fetch?: typeof fetch;
}) {
  if (!writeKey.trim()) throw new TypeError("A public Pixel write key is required");
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*v1\/batch$/.test(collector)) throw new TypeError("Use a first-party /v1/batch path");
  let subject: { identity: PixelIdentity; withdrawal?: string } | undefined;

  function encode(batch: PixelBatch) {
    const current = batch.consent.consent_scope;
    if (current !== "marketing" && current !== "analytics") return null;
    // Never promote events held before a decision or replay a marketing event after a downgrade.
    const events = batch.events.filter(({ consent }) =>
      consent.consent_scope === "analytics" || (current === "marketing" && consent.consent_scope === "marketing"),
    );
    const last = events.at(-1);
    if (!last) return null;
    const { instance_id, user_id } = last.identity;
    subject = { identity: { instance_id, user_id } };
    return { writeKey, sent_at: batch.sent_at, consent: batch.consent, events };
  }

  // Pixel discards its queue on denial. Send only a revocation for an already transmitted subject.
  async function withdraw(scope: "denied" | "unknown" = "denied") {
    if (!subject) return;
    const previous = subject;
    previous.withdrawal ??= JSON.stringify({
      writeKey,
      events: [{
        type: "consent", event_name: "consent_updated", event_id: crypto.randomUUID(),
        occurred_at: new Date().toISOString(), identity: previous.identity, consent: { scope },
      }],
    });
    const response = await send(collector, {
      method: "POST", credentials: "omit", redirect: "error", keepalive: true,
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: previous.withdrawal,
    });
    if (response.status !== 202) throw new Error("Connections declined the consent update");
    const body = await response.json() as { results?: { status: string }[] };
    const status = body.results?.[0]?.status;
    if (status !== "accepted" && status !== "duplicate") throw new Error("Connections did not confirm the consent update");
    if (subject === previous) subject = undefined;
  }

  return { collector, encode, withdraw };
}
