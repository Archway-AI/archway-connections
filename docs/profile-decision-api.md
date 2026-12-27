# Profile & Decisioning API

The Decision API answers one question at render time: what should this person see? It returns a person's traits, audience memberships, scores, journey holdout arms and resolved consent. It never returns raw email, phone, IP addresses or the identity list. It needs a CDP-enabled deployment.

`packages/server/src/cdp/decision-api.ts` holds the request schema, the holdout lookup, the projection and the cache. `packages/server/src/cdp/decision-routes.ts` mounts both routes.

## Routes

| Route | Caller | Auth | `bypass_cache` |
| --- | --- | --- | --- |
| `POST /admin/v1/workspaces/{workspace}/cdp/profiles/decision` | Operators and back-office tools | Admin key or console session | Honored |
| `POST /v1/profiles/decision` | Your servers, for personalization | Server (`http`) source write key | Ignored |

The public route reads the key from `Authorization: Bearer <key>`, `Authorization: Basic` (the key is the user name) or `X-Write-Key`. It answers:

| Status | When |
| --- | --- |
| `401 unauthorized` | No key, an unknown or disabled key, or a key that is not a write key (engine and webhook sources). |
| `403 pixel_key_not_allowed` | A pixel source key. Pixel keys live in browsers, and a browser must not look up people by email or phone. |
| `429 rate_limited` | The source spent its `rate_limit_per_minute`. Decisions and collected events share that allowance. `Retry-After` gives the wait in seconds. |
| `404 cdp_disabled` | The deployment runs with CDP off. |
| `400 invalid_body` | The body fails the schema below. |

The lookup runs in the key's workspace scope under PostgreSQL row level security, so a key can only ever find people in its own workspace.

## Request

```json
{
  "customer_id": "cust_123",
  "fields": ["traits", "audiences", "scores", "holdouts", "consent"],
  "trait_keys": ["first_name", "tier"],
  "bypass_cache": false
}
```

Give at least one of `profile_id` (UUID), `customer_id`, `email`, `phone`, `external_id` or `instance_id`. Identifiers resolve as in `POST /cdp/profiles/resolve`. `fields` defaults to all five. `trait_keys` (at most 50) limits `traits` to those keys; `__proto__`, `constructor` and `prototype` are refused. Unknown body keys are refused.

## Response

```json
{
  "status": "resolved",
  "as_of": "2026-12-20T12:00:00.000Z",
  "profile_id": "0190c6e2-8f8c-7c1a-9d43-0c3e5a1b2f00",
  "matched_by": { "id_type": "email_hash", "id_value_norm": "<sha256 of the normalized email>" },
  "traits": { "first_name": "Ada", "tier": "platinum" },
  "audiences": [{ "audience_id": "…", "name": "US Platinum" }],
  "scores": { "engagement_status": "active", "predicted_clv_365d": 412.5 },
  "holdouts": [{ "journey_id": "…", "split_node_id": "split_exp", "arm": "control", "is_holdout": true, "assigned_at": "…" }],
  "consent": { "email:marketing": "subscribed", "sms:marketing": "unsubscribed" },
  "cache": { "hit": false }
}
```

Only the requested fields appear. An email or phone match reports its SHA-256 hash, never the address or number.

- **traits** are the profile attributes that the Data Graph allows for personalization. The API then drops, at every depth, any email-shaped string and any non-boolean value under a key named like `email`, `phone`, `mobile`, `msisdn` or `ip`. This holds even when a custom Data Graph allows those columns.
- **audiences** are the materialized memberships. They are empty while a Data Graph change is still rebuilding audiences.
- **scores** are the RFM, churn and send-time scores that the Data Graph allows.
- **holdouts** list the profile's first `random_split` assignment at each split node of each `active` journey, ordered by journey and node. `arm` is the arm key from the journey graph; `is_holdout` says whether that arm is the holdout.
- **consent** maps `channel:purpose` to the resolved status, after suppression, inactive endpoints and consent withdrawals.

An erased person always returns `{ "status": "erased", "as_of", "profile_id" }`. `profile_id` is `null` when the erasure deleted the identities that the lookup used. A person who is not there returns `{ "status": "not_found", "as_of" }`. Neither answer is ever cached.

## Caching and ETags

Each server process keeps a bounded LRU cache of resolved decisions: 4,096 entries, 10 seconds each. The key is the workspace, the workspace's cache generation, a hash of the normalized identifiers, the sorted `fields` and the sorted `trait_keys`. Raw identifiers are never kept in memory.

