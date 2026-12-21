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

// UUIDs have fixed separator positions. Other SDK IDs use a disjoint, delimiter-free
// encoding so case, punctuation and ref prefixes cannot alias another workspace.
function workspaceToken(id: string): string {
  return /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
    ? id.replaceAll("-", "_").toUpperCase()
    : "ID" + Buffer.from(id, "utf16le").toString("hex").toUpperCase();
}

/**
 * Reads CONNECTIONS_WS_<WORKSPACE>_<REF>_<TYPE>_<KEY>. The server requires a ref.
 * Only single-workspace scripts may opt into legacy unscoped names by binding
 * singleWorkspaceId. Both modes accept plain refs and env:<slug>.
 */
export class EnvCredentialSource implements CredentialSource {
  readonly #env: Record<string, string | undefined>;
  readonly #requireRef: boolean;
  readonly #singleWorkspaceId: string | undefined;
  constructor(env: Record<string, string | undefined> = process.env, options: { requireRef?: boolean; singleWorkspaceId?: string } = {}) {
    this.#env = env;
    this.#singleWorkspaceId = options.singleWorkspaceId;
    this.#requireRef = options.requireRef ?? false;
  }
  async get(request: CredentialRequest): Promise<Record<string, string>> {
    const legacy = this.#singleWorkspaceId !== undefined;
    if (typeof request.workspaceId !== "string" || !request.workspaceId || (legacy && request.workspaceId !== this.#singleWorkspaceId)) {
      throw new MissingCredentials([...request.keys]);
    }
    const prefix = legacy ? "CONNECTIONS" : `CONNECTIONS_WS_${workspaceToken(request.workspaceId)}`;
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
      const name = envName(prefix, normalizedRef, request.type, key);
      // A legacy ref must never be interpreted as a workspace prefix.
      const value = legacy && name.startsWith("CONNECTIONS_WS_") ? undefined : this.#env[name];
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
