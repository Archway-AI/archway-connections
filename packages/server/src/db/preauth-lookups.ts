import { sql } from "drizzle-orm";
import type { Db, DbTx } from "./client.ts";
import type { linkDomainConfigs, shortLinks, sources, trackingPlans, workspaces } from "./schema.ts";

type QueryableDb = Pick<Db, "execute"> | Pick<DbTx, "execute">;

export type WorkspaceRow = typeof workspaces.$inferSelect;
export type SourceRowRecord = typeof sources.$inferSelect;
export type LinkDomainConfigRowRecord = typeof linkDomainConfigs.$inferSelect;
export type ShortLinkRowRecord = typeof shortLinks.$inferSelect;

type RawWorkspaceRow = {
  id: string;
  slug: string;
  name: string;
  shop_domain: string | null;
  created_at: Date | string;
};

type RawSourceRow = {
  id: string;
  workspace_id: string;
  kind: SourceRowRecord["kind"];
  name: string;
  key_prefix: string | null;
  key_hash: string | null;
  hmac_secret_sealed: string | null;
  default_consent_scope: SourceRowRecord["defaultConsentScope"];
  environment: SourceRowRecord["environment"];
  rate_limit_per_minute: number;
  disabled_at: Date | string | null;
  created_at: Date | string;
};

type RawSourceWithPlanRow = RawSourceRow & {
  plan_id: string | null;
  plan_version: number | null;
  plan_mode: (typeof trackingPlans.$inferSelect)["enforcementMode"] | null;
  plan_rules: unknown;
};

type RawLinkDomainConfigRow = {
  workspace_id: string;
  custom_domain: string | null;
  brand_name: string;
  apple_team_id: string | null;
  apple_bundle_ids: string[] | null;
  apple_app_clip_ids: string[] | null;
  apple_paths: string[] | null;
  ios_app_store_url: string | null;
  android_package_name: string | null;
  android_sha256_fingerprints: string[] | null;
  default_fallback_url: string | null;
  domain_verified_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

type RawShortLinkLookupRow = {
  link_id: string;
  link_workspace_id: string;
  link_code: string;
  link_target_url: string;
  link_app_route: string | null;
  link_ios_fallback_url: string | null;
  link_android_fallback_url: string | null;
  link_campaign_id: string | null;
  link_utm_params: Record<string, string> | null;
  link_metadata: Record<string, unknown> | null;
  link_click_count: string | number;
  link_expires_at: Date | string | null;
  link_disabled_at: Date | string | null;
  link_created_at: Date | string;
  link_updated_at: Date | string;
  cfg_workspace_id: string | null;
  cfg_custom_domain: string | null;
  cfg_brand_name: string | null;
  cfg_apple_team_id: string | null;
  cfg_apple_bundle_ids: string[] | null;
  cfg_apple_app_clip_ids: string[] | null;
  cfg_apple_paths: string[] | null;
  cfg_ios_app_store_url: string | null;
  cfg_android_package_name: string | null;
  cfg_android_sha256_fingerprints: string[] | null;
  cfg_default_fallback_url: string | null;
  cfg_domain_verified_at: Date | string | null;
  cfg_created_at: Date | string | null;
  cfg_updated_at: Date | string | null;
};

const toDate = (v: Date | string): Date => (v instanceof Date ? v : new Date(String(v)));
const toNullableDate = (v: Date | string | null | undefined): Date | null =>
  v === null || v === undefined ? null : toDate(v);

function mapWorkspace(row: RawWorkspaceRow): WorkspaceRow {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    shopDomain: row.shop_domain,
    createdAt: toDate(row.created_at),
  };
}

function mapSource(row: RawSourceRow): SourceRowRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    name: row.name,
    keyPrefix: row.key_prefix,
    keyHash: row.key_hash,
    hmacSecretSealed: row.hmac_secret_sealed,
    defaultConsentScope: row.default_consent_scope,
    environment: row.environment,
    rateLimitPerMinute: Number(row.rate_limit_per_minute),
    disabledAt: toNullableDate(row.disabled_at),
    createdAt: toDate(row.created_at),
  };
}

function mapLinkDomainConfig(row: RawLinkDomainConfigRow): LinkDomainConfigRowRecord {
  return {
    workspaceId: row.workspace_id,
    customDomain: row.custom_domain,
    brandName: row.brand_name,
    appleTeamId: row.apple_team_id,
    appleBundleIds: Array.isArray(row.apple_bundle_ids) ? row.apple_bundle_ids : [],
    appleAppClipIds: Array.isArray(row.apple_app_clip_ids) ? row.apple_app_clip_ids : [],
    applePaths: Array.isArray(row.apple_paths) ? row.apple_paths : [],
    iosAppStoreUrl: row.ios_app_store_url,
    androidPackageName: row.android_package_name,
    androidSha256Fingerprints: Array.isArray(row.android_sha256_fingerprints) ? row.android_sha256_fingerprints : [],
    defaultFallbackUrl: row.default_fallback_url,
    domainVerifiedAt: toNullableDate(row.domain_verified_at),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  };
}

