# Static lists and portable CDP definitions

Enable `CONNECTIONS_CDP_ENABLED=1` and run the server migrations. Existing CDP installations pick up migration `0014_cdp_lists.sql`. Routing-only installations keep the CDP tables and endpoints disabled.

Use a **list** when an operator chooses the profiles. Use a **segment** when a saved audience rule determines membership. Both use workspace-local IDs. Moving a definition between workspaces does not transfer profiles, grant consent or start a journey.

All paths below follow `/admin/v1/workspaces/:ws/cdp` and require admin authentication. See the [CLI and MCP commands](../packages/mcp/README.md#static-lists-and-portable-assets) for the same operations.

## Manage a list

| Method and path | Body or result |
| --- | --- |
| `GET /lists` | Up to 200 lists, most recently updated first |
| `POST /lists` | A unique `name` and optional `description` |
| `GET /lists/:id` | List metadata |
| `PATCH /lists/:id` | A new name, a description, or both. Use `null` to clear a description |
| `DELETE /lists/:id` | Deletes the list and its membership rows. Profiles remain intact |
| `POST /lists/:id/members/add` | `profile_ids` with 1–1,000 profile UUIDs |
| `POST /lists/:id/members/remove` | The same input as add |
| `GET /lists/:id/members` or `POST /lists/:id/resolve` | An `as_of` timestamp and sorted `profile_ids` |

Adds are atomic. A missing, foreign or erased profile prevents the entire batch from being added. Repeating an add or remove returns the number of rows changed by that request. Profile merges combine memberships. Erasure removes them. Resolution filters suppressed and erased profiles. Treat the returned IDs as sensitive.

Use `POST /audiences/resolve` to combine static lists with saved audiences and an optional inline `ir`. Each selector accepts up to 50 UUIDs. The result includes anyone in an inclusion set except anyone in an exclusion set. When using list selectors, require `lists_resolved: true` in the response. Older servers can ignore those selectors. A missing list or audience fails the request, including when it appears only in an exclusion. Resolution is bounded at 50,000 profiles per query. Governed Data Graphs enforce segmentation access and disallow unclassified list memberships for external use.

```json
{
  "include_list_ids": ["96420abc-05cb-413e-9aa2-29801ad2eced"],
  "exclude_audience_ids": ["8b43be02-c96f-4fea-a39a-d2631ab08f32"],
  "context": "internal_personalization"
}
```

## Move one definition

Use `GET /lists/:id/export`, `GET /segments/:id/export` or `GET /journeys/:id/export`. For a segment, supply its saved audience ID. The response contains `asset` and its canonical SHA-256 `digest`. The digest includes the schema version. List files contain metadata only. Keep personal data and credentials out of names, descriptions and rule literals.

| Import path | Schema version | Definition field |
| --- | --- | --- |
| `POST /lists/import` | `archway.list/1` | `list` with name and optional description |
| `POST /segments/import` | `archway.segment/1` | `segment` with name, audience IR and optional holdout settings |
| `POST /journeys/import` | `archway.journey/1` | `journey` with name and graph |

Preview by adding `"dry_run": true` to the export envelope. For example, send this request to `POST /lists/import` in the receiving workspace.

```json
{
  "asset": {
    "schemaVersion": "archway.list/1",
    "list": { "name": "Early access", "description": "Preview announcements" }
  },
  "dry_run": true
}
```

The HTTP endpoint applies an envelope without `dry_run` or a bare asset. A supplied digest must match the canonical input. The receipt reports `action` (`create`, `update` or `unchanged`), `id`, `applied`, `dry_run` and the effective digest after server defaults. Verify it by exporting again. Send the preview’s `revision` as `expected_revision` with the apply request to reject intervening changes. The revision covers the target and the local IDs of directly referenced segments and destinations. Replacing one under the same name changes the revision while the portable file digest stays the same. A stale revision returns HTTP 409 unless the requested definition is already in place. The digest checks content integrity. CLI and MCP use a separate approval digest bound to the target and action.

Imports match the trimmed name in the target workspace. If more than one stored name matches after trimming, rename the conflicting resources before importing. They preserve other definitions and list memberships. A different name creates a separate definition. To rename a list in place, patch its ID. Export the previous definition before updating it to retain a rollback file.

Portable files reject known identity fields with literal profile values. Use workspace-local lists for specific people. Keep personal data out of custom predicates and free text. Segment references use `name:<saved audience name>` in `audienceId`. Import dependencies first. A journey export uses the latest graph, without its local journey or version IDs. A `send_to_destination` node uses `name:<destination name>` in `destinationId`. Provision the corresponding destination first. Template and coupon keys must exist in the target integration. New journeys start as drafts. Updating an active journey creates an unpublished version and leaves its active version untouched.

## Workspace configuration

The existing `archway.connections.config/1` format accepts an optional `cdp.lists` array alongside `cdp.audiences` and `cdp.journeys`. Use the workspace configuration diff before applying. Omitting lists or supplying an empty array preserves existing lists and leaves the canonical form of older files unchanged.

```json
{
  "schemaVersion": "archway.connections.config/1",
  "cdp": { "lists": [{ "name": "Early access" }] }
}
```
