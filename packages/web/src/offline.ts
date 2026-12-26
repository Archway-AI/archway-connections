import { clean } from "./attribution.ts";
import { ConnectionsWebClient, type ConnectionsWebOptions, type PageInput } from "./client.ts";
import { attempt, clearStored } from "./storage.ts";
import type { BrowserLikeWindow, ConsentState, StorageLike, WireEvent } from "./types.ts";

export interface OfflineWebOptions extends ConnectionsWebOptions {
  /** The signed-in user from the current application session, or null for a logged-out browser. */
  currentUserId: string | null;
}

const DAY = 86_400_000;
const MAX_CHARS = 256 * 1024;
type Entry = { event: WireEvent; expires: number };
type Snapshot = { version: 1; owner: string | null; entries: Entry[] };

function consentKey(c: Omit<ConsentState, "source">): string {
  return JSON.stringify([c.scope, c.analytics_storage, c.ad_storage, c.ad_user_data, c.ad_personalization]);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validEvent(event: WireEvent, instanceId: string, userId: string | undefined, consent: string): boolean {
  return event?.source === "web" && typeof event.event_id === "string" && /^[A-Za-z0-9][\w.:-]{7,127}$/.test(event.event_id) &&
    ["track", "identify", "page", "consent"].includes(event.type) && typeof event.event_name === "string" &&
    typeof event.occurred_at === "string" && Number.isFinite(Date.parse(event.occurred_at)) &&
    event.identity?.instance_id === instanceId && (!Object.hasOwn(event.identity, "user_id") || event.identity.user_id === userId) &&
    !!event.consent && consentKey(event.consent) === consent && record(event.context?.click_ids) &&
    (event.properties === undefined || record(event.properties)) &&
    (event.traits === undefined || (record(event.traits) && Object.keys(event.traits).length === 0));
}

/** The collector deduplicates by event_id. Keep an event journaled until an HTTP response settles it. */
class OfflineClient extends ConnectionsWebClient {
  private readonly storage?: StorageLike;
  private readonly key: string;
  private readonly openingOwner: string | null;
  private readonly limit: number;
  private readonly entries = new Map<WireEvent, string>();
  private restored = false;
  private closed = false;

  constructor(opts: OfflineWebOptions, storageKey: string) {
    // Consent adapters may emit synchronously. Establish the current owner before enabling either source.
    super({ ...opts, storageKey, consent: undefined, autoPageViews: false });
    this.storage = attempt(() => this.win.localStorage);
    this.key = storageKey + ":queue";
    this.limit = Math.min(opts.maxQueueSize ?? 200, 200);
    // A login can change the live identity before the first consent callback restores the previous page.
    this.openingOwner = opts.currentUserId;
    if ((this.state.uid ?? null) !== this.openingOwner) {
      this.reset();
      this.state.uid = this.openingOwner ?? undefined;
    }
    const changed = (event?: unknown) => {
      if (!record(event)) return;
      if (event.key === storageKey && typeof event.newValue === "string") {
        const saved = attempt(() => JSON.parse(String(event.newValue)) as unknown);
        if (record(saved) && saved.id === this.state.id && saved.uid === this.state.uid) return;
      } else if (event.key !== null && event.key !== storageKey && event.key !== this.key) return;
      // Another tab replaced the login or the journal. The older writer must stop retrying.
      this.destroy();
    };
    this.win.addEventListener?.("storage", changed);
    this.cleanups.push(() => this.win.removeEventListener?.("storage", changed));
    if (opts.consent) this.cleanups.push(opts.consent.start(this.win, c => this.applyConsent(c)));
    if (opts.autoPageViews) this.enableAutoPageViews();
  }

  override destroy(): void {
    this.closed = true;
    this.consentGen++;
    this.queue = [];
    this.pending = [];
    this.entries.clear();
    super.destroy();
  }

  override identify(userId: string, traits?: Record<string, unknown>): string | undefined {
    if (!this.closed) return super.identify(userId, traits);
  }

  override page(input?: PageInput): string | undefined {
    if (!this.closed) return super.page(input);
  }

  override reset(): void {
    if (this.closed) return;
    this.discard();
    super.reset();
  }

  private discard(): void {
    this.restored = true;
    this.consentGen++;
    this.counts.droppedByConsent += this.queue.length;
    this.queue = [];
    this.entries.clear();
    clearStored(this.storage, this.key);
  }

  private restore(consent: string): void {
    this.restored = true;
    const raw = attempt(() => this.storage?.getItem(this.key));
    if (!raw) return;
    const snapshot = raw.length <= MAX_CHARS && attempt(() => JSON.parse(raw) as Snapshot);
    const now = this.now().getTime();
    if (snapshot && snapshot.version === 1 && snapshot.owner === this.openingOwner && Array.isArray(snapshot.entries)) {
      for (const entry of snapshot.entries.slice(-this.limit)) {
        if (!Number.isSafeInteger(entry?.expires) || entry.expires <= now || entry.expires > now + DAY) continue;
        const encoded = attempt(() => validEvent(entry.event, this.state.id, this.openingOwner ?? undefined, consent) && JSON.stringify(entry));
        if (encoded) this.entries.set(entry.event, encoded);
      }
    }
    this.pending.unshift(...this.entries.keys());
    this.save();
  }

  protected override applyConsent(next: ConsentState): void {
    if (this.closed) return;
    const scope = this.effectiveScope(next.scope);
    const consent = consentKey({ ...next, scope });
    if (scope !== "denied" && (this.consent.scope === "analytics" || this.consent.scope === "marketing") && consent !== consentKey(this.consent)) {
      this.discard();
    }
    if (!this.restored && (scope === "analytics" || scope === "marketing")) this.restore(consent);
    super.applyConsent(next);
  }

  private limitedByGpc(): boolean {
    if (this.consent.scope !== "marketing" || !this.win.navigator?.globalPrivacyControl) return false;
    this.applyConsent(this.consent);
    return true;
  }

  protected override filterForSend(batch: WireEvent[]): WireEvent[] {
    if (!this.limitedByGpc()) return super.filterForSend(batch);
    this.counts.droppedByConsent += batch.length;
    return [];
  }

  protected override trimCap(list: WireEvent[], max: number): void {
    if (list.length > max) this.retire(list.slice(0, list.length - max));
    super.trimCap(list, max);
  }

  protected override enqueue(event: WireEvent): void {
    if (this.limitedByGpc()) return void this.counts.droppedByConsent++;
    const generation = this.consentGen;
    super.enqueue(event);
    if (!this.storage || this.entries.has(event) || generation !== this.consentGen || this.closed) return;
    if (event.traits && Object.keys(event.traits).length) {
      // The anonymous prefix now belongs to the logged-in session, even when identify is memory only.
      this.save();
      return;
    }
    const encoded = JSON.stringify({ event, expires: this.now().getTime() + DAY });
    if (encoded.length > MAX_CHARS - 1024) return;
    this.entries.set(event, encoded);
    if (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value!);
    this.save();
  }

  protected override settle(batch: WireEvent[], response: Response | undefined): boolean {
    const settled = super.settle(batch, response);
    if (settled && !this.closed) this.retire(batch);
    return settled;
  }

  private retire(batch: WireEvent[]): void {
    let changed = false;
    for (const event of batch) if (this.entries.delete(event)) changed = true;
    if (changed) this.save();
  }

  private save(): void {
    const storage = this.storage;
    if (!storage) return;
    // Serialize each payload once. Keep the newest contiguous suffix that fits the storage budget.
    const prefix = `{"version":1,"owner":${JSON.stringify(this.state.uid ?? null)},"entries":[`;
    let chars = prefix.length + 2;
    for (const [event, encoded] of Array.from(this.entries).reverse()) {
      chars += encoded.length + 1;
      if (chars > MAX_CHARS) this.entries.delete(event);
    }
    if (this.entries.size) {
      const raw = prefix + Array.from(this.entries.values()).join(",") + "]}";
      if (attempt(() => { storage.setItem(this.key, raw); return true; })) return;
    }
    clearStored(storage, this.key);
  }
}

/** Opt in to first-party offline capture. Requires a secure context and a fresh consent decision on each page. */
export async function createOfflineWebClient(options: OfflineWebOptions): Promise<ConnectionsWebClient> {
  const opts = { ...options };
  if (opts.currentUserId !== null && (!opts.currentUserId || clean(opts.currentUserId, 128) !== opts.currentUserId)) {
    throw new TypeError("currentUserId must be the current user ID or null");
  }
  if (opts.maxQueueSize !== undefined && (!Number.isSafeInteger(opts.maxQueueSize) || opts.maxQueueSize < 1)) {
    throw new TypeError("maxQueueSize must be a positive integer");
  }
  if (opts.requireConsent === false || opts.allowBeaconFallback || opts.beaconUrl) {
    throw new TypeError("offline delivery requires consent and HTTP acknowledgements");
  }
  const win = opts.window ?? (globalThis as unknown as BrowserLikeWindow);
  const endpoint = new URL(opts.endpoint, win.location.href).href;
  const scope = JSON.stringify([opts.storageKey ?? "_awc", endpoint, opts.batchPath ?? "/v1/batch", opts.writeKey]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scope));
  const key = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return new OfflineClient(opts, "_awc_" + key);
}
