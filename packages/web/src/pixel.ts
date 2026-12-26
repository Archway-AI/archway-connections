import type { ConsentScope, StorageLike } from "./types.ts";

// Structural subset of @archwayai/pixel's ArchwayBatch. Keep the two SDKs independently installable.
type PixelConsent = { consent_scope: ConsentScope };
type PixelIdentity = { instance_id: string | null; user_id: string | null };
type PixelBatch = {
  sent_at: string;
  consent: PixelConsent;
  events: readonly { consent: PixelConsent; identity: PixelIdentity }[];
};

type WithdrawalScope = Exclude<ConsentScope, "marketing">;
type Decision = { event_id: string; occurred_at: string; scope: WithdrawalScope };
type Subject = {
  identity: PixelIdentity;
  pending?: Decision;
};
const rank = { denied: 0, unknown: 1, analytics: 2 };

function validId(id: unknown): id is string | null {
  return id === null || (typeof id === "string" && !!id.trim() && id.length <= 128);
}

// Only reconstruct the fields needed to withdraw. Neither payloads nor routes come from storage.
function restore(raw: string | null): Subject | undefined {
  if (!raw) return;
  try {
    const { identity, pending } = JSON.parse(raw) as Subject;
    const { instance_id, user_id } = identity;
    if (!validId(instance_id) || !validId(user_id) || (!instance_id && !user_id)) return;
    const subject: Subject = { identity: { instance_id, user_id } };
    if (pending !== undefined) {
      const { event_id, occurred_at, scope } = pending;
      if (typeof event_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(event_id) ||
          typeof occurred_at !== "string" || new Date(occurred_at).toISOString() !== occurred_at ||
          typeof scope !== "string" || !Object.hasOwn(rank, scope)) return;
      subject.pending = { event_id, occurred_at, scope };
    }
    return subject;
  } catch {
    return undefined;
  }
}

/** Provide collector and encode to createPixel. Call withdraw on a CMP downgrade before resuming collection. */
export function createPixelCollector({ writeKey, collector = "/collect/v1/batch", fetch: send = fetch, withdrawalStore }: {
  writeKey: string;
  collector?: string;
  fetch?: typeof fetch;
  /** Optional first-party store for the withdrawal subject and retry ID across reloads. Defaults to memory only. */
  withdrawalStore?: StorageLike;
}) {
  if (!writeKey.trim()) throw new TypeError("A public Pixel write key is required");
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*v1\/batch$/.test(collector)) throw new TypeError("Use a first-party /v1/batch path");
  const key = "archway:withdrawal:v1:" + collector + ":" + writeKey;
  let memory: Subject | undefined;

  function currentSubject() {
    if (withdrawalStore) {
      try { memory = restore(withdrawalStore.getItem(key)); }
      catch { withdrawalStore = undefined; }
    }
    return memory;
  }

  function remember(subject: Subject | undefined) {
    memory = subject;
    try {
      if (subject) withdrawalStore?.setItem(key, JSON.stringify(subject));
      else withdrawalStore?.removeItem(key);
    } catch {
      // A failed write leaves stale storage. Keep same-page retries in memory.
      withdrawalStore = undefined;
    }
  }

  function encode(batch: PixelBatch) {
    const current = batch.consent.consent_scope;
    if (current !== "marketing" && current !== "analytics") return null;
    // Never promote events held before a decision or replay a marketing event after a downgrade.
    const events = batch.events.filter(({ consent }) =>
      consent.consent_scope === "analytics" || (current === "marketing" && consent.consent_scope === "marketing"),
    );
    if (!events.length) return null;
    const previous = currentSubject();
    if (previous?.pending) return null;
    // After a reload Pixel can report consent_changed without a user on the same device.
    // Preserve the earlier user only for suppression. Tracking keeps its original identity.
    let subject = previous?.identity;
    for (const { identity } of events) {
      const instance_id = validId(identity.instance_id) ? identity.instance_id : null;
      const user_id = identity.user_id == null && instance_id && instance_id === subject?.instance_id
        ? subject.user_id
        : validId(identity.user_id) ? identity.user_id : null;
      subject = instance_id || user_id ? { instance_id, user_id } : undefined;
    }
    remember(subject ? { identity: subject } : undefined);
    return { writeKey, sent_at: batch.sent_at, consent: batch.consent, events };
  }

  async function withdraw(scope: WithdrawalScope = "denied") {
    if (!Object.hasOwn(rank, scope)) throw new TypeError("Expected a withdrawal scope");
    const subject = currentSubject();
    if (!subject) return;
    const { identity, pending } = subject;
    // A stricter decision replaces an outstanding downgrade. Retries keep the original event and time.
    const decision = pending && rank[pending.scope] <= rank[scope]
      ? pending
      : { event_id: crypto.randomUUID(), occurred_at: new Date().toISOString(), scope };
    remember({ identity, pending: decision });
    return sendWithdrawal(identity, decision);
  }

  async function retryWithdrawal() {
    const subject = currentSubject();
    if (subject?.pending) await sendWithdrawal(subject.identity, subject.pending);
  }

  async function sendWithdrawal(identity: PixelIdentity, decision: Decision) {
    const event = {
      type: "consent", event_name: "consent_updated", event_id: decision.event_id,
      occurred_at: decision.occurred_at, identity, consent: { scope: decision.scope },
    };
    const response = await send(collector, {
      method: "POST", credentials: "omit", redirect: "error", keepalive: true,
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({ writeKey, events: [event] }),
    });
    if (response.status !== 202) throw new Error("Connections declined the consent update");
    const body = await response.json() as { results?: { status: string; event_id?: string }[] };
    const receipt = body.results?.[0];
    if (body.results?.length !== 1 || (receipt?.status !== "accepted" && receipt?.status !== "duplicate") ||
        (receipt.event_id !== undefined && receipt.event_id !== decision.event_id)) {
      throw new Error("Connections did not confirm the consent update");
    }
    if (currentSubject()?.pending?.event_id === decision.event_id) {
      remember(decision.scope === "analytics" ? { identity } : undefined);
    }
  }

  return { collector, encode, withdraw, retryWithdrawal };
}
