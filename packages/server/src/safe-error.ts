import { makeScrubber } from "@archwayai/connections-sdk";
import type { ArchwayEvent } from "@archwayai/connections-spec";

// What may be logged about an error. A database error's message holds the failing statement AND its parameters (the event's raw email, phone and name),
// so no message from the database or a driver is ever logged or returned. Only the class, the SQLSTATE or errno code, and the constraint name are kept.
export type ErrorFacts = { error: string; code?: string; cause?: string; cause_code?: string; constraint?: string };

type Errorish = { name?: string; code?: unknown; constraint?: unknown; cause?: unknown };
const asString = (v: unknown): string | undefined => (typeof v === "string" && /^[\w.:-]{1,64}$/.test(v) ? v : undefined);

export function errorFacts(e: unknown): ErrorFacts {
  const err = (e ?? {}) as Errorish;
  const cause = (err.cause ?? undefined) as Errorish | undefined;
  return {
    error: asString(err.name) ?? "Error",
    ...(asString(err.code) ? { code: asString(err.code) } : {}),
    ...(cause && typeof cause === "object" ? { cause: asString(cause.name) ?? "Error", ...(asString(cause.code) ? { cause_code: asString(cause.code) } : {}) } : {}),
    ...(asString(cause?.constraint ?? err.constraint) ? { constraint: asString(cause?.constraint ?? err.constraint) } : {}),
  };
}

/** One short line of facts, for a status field or an alert. */
export const errorLabel = (e: unknown): string => {
  const f = errorFacts(e);
  return [f.error, f.code, f.cause, f.cause_code, f.constraint].filter(Boolean).join(" ");
};

const TRANSIENT_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "57P01", "57P02", "57P03", "08000", "08001", "08003", "08006", "40001", "40P01", "53300"]);
/** A failure that a retry may cure: the connection, the server restarting, a deadlock. Anything else will fail the same way next time. */
export const isTransient = (e: unknown): boolean => {
  const err = e as { code?: string; message?: string; cause?: unknown };
  if (err?.code && TRANSIENT_CODES.has(err.code)) return true;
  if (err?.cause && err.cause !== e && isTransient(err.cause)) return true;
  return /connection terminated|terminating connection|timeout exceeded when trying to connect|the database system is (starting up|shutting down)|connection (refused|reset)|client has encountered a connection error/i.test(err?.message ?? "");
};

/** PostgreSQL ends one of two transactions that wait for each other, and that one changed nothing, so it runs again: three times at most, with a line in the log each time. `run` holds the whole transaction. */
export async function retryDeadlock<T>(deps: { log?: (line: Record<string, unknown>) => void }, run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      const facts = errorFacts(err);
      if (attempt >= 3 || (facts.code !== "40P01" && facts.cause_code !== "40P01")) throw err;
      deps.log?.({ level: "warn", msg: "transaction retried after a deadlock", attempt });
    }
  }
}

const INLINE_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const INLINE_URL_USERINFO_RE = /(https?:\/\/)([^/@\s]+@)/gi;
const MAX_PERSISTED_DELIVERY_REASON_CHARS = 300;

function stripControlChars(input: string): string {
  let out = "";
  let inControl = false;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      if (!inControl) {
        out += " ";
        inControl = true;
      }
    } else {
      out += input[i]!;
      inControl = false;
    }
  }
  return out.trim();
}

/** Extracts personal values from an event so delivery error/skip reasons never persist raw PII. */
export function extractEventPiiNeedles(event: ArchwayEvent | undefined | null): (string | undefined)[] {
  if (!event) return [];
  const traits = event.traits;
  const needles: (string | undefined)[] = [
    traits?.email,
    traits?.phone,
    traits?.first_name,
    traits?.last_name,
    traits?.city,
    traits?.postal_code,
    traits?.birthdate,
    event.identity?.user_id ?? undefined,
    event.context?.ip ?? undefined,
  ];
  if (traits?.extra && typeof traits.extra === "object") {
    for (const v of Object.values(traits.extra)) {
      if (typeof v === "string" && v.length >= 4) needles.push(v);
    }
  }
  return needles;
}

/**
 * Scrubs adapter skip reasons and transform drop reasons before persisting to `deliveries.last_error`
 * and `delivery_log.error`. Strips producer-controlled GA4 checkout step labels, event PII,
 * credentials, inline emails, URL userinfo, and control characters, and bounds length to 300 chars.
 */
export function scrubDeliveryReason(
  reason: string,
  event?: ArchwayEvent | null,
  extraNeedles?: Iterable<string | undefined | null>,
): string {
  const normalized = stripControlChars(reason);
  if (/^checkout_step\b.*has no GA4 recommended event$/i.test(normalized)) {
    return "unsupported checkout step";
  }
  const needles: (string | undefined | null)[] = extractEventPiiNeedles(event);
  if (extraNeedles) {
    for (const needle of extraNeedles) needles.push(needle);
  }
  const scrub = makeScrubber(needles);
  return scrub(normalized)
    .replace(INLINE_URL_USERINFO_RE, "$1[redacted]@")
    .replace(INLINE_EMAIL_RE, "[redacted]")
    .slice(0, MAX_PERSISTED_DELIVERY_REASON_CHARS);
}
