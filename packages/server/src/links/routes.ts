import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { MAX_CLICK_TOKEN_LENGTH, verifyCustomerToken } from "@archwayai/connections-cdp";
import {
  buildAndroidAssetLinks,
  buildAppleAppSiteAssociation,
  buildAppStoreFallbackHtml,
  buildPlayStoreDeferredUrl,
  generateShortCode,
  MAX_QR_UTF8_BYTES,
  renderQrSvg,
  validateSafeAppRoute,
  validateSafeLinkUrl,
  verifyCustomLinkDomain,
} from "@archwayai/connections-links";
import { createPinnedFetch, resolvePublicDns } from "@archwayai/connections-sdk";
import { isPoisonIdentityId, parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { and, desc, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { runWithSystemScope, runWithWorkspaceScope } from "../db/client.ts";
import {
  DEFERRED_LINK_MECHANISMS,
  deferredLinkIntents,
  linkDomainConfigs,
  shortLinks,
  sources,
  workspaces,
} from "../db/schema.ts";
import type { DeferredLinkMechanism } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { bindInstanceToProfile, instanceBindPersonKeys, resolveBatchCdpProfileIds, stitchAppInstanceToProfile } from "../cdp/bridge.ts";
import { storeAndRouteBatchIn, storeAndRouteIn } from "../ingest.ts";
import type { SourceRow } from "../ingest.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { attributeRequest } from "../order-attribution.ts";
import { errorFacts } from "../safe-error.ts";
import { sha256Hex } from "../secrets.ts";
import { profileOfClickToken } from "./attribution-loop.ts";
import { isCountedClick, withIncomingClickIds } from "./visitor.ts";

const LINKS_SYSTEM_SOURCE_NAME = "__archway_links_system";
const CLICK_FLUSH_INTERVAL_MS = 250;
const CLICK_FLUSH_THRESHOLD = 100;
const CLICK_EVENT_CHUNK_SIZE = 500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_CODE_RE = /^[A-Za-z0-9_-]{4,64}$/;
const CUSTOM_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const DEFERRED_TTL_MS = 24 * 3600_000;
const DNS_TIMEOUT_MS = 10_000;
// A repeat click in the same browser within a minute does not come back to the server. An edited or disabled link reaches that browser at most a minute late.
const CLICK_REUSE_CACHE_CONTROL = "private, max-age=60";

type WorkspaceRow = typeof workspaces.$inferSelect;
type LinkDomainConfigRow = typeof linkDomainConfigs.$inferSelect;
type ShortLinkRow = typeof shortLinks.$inferSelect;
type PubEnv = { Variables: { source: SourceRow; parsedBody?: unknown; hasParsedBody?: boolean } };

function deriveInboxKey(secretKey: string): string {
  const raw = Buffer.from(secretKey, "base64");
  if (raw.length !== 32) {
    throw new Error("CONNECTIONS_SECRET_KEY must be 32 bytes, base64 encoded");
  }
  return createHmac("sha256", raw).update("archway-customer-inbox-v1").digest("hex");
}

function inboxSigningSecrets(deps: Deps): string[] {
  return [deriveInboxKey(deps.secretKey), ...(deps.previousSecretKeys ?? []).map(deriveInboxKey)];
}

function verifyCustomerTokenAnyKey(
  token: string,
  deps: Deps,
  expectedWorkspaceId: string,
): { ok: true; profileId: string } | { ok: false } {
  const nowSec = Math.floor(nowOf(deps).getTime() / 1000);
  for (const secret of inboxSigningSecrets(deps)) {
    const verified = verifyCustomerToken(token, secret, { expectedWorkspaceId, nowSec });
    if (verified.ok) return { ok: true, profileId: canonicalUuid(verified.claims.profileId) };
  }
  return { ok: false };
}

/** The profile on a live, unconsumed deferred intent (left there by a click with a valid `_kx`), read before the intent is consumed. */
async function pendingIntentProfile(tx: Deps, workspaceId: string, tokenHash: string, mechanism: DeferredLinkMechanism, now: Date): Promise<string | null> {
  const res = await tx.db.execute<{ profile_id: string | null }>(
    sql`SELECT profile_id FROM deferred_link_intents
        WHERE workspace_id = ${workspaceId}::uuid AND token_hash = ${tokenHash} AND mechanism = ${mechanism}
          AND consumed_at IS NULL AND expires_at > ${now.toISOString()}::timestamptz
        LIMIT 1`,
  );
  const pid = res.rows[0]?.profile_id;
  return pid ? canonicalUuid(String(pid)) : null;
}

function requestHostname(c: Context): string | null {
  const raw = (c.req.header("host") ?? new URL(c.req.url).hostname).trim().toLowerCase();
  if (!raw) return null;
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    return close > 0 ? raw.slice(0, close + 1) : null;
  }
  return raw.split(":")[0]?.replace(/(?<!\.)\.+$/, "") || null;
}

function detectCoarsePlatform(explicit: string | undefined, userAgent: string | undefined): "ios" | "android" | "web" {
  const hint = explicit?.trim().toLowerCase();
  if (hint === "ios" || hint === "android" || hint === "web") return hint;
  const ua = userAgent ?? "";
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  return "web";
}

/** Adds the UTM values that the target does not set. The query is edited as text, because re-serialising it would break a signed destination. */
function appendUtmParams(baseUrl: string, utm: Record<string, string>): string {
  const parsed = new URL(baseUrl);
  const missing = new URLSearchParams();
  for (const [k, v] of Object.entries(utm)) {
    if (!parsed.searchParams.has(k) && typeof v === "string" && v.trim()) missing.set(k, v.trim());
  }
  if (missing.size > 0) parsed.search = `?${[parsed.search.slice(1), missing.toString()].filter(Boolean).join("&")}`;
  return parsed.toString();
}

function normalizeDeferredTokenInput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("archway_dl:")) return trimmed.slice("archway_dl:".length).trim();
  if (trimmed.includes("archway_dl=")) {
    const params = new URLSearchParams(trimmed);
    const val = params.get("archway_dl");
    if (val) return val.trim();
  }
  return trimmed;
}

async function ensureLinksSystemSource(tx: Deps, workspaceId: string): Promise<SourceRow> {
  await tx.db
    .insert(sources)
    .values({
      workspaceId,
      kind: "engine",
      name: LINKS_SYSTEM_SOURCE_NAME,
      defaultConsentScope: "unknown",
      environment: "production",
    })
    .onConflictDoNothing({ target: [sources.workspaceId, sources.name] });
  const [src] = await tx.db
    .select()
    .from(sources)
    .where(and(eq(sources.workspaceId, workspaceId), eq(sources.name, LINKS_SYSTEM_SOURCE_NAME)))
    .limit(1);
  if (!src) throw new Error("Failed to resolve workspace links system source.");
  return src;
}

