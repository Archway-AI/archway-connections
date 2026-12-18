// Where an adapter's secrets come from. The worker asks per delivery batch and never stores the answer.
export type CredentialRequest = {
  workspaceId: string;
  destinationId: string;
  /** The adapter type (`meta`). */
  type: string;
  /** Which stored credential set to use (for example a client slug). Not a secret. */
  ref?: string | null;
  keys: readonly string[];
};

export class MissingCredentials extends Error {
  readonly missing: string[];
  constructor(missing: string[], reason?: string) {
    super(`missing credentials: ${missing.join(", ")}${reason ? ` (${reason})` : ""}`);
    this.name = "MissingCredentials";
    this.missing = missing;
  }
}

export interface CredentialSource {
  get(request: CredentialRequest): Promise<Record<string, string>>;
}

const envName = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join("_").toUpperCase().replace(/[^A-Z0-9_]/g, "_");
const ENV_REF_SLUG_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Reads credentials from process environment variables (for example from a secrets manager or `.env`).
 * With a ref the name is `CONNECTIONS_<REF>_<TYPE>_<KEY>` (for example `CONNECTIONS_ACME_META_ACCESS_TOKEN`), and ONLY that name: a destination never falls back to a name another
 * workspace's destinations could also read. Without a ref the name is `CONNECTIONS_<TYPE>_<KEY>`, which is for one-tenant scripts. The service runs with `requireRef: true`, so a
 * destination with no `credential_ref` has no credentials at all and the worker pauses it with that reason.
 * Scheme-prefixed refs containing `:` are accepted ONLY for `env:<slug>` (where `<slug>` matches `/^[A-Za-z0-9_-]{1,128}$/`); non-`env` vault schemes fail closed.
 */
export class EnvCredentialSource implements CredentialSource {
  readonly #env: Record<string, string | undefined>;
  readonly #requireRef: boolean;
  constructor(env: Record<string, string | undefined> = process.env, options: { requireRef?: boolean } = {}) {
    this.#env = env;
    this.#requireRef = options.requireRef ?? false;
  }
  async get(request: CredentialRequest): Promise<Record<string, string>> {
    let normalizedRef: string | null | undefined = request.ref;
    if (typeof request.ref === "string" && request.ref.includes(":")) {
      if (!request.ref.startsWith("env:")) {
        throw new MissingCredentials([...request.keys], "EnvCredentialSource cannot resolve non-env secret reference schemes");
      }
      const slug = request.ref.slice(4);
      if (!ENV_REF_SLUG_RE.test(slug)) {
        throw new MissingCredentials([...request.keys], "EnvCredentialSource env: ref must match ^[A-Za-z0-9_-]{1,128}$");
      }
      normalizedRef = slug;
    }
    if (this.#requireRef && !normalizedRef) throw new MissingCredentials([...request.keys], "the destination has no credential_ref, and credentials are read per ref");
    const out: Record<string, string> = {};
    const missing: string[] = [];
    for (const key of request.keys) {
      const value = this.#env[envName("CONNECTIONS", normalizedRef, request.type, key)];
      if (value) out[key] = value;
      else missing.push(key);
    }
    if (missing.length) throw new MissingCredentials(missing);
    return out;
  }
}

/**
 * Placeholder credential source for external token-lending vaults (such as Archway Connect), where upstream tokens stay in a dedicated vault
 * and are leased per delivery batch without being persisted by Connections. Fails closed until wired to a live token-lending transport.
 */
export class ArchwayConnectCredentialSource implements CredentialSource {
  readonly #baseUrl: string;
  constructor(options: { baseUrl: string; serviceKey: string }) {
    this.#baseUrl = options.baseUrl;
    void options.serviceKey;
  }
  async get(request: CredentialRequest): Promise<Record<string, string>> {
    throw new Error(`Archway Connect credential lending is not available yet (asked ${this.#baseUrl} for ${request.type}-${request.ref ?? "default"}); use EnvCredentialSource`);
  }
}
