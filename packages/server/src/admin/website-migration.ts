import { isDeepStrictEqual } from "node:util";
import { klaviyoAdapter, segmentConfig } from "@archwayai/connections-destinations";
import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { DbTx } from "../db/client.ts";
import { destinations, sources, workspaces } from "../db/schema.ts";
import { nowOf, type Deps } from "../deps.ts";
import type { DestinationRow } from "../router.ts";
import { sha256Hex } from "../secrets.ts";
import { changeDestinations, destinationFilter, handoffWithinChange, requireWebsiteTestWorkspace } from "./segment-bridge.ts";

const actions = {
  "Identify": { event: "identify", action: "Update profile" },
  "Product Added": { event: "product_added", action: "Create event" },
  "Product Viewed": { event: "product_view", action: "Create event" },
  "Checkout Started": { event: "checkout_started", action: null },
  "Order Completed": { event: "purchase_observed", action: null },
} as const;
const triggers = Object.keys(actions) as (keyof typeof actions)[];
const relayTarget = "Klaviyo (Actions)";
const legacyRelayConfig = segmentConfig.parse({ targets: ["Klaviyo"] });
const manifest = z.strictObject({
  schema_version: z.literal("1"),
  destination: z.literal("Klaviyo"),
  subscriptions: z.array(z.strictObject({ trigger: z.enum(triggers), enabled: z.boolean() })).length(triggers.length),
}).refine(({ subscriptions }) =>
  new Set(subscriptions.map(s => s.trigger)).size === triggers.length &&
  subscriptions.some(s => s.enabled) &&
  subscriptions.every(s => !s.enabled || actions[s.trigger].action !== null));

const source_id = z.uuid().toLowerCase();
const revision = z.string().regex(/^[0-9a-f]{64}$/);
const to = z.enum(["direct", "segment"]);
export const WebsiteMigration = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("inspect"), source_id }),
  z.strictObject({ action: z.literal("review"), source_id, manifest }),
  z.strictObject({ action: z.literal("setup"), source_id, manifest, revision }),
  z.strictObject({ action: z.literal("preview"), source_id, to }),
  z.strictObject({ action: z.literal("apply"), source_id, to, revision }),
]);

function conflict(error: string): never {
  throw new HTTPException(409, { res: Response.json({ error }, { status: 409 }) });
}

export async function checkWebsiteSourceChange(
  tx: DbTx, workspaceId: string,
  { id, environment, default_consent_scope }: { id?: string; environment?: string; default_consent_scope?: string },
) {
  const production = environment === "production";
  const changesPixelPolicy = id && (environment === "preview" || default_consent_scope === "marketing");
  if (!production && !changesPixelPolicy) return;
  // Serialize with changeDestinations before reading the current rehearsal bindings.
  await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for("no key update");
  const rehearsals = await tx.select({ filter: destinations.eventFilter }).from(destinations).where(and(
    eq(destinations.workspaceId, workspaceId), sql`${destinations.eventFilter}->>'rehearsal' = 'website'`,
  ));
  if (production && rehearsals.length) conflict("website_test_workspace_required");
  if (id && rehearsals.some(r => r.filter.source_ids?.includes(id))) conflict("use_rehearsal_controls");
}

function mappingsFor(include: string[]) {
  return triggers.map(trigger => ({ trigger, ...actions[trigger], enabled: include.includes(actions[trigger].event) }));
}

function testRoutes(workspaceId: string, sourceId: string, mappings: ReturnType<typeof mappingsFor>, now: Date) {
  const enabled = mappings.filter(m => m.enabled);
  const filter: DestinationRow["eventFilter"] = {
    source_ids: [sourceId], rehearsal: "website",
    include: enabled.map(m => m.event),
    exclude: mappings.filter(m => !m.enabled).map(m => m.event),
    when: { op: "and", children: [
      { op: "exists", path: "identity.user_id", value: true },
      { op: "or", children: enabled.map(m => ({ op: "and", children: [
        { op: "eq", path: "type", value: m.event === "identify" ? "identify" : "track" },
        { op: "eq", path: "event_name", value: m.event },
      ] })) },
    ] },
  };
  const eventMap = Object.fromEntries(enabled.filter(m => m.action === "Create event").map(m => [m.event, m.trigger]));
  const common = { workspaceId, testMode: true, consentCategory: "marketing" as const };
  return [
    {
      ...common, type: "segment", name: "Website · Segment · " + sourceId, enabled: true,
      config: segmentConfig.parse({ targets: [relayTarget], eventMap }), credentialRef: "WEBSITE_TEST_SEGMENT",
      eventFilter: destinationFilter("segment", true, now, filter),
    },
    {
      ...common, type: "klaviyo", name: "Website · Klaviyo · " + sourceId, enabled: false,
      config: klaviyoAdapter.configSchema.parse({ eventMap }), credentialRef: "WEBSITE_TEST_KLAVIYO",
      eventFilter: filter,
    },
  ] as const;
}