async function resolveDomainConfigForWellKnown(
  deps: Deps,
  c: Context,
): Promise<LinkDomainConfigRow | undefined> {
  return runWithSystemScope(async () => {
    const host = requestHostname(c);
    if (host && host !== deps.linksSharedHost) {
      const [byHost] = await deps.db
        .select()
        .from(linkDomainConfigs)
        .where(and(eq(linkDomainConfigs.customDomain, host), isNotNull(linkDomainConfigs.domainVerifiedAt)))
        .limit(1);
      if (byHost) return byHost;
    }
    const wsParam = c.req.query("workspace")?.trim();
    if (!wsParam || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(wsParam)) return undefined;
    const [row] = await deps.db
      .select({ cfg: linkDomainConfigs })
      .from(linkDomainConfigs)
      .innerJoin(workspaces, eq(workspaces.id, linkDomainConfigs.workspaceId))
      .where(eq(workspaces.slug, wsParam))
      .limit(1);
    return row?.cfg;
  });
}

function configView(row: LinkDomainConfigRow) {
  return {
    workspace_id: row.workspaceId,
    custom_domain: row.customDomain,
    brand_name: row.brandName,
    apple_team_id: row.appleTeamId,
    apple_bundle_ids: row.appleBundleIds,
    apple_app_clip_ids: row.appleAppClipIds,
    apple_paths: row.applePaths,
    ios_app_store_url: row.iosAppStoreUrl,
    android_package_name: row.androidPackageName,
    android_sha256_fingerprints: row.androidSha256Fingerprints,
    default_fallback_url: row.defaultFallbackUrl,
    domain_verified_at: row.domainVerifiedAt,
    updated_at: row.updatedAt,
  };
}

