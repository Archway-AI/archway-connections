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