function assertRoute(row: DestinationRow, expected: ReturnType<typeof testRoutes>[number]) {
  const { handoff: _handoff, segment_since, ...filter } = row.eventFilter;
  const { segment_since: boundary, ...expectedFilter } = expected.eventFilter;
  if (!row.testMode || row.credentialRef !== expected.credentialRef || row.name !== expected.name ||
      row.consentCategory !== expected.consentCategory || Boolean(segment_since) !== Boolean(boundary) ||
      !isDeepStrictEqual(row.config, expected.config) || !isDeepStrictEqual(filter, expectedFilter)) {
    conflict("website_route_conflict");
  }
}

export function websiteMigration(deps: Deps, workspaceId: string, input: z.infer<typeof WebsiteMigration>) {
  return changeDestinations(deps, workspaceId, async (tx, rows) => {
    const sourceId = input.source_id;
    const [source] = await tx.db.select({
      kind: sources.kind, disabled: sources.disabledAt, environment: sources.environment, scope: sources.defaultConsentScope,
    }).from(sources).where(and(eq(sources.workspaceId, workspaceId), eq(sources.id, sourceId))).for("update");
    if (!source || source.kind !== "pixel" || source.environment !== "test" || source.disabled || source.scope === "marketing") {
      conflict("test_pixel_required");
    }
    if (!tx.adapters.segment || !tx.adapters.klaviyo) conflict("website_adapters_unavailable");

    const now = nowOf(tx);
    const matching = rows.filter(d => !d.eventFilter.source_ids || d.eventFilter.source_ids.includes(sourceId));
    if (matching.some(d => d.enabled && !d.testMode)) conflict("website_route_conflict");
    const pair = matching.filter(d => d.type === "segment" || d.type === "klaviyo");
    const segment = pair.find(d => d.type === "segment");
    const direct = pair.find(d => d.type === "klaviyo");
    if (!pair.length && input.action === "inspect") return { state: "empty" };

    if (input.action === "review" || input.action === "setup") {
      await requireWebsiteTestWorkspace(tx, workspaceId);
      const mappings = mappingsFor(input.manifest.subscriptions.filter(s => s.enabled).map(s => actions[s.trigger].event));
      const routes = testRoutes(workspaceId, sourceId, mappings, now);
      const revision = sha256Hex(JSON.stringify([workspaceId, sourceId, source, mappings, routes[1].config, routes[1].eventFilter, routes[0].config]));
      if (input.action === "review") {
        if (pair.length) conflict("website_route_conflict");
        return { state: "review", mappings, revision };
      }
      if (input.revision !== revision) conflict("stale_preview");
      if (!pair.length) {
        const created = await tx.db.insert(destinations).values([...routes]).onConflictDoNothing().returning();
        if (created.length !== routes.length) conflict("website_route_conflict");
        return { state: "ready", mappings, owner: "segment" };
      }
      if (!isDeepStrictEqual(mappings, mappingsFor(direct?.eventFilter.include ?? []))) conflict("website_route_conflict");
    }

    if (pair.length !== 2 || !segment || !direct || segment.enabled === direct.enabled) conflict("website_route_conflict");
    const mappings = mappingsFor(direct.eventFilter.include ?? []);
    if (!mappings.some(m => m.enabled) || mappings.some(m => m.enabled && !m.action)) conflict("website_route_conflict");
    const [relayRoute, directRoute] = testRoutes(workspaceId, sourceId, mappings, now);
    // A pre-Actions rehearsal must return to its original Segment target on rollback.
    const legacy = input.action !== "setup" && isDeepStrictEqual(segment.config, legacyRelayConfig);
    assertRoute(segment, legacy ? { ...relayRoute, config: legacyRelayConfig } : relayRoute);
    assertRoute(direct, directRoute);
    const owner = direct.enabled ? "direct" : "segment";
    if (input.action === "inspect" || input.action === "setup") return { state: "ready", mappings, owner };

    const result = await handoffWithinChange(tx, workspaceId, rows, segment.id, {
      target: legacy ? "Klaviyo" : relayTarget, direct_id: direct.id, to: input.to,
      revision: input.action === "apply" ? input.revision : undefined,
    });
    return {
      state: result.applied ? "ready" : "preview",
      mappings, owner: result.applied ? input.to : owner, result,
    };
  });
}
