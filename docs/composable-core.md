# Workspace contracts, Data Graph and identity resolution

Use the admin API under `/admin/v1/workspaces/:ws` with a workspace slug or UUID.
An ambiguous reference fails closed. The [operator CLI and MCP tools](../packages/mcp/README.md#tracking-plans-and-composable-cdp)
cover configuration, inspection and split approvals.

## Protect ingestion

Tracking plans work with CDP disabled. An empty workspace has no active plan.
Start with `PUT /tracking-plans` in observe mode, then inspect `GET /tracking-plans/violations`
before changing enforcement.

```json
{
  "name": "storefront",
  "status": "active",
  "enforcement_mode": "observe",
  "rules": {
    "allow_unlisted_events": false,
    "events": {
      "page_view": { "max_per_minute": 600 },
      "custom_offer_view": {
        "strip_unknown_properties": true,
        "properties": {
          "variant": { "required": true, "type": "string", "enum": ["control", "treatment"] },
          "quantity": { "type": "integer" }
        }
      }
    }
  }
}
```

- Use the same name to update a plan. Activating one disables the previous active plan.
  A draft or disabled plan has no effect. `GET /tracking-plans` returns the plans and versions.
- Rules use canonical event names. Rate limits count incoming events per source and event name
  by receipt minute, including duplicates. An ordinary batch performs one active-plan lookup.
- Observe records drift and keeps the original event. Quarantine and drop strip unlisted
  properties when configured. They also remove `coupon` and `discount_codes` when these break a rule on a `purchase`
  that an engine or Shopify webhook source reads from an order. If the event still breaks a rule, its result is
  `quarantined_contract` or `dropped_contract`. Neither action stores a raw quarantine payload.
  Consent withdrawals still apply. Reverse ETL counts blocked rows as rejected and can retry them.
- Violation records use keyed fingerprints for producer IDs and custom event names.
  Paths identify the affected part of the envelope without values. The retention job expires
  these records on the log schedule and removes rate windows older than a day.

## Configure a Data Graph

Enable `CONNECTIONS_CDP_ENABLED=1` to install the optional SQL and expose the CDP routes.
The first upgrade records migration 0011 in `cdp_schema_migrations` and indexes event
erasure hashes. Allow time for the index build on large installations.
It also preserves split invalidations for the lifetime of each raw consent event. Subsequent starts skip the migration and its identity backfill.

`GET /cdp/data-graph` returns `graph`, `version` and `isDefault`. A workspace with no saved
configuration uses the built-in commerce graph at version zero. Save with `PUT /cdp/data-graph`.
Sending the exact built-in graph restores its legacy classifications.

```json
{
  "graph": {
    "parentModel": "person",
    "models": {
      "person": {
        "name": "person", "kind": "parent", "tableName": "cdp_profiles", "primaryKey": "profile_id",
        "columns": {
          "profile_id": { "name": "profile_id", "valueType": "uuid", "sensitivity": "internal", "allowed_uses": ["segmentation"] },
          "nickname": { "name": "nickname", "valueType": "string", "sensitivity": "pii", "allowed_uses": ["personalization"] }
        },
        "relations": [
          { "name": "accounts", "targetModel": "account", "parentKey": "profile_id", "foreignKey": "profile_id", "cardinality": "1:N" }
        ]
      },
      "account": {
        "name": "account", "kind": "related", "tableName": "account", "primaryKey": "account_id",
        "columns": {
          "account_id": { "name": "account_id", "valueType": "uuid", "sensitivity": "internal", "allowed_uses": ["segmentation"] },
          "profile_id": { "name": "profile_id", "valueType": "uuid", "sensitivity": "internal", "allowed_uses": ["segmentation"] }
        }
      }
    }
  }
}
```

Custom related tables belong in the PostgreSQL schema `cdp_related`. Provision them with a
`workspace_id uuid` column and matching scalar join keys. The account and household views
are provided. Each relationship is tenant-scoped. An `N:M` relationship also needs a
`through` object naming the junction `model`, `sourceKey` and `targetKey`. See the
[executable graph examples](../packages/server/test/cdp-data-graph.test.ts) for multi-hop queries.

Declared uses are subject to field sensitivity and built-in restrictions. Secret fields
are blocked. PII is available only for explicitly allowed personalization. Internal fields
cannot be sent to external destinations. Audience conditions always require segmentation
permission. After changing a graph, run `POST /cdp/materialize` to refresh membership.
Review saved audiences if the new graph no longer permits their conditions.

## Govern identity links

`GET /cdp/idr-policy` returns effective defaults. `PUT /cdp/idr-policy` updates only the
supplied settings. By default one person may have 50 instance IDs, 10 email hashes and
10 phone hashes. Enable `strict_auth` to refuse competing customer IDs. Add shared kiosk
IDs or placeholder contacts to `denylist_values`. Inspect `GET /cdp/idr-conflicts` for
redacted conflicts. A refused link leaves existing profiles intact. Internally generated
cohort and inbox events use the existing profile UUID without creating a customer ID.
Events submitted through a write key still follow the workspace identity policy.

Group events accept `groupId` or `account_id`. Use `GET /cdp/accounts` and
`GET /cdp/accounts/:accountId` to inspect membership. Household links require an
explicit `household_id` and `enable_household_graph`. Neither graph shares consent between members.

To detach a mistaken link, send the following shape to `POST /cdp/profiles/:profileId/split`.
Use an operator reason without personal details.

```json
{ "id_type": "instance_id", "id_value_norm": "shared_device", "reason": "Shared kiosk" }
```

Save the returned source and target IDs, revoked edge IDs and audit ID. The target starts
without personal attributes, prior events, memberships or consent grants. A detached contact
endpoint moves in a suppressed state. Both profiles are suppressed and pre-split grants
require fresh authorization. A replay with the original owner returns 404. A shared erasure
key, direct profile UUID or ambiguous merge lineage returns 409. Tombstones take precedence.

Clearing suppression alone cannot restore a grant. Both profiles need new consent,
including for identified inbox telemetry. Scheduled grants invalidated by the split
remain in the audit ledger and have no effect when their original dates arrive.

Erasing a detached device also removes its event projections from the original profile.
New projections retain hashes of the original event's person keys so this works after
raw retention expires and across sources that reuse an event ID. Older projections
without hashes rely on retained raw event IDs within the workspace. Those IDs alone
cannot distinguish historical cross-source collisions or recover expired raw links.
