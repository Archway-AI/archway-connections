// Kept out of the core Drizzle Kit entry point. Only runCdpMigrations creates these tables.
import type { SchemaGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { events, workspaces } from "./schema.ts";

const workspace = () => uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" });
const time = (name: string) => timestamp(name, { withTimezone: true }).notNull().defaultNow();
const id = (name: string) => uuid(name).primaryKey().default(sql`uuidv7()`);
const graphType = () => text("graph_type", { enum: ["person", "account", "household"] }).notNull();

export const cdpDataGraphs = pgTable("cdp_data_graphs", {
  workspaceId: workspace().primaryKey(),
  version: integer("version").notNull().default(1),
  audiencesReady: boolean("audiences_ready").notNull().default(true),
  graphJson: jsonb("graph_json").$type<SchemaGraph>().notNull(),
  updatedAt: time("updated_at"),
  updatedBy: text("updated_by").notNull().default("admin"),
});

export const cdpIdrPolicies = pgTable("cdp_idr_policies", {
  workspaceId: workspace().primaryKey(),
  strictAuth: boolean("strict_auth").notNull().default(false),
  maxInstanceIds: integer("max_instance_ids").notNull().default(50),
  maxEmailHashes: integer("max_email_hashes").notNull().default(10),
  maxPhoneHashes: integer("max_phone_hashes").notNull().default(10),
  denylistValues: jsonb("denylist_values").$type<string[]>().notNull().default([]),
  enableAccountGraph: boolean("enable_account_graph").notNull().default(true),
  enableHouseholdGraph: boolean("enable_household_graph").notNull().default(false),
  updatedAt: time("updated_at"),
});

export const cdpIdentityEdges = pgTable("cdp_identity_edges", {
  edgeId: id("edge_id"),
  workspaceId: workspace(),
  graphType: graphType(),
  profileId: uuid("profile_id").notNull(),
  idType: text("id_type").notNull(),
  idValueNorm: text("id_value_norm").notNull(),
  sourceEventId: text("source_event_id"),
  linkedAt: time("linked_at"),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  revokedReason: text("revoked_reason"),
}, t => [
  uniqueIndex("cdp_identity_edges_active_ix").on(t.workspaceId, t.graphType, t.idType, t.idValueNorm).where(sql`${t.revokedAt} IS NULL`),
  index("cdp_identity_edges_profile_ix").on(t.workspaceId, t.graphType, t.profileId),
]);

export const cdpIdrConflicts = pgTable("cdp_idr_conflicts", {
  conflictId: id("conflict_id"),
  workspaceId: workspace(),
  graphType: graphType(),
  reason: text("reason", { enum: ["cardinality_cap", "strict_auth_collision", "denylisted_identifier"] }).notNull(),
  idType: text("id_type").notNull(),
  idValueHash: text("id_value_hash").notNull(),
  existingProfileId: uuid("existing_profile_id"),
  incomingEventId: text("incoming_event_id"),
  createdAt: time("created_at"),
}, t => [index("cdp_idr_conflicts_recent_ix").on(t.workspaceId, t.createdAt.desc())]);

export const cdpProfileSplits = pgTable("cdp_profile_splits", {
  auditId: id("audit_id"),
  workspaceId: workspace(),
  sourceProfileId: uuid("source_profile_id").notNull(),
  splitProfileId: uuid("split_profile_id").notNull(),
  revokedEdgeIds: uuid("revoked_edge_ids").array().notNull(),
  reason: text("reason").notNull(),
  createdAt: time("created_at"),
}, t => [
  index("cdp_profile_splits_source_ix").on(t.workspaceId, t.sourceProfileId),
  index("cdp_profile_splits_target_ix").on(t.workspaceId, t.splitProfileId),
]);

export const cdpSplitGrants = pgTable("cdp_split_grants", {
  consentId: uuid("consent_id").primaryKey(),
  auditId: uuid("audit_id").notNull(),
});

export const cdpSplitEventGrants = pgTable("cdp_split_event_grants", {
  eventRowId: uuid("event_row_id").primaryKey().references(() => events.id, { onDelete: "cascade" }),
});

export const cdpAccounts = pgTable("cdp_accounts", {
  workspaceId: workspace(),
  accountId: uuid("account_id").notNull().default(sql`uuidv7()`),
  externalId: text("external_id").notNull(),
  createdAt: time("created_at"),
}, t => [primaryKey({ columns: [t.workspaceId, t.accountId] }), unique().on(t.workspaceId, t.externalId)]);

export const cdpAccountMemberships = pgTable("cdp_account_memberships", {
  workspaceId: uuid("workspace_id").notNull(),
  accountId: uuid("account_id").notNull(),
  profileId: uuid("profile_id").notNull(),
  linkedAt: time("linked_at"),
}, t => [primaryKey({ columns: [t.workspaceId, t.accountId, t.profileId] }), index("cdp_account_memberships_person_ix").on(t.workspaceId, t.profileId)]);

export const cdpHouseholds = pgTable("cdp_households", {
  workspaceId: workspace(),
  householdId: uuid("household_id").notNull().default(sql`uuidv7()`),
  externalId: text("external_id").notNull(),
  createdAt: time("created_at"),
}, t => [primaryKey({ columns: [t.workspaceId, t.householdId] }), unique().on(t.workspaceId, t.externalId)]);

export const cdpHouseholdMemberships = pgTable("cdp_household_memberships", {
  workspaceId: uuid("workspace_id").notNull(),
  householdId: uuid("household_id").notNull(),
  profileId: uuid("profile_id").notNull(),
  linkedAt: time("linked_at"),
}, t => [primaryKey({ columns: [t.workspaceId, t.householdId, t.profileId] }), index("cdp_household_memberships_person_ix").on(t.workspaceId, t.profileId)]);