| Header | Value |
| --- | --- |
| `ETag` | `"<first 32 hex characters of a SHA-256>"` over the decision without `as_of` and `cache`. Equal state gives an equal ETag, whether it was cached or not. |
| `X-Decision-Cache` | `HIT` or `MISS`. |
| `Cache-Control` | Resolved public decisions with consent use `private, no-store`. A resolved public decision without consent uses `private, max-age=10`. Erased and missing answers use `no-store`. Admin responses keep `private, no-store`. |
| `Vary` | `Authorization, X-Write-Key` |

Send the last `ETag` in `If-None-Match` to get `304 Not Modified` with no body when nothing changed.

**Invalidation.** `invalidateProfileDecisionCache(workspaceId)` bumps the workspace's generation, which makes every cached decision for it unreachable. Every erasure in `lifecycle.ts` calls it after its transaction commits. Consent withdrawals in `consent-withdrawal.ts` and event-path channel opt-outs or hard bounces in `channel-projection.ts` call it inside the ingest transaction, activating a 2-second settle window during which reads are answered without repopulating the cache before commit. Committed admin profile upserts (`POST /cdp/profiles`, `POST /cdp/profiles/batch`), patches/suppressions (`PATCH /cdp/profiles/:id`), merges (`POST /cdp/profiles/merge`), consent writes (`POST /cdp/profiles/:id/consent`, `POST /cdp/profiles/:id/consent/confirm-doi`), and endpoint updates (`POST /cdp/profiles/:id/endpoints`) call `invalidateProfileDecisionCache(workspaceId, { settle: false })` after commit so cached entries drop immediately without freezing subsequent reads. A read that began before an invalidation is never cached either.

**Hot-path scope.** `decideProfile` passes `include_events: false` and `include_objects: false` to `resolveWorkspaceProfile`, so the Decision API query skips both recent event aggregation and custom-object record scans.

**Across processes.** Each cache lookup checks erasure tombstones first. When the request includes consent (the default), the server resolves the profile from PostgreSQL before reusing the response or issuing a 304. It rechecks the profile after a separate holdout query in case another writer committed a withdrawal while the query waited. A hit can reuse an unexpired holdout assignment and the matching response. It still costs a profile lookup. Two consecutive invalidations can return 503 with `Retry-After: 1`.

A decision describes the database state at the final profile read. Recheck eligibility at delivery time. Requests omitting consent and cached holdout assignments can lag other processes by up to ten seconds. The admin route accepts `bypass_cache: true` for a fresh lookup.

**Hit rate.** The generation is per workspace. A workspace that records consent withdrawals all the time (for example, many events with stated `analytics` or `denied` consent) clears its cache that often, and most reads then miss.

## Migration 0028

`0028_cdp_identities_lower_uuid_idx.sql` creates a nondeterministic case-insensitive ICU collation `public.archway_ci` (`und-u-ks-level2`), adds a partial index on `cdp_identities`, and indexes `journey_runs` and `journey_run_steps` for low-latency holdout lookups:

```sql
CREATE COLLATION IF NOT EXISTS public.archway_ci (
  provider = icu,
  locale = 'und-u-ks-level2',
  deterministic = false
);

CREATE INDEX IF NOT EXISTS cdp_identities_lower_uuid_ix
  ON public.cdp_identities (workspace_id, id_type, id_value_norm COLLATE public.archway_ci)
  WHERE id_type IN ('customer_id', 'external_id');

CREATE INDEX IF NOT EXISTS journey_runs_workspace_profile_ix
  ON public.journey_runs (workspace_id, profile_id);

CREATE INDEX IF NOT EXISTS journey_run_steps_workspace_run_split_ix
  ON public.journey_run_steps (workspace_id, run_id)
  WHERE outcome = 'random_split';
```

Core migrations run before the optional CDP tables exist, so `0028` creates these indexes when the CDP tables are present and also runs in `runCdpMigrations()` (after `0027_cdp_campaigns_parity.sql`) and wires them into `archway_force_workspace_rls()`, `CDP_BASE_SQL`, and `CDP_OPTIONAL_SQL` for fresh or deferred CDP installs. Every RLS table stays under `FORCE ROW LEVEL SECURITY`.

**Why ICU collation instead of `lower()`.** PostgreSQL cannot push `lower(id_value_norm)` into an index condition ahead of a `FORCE ROW LEVEL SECURITY` policy because `lower()` is not leakproof (`proleakproof = false`). Equality under `COLLATE public.archway_ci` uses leakproof `texteq` (`proleakproof = true`), so both `canonical-import.ts` and `profile-resolve.ts` are eligible for an `Index Scan` on `cdp_identities_lower_uuid_ix` even for `NOBYPASSRLS` runtime roles (`connections_runtime`), with a post-index ASCII UUID regex filter preventing non-ASCII collation false positives.