function linkView(row: ShortLinkRow, customDomain: string | null) {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    code: row.code,
    short_url: customDomain ? `https://${customDomain}/l/${row.code}` : `/l/${row.code}`,
    qr_svg_path: `/admin/v1/workspaces/${row.workspaceId}/links/${row.id}/qr.svg`,
    target_url: row.targetUrl,
    app_route: row.appRoute,
    ios_fallback_url: row.iosFallbackUrl,
    android_fallback_url: row.androidFallbackUrl,
    campaign_id: row.campaignId,
    utm_params: row.utmParams,
    metadata: row.metadata,
    click_count: row.clickCount,
    expires_at: row.expiresAt,
    disabled_at: row.disabledAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

async function resolvePublicDnsBounded(hostname: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ ok: false; kind: "lookup_failed"; error: string }>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, kind: "lookup_failed", error: `dns lookup timed out for ${hostname}` });
    }, DNS_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([resolvePublicDns(hostname), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type WorkspaceClickBuffer = {
  counts: Map<string, { delta: number; lastAt: Date }>;
  events: ArchwayEvent[];
};

function createLinkClickBuffer(deps: Deps) {
  let pending = new Map<string, WorkspaceClickBuffer>();
  let totalBuffered = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | null = null;
  const sysSourceCache = new Map<string, SourceRow>();

  const cachedLinksSource = async (tx: Deps, workspaceId: string): Promise<SourceRow> => {
    const hit = sysSourceCache.get(workspaceId);
    if (hit) return hit;
    const resolved = await ensureLinksSystemSource(tx, workspaceId);
    sysSourceCache.set(workspaceId, resolved);
    return resolved;
  };

  const drainOnce = async (): Promise<void> => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (pending.size === 0) return;

    const batch = pending;
    pending = new Map();
    totalBuffered = 0;

    for (const [workspaceId, bucket] of batch) {
      try {
        await runWithWorkspaceScope(workspaceId, () => inTransaction(deps, async (tx) => {
          if (bucket.counts.size > 0) {
            const entries = [...bucket.counts.entries()].sort(([a], [b]) => a.localeCompare(b));
            const ids: string[] = [];
            const deltas: number[] = [];
            const lastAts: string[] = [];
            for (const [id, entry] of entries) {
              ids.push(id);
              deltas.push(entry.delta);
              lastAts.push(entry.lastAt.toISOString());
            }
            await tx.db.execute(
              sql`UPDATE short_links AS s
                  SET click_count = s.click_count + v.delta,
                      updated_at = GREATEST(s.updated_at, v.last_at)
                  FROM unnest(
                    ${sql.param(ids)}::uuid[],
                    ${sql.param(deltas)}::int[],
                    ${sql.param(lastAts)}::timestamptz[]
                  ) AS v(id, delta, last_at)
                  WHERE s.id = v.id`,
            );
          }

          if (bucket.events.length > 0) {
            const sysSource = await cachedLinksSource(tx, workspaceId);
            for (let i = 0; i < bucket.events.length; i += CLICK_EVENT_CHUNK_SIZE) {
              const chunk = bucket.events.slice(i, i + CLICK_EVENT_CHUNK_SIZE);
              await storeAndRouteBatchIn(
                tx,
                sysSource,
                chunk.map((event) => ({ event, stated: false })),
                { skipCdpProjection: true },
              );
            }
          }
        }));
      } catch (err) {
        sysSourceCache.delete(workspaceId);
        throw err;
      }
    }
  };

  const triggerBackgroundFlush = () => {
    if (inFlight || pending.size === 0) return;
    const run = drainOnce()
      .catch((err) => {
        const line = { level: "error", msg: "link click flush failed", ...errorFacts(err) };
        if (deps.log) deps.log(line);
        else process.stderr.write(JSON.stringify(line) + "\n");
      })
      .finally(() => {
        if (inFlight === run) inFlight = null;
        if (pending.size >= CLICK_FLUSH_THRESHOLD || totalBuffered >= CLICK_FLUSH_THRESHOLD) {
          triggerBackgroundFlush();
        } else if (pending.size > 0 && !timer) {
          timer = setTimeout(() => {
            timer = undefined;
            triggerBackgroundFlush();
          }, CLICK_FLUSH_INTERVAL_MS);
          timer.unref?.();
        }
      });
    inFlight = run;
  };

  const record = (workspaceId: string, linkId: string, now: Date, clickEvent?: ArchwayEvent) => {
    let bucket = pending.get(workspaceId);
    if (!bucket) {
      bucket = { counts: new Map(), events: [] };
      pending.set(workspaceId, bucket);
    }
    const prev = bucket.counts.get(linkId);
    if (prev) {
      prev.delta += 1;
      if (now > prev.lastAt) prev.lastAt = now;
    } else {
      bucket.counts.set(linkId, { delta: 1, lastAt: now });
    }
    if (clickEvent) bucket.events.push(clickEvent);
    totalBuffered += 1;

    if (totalBuffered >= CLICK_FLUSH_THRESHOLD) {
      triggerBackgroundFlush();
    } else if (!timer && !inFlight) {
      timer = setTimeout(() => {
        timer = undefined;
        triggerBackgroundFlush();
      }, CLICK_FLUSH_INTERVAL_MS);
      timer.unref?.();
    }
  };

  const flush = async (): Promise<void> => {
    while (inFlight || pending.size > 0) {
      if (inFlight) {
        await inFlight;
        continue;
      }
      const run = drainOnce().finally(() => {
        if (inFlight === run) inFlight = null;
      });
      inFlight = run;
      await run;
    }
  };

  return { record, flush };
}

export function mountPublicLinkRoutes(
  app: Hono<PubEnv>,
  deps: Deps,
): { readonly flushPendingLinkClicks: () => Promise<void> } {
  const clickBuffer = createLinkClickBuffer(deps);

  app.get("/.well-known/apple-app-site-association", async (c) => {
    const cfg = await resolveDomainConfigForWellKnown(deps, c);
    if (!cfg || !cfg.appleTeamId || cfg.appleBundleIds.length === 0) {
      return c.json({ error: "not_found" }, 404);
    }
    const doc = buildAppleAppSiteAssociation({
      teamId: cfg.appleTeamId,
      bundleIds: cfg.appleBundleIds,
      paths: cfg.applePaths.length > 0 ? cfg.applePaths : undefined,
      appClipIds: cfg.appleAppClipIds.length > 0 ? cfg.appleAppClipIds : undefined,
    });
    return c.json(doc, 200, { "cache-control": "public, max-age=300" });
  });

  app.get("/.well-known/assetlinks.json", async (c) => {
    const cfg = await resolveDomainConfigForWellKnown(deps, c);
    if (!cfg || !cfg.androidPackageName || cfg.androidSha256Fingerprints.length === 0) {
      return c.json({ error: "not_found" }, 404);
    }
    const doc = buildAndroidAssetLinks({
      packageName: cfg.androidPackageName,
      sha256CertFingerprints: cfg.androidSha256Fingerprints,
    });
    return c.json(doc, 200, { "cache-control": "public, max-age=300" });
  });

  app.get("/l/:code", async (c) => {
    const code = c.req.param("code");
    if (!SHORT_CODE_RE.test(code)) return c.json({ error: "not_found" }, 404);
    const now = nowOf(deps);
    const host = requestHostname(c);

    const [resolved] = await runWithSystemScope(() =>
      deps.db
        .select({ link: shortLinks, cfg: linkDomainConfigs })
        .from(shortLinks)
        .leftJoin(linkDomainConfigs, eq(linkDomainConfigs.workspaceId, shortLinks.workspaceId))
        .where(
          and(
            eq(shortLinks.code, code),
            isNull(shortLinks.disabledAt),
            or(isNull(shortLinks.expiresAt), gt(shortLinks.expiresAt, now)),
            ...(host && host !== deps.linksSharedHost
              ? [
                  or(
                    and(eq(linkDomainConfigs.customDomain, host), isNotNull(linkDomainConfigs.domainVerifiedAt)),
                    sql`NOT EXISTS (SELECT 1 FROM ${linkDomainConfigs} d WHERE d.custom_domain = ${host} AND d.domain_verified_at IS NOT NULL)`,
                  ),
                ]
              : []),
          ),
        )
        .limit(1),
    );
    if (!resolved) return c.json({ error: "not_found" }, 404);
    const { link, cfg } = resolved;

    const platform = detectCoarsePlatform(c.req.query("platform"), c.req.header("user-agent"));
    const forceWebFallback = c.req.query("fallback") === "web";
    const stitchTokenParam = c.req.query("stitch_token")?.trim();
    const resolvedWebTarget = appendUtmParams(link.targetUrl, link.utmParams);
    // Only the visitor's redirect gets the ad click IDs. The deferred intents and the click event never do.
    const visitorWebTarget = withIncomingClickIds(resolvedWebTarget, new URL(c.req.url).searchParams);
    const counted = isCountedClick(c.req.method, (name) => c.req.header(name));
    const expiresAt = new Date(now.getTime() + DEFERRED_TTL_MS);

    const verifiedStitch =
      deps.cdpEnabled && stitchTokenParam
        ? verifyCustomerTokenAnyKey(stitchTokenParam, deps, link.workspaceId)
        : null;
    // A `_kx` that does not verify (expired, tampered, another vendor's) is ignored here; it still reaches the web target like any click id.
    const clickTokenParam = c.req.query("_kx");
    const clickProfileId = deps.cdpEnabled
      ? profileOfClickToken(deps, clickTokenParam, { workspaceId: link.workspaceId, linkId: link.id })
      : null;

    let deferredMechanism: DeferredLinkMechanism | null = null;
    let deferredToken: string | null = null;
    if (!forceWebFallback && platform === "android" && !link.androidFallbackUrl && cfg?.androidPackageName) {
      deferredMechanism = "play_install_referrer";
      deferredToken = generateShortCode(24);
    } else if (!forceWebFallback && platform === "ios" && (link.iosFallbackUrl || cfg?.iosAppStoreUrl)) {
      deferredMechanism = "ios_paste_control";
      deferredToken = generateShortCode(24);
    }

    const clickUuid = randomUUID();
    const targetHost = new URL(resolvedWebTarget).hostname;
    const parsedClick = parseEvent(
      {
        protocol_version: "archway.event.v1",
        event_id: `lnk_clk_${clickUuid}`,
        event_name: "link_clicked",
        type: "track",
        occurred_at: now.toISOString(),
        source: "server",
        environment: "production",
        identity: { instance_id: `lnk_clk_${clickUuid}` },
        consent: { scope: "unknown" },
        properties: {
          link_id: link.id,
          code: link.code,
          target_host: targetHost,
          platform_hint: platform,
          ...(link.campaignId ? { campaign_id: link.campaignId } : {}),
          ...(link.appRoute ? { app_route: link.appRoute } : {}),
          ...(deferredMechanism ? { deferred_mechanism: deferredMechanism } : {}),
          ...(Object.keys(link.utmParams).length > 0 ? { utm_params: link.utmParams } : {}),
        },
      },
      { now, source: "server", environment: "production", consent: { scope: "unknown" } },
    );

    if (verifiedStitch?.ok || (deferredMechanism && deferredToken)) {
      await runWithWorkspaceScope(link.workspaceId, () => inTransaction(deps, async (tx) => {
        const deferredProfileId = deferredMechanism ? clickProfileId : null;
        await acquireErasureLocks(tx.db, [
          ...(verifiedStitch?.ok ? [profileLockKey(link.workspaceId, verifiedStitch.profileId)] : []),
          ...(deferredProfileId ? [profileLockKey(link.workspaceId, deferredProfileId)] : []),
        ]);
        if (verifiedStitch?.ok) {
          const tombstoned = await isProfileTombstoned(tx.db, link.workspaceId, verifiedStitch.profileId);
          if (!tombstoned) {
            const stitchRawToken = generateShortCode(24);
            await tx.db.insert(deferredLinkIntents).values({
              workspaceId: link.workspaceId,
              linkId: link.id,
              tokenHash: sha256Hex(stitchRawToken),
              mechanism: "cdp_identity_stitch",
              profileId: verifiedStitch.profileId,
              targetUrl: resolvedWebTarget,
              appRoute: link.appRoute,
              campaignId: link.campaignId,
              utmParams: link.utmParams,
              expiresAt,
              createdAt: now,
            });
          }
        }

        if (deferredMechanism && deferredToken) {
          // The app that installs from this click resolves the intent with its instance id, which then binds to the clicked-for profile.
          const intentProfileId = deferredProfileId && !(await isProfileTombstoned(tx.db, link.workspaceId, deferredProfileId))
            ? deferredProfileId
            : null;
          await tx.db.insert(deferredLinkIntents).values({
            workspaceId: link.workspaceId,
            linkId: link.id,
            tokenHash: sha256Hex(deferredToken),
            mechanism: deferredMechanism,
            profileId: intentProfileId,
            targetUrl: resolvedWebTarget,
            appRoute: link.appRoute,
            campaignId: link.campaignId,
            utmParams: link.utmParams,
            expiresAt,
            createdAt: now,
          });
        }
      }));
    }

    if (counted) clickBuffer.record(link.workspaceId, link.id, now, parsedClick.ok ? parsedClick.event : undefined);

    if (!forceWebFallback && platform === "android" && link.androidFallbackUrl) {
      c.header("cache-control", "no-store");
      c.header("referrer-policy", "no-referrer");
      return c.redirect(link.androidFallbackUrl, 302);
    }
    if (deferredMechanism === "play_install_referrer" && deferredToken && cfg?.androidPackageName) {
      const playUrl = buildPlayStoreDeferredUrl(cfg.androidPackageName, deferredToken);
      c.header("cache-control", "no-store");
      c.header("referrer-policy", "no-referrer");
      return c.redirect(playUrl, 302);
    }
    if (deferredMechanism === "ios_paste_control" && deferredToken) {
      const appStoreUrl = link.iosFallbackUrl ?? cfg?.iosAppStoreUrl ?? resolvedWebTarget;
      const scriptNonce = randomBytes(16).toString("base64");
      const html = buildAppStoreFallbackHtml({
        brandName: cfg?.brandName ?? "Archway",
        appStoreUrl,
        webFallbackUrl: visitorWebTarget,
        deferredToken,
        scriptNonce,
      });
      return c.html(html, 200, {
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy":
          `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${scriptNonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      });
    }

    c.header("cache-control", counted && stitchTokenParam === undefined && clickTokenParam === undefined ? CLICK_REUSE_CACHE_CONTROL : "no-store");
    c.header("referrer-policy", "no-referrer");
    return c.redirect(visitorWebTarget, 302);
  });

  return { flushPendingLinkClicks: clickBuffer.flush };
}

export function mountPubLinkRoutes(pub: Hono<PubEnv>, deps: Deps): void {
  pub.get("/links/resolve", async (c) => {
    const code = c.req.query("code")?.trim() ?? "";
    if (!SHORT_CODE_RE.test(code)) return c.json({ error: "invalid_code" }, 400);
    const now = nowOf(deps);
    const [link] = await deps.db
      .select()
      .from(shortLinks)
      .where(
        and(
          eq(shortLinks.workspaceId, c.var.source.workspaceId),
          eq(shortLinks.code, code),
          isNull(shortLinks.disabledAt),
          or(isNull(shortLinks.expiresAt), gt(shortLinks.expiresAt, now)),
        ),
      )
      .limit(1);
    if (!link) return c.json({ error: "not_found" }, 404);
    return c.json({
      link_id: link.id,
      code: link.code,
      target_url: appendUtmParams(link.targetUrl, link.utmParams),
      app_route: link.appRoute,
      campaign_id: link.campaignId,
      utm_params: link.utmParams,
      metadata: link.metadata,
    });
  });

  const DeferredResolveSchema = z.object({
    mechanism: z.enum(DEFERRED_LINK_MECHANISMS),
    deferred_token: z.string().min(8).max(256).optional(),
    customer_token: z.string().min(16).max(2048).optional(),
    instance_id: z.string().min(1).max(128).optional(),
    user_id: z.string().min(1).max(128).optional(),
    consent_scope: z.enum(["marketing", "analytics", "denied", "unknown"]).optional(),
  });

  pub.post("/links/deferred/resolve", async (c) => {
    const rawBody = c.var.hasParsedBody ? c.var.parsedBody : await c.req.json().catch(() => null);
    const parsedBody = DeferredResolveSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return c.json({ error: "invalid_body", issues: parsedBody.error.issues }, 400);
    }
    const { mechanism, deferred_token, customer_token, instance_id, user_id, consent_scope } = parsedBody.data;
    const source = c.var.source;
    const workspaceId = source.workspaceId;
    const now = nowOf(deps);

    // What the request states is read before a token is used, with the call that the collection routes use. The event of the resolve carries the visitor and the consent that the request states, and ingest records
    // a withdrawal from it, so an earlier order of that visitor must stop being readable; the step would never see that event otherwise. It is read whether or not the token is valid, as a collection route reads a
    // request that it rejects later. The consent is the one that the request states: with no `consent_scope` the source's default is no statement.
    const instance = instance_id?.trim();
    const user = user_id?.trim();
    await attributeRequest(deps, source, [{
      event_id: `lnk_def_${randomUUID()}`, event_name: "deferred_link_resolved", type: "track", occurred_at: now.toISOString(),
      identity: { ...(instance ? { instance_id: instance } : {}), ...(user ? { user_id: user } : {}) },
      ...(consent_scope !== undefined ? { consent: { scope: consent_scope } } : {}),
    }], {});

    if (mechanism === "cdp_identity_stitch") {
      if (!deps.cdpEnabled) return c.json({ error: "cdp_disabled" }, 404);
      if (!customer_token) return c.json({ error: "customer_token_required" }, 400);
      const verified = verifyCustomerTokenAnyKey(customer_token, deps, workspaceId);
      if (!verified.ok) return c.json({ error: "unauthorized" }, 401);

      const consumed = await inTransaction(deps, async (tx) => {
        const cleanInstanceId = instance_id?.trim() || undefined;
        const scope = consent_scope ?? source.defaultConsentScope;
        const canBindInstance = Boolean(cleanInstanceId && !isPoisonIdentityId(cleanInstanceId) && (scope === "analytics" || scope === "marketing"));

        const candidateKeys = [`uid:${verified.profileId}`, ...(cleanInstanceId ? [`iid:${cleanInstanceId}`] : [])];
        const mappedProfiles = await resolveBatchCdpProfileIds(tx, workspaceId, candidateKeys);
        const allLocks = [
          ...erasureGuardsForKeys(workspaceId, candidateKeys).lockKeys,
          profileLockKey(workspaceId, verified.profileId),
          ...mappedProfiles.map((pid) => profileLockKey(workspaceId, pid)),
        ];
        await acquireErasureLocks(tx.db, allLocks);

        if (await isProfileTombstoned(tx.db, workspaceId, verified.profileId)) {
          return null;
        }
        const res = await tx.db.execute<{
          id: string;
          link_id: string;
          target_url: string;
          app_route: string | null;
          campaign_id: string | null;
          utm_params: Record<string, string>;
        }>(
          sql`UPDATE deferred_link_intents
              SET consumed_at = ${now.toISOString()}::timestamptz
              WHERE id = (
                SELECT id FROM deferred_link_intents
                WHERE workspace_id = ${workspaceId}::uuid
                  AND profile_id = ${verified.profileId}::uuid
                  AND mechanism = 'cdp_identity_stitch'
                  AND consumed_at IS NULL
                  AND expires_at > ${now.toISOString()}::timestamptz
                ORDER BY created_at DESC
                LIMIT 1
                FOR UPDATE SKIP LOCKED
              )
              RETURNING id, link_id, target_url, app_route, campaign_id, utm_params`,
        );
        const row = res.rows[0];
        if (!row) return null;

        const profileRefSource: SourceRow = { ...source, userIdKind: "profile" };

        if (canBindInstance && cleanInstanceId) {
          await stitchAppInstanceToProfile(
            tx,
            workspaceId,
            verified.profileId,
            cleanInstanceId,
            `lnk_stitch_${row.id}`,
            now.toISOString(),
          );
        }

        const ev = parseEvent(
          {
            protocol_version: "archway.event.v1",
            event_id: `lnk_def_${randomUUID()}`,
            event_name: "deferred_link_resolved",
            type: "track",
            occurred_at: now.toISOString(),
            source: "server",
            environment: source.environment,
            identity: { user_id: verified.profileId },
            consent: { scope },
            properties: {
              link_id: row.link_id,
              mechanism,
              target_url: row.target_url,
              ...(row.app_route ? { app_route: row.app_route } : {}),
              ...(row.campaign_id ? { campaign_id: row.campaign_id } : {}),
              ...(row.utm_params && Object.keys(row.utm_params).length > 0 ? { utm_params: row.utm_params } : {}),
            },
          },
          { now, source: "server", environment: source.environment, consent: { scope } },
        );
        if (ev.ok) {
          await storeAndRouteIn(tx, profileRefSource, ev.event, consent_scope !== undefined, undefined, undefined, {
            prelocked: true,
          });
        }
        return row;
      });

      if (!consumed) return c.json({ error: "deferred_intent_not_found" }, 404);
      return c.json({
        ok: true,
        mechanism,
        link_id: consumed.link_id,
        target_url: consumed.target_url,
        app_route: consumed.app_route,
        campaign_id: consumed.campaign_id,
        utm_params: consumed.utm_params ?? {},
      });
    }

    if (!deferred_token) return c.json({ error: "deferred_token_required" }, 400);
    const normalizedToken = normalizeDeferredTokenInput(deferred_token);
    if (!/^[A-Za-z0-9._-]{8,128}$/.test(normalizedToken)) {
      return c.json({ error: "invalid_deferred_token" }, 400);
    }
    const tokenHash = sha256Hex(normalizedToken);

    const consumed = await inTransaction(deps, async (tx) => {
      const cleanInstance = instance_id?.trim() || undefined;
      const cleanUser = user_id?.trim() || undefined;
      const scope = consent_scope ?? source.defaultConsentScope;
      // A click with a valid `_kx` left its profile on the intent. Its keys join the one lock call, so binding the instance below takes no new lock.
      const intentProfileId = cleanInstance ? await pendingIntentProfile(tx, workspaceId, tokenHash, mechanism, now) : null;
      const preCandidateKeys = [
        ...(cleanInstance ? [`iid:${cleanInstance}`] : []),
        ...(cleanUser ? [`uid:${cleanUser}`] : []),
        ...(intentProfileId && cleanInstance ? instanceBindPersonKeys(intentProfileId, cleanInstance) : []),
      ];
      const prelockedProfileIds = new Set<string>();
      if (preCandidateKeys.length > 0) {
        const mappedProfiles = await resolveBatchCdpProfileIds(tx, workspaceId, preCandidateKeys);
        for (const pid of mappedProfiles) prelockedProfileIds.add(pid);
        await acquireErasureLocks(tx.db, [
          ...erasureGuardsForKeys(workspaceId, preCandidateKeys).lockKeys,
          ...mappedProfiles.map((pid) => profileLockKey(workspaceId, pid)),
        ]);
      }

      const res = await tx.db.execute<{
        id: string;
        link_id: string;
        target_url: string;
        app_route: string | null;
        campaign_id: string | null;
        utm_params: Record<string, string>;
        profile_id: string | null;
      }>(
        sql`UPDATE deferred_link_intents
            SET consumed_at = ${now.toISOString()}::timestamptz
            WHERE workspace_id = ${workspaceId}::uuid
              AND token_hash = ${tokenHash}
              AND mechanism = ${mechanism}
              AND consumed_at IS NULL
              AND expires_at > ${now.toISOString()}::timestamptz
            RETURNING id, link_id, target_url, app_route, campaign_id, utm_params, profile_id`,
      );
      const row = res.rows[0];
      if (!row) return null;

      if (cleanInstance && intentProfileId && row.profile_id && canonicalUuid(String(row.profile_id)) === intentProfileId) {
        await bindInstanceToProfile(tx, {
          workspaceId,
          profileId: intentProfileId,
          instanceId: cleanInstance,
          scope,
          eventId: `lnk_kx_${row.id}`,
          nowIso: now.toISOString(),
          prelockedProfileIds,
        });
      }

      const identityBlock =
        cleanInstance || cleanUser
          ? {
              ...(cleanInstance ? { instance_id: cleanInstance } : {}),
              ...(cleanUser ? { user_id: cleanUser } : {}),
            }
          : { instance_id: `lnk_def_${row.id}` };
      const ev = parseEvent(
        {
          protocol_version: "archway.event.v1",
          event_id: `lnk_def_${randomUUID()}`,
          event_name: "deferred_link_resolved",
          type: "track",
          occurred_at: now.toISOString(),
          source: "server",
          environment: source.environment,
          identity: identityBlock,
          consent: { scope },
          properties: {
            link_id: row.link_id,
            mechanism,
            target_url: row.target_url,
            ...(row.app_route ? { app_route: row.app_route } : {}),
            ...(row.campaign_id ? { campaign_id: row.campaign_id } : {}),
            ...(row.utm_params && Object.keys(row.utm_params).length > 0 ? { utm_params: row.utm_params } : {}),
          },
        },
        { now, source: "server", environment: source.environment, consent: { scope } },
      );
      if (ev.ok) {
        await storeAndRouteIn(tx, source, ev.event, consent_scope !== undefined, undefined, undefined, {
          prelocked: preCandidateKeys.length > 0,
        });
      }
      return row;
    });

    if (!consumed) return c.json({ error: "deferred_intent_not_found" }, 404);
    return c.json({
      ok: true,
      mechanism,
      link_id: consumed.link_id,
      target_url: consumed.target_url,
      app_route: consumed.app_route,
      campaign_id: consumed.campaign_id,
      utm_params: consumed.utm_params ?? {},
    });
  });

  const ClickTokenStitchSchema = z.object({
    click_token: z.string().min(1).max(MAX_CLICK_TOKEN_LENGTH),
    instance_id: z.string().min(1).max(128),
    consent_scope: z.enum(["marketing", "analytics", "denied", "unknown"]).optional(),
  });

  // The landing page of a message link posts the `_kx` it arrived with and its own instance id. A valid token binds the instance to the token's profile
  // (attribution-loop.ts). Any outcome other than a bad body or an invalid token is `{ stitched: false }`, without the reason.
  pub.post("/links/click-token/stitch", async (c) => {
    const rawBody = c.var.hasParsedBody ? c.var.parsedBody : await c.req.json().catch(() => null);
    const parsedBody = ClickTokenStitchSchema.safeParse(rawBody);
    if (!parsedBody.success) return c.json({ error: "invalid_body", issues: parsedBody.error.issues }, 400);
    if (!deps.cdpEnabled) return c.json({ error: "cdp_disabled" }, 404);
    const { click_token, instance_id, consent_scope } = parsedBody.data;
    const source = c.var.source;
    const now = nowOf(deps);
    const instance = instance_id.trim();
    // As on the deferred resolve: what the request states is read whether or not the token is valid.
    await attributeRequest(deps, source, [{
      event_id: `lnk_kx_${randomUUID()}`, event_name: "click_token_resolved", type: "track", occurred_at: now.toISOString(),
      identity: instance ? { instance_id: instance } : {},
      ...(consent_scope !== undefined ? { consent: { scope: consent_scope } } : {}),
    }], {});

    const profileId = profileOfClickToken(deps, click_token, { workspaceId: source.workspaceId });
    if (!profileId) return c.json({ error: "invalid_click_token" }, 401);
    const outcome = await inTransaction(deps, (tx) => bindInstanceToProfile(tx, {
      workspaceId: source.workspaceId, profileId, instanceId: instance, scope: consent_scope ?? source.defaultConsentScope,
      eventId: `lnk_kx_${randomUUID()}`, nowIso: now.toISOString(),
    }));
    return c.json({ stitched: outcome.stitched }, 200, { "cache-control": "no-store" });
  });
}

const LinkConfigInputSchema = z.object({
  custom_domain: z.string().min(1).max(253).nullable().optional(),
  brand_name: z.string().min(1).max(120).optional(),
  apple_team_id: z.string().min(1).max(20).nullable().optional(),
  apple_bundle_ids: z.array(z.string().min(1).max(128)).max(20).optional(),
  apple_app_clip_ids: z.array(z.string().min(1).max(128)).max(20).optional(),
  apple_paths: z.array(z.string().min(1).max(256)).max(32).optional(),
  ios_app_store_url: z.string().min(1).max(2048).nullable().optional(),
  android_package_name: z.string().min(1).max(128).nullable().optional(),
  android_sha256_fingerprints: z.array(z.string().min(1).max(128)).max(20).optional(),
  default_fallback_url: z.string().min(1).max(2048).nullable().optional(),
});

const UtmMapSchema = z.record(z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/), z.string().max(256));

const CreateLinkInputSchema = z.object({
  code: z.string().regex(SHORT_CODE_RE).optional(),
  target_url: z.string().min(1).max(2048),
  app_route: z.string().max(1024).nullable().optional(),
  ios_fallback_url: z.string().max(2048).nullable().optional(),
  android_fallback_url: z.string().max(2048).nullable().optional(),
  campaign_id: z.string().max(128).nullable().optional(),
  utm_params: UtmMapSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  expires_at: z.iso.datetime({ offset: true }).nullable().optional(),
});

const PatchLinkInputSchema = CreateLinkInputSchema.omit({ code: true }).partial().extend({
  disabled: z.boolean().optional(),
});

const CreateDeferredIntentSchema = z.object({
  mechanism: z.enum(DEFERRED_LINK_MECHANISMS),
  profile_id: z.string().uuid().optional(),
  ttl_seconds: z.number().int().min(60).max(7 * 86_400).optional(),
});

export function mountAdminLinkRoutes(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<WorkspaceRow | undefined>,
): void {
  const linkOf = async (workspaceId: string, id: string): Promise<ShortLinkRow | undefined> => {
    if (!UUID_RE.test(id)) return undefined;
    const [row] = await deps.db
      .select()
      .from(shortLinks)
      .where(and(eq(shortLinks.id, id), eq(shortLinks.workspaceId, workspaceId)))
      .limit(1);
    return row;
  };

  admin.get("/workspaces/:ws/links/config", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const [cfg] = await deps.db
      .select()
      .from(linkDomainConfigs)
      .where(eq(linkDomainConfigs.workspaceId, w.id))
      .limit(1);
    if (!cfg) return c.json({ workspace_id: w.id, configured: false });
    return c.json({ configured: true, ...configView(cfg) });
  });

  admin.put("/workspaces/:ws/links/config", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = LinkConfigInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    const d = body.data;

    let customDomain: string | null = null;
    if (d.custom_domain != null) {
      const normalized = d.custom_domain.trim().toLowerCase().replace(/(?<!\.)\.+$/, "");
      if (!CUSTOM_DOMAIN_RE.test(normalized)) {
        return c.json({ error: "invalid_custom_domain" }, 400);
      }
      if (normalized === deps.linksSharedHost || normalized === requestHostname(c)) {
        return c.json({ error: "reserved_custom_domain" }, 400);
      }
      customDomain = normalized;
    }

    let iosAppStoreUrl: string | null = null;
    if (d.ios_app_store_url != null) {
      const check = validateSafeLinkUrl(d.ios_app_store_url);
      if (!check.ok) return c.json({ error: check.error, field: "ios_app_store_url" }, 400);
      iosAppStoreUrl = check.url;
    }

    let defaultFallbackUrl: string | null = null;
    if (d.default_fallback_url != null) {
      const check = validateSafeLinkUrl(d.default_fallback_url);
      if (!check.ok) return c.json({ error: check.error, field: "default_fallback_url" }, 400);
      defaultFallbackUrl = check.url;
    }

    const appleTeamId = d.apple_team_id?.trim().toUpperCase() || null;
    const appleBundleIds = d.apple_bundle_ids ?? [];
    const appleAppClipIds = d.apple_app_clip_ids ?? [];
    const applePaths = d.apple_paths ?? ["/l/*", "/go/*"];
    if (appleTeamId || appleBundleIds.length > 0) {
      if (!appleTeamId || appleBundleIds.length === 0) {
        return c.json({ error: "apple_team_id_and_bundle_ids_required_together" }, 400);
      }
      try {
        buildAppleAppSiteAssociation({
          teamId: appleTeamId,
          bundleIds: appleBundleIds,
          appClipIds: appleAppClipIds,
          paths: applePaths,
        });
      } catch (err) {
        return c.json({ error: "invalid_apple_config", detail: (err as Error).message }, 400);
      }
    }

    const androidPackageName = d.android_package_name?.trim() || null;
    const androidSha256Fingerprints = (d.android_sha256_fingerprints ?? []).map((fp) => fp.trim().toUpperCase());
    if (androidPackageName || androidSha256Fingerprints.length > 0) {
      if (!androidPackageName || androidSha256Fingerprints.length === 0) {
        return c.json({ error: "android_package_and_fingerprints_required_together" }, 400);
      }
      try {
        buildAndroidAssetLinks({
          packageName: androidPackageName,
          sha256CertFingerprints: androidSha256Fingerprints,
        });
      } catch (err) {
        return c.json({ error: "invalid_android_config", detail: (err as Error).message }, 400);
      }
    }

    const now = nowOf(deps);
    try {
      const [saved] = await deps.db
        .insert(linkDomainConfigs)
        .values({
          workspaceId: w.id,
          customDomain,
          brandName: d.brand_name?.trim() || "Archway",
          appleTeamId,
          appleBundleIds,
          appleAppClipIds,
          applePaths,
          iosAppStoreUrl,
          androidPackageName,
          androidSha256Fingerprints,
          defaultFallbackUrl,
          domainVerifiedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: linkDomainConfigs.workspaceId,
          set: {
            customDomain,
            brandName: d.brand_name?.trim() || "Archway",
            appleTeamId,
            appleBundleIds,
            appleAppClipIds,
            applePaths,
            iosAppStoreUrl,
            androidPackageName,
            androidSha256Fingerprints,
            defaultFallbackUrl,
            domainVerifiedAt: null,
            updatedAt: now,
          },
        })
        .returning();
      return c.json({ configured: true, ...configView(saved!) });
    } catch (err) {
      const code = (err as { code?: string; cause?: { code?: string } })?.code ??
        (err as { cause?: { code?: string } })?.cause?.code;
      if (code === "23505") return c.json({ error: "custom_domain_conflict" }, 409);
      throw err;
    }
  });

  admin.post("/workspaces/:ws/links/verify-domain", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const [cfg] = await deps.db
      .select()
      .from(linkDomainConfigs)
      .where(eq(linkDomainConfigs.workspaceId, w.id))
      .limit(1);
    if (!cfg || !cfg.customDomain) {
      return c.json({ error: "custom_domain_not_configured" }, 400);
    }

    const expected = {
      ...(cfg.appleTeamId && cfg.appleBundleIds.length > 0
        ? {
            apple: {
              teamId: cfg.appleTeamId,
              bundleIds: cfg.appleBundleIds,
              appClipIds: cfg.appleAppClipIds,
              paths: cfg.applePaths,
            },
          }
        : {}),
      ...(cfg.androidPackageName && cfg.androidSha256Fingerprints.length > 0
        ? {
            android: {
              packageName: cfg.androidPackageName,
              sha256CertFingerprints: cfg.androidSha256Fingerprints,
            },
          }
        : {}),
    };
    if (!expected.apple && !expected.android) {
      return c.json({ error: "no_app_associations_configured" }, 400);
    }

    let targetOrigin = `https://${cfg.customDomain}`;
    let fetchImpl: typeof fetch;
    let allowLoopback = false;

    if (deps.linksLoopbackOrigin) {
      const loopbackUrl = new URL(deps.linksLoopbackOrigin);
      targetOrigin = loopbackUrl.origin;
      allowLoopback = true;
      const customDomain = cfg.customDomain;
      fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const reqUrl = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        return new Promise<Response>((resolve, reject) => {
          const req = httpRequest(
            {
              hostname: loopbackUrl.hostname,
              port: loopbackUrl.port ? Number(loopbackUrl.port) : 80,
              path: `${reqUrl.pathname}${reqUrl.search}`,
              method: init?.method ?? "GET",
              headers: { host: customDomain, accept: "application/json" },
              signal: init?.signal ?? undefined,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () => {
                const respHeaders = new Headers();
                for (const [k, v] of Object.entries(res.headers)) {
                  if (Array.isArray(v)) {
                    for (const item of v) respHeaders.append(k, item);
                  } else if (v !== undefined) {
                    respHeaders.set(k, v);
                  }
                }
                resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500, headers: respHeaders }));
              });
            },
          );
          req.once("error", reject);
          req.end();
        });
      }) as typeof fetch;
    } else {
      const resolved = await resolvePublicDnsBounded(cfg.customDomain);
      if (!resolved.ok) {
        return c.json(
          {
            ok: false,
            origin: targetOrigin,
            error: resolved.kind === "blocked" ? "ssrf_blocked_domain" : "dns_lookup_failed",
            apple: { checked: false, ok: false, reason: resolved.error },
            android: { checked: false, ok: false, reason: resolved.error },
          },
          400,
        );
      }
      fetchImpl = createPinnedFetch(cfg.customDomain, resolved.addresses);
    }

    const result = await verifyCustomLinkDomain(targetOrigin, expected, {
      allowLoopback,
      fetch: fetchImpl,
      timeoutMs: 8_000,
    });
    if (result.ok) {
      const now = nowOf(deps);
      const updated = await deps.db
        .update(linkDomainConfigs)
        .set({ domainVerifiedAt: now, updatedAt: now })
        .where(and(eq(linkDomainConfigs.workspaceId, w.id), eq(linkDomainConfigs.updatedAt, cfg.updatedAt)))
        .returning({ workspaceId: linkDomainConfigs.workspaceId });
      if (updated.length === 0) {
        return c.json({ ok: false, error: "config_changed_during_verification" }, 409);
      }
    }
    return c.json(result);
  });

  admin.get("/workspaces/:ws/links", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawLimit = c.req.query("limit");
    const limit = rawLimit ? Math.min(200, Math.max(1, Number.parseInt(rawLimit, 10) || 50)) : 50;
    const [cfg] = await deps.db
      .select({ customDomain: linkDomainConfigs.customDomain })
      .from(linkDomainConfigs)
      .where(eq(linkDomainConfigs.workspaceId, w.id))
      .limit(1);
    const rows = await deps.db
      .select()
      .from(shortLinks)
      .where(eq(shortLinks.workspaceId, w.id))
      .orderBy(desc(shortLinks.createdAt))
      .limit(limit);
    return c.json({ links: rows.map((r) => linkView(r, cfg?.customDomain ?? null)) });
  });

  admin.post("/workspaces/:ws/links", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const parsed = CreateLinkInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const d = parsed.data;

    const targetCheck = validateSafeLinkUrl(d.target_url);
    if (!targetCheck.ok) return c.json({ error: targetCheck.error, field: "target_url" }, 400);
    const routeCheck = validateSafeAppRoute(d.app_route);
    if (!routeCheck.ok) return c.json({ error: routeCheck.error, field: "app_route" }, 400);

    let iosFallback: string | null = null;
    if (d.ios_fallback_url) {
      const check = validateSafeLinkUrl(d.ios_fallback_url);
      if (!check.ok) return c.json({ error: check.error, field: "ios_fallback_url" }, 400);
      iosFallback = check.url;
    }
    let androidFallback: string | null = null;
    if (d.android_fallback_url) {
      const check = validateSafeLinkUrl(d.android_fallback_url);
      if (!check.ok) return c.json({ error: check.error, field: "android_fallback_url" }, 400);
      androidFallback = check.url;
    }

    const [cfg] = await deps.db
      .select({ customDomain: linkDomainConfigs.customDomain })
      .from(linkDomainConfigs)
      .where(eq(linkDomainConfigs.workspaceId, w.id))
      .limit(1);
    const code = d.code ?? generateShortCode(8);
    const now = nowOf(deps);
    const [created] = await deps.db
      .insert(shortLinks)
      .values({
        workspaceId: w.id,
        code,
        targetUrl: targetCheck.url,
        appRoute: routeCheck.route ?? null,
        iosFallbackUrl: iosFallback,
        androidFallbackUrl: androidFallback,
        campaignId: d.campaign_id ?? null,
        utmParams: d.utm_params ?? {},
        metadata: d.metadata ?? {},
        expiresAt: d.expires_at ? new Date(d.expires_at) : null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();
    if (!created) return c.json({ error: "code_conflict" }, 409);
    return c.json(linkView(created, cfg?.customDomain ?? null), 201);
  });

  admin.get("/workspaces/:ws/links/:id", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const link = w ? await linkOf(w.id, c.req.param("id")) : undefined;
    if (!w || !link) return c.json({ error: "not_found" }, 404);
    const [cfg] = await deps.db
      .select({ customDomain: linkDomainConfigs.customDomain })
      .from(linkDomainConfigs)
      .where(eq(linkDomainConfigs.workspaceId, w.id))
      .limit(1);
    return c.json(linkView(link, cfg?.customDomain ?? null));
  });

  admin.patch("/workspaces/:ws/links/:id", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const existing = w ? await linkOf(w.id, c.req.param("id")) : undefined;
    if (!w || !existing) return c.json({ error: "not_found" }, 404);
    const parsed = PatchLinkInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const d = parsed.data;

    let nextTarget = existing.targetUrl;
    if (d.target_url !== undefined) {
      const check = validateSafeLinkUrl(d.target_url);
      if (!check.ok) return c.json({ error: check.error, field: "target_url" }, 400);
      nextTarget = check.url;
    }
    let nextRoute = existing.appRoute;
    if (d.app_route !== undefined) {
      const check = validateSafeAppRoute(d.app_route);
      if (!check.ok) return c.json({ error: check.error, field: "app_route" }, 400);
      nextRoute = check.route ?? null;
    }
    let nextIosFallback = existing.iosFallbackUrl;
    if (d.ios_fallback_url !== undefined) {
      if (d.ios_fallback_url === null) nextIosFallback = null;
      else {
        const check = validateSafeLinkUrl(d.ios_fallback_url);
        if (!check.ok) return c.json({ error: check.error, field: "ios_fallback_url" }, 400);
        nextIosFallback = check.url;
      }
    }
    let nextAndroidFallback = existing.androidFallbackUrl;
    if (d.android_fallback_url !== undefined) {
      if (d.android_fallback_url === null) nextAndroidFallback = null;
      else {
        const check = validateSafeLinkUrl(d.android_fallback_url);
        if (!check.ok) return c.json({ error: check.error, field: "android_fallback_url" }, 400);
        nextAndroidFallback = check.url;
      }
    }
    const now = nowOf(deps);
    const [updated] = await deps.db
      .update(shortLinks)
      .set({
        targetUrl: nextTarget,
        appRoute: nextRoute,
        iosFallbackUrl: nextIosFallback,
        androidFallbackUrl: nextAndroidFallback,
        ...(d.campaign_id !== undefined ? { campaignId: d.campaign_id } : {}),
        ...(d.utm_params !== undefined ? { utmParams: d.utm_params } : {}),
        ...(d.metadata !== undefined ? { metadata: d.metadata } : {}),
        ...(d.expires_at !== undefined ? { expiresAt: d.expires_at ? new Date(d.expires_at) : null } : {}),
        ...(d.disabled !== undefined ? { disabledAt: d.disabled ? now : null } : {}),
        updatedAt: now,
      })
      .where(eq(shortLinks.id, existing.id))
      .returning();
    const [cfg] = await deps.db
      .select({ customDomain: linkDomainConfigs.customDomain })
      .from(linkDomainConfigs)
      .where(eq(linkDomainConfigs.workspaceId, w.id))
      .limit(1);
    return c.json(linkView(updated!, cfg?.customDomain ?? null));
  });

  admin.delete("/workspaces/:ws/links/:id", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const existing = w ? await linkOf(w.id, c.req.param("id")) : undefined;
    if (!w || !existing) return c.json({ error: "not_found" }, 404);
    await deps.db.delete(shortLinks).where(eq(shortLinks.id, existing.id));
    return c.json({ deleted: true, id: existing.id });
  });

  admin.get("/workspaces/:ws/links/:id/qr.svg", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const link = w ? await linkOf(w.id, c.req.param("id")) : undefined;
    if (!w || !link) return c.json({ error: "not_found" }, 404);
    const [cfg] = await deps.db
      .select({ customDomain: linkDomainConfigs.customDomain })
      .from(linkDomainConfigs)
      .where(eq(linkDomainConfigs.workspaceId, w.id))
      .limit(1);
    const baseUrlParam = c.req.query("base_url")?.trim();
    let shortUrl: string;
    if (baseUrlParam) {
      const check = validateSafeLinkUrl(baseUrlParam);
      if (!check.ok) return c.json({ error: check.error, field: "base_url" }, 400);
      shortUrl = `${new URL(check.url).origin}/l/${link.code}`;
    } else if (cfg?.customDomain) {
      shortUrl = `https://${cfg.customDomain}/l/${link.code}`;
    } else {
      return c.json({ error: "link_origin_required", detail: "configure custom_domain or pass base_url" }, 400);
    }
    if (Buffer.byteLength(shortUrl, "utf8") > MAX_QR_UTF8_BYTES) {
      return c.json({ error: "qr_url_too_long", max_bytes: MAX_QR_UTF8_BYTES }, 400);
    }
    const svg = renderQrSvg(shortUrl, { margin: 4 });
    return c.body(svg, 200, {
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": "private, max-age=300",
    });
  });

  admin.post("/workspaces/:ws/links/:id/deferred-intents", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const link = w ? await linkOf(w.id, c.req.param("id")) : undefined;
    if (!w || !link) return c.json({ error: "not_found" }, 404);
    const parsed = CreateDeferredIntentSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const { mechanism, profile_id, ttl_seconds } = parsed.data;
    if (mechanism === "cdp_identity_stitch") {
      if (!deps.cdpEnabled) return c.json({ error: "cdp_disabled" }, 404);
      if (!profile_id) return c.json({ error: "profile_id_required" }, 400);
    }

    const now = nowOf(deps);
    const expiresAt = new Date(now.getTime() + (ttl_seconds ?? 86_400) * 1000);
    const rawToken = generateShortCode(24);
    const resolvedTarget = appendUtmParams(link.targetUrl, link.utmParams);

    const created = await inTransaction(deps, async (tx) => {
      const normalizedPid = profile_id ? canonicalUuid(profile_id) : null;
      if (normalizedPid) {
        await acquireErasureLocks(tx.db, [profileLockKey(w.id, normalizedPid)]);
        if (await isProfileTombstoned(tx.db, w.id, normalizedPid)) {
          return { tombstoned: true as const };
        }
      }
      const [row] = await tx.db
        .insert(deferredLinkIntents)
        .values({
          workspaceId: w.id,
          linkId: link.id,
          tokenHash: sha256Hex(rawToken),
          mechanism,
          profileId: normalizedPid,
          targetUrl: resolvedTarget,
          appRoute: link.appRoute,
          campaignId: link.campaignId,
          utmParams: link.utmParams,
          expiresAt,
          createdAt: now,
        })
        .returning();
      return { tombstoned: false as const, row: row! };
    });

    if (created.tombstoned) {
      return c.json({ error: "profile_erased" }, 409);
    }
    return c.json(
      {
        id: created.row.id,
        link_id: link.id,
        mechanism,
        deferred_token: rawToken,
        expires_at: expiresAt.toISOString(),
      },
      201,
    );
  });
}