/** Narrow SECURITY DEFINER lookup of up to 2 matching workspaces by UUID or slug. */
export async function lookupWorkspacesByRef(db: QueryableDb, ref: string): Promise<WorkspaceRow[]> {
  const res = await db.execute<RawWorkspaceRow>(
    sql`SELECT id, slug, name, shop_domain, created_at FROM public.archway_lookup_workspace(${ref})`,
  );
  return res.rows.map(mapWorkspace);
}

/** Narrow SECURITY DEFINER workspace metadata listing (all or filtered by allowed tenant UUIDs). */
export async function listWorkspacesMetadata(
  db: QueryableDb,
  allowedIds?: readonly string[],
): Promise<WorkspaceRow[]> {
  const res = allowedIds
    ? await db.execute<RawWorkspaceRow>(
        sql`SELECT id, slug, name, shop_domain, created_at FROM public.archway_list_workspaces(${sql.param([...allowedIds])}::uuid[])`,
      )
    : await db.execute<RawWorkspaceRow>(
        sql`SELECT id, slug, name, shop_domain, created_at FROM public.archway_list_workspaces(NULL::uuid[])`,
      );
  return res.rows.map(mapWorkspace);
}

/** Narrow SECURITY DEFINER workspace creation returning the newly inserted row or undefined on slug/domain conflict. */
export async function createWorkspaceRecord(
  db: QueryableDb,
  input: { readonly slug: string; readonly name: string; readonly shopDomain: string | null },
): Promise<WorkspaceRow | undefined> {
  const res = await db.execute<RawWorkspaceRow>(
    sql`SELECT id, slug, name, shop_domain, created_at FROM public.archway_create_workspace(${input.slug}, ${input.name}, ${input.shopDomain})`,
  );
  return res.rows[0] ? mapWorkspace(res.rows[0]) : undefined;
}

/** Narrow SECURITY DEFINER source lookup by SHA-256 write-key hash, optionally preloading the active tracking plan. */
export async function lookupSourceByKeyHash(
  db: QueryableDb,
  keyHash: string,
  includeActivePlan = false,
): Promise<
  | {
      readonly source: SourceRowRecord;
      readonly planId: string | null;
      readonly planVersion: number | null;
      readonly planMode: (typeof trackingPlans.$inferSelect)["enforcementMode"] | null;
      readonly planRules: unknown;
    }
  | undefined
> {
  const res = await db.execute<RawSourceWithPlanRow>(
    sql`
      SELECT
        id, workspace_id, kind, name, key_prefix, key_hash, hmac_secret_sealed,
        default_consent_scope, environment, rate_limit_per_minute, disabled_at, created_at,
        plan_id, plan_version, plan_mode, plan_rules
      FROM public.archway_lookup_source_by_key_hash(${keyHash}, ${includeActivePlan})
    `,
  );
  const row = res.rows[0];
  if (!row) return undefined;
  return {
    source: mapSource(row),
    planId: row.plan_id,
    planVersion: row.plan_version === null ? null : Number(row.plan_version),
    planMode: row.plan_mode,
    planRules: row.plan_rules,
  };
}

/** Narrow SECURITY DEFINER active engine source lookup by shop domain. */
export async function lookupEngineSourceByShop(
  db: QueryableDb,
  shopDomain: string,
): Promise<SourceRowRecord | undefined> {
  const res = await db.execute<RawSourceRow>(
    sql`
      SELECT
        id, workspace_id, kind, name, key_prefix, key_hash, hmac_secret_sealed,
        default_consent_scope, environment, rate_limit_per_minute, disabled_at, created_at
      FROM public.archway_lookup_engine_source_by_shop(${shopDomain})
    `,
  );
  return res.rows[0] ? mapSource(res.rows[0]) : undefined;
}

/** Narrow SECURITY DEFINER active source lookup by UUID (and optional kind). */
export async function lookupSourceById(
  db: QueryableDb,
  sourceId: string,
  kind?: string,
): Promise<SourceRowRecord | undefined> {
  const res = await db.execute<RawSourceRow>(
    sql`
      SELECT
        id, workspace_id, kind, name, key_prefix, key_hash, hmac_secret_sealed,
        default_consent_scope, environment, rate_limit_per_minute, disabled_at, created_at
      FROM public.archway_lookup_source_by_id(${sourceId}::uuid, ${kind ?? null})
    `,
  );
  return res.rows[0] ? mapSource(res.rows[0]) : undefined;
}

