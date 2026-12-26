import { googleAdsDataManagerAdapter as google, segmentConfig } from "@archwayai/connections-destinations";
import { failAll, MissingCredentials } from "@archwayai/connections-sdk";
import type { CredentialRequest, MappedItem } from "@archwayai/connections-sdk";
import { z } from "zod";
import type { Deps } from "./deps.ts";

const scope = "https://www.googleapis.com/auth/datamanager";
const grantSchema = z.object({
  kind: z.literal("native"),
  active: z.boolean(),
  type: z.literal("google_ads_data_manager"),
  workspaceId: z.string().min(1),
  destinationId: z.string().min(1),
  ref: z.string().min(1),
  customerId: z.string(),
  loginCustomerId: z.string().optional(),
  scopes: z.array(z.string()),
  actions: z.array(z.object({ resourceName: z.string(), status: z.string(), type: z.string() })),
});
export type DataManagerGrant = z.infer<typeof grantSchema>;

export interface DataManagerLease {
  credentials: { client_id: string; client_secret: string; refresh_token: string };
  /** Read the current grant for this exact credential generation. Return null on revocation or replacement. */
  readGrant(signal?: AbortSignal): Promise<DataManagerGrant | null>;
}

/** Public selection only. A Segment integration never implies a native grant for its downstream target. */
export function describeConnectorSelection(type: string, config: unknown) {
  if (type === "segment") {
    const result = segmentConfig.safeParse(config);
    if (!result.success) return null;
    return { kind: "bridge", type, targets: result.data.targets, region: result.data.region } as const;
  }
  if (type !== google.type) return null;
  const result = google.configSchema.safeParse(config);
  if (!result.success) return null;
  const { customerId, loginCustomerId, conversionActions } = result.data;
  const prefix = `customers/${customerId}/conversionActions/`;
  const actions = new Set<string>();
  for (const ref of Object.values(conversionActions)) {
    // The adapter uses just the final id. Reject a different owner before that information is lost.
    if (ref.includes("/") && !ref.startsWith(prefix)) return null;
    actions.add(ref.startsWith(prefix) ? ref : prefix + ref);
  }
  if (!actions.size) return null;
  return { kind: "native", type, customerId, loginCustomerId, actions: [...actions] } as const;
}

const account = z.object({ accountType: z.literal("GOOGLE_ADS"), accountId: z.string() });
const mapped = z.object({
  destination: z.object({ operatingAccount: account, loginAccount: account.optional(), productDestinationId: z.string().regex(/^\d+$/) }),
});

function authorized(request: CredentialRequest, current: unknown, config: unknown, items: MappedItem[]) {
  const selection = describeConnectorSelection(request.type, config);
  const grant = grantSchema.safeParse(current).data;
  if (!grant?.active || selection?.kind !== "native" || !items.length) return false;
  if (grant.workspaceId !== request.workspaceId || grant.destinationId !== request.destinationId || grant.ref !== request.ref
    || grant.customerId !== selection.customerId || grant.loginCustomerId !== selection.loginCustomerId
    || !grant.scopes.includes(scope)) return false;

  // Data Manager ingests one destination for the whole batch. Reject mixed or ambiguous targets.
  const resource = items[0]!.vendorEventName;
  const actions = grant.actions.filter(action => action.resourceName === resource);
  if (!selection.actions.includes(resource) || actions.length !== 1
    || actions[0]!.status !== "ENABLED" || actions[0]!.type !== "UPLOAD_CLICKS") return false;
  return items.every(item => {
    const destination = mapped.safeParse(item.item).data?.destination;
    return destination && item.vendorEventName === resource
      && destination.operatingAccount.accountId === grant.customerId
      && destination.loginAccount?.accountId === grant.loginCustomerId
      && resource === `customers/${grant.customerId}/conversionActions/${destination.productDestinationId}`;
  });
}

type DeliveryDeps = Pick<Deps, "adapters" | "credentials">;

/** Install the source and checked adapter together. Read authority before every chunk, including OAuth cache hits. */
export function withDataManagerSelection(
  deps: DeliveryDeps,
  acquire: (request: CredentialRequest) => Promise<DataManagerLease | null>,
): DeliveryDeps {
  if (deps.adapters[google.type] !== google) throw new Error("Expected the native Data Manager adapter");
  // SendContext has no tenant fields. Bind each worker credential object to the request that acquired it.
  const leases = new WeakMap<Record<string, string>, { request: CredentialRequest; lease: DataManagerLease }>();
  const adapter: typeof google = {
    ...google,
    async send(items, ctx) {
      const binding = leases.get(ctx.credentials);
      try {
        if (binding && authorized(binding.request, await binding.lease.readGrant(ctx.signal), ctx.config, items)) {
          return google.send(items, ctx);
        }
      } catch {
        return { http: [], outcomes: failAll(items.length, { status: 503, code: "UNAVAILABLE", message: "Google Ads grant lookup unavailable" }) };
      }
      return { http: [], outcomes: failAll(items.length, { status: 403, code: "PERMISSION_DENIED", message: "Google Ads selection requires authorization" }) };
    },
  };
  return {
    adapters: { ...deps.adapters, [google.type]: adapter },
    credentials: {
      async get(request) {
        if (request.type !== google.type) return deps.credentials.get(request);
        const missing = new MissingCredentials([...google.credentialKeys]);
        if (!request.ref?.trim()) throw missing;
        const binding = { ...request };
        let lease;
        try {
          lease = await acquire(request);
        } catch {
          throw new Error("Google Ads credential lookup unavailable");
        }
        if (!lease?.credentials) throw missing;
        const { client_id, client_secret, refresh_token } = lease.credentials;
        const credentials = Object.freeze({ client_id, client_secret, refresh_token });
        if (Object.values(credentials).some(value => typeof value !== "string" || !value.trim())) throw missing;
        leases.set(credentials, { request: binding, lease });
        return credentials;
      },
    },
  };
}
