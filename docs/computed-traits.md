# Computed traits

With `CDP=1`, admins can define reusable traits calculated from canonical events
or workspace Data Graph entities. PostgreSQL computes values for eligible
profiles and writes both the per-trait value table and the cache read by profile
inspection and AudienceIR.

## Admin API

All routes use the `/admin/v1/workspaces/:ws/cdp/traits` prefix and the admin
bearer token.

| Method and suffix | Behavior |
| --- | --- |
| `GET` | List the workspace's definitions, including disabled definitions. |
| `POST` | Create or replace a definition by `key`. |
| `POST /compute` | Refresh enabled definitions. Send `{}` to compute as of now or send an ISO UTC `asOf` timestamp. |
| `DELETE /:key` | Remove the definition and its stored values. |

A definition uses a lowercase identifier for `key` and sets `name`,
`source_kind`, `aggregation`, and `window`. Built-in traits, scores, and
Data Graph profile columns are reserved. `enabled` defaults to `true`.
Replacing the calculation, disabling the definition, or deleting it clears
the old values immediately. Run `POST /compute` after creating, replacing,
or re-enabling a definition to populate its values. A newly managed key
becomes available to audience compilation after its first successful
full computation. While the definition is disabled, deleted, or awaiting
computation, dependent audiences stay unavailable, including rules that
test for a missing value. Unmanaged Data Graph traits keep their declared
behavior.

This definition averages integer minor-unit purchase amounts for purchases
in the home goods category.

```json
{
  "key": "home_goods_mean_purchase",
  "name": "Mean home goods purchase",
  "source_kind": "events",
  "event_name": "purchase",
  "property_path": "value_minor",
  "aggregation": "avg",
  "window": "30d",
  "filter_json": {
    "conditions": [
      { "field": "category", "op": "eq", "value": "home_goods" }
    ]
  }
}
```

## Refresh selected profiles

After the initial full computation, send `profileIds` to `POST /compute` to
refresh only profiles affected by a change, such as a late refund.

```json
{
  "asOf": "2026-11-03T12:00:00Z",
  "profileIds": ["019f1123-c450-7a00-8000-000000000001"]
}
```

Supply 1 to 1,000 UUIDs. Repeated IDs count once. Unknown profiles and IDs
outside the workspace have no effect. Omit `profileIds` for a full refresh.
An empty array returns HTTP 400.

Profile 360 shows the last successful computation beside each visible trait.
The profile detail API returns these UTC timestamps in `trait_computed_at`.
The time describes when the calculation ran. Use the compute response's
`as_of` for the input cutoff, which may be earlier. The API omits timestamps
for hidden keys and for cached values that differ from the computed result.

Each selected profile gets a fresh calculation over the whole applicable
window. Suppression, expiration or missing values can clear the stored
result and cache. Other profiles keep their values and computation times.
Include profiles whose events aged out of the window even if no new event
arrived. Use a full computation when you cannot identify everyone affected.
A database time zone change leaves the fixed 24-hour windows unchanged.

Selected runs include `requires_full_refresh`, the subset of `skipped` keys
awaiting a full computation. Other ready keys can still refresh. If an
enabled definition fails validation against the graph, its values and
dependent memberships are invalidated throughout the workspace.

## Data and aggregation

- An `events` source requires a canonical `event_name`. `property_path` and
  filter fields refer to registered, scalar event properties. Both
  `value_minor` and `properties.value_minor` refer to the same field.
- A `data_graph` source requires `entity_name`, the name of a related or
  general model with one relationship path from the profile model. Properties
  and filters refer to its registered scalar columns. A target row contributes
  once per profile even if multiple junction rows reach it.
- Windows are `7d`, `30d`, `90d`, `365d`, or `lifetime`. The start and
  `asOf` endpoints are inclusive, and rolling days are 24 hours. Events use
  `effective_at`. Entities use a registered timestamp column named
  `effective_at` or `created_at`, in that order. Untimed entities support
  lifetime aggregations that do not depend on row order.
- `filter_json.conditions` applies all conditions together. Each condition
  identifies a `field` and an `op`. Comparison operators `eq`, `neq`, `gt`,
  `gte`, `lt`, and `lte` take a typed scalar `value`. Timestamp comparisons
  accept ISO dates from year 0001 onward with a `Z` suffix or an offset
  through ±15:59. Boolean comparisons use `eq` or `neq`. `exists` and `not_exists` test for non-null or null
  values and take no `value`.

| Aggregation | Result |
| --- | --- |
| `count`, `exists` | Counts matching rows or checks whether any match. Supply a property to consider only rows with a valid property value. Returns zero or false for an eligible profile without matches. |
| `sum`, `avg` | Sums or averages a numeric property. |
| `min`, `max` | Returns the minimum or maximum numeric, text, or timestamp property. |
| `first`, `last` | Selects by timestamp and then by source row identifier in the same ascending or descending order. |
| `most_frequent` | Selects the most frequent scalar value. Ties go to the lowest value. |

Value aggregations ignore missing and incompatible values. An aggregate
without a value is absent from the profile. Suppressed profiles and profiles
created after `asOf` receive no values. Compute returns `persisted`, the
number of profile-trait values written, and `skipped`, the enabled keys that
failed validation or still require a full computation.

## Privacy and audience use

A governed Data Graph must explicitly declare the result key and type under
`traits`. The result, source property, filter fields, and relationship keys
used by the calculation must support segmentation and personalization. A
result can also declare warehouse export or external destination use when
every source field used by the calculation permits that use. The default
graph makes custom results available for segmentation and personalization.

Changing the workspace Data Graph clears materialized values and disables
existing trait definitions. Review each definition against the new graph,
submit it with `enabled: true`, and compute it again.

Use the key in an AudienceIR trait condition, for example
`{"kind":"trait","trait":"home_goods_mean_purchase","op":"gte","value":2000}`.
