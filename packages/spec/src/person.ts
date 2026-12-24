// Person keys: stable, non-reversible handles for "the same person" across events. Used for per-person delivery ordering and for erasure.
// A key is `<kind>:<value>`: `em` and `ph` are SHA-256 of the normalised email and the canonical phone digits, `uid` and `iid` carry the producer's ids.
// The first key is the primary one (email, then user id, then instance id): it orders deliveries. Erasure matches any key.
import { createHash } from "node:crypto";
import type { ArchwayEvent } from "./event.ts";
import { sanitizeIdentityId } from "./taxonomy.ts";

const sha = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

export type PersonSubject = { email?: string | null; phone?: string | null; user_id?: string | null; instance_id?: string | null };

const MAX_RAW_IDENTITY_ALIAS_LEN = 128;

/**
 * Canonical phone digits: E.164 without the "+". Every phone hash (the `ph:` key, the CDP `phone_hash` identity and the SMS endpoint) is the SHA-256 of this string.
 * A number written with "+" or a "00" international prefix keeps its own country code. A bare 10-digit number that can be North American (first digit 2-9)
 * gets country code 1, so `+1 (555) 123-4567` and `5551234567` are one person. Any other number keeps its digits. Undefined below 7 digits.
 */
export function canonicalPhoneDigits(phone: string | null | undefined): string | undefined {
  const text = phone?.trim() ?? "";
  let digits = text.replace(/\D/g, "");
  if (!text.startsWith("+")) {
    if (digits.startsWith("00")) digits = digits.slice(2);
    else if (/^[2-9]\d{9}$/.test(digits)) digits = `1${digits}`;
  }
  return digits.length >= 7 ? digits : undefined;
}

/**
 * Phone hashes to match on read and guard paths: the canonical hash first, then the legacy hash of the bare 10-digit national number
 * that earlier releases stored for US/CA numbers (`1XXXXXXXXXX` canonical, `XXXXXXXXXX` legacy). Writes keep using the canonical hash only.
 */
export function legacyPhoneHashCandidates(phone: string | null | undefined): string[] {
  const digits = canonicalPhoneDigits(phone);
  if (!digits) return [];
  const hashes = [sha(digits)];
  if (/^1[2-9]\d{9}$/.test(digits)) hashes.push(sha(digits.slice(1)));
  return hashes;
}

/** The legacy-hash `ph:` person keys for a phone, for read and guard paths only (never stored): empty unless the number has a legacy form. */
export function legacyPhonePersonKeys(phone: string | null | undefined): string[] {
  return legacyPhoneHashCandidates(phone).slice(1).map((hash) => `ph:${hash}`);
}

/** Keys for the identifiers present, primary first. Empty when the event carries no identifier at all. */
export function personKeysOf(s: PersonSubject): string[] {
  const keys: string[] = [];
  const email = s.email?.trim().toLowerCase();
  if (email) keys.push(`em:${sha(email)}`);
  const uid = sanitizeIdentityId(s.user_id);
  if (uid) {
    keys.push(`uid:${uid}`);
    // Keep legacy untrimmed non-poison key (bounded by historical 128-char limit) alongside canonical trimmed key.
    if (typeof s.user_id === "string" && s.user_id !== uid && s.user_id.length <= MAX_RAW_IDENTITY_ALIAS_LEN) keys.push(`uid:${s.user_id}`);
  }
  const iid = sanitizeIdentityId(s.instance_id);
  if (iid) {
    keys.push(`iid:${iid}`);
    if (typeof s.instance_id === "string" && s.instance_id !== iid && s.instance_id.length <= MAX_RAW_IDENTITY_ALIAS_LEN) keys.push(`iid:${s.instance_id}`);
  }
  const digits = canonicalPhoneDigits(s.phone);
  if (digits) keys.push(`ph:${sha(digits)}`);
  return keys;
}

/** Person keys of a (gated) event. The gate removes traits and user id below analytics consent, so a denied visitor keeps only the instance key. */
export const personKeys = (event: Pick<ArchwayEvent, "traits" | "identity">): string[] =>
  personKeysOf({ email: event.traits?.email, phone: event.traits?.phone, user_id: event.identity?.user_id, instance_id: event.identity?.instance_id });

/**
 * Extracts legacy untrimmed non-poison `uid:` / `iid:` key aliases from a raw pre-normalization payload
 * ONLY when they trim to the surviving consent-gated identity on `gated`. Never leaks gated-out `user_id`s.
 */
export function legacyPersonKeyAliases(raw: unknown, gated: Pick<ArchwayEvent, "identity">): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const r = raw as Record<string, unknown>;
  const idObj = r.identity && typeof r.identity === "object" && !Array.isArray(r.identity) ? (r.identity as Record<string, unknown>) : undefined;
  const aliases: string[] = [];
  const check = (prefix: "uid" | "iid", canonical: string | null | undefined, candidates: unknown[]) => {
    if (!canonical) return;
    for (const c of candidates) {
      if (typeof c === "string" && c.length <= MAX_RAW_IDENTITY_ALIAS_LEN && c !== canonical && sanitizeIdentityId(c) === canonical) {
        const key = `${prefix}:${c}`;
        if (!aliases.includes(key)) aliases.push(key);
      }
    }
  };
  check("uid", gated.identity.user_id, [idObj?.user_id, r.userId, r.user_id]);
  check("iid", gated.identity.instance_id, [idObj?.instance_id, r.clientId, r.client_id, r.anonymous_id, r.anonymousId, r.instance_id, idObj?.anonymous_id, idObj?.anonymousId]);
  return aliases;
}