/** Narrow SECURITY DEFINER public link domain config lookup by verified custom domain or workspace slug. */
export async function lookupLinkDomainConfig(
  db: QueryableDb,
  customDomain: string | null,
  workspaceSlug: string | null,
): Promise<LinkDomainConfigRowRecord | undefined> {
  const res = await db.execute<RawLinkDomainConfigRow>(
    sql`
      SELECT
        workspace_id, custom_domain, brand_name, apple_team_id,
        apple_bundle_ids, apple_app_clip_ids, apple_paths,
        ios_app_store_url, android_package_name, android_sha256_fingerprints,
        default_fallback_url, domain_verified_at, created_at, updated_at
      FROM public.archway_lookup_link_domain_config(${customDomain}, ${workspaceSlug})
    `,
  );
  return res.rows[0] ? mapLinkDomainConfig(res.rows[0]) : undefined;
}

/** Narrow SECURITY DEFINER public short-link lookup by code and request host. */
export async function lookupShortLink(
  db: QueryableDb,
  input: {
    readonly code: string;
    readonly host: string | null;
    readonly sharedHost: string | null;
    readonly now: Date;
  },
): Promise<{ readonly link: ShortLinkRowRecord; readonly cfg: LinkDomainConfigRowRecord | null } | undefined> {
  const res = await db.execute<RawShortLinkLookupRow>(
    sql`
      SELECT
        link_id, link_workspace_id, link_code, link_target_url, link_app_route,
        link_ios_fallback_url, link_android_fallback_url, link_campaign_id,
        link_utm_params, link_metadata, link_click_count, link_expires_at,
        link_disabled_at, link_created_at, link_updated_at,
        cfg_workspace_id, cfg_custom_domain, cfg_brand_name, cfg_apple_team_id,
        cfg_apple_bundle_ids, cfg_apple_app_clip_ids, cfg_apple_paths,
        cfg_ios_app_store_url, cfg_android_package_name, cfg_android_sha256_fingerprints,
        cfg_default_fallback_url, cfg_domain_verified_at, cfg_created_at, cfg_updated_at
      FROM public.archway_lookup_short_link(${input.code}, ${input.host}, ${input.sharedHost}, ${input.now.toISOString()}::timestamptz)
    `,
  );
  const row = res.rows[0];
  if (!row) return undefined;
  const link: ShortLinkRowRecord = {
    id: row.link_id,
    workspaceId: row.link_workspace_id,
    code: row.link_code,
    targetUrl: row.link_target_url,
    appRoute: row.link_app_route,
    iosFallbackUrl: row.link_ios_fallback_url,
    androidFallbackUrl: row.link_android_fallback_url,
    campaignId: row.link_campaign_id,
    utmParams: row.link_utm_params ?? {},
    metadata: row.link_metadata ?? {},
    clickCount: Number(row.link_click_count),
    expiresAt: toNullableDate(row.link_expires_at),
    disabledAt: toNullableDate(row.link_disabled_at),
    createdAt: toDate(row.link_created_at),
    updatedAt: toDate(row.link_updated_at),
  };
  const cfg: LinkDomainConfigRowRecord | null = row.cfg_workspace_id
    ? {
        workspaceId: row.cfg_workspace_id,
        customDomain: row.cfg_custom_domain,
        brandName: row.cfg_brand_name ?? "Archway",
        appleTeamId: row.cfg_apple_team_id,
        appleBundleIds: Array.isArray(row.cfg_apple_bundle_ids) ? row.cfg_apple_bundle_ids : [],
        appleAppClipIds: Array.isArray(row.cfg_apple_app_clip_ids) ? row.cfg_apple_app_clip_ids : [],
        applePaths: Array.isArray(row.cfg_apple_paths) ? row.cfg_apple_paths : [],
        iosAppStoreUrl: row.cfg_ios_app_store_url,
        androidPackageName: row.cfg_android_package_name,
        androidSha256Fingerprints: Array.isArray(row.cfg_android_sha256_fingerprints)
          ? row.cfg_android_sha256_fingerprints
          : [],
        defaultFallbackUrl: row.cfg_default_fallback_url,
        domainVerifiedAt: toNullableDate(row.cfg_domain_verified_at),
        createdAt: row.cfg_created_at ? toDate(row.cfg_created_at) : new Date(0),
        updatedAt: row.cfg_updated_at ? toDate(row.cfg_updated_at) : new Date(0),
      }
    : null;
  return { link, cfg };
}

/** Narrow SECURITY DEFINER lookup of a Shopify shop's owning workspace UUID by `shop_id`. */
export async function lookupShopifyShopWorkspace(
  db: QueryableDb,
  shopId: string,
): Promise<string | undefined> {
  const res = await db.execute<{ workspace_id: string | null }>(
    sql`SELECT public.archway_lookup_shopify_shop_workspace(${shopId}) AS workspace_id`,
  );
  return res.rows[0]?.workspace_id ?? undefined;
}
